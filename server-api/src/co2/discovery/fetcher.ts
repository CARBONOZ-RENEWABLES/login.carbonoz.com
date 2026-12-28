/**
 * Outbound fetch for the discovery job (design 7a, "How a discovery run works").
 *
 * - Only URLs an admin stored on an approved source; HTTPS; public hosts only
 *   (checked again after DNS and on every redirect hop, max 3).
 * - Conditional requests (ETag / Last-Modified), generic client name, size cap.
 * - robots.txt is respected; a 5xx robots.txt counts as "disallowed".
 * - A bot check or login wall is reported as `blocked` and never worked
 *   around: no retries with other headers, no browser emulation.
 */
import { createHash } from 'crypto';
import { lookup as dnsLookup, LookupAddress } from 'dns';
import { request as httpRequest, IncomingHttpHeaders } from 'http';
import { request as httpsRequest } from 'https';
import { BlockList, isIP } from 'net';

export const USER_AGENT = 'CarbonOzFactorMonitor/1.0';
const ROBOTS_TOKEN = 'carbonozfactormonitor'; // secret-scan:allow (crawler name for robots.txt, not a credential)
const MAX_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

export type FetchOutcome =
  | {
      kind: 'ok';
      status: number;
      body: Buffer;
      contentType: string;
      etag?: string;
      lastModified?: string;
      sha256: string;
    }
  | { kind: 'unchanged'; status: 304 }
  | { kind: 'blocked'; status?: number; note: string }
  | { kind: 'disallowed'; note: string }
  | { kind: 'error'; status?: number; note: string };

export interface FetchOptions {
  etag?: string | null;
  lastModified?: string | null;
  /** Tests only: allow http and loopback hosts (local fixture server). */
  allowLoopback?: boolean;
  /** Per-run robots.txt cache, keyed by origin. */
  robotsCache?: Map<string, RobotsRules | 'unreachable'>;
}

/** IPv6 ranges that are not public, or embed an IPv4 address (checked conservatively). */
const PRIVATE_V6 = new BlockList();
for (const [net, prefix] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible (::a.b.c.d)
  ['::ffff:0:0', 96], // IPv4-mapped (also checked as IPv4 below)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments (Teredo, ORCHID, …)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds IPv4)
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const)
  PRIVATE_V6.addSubnet(net, prefix, 'ipv6');

/** Private, loopback, link-local, CGNAT, multicast and reserved ranges. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPrivateAddress(mapped[1]);
    try {
      return PRIVATE_V6.check(v, 'ipv6');
    } catch {
      return true;
    }
  }
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return true;
  const [a, b] = p;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

const isLoopback = (host: string) =>
  host === 'localhost' ||
  host === '127.0.0.1' ||
  host === '::1' ||
  host === '[::1]';

/** Static checks of a stored watch URL (no DNS). Returns a problem or null. */
export function watchUrlProblem(
  raw: string,
  allowLoopback = false,
): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `"${raw}" is not a URL`;
  }
  if (u.username || u.password) return 'URLs with credentials are not allowed';
  const loop = allowLoopback && isLoopback(u.hostname);
  if (u.protocol !== 'https:' && !(loop && u.protocol === 'http:'))
    return 'Only https URLs are allowed';
  if (loop) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  )
    return 'Local host names are not allowed';
  if (isIP(host) && isPrivateAddress(host))
    return 'Private addresses are not allowed';
  return null;
}

function assertAllowed(u: URL, allowLoopback?: boolean) {
  const problem = watchUrlProblem(u.toString(), allowLoopback);
  if (problem) throw new Error(problem);
}

/**
 * DNS lookup used for the connection itself: every resolved address is
 * checked, and the socket connects to a checked address. A name that
 * resolves differently between a check and the connect (DNS rebinding)
 * therefore cannot reach a private address.
 */
function guardedLookup(allowLoopback: boolean) {
  return (
    hostname: string,
    options: object,
    cb: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    dnsLookup(hostname, { all: true }, (err, addrs) => {
      if (err) return cb(err, '');
      const ok =
        addrs.length > 0 &&
        addrs.every(
          (a) =>
            !isPrivateAddress(a.address) ||
            (allowLoopback && isLoopback(hostname)),
        );
      if (!ok) {
        const e = new Error(
          `${hostname} resolves to a private address`,
        ) as NodeJS.ErrnoException;
        e.code = 'EPRIVATE';
        return cb(e, '');
      }
      if ((options as { all?: boolean }).all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

// ---- robots.txt -----------------------------------------------------------

export interface RobotsRules {
  rules: { allow: boolean; path: string }[];
}

/** Rules for our client: the group naming it, else the "*" group. */
export function parseRobots(text: string): RobotsRules {
  const groups: { agents: string[]; rules: RobotsRules['rules'] }[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const line of text.split(/\r?\n/)) {
    const l = line.replace(/#.*/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(l);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      if (val) current.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (!current) continue;
      if (key === 'disallow' && val)
        current.rules.push({ allow: false, path: val });
      if (key === 'allow' && val)
        current.rules.push({ allow: true, path: val });
    }
  }
  // Our product token, compared whole (a stray "c" must not match us).
  const mine = groups.find((g) =>
    g.agents.some((a) => a.replace(/\/.*$/, '') === ROBOTS_TOKEN),
  );
  const star = groups.find((g) => g.agents.includes('*'));
  return { rules: (mine ?? star)?.rules ?? [] };
}

/** robots.txt path pattern: prefix match, `*` wildcard, trailing `$` anchors the end. */
function pattern(p: string): RegExp {
  const anchored = p.endsWith('$');
  const body = anchored ? p.slice(0, -1) : p;
  const esc = body
    .split('*')
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${esc}${anchored ? '$' : ''}`);
}

/** Longest matching rule wins; Allow wins a tie. */
export function robotsAllows(r: RobotsRules, pathAndQuery: string): boolean {
  let best: { allow: boolean; len: number } | null = null;
  for (const rule of r.rules) {
    if (!pattern(rule.path).test(pathAndQuery)) continue;
    const len = rule.path.length;
    if (!best || len > best.len || (len === best.len && rule.allow))
      best = { allow: rule.allow, len };
  }
  return best ? best.allow : true;
}

// ---- fetch ----------------------------------------------------------------

const BOT_MARKERS =
  /incapsula incident|_incapsula_resource|cf-chl|challenge-platform|just a moment\.\.\.|captcha|are you a robot|request unsuccessful/i;

/** A fully read response (body capped at MAX_BYTES). */
interface Got {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  body: Buffer;
}

const header = (h: IncomingHttpHeaders) => ({
  get: (name: string) => {
    const v = h[name.toLowerCase()];
    return v === undefined ? null : Array.isArray(v) ? v.join(', ') : v;
  },
});

/** One request; headers and body together must finish before `deadline`. */
function once(
  url: URL,
  headers: Record<string, string>,
  allowLoopback: boolean,
  deadline: number,
): Promise<Got> {
  return new Promise((resolve, reject) => {
    const left = deadline - Date.now();
    if (left <= 0) return reject(new Error('Timed out'));
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT, ...headers },
        lookup: guardedLookup(allowLoopback) as never,
      },
      (res) => {
        const len = Number(res.headers['content-length']);
        if (len > MAX_BYTES) {
          req.destroy();
          return reject(new Error(`File is larger than ${MAX_BYTES} bytes`));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > MAX_BYTES) {
            req.destroy();
            return reject(new Error(`File is larger than ${MAX_BYTES} bytes`));
          }
          chunks.push(c);
        });
        res.on('end', () => {
          clearTimeout(timer);
          const status = res.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: header(res.headers),
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    // Covers connect, headers and a slowly trickling body.
    const timer = setTimeout(() => {
      req.destroy(new Error('Timed out'));
    }, left);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

async function get(
  url: URL,
  headers: Record<string, string>,
  allowLoopback?: boolean,
  /** Called before following a redirect to another origin (robots.txt there). */
  beforeHop?: (next: URL) => Promise<void>,
): Promise<Got> {
  const deadline = Date.now() + TIMEOUT_MS;
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    assertAllowed(current, allowLoopback);
    const res = await once(current, headers, !!allowLoopback, deadline);
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      const next = new URL(loc, current);
      if (beforeHop && next.origin !== current.origin) await beforeHop(next);
      current = next;
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects');
}

async function robotsFor(
  url: URL,
  opts: FetchOptions,
): Promise<RobotsRules | 'unreachable'> {
  const cache = opts.robotsCache ?? new Map();
  const hit = cache.get(url.origin);
  if (hit) return hit;
  let rules: RobotsRules | 'unreachable';
  try {
    const res = await get(
      new URL('/robots.txt', url.origin),
      {},
      opts.allowLoopback,
    );
    if (res.status >= 500) rules = 'unreachable';
    else if (res.ok) rules = parseRobots(res.body.toString('utf8'));
    else rules = { rules: [] }; // 4xx: no robots.txt = no restrictions
  } catch {
    rules = 'unreachable';
  }
  cache.set(url.origin, rules);
  return rules;
}

/**
 * Fingerprint of a body. HTML pages are hashed without scripts, styles and
 * whitespace, so rotating tokens don't look like a new publication.
 */
export function fingerprint(body: Buffer, contentType: string): string {
  if (/html/i.test(contentType)) {
    const text = body
      .toString('utf8')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/>\s+</g, '><')
      .replace(/\s+/g, ' ')
      .trim();
    return createHash('sha256').update(text).digest('hex');
  }
  return createHash('sha256').update(body).digest('hex');
}

export async function fetchWatched(
  raw: string,
  opts: FetchOptions = {},
): Promise<FetchOutcome> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: 'error', note: 'Invalid URL' };
  }
  try {
    const robots = await robotsFor(url, opts);
    if (robots === 'unreachable')
      return {
        kind: 'disallowed',
        note: 'robots.txt could not be read (server error); not fetched',
      };
    if (!robotsAllows(robots, url.pathname + url.search))
      return { kind: 'disallowed', note: 'robots.txt disallows this URL' };

    const headers: Record<string, string> = {};
    if (opts.etag) headers['If-None-Match'] = opts.etag;
    if (opts.lastModified) headers['If-Modified-Since'] = opts.lastModified;
    const res = await get(url, headers, opts.allowLoopback, async (next) => {
      const r = await robotsFor(next, opts);
      if (r === 'unreachable' || !robotsAllows(r, next.pathname + next.search))
        throw new Disallowed();
    });
    if (res.status === 304) return { kind: 'unchanged', status: 304 };
    const contentType = res.headers.get('content-type') ?? '';
    const body = res.body;
    const head = body.subarray(0, 64 * 1024).toString('utf8');
    if (
      [401, 403, 407, 429, 503].includes(res.status) ||
      (/html/i.test(contentType) && BOT_MARKERS.test(head))
    )
      return {
        kind: 'blocked',
        status: res.status,
        note: `Access refused or bot check (HTTP ${res.status}); not worked around`,
      };
    if (!res.ok)
      return { kind: 'error', status: res.status, note: `HTTP ${res.status}` };
    return {
      kind: 'ok',
      status: res.status,
      body,
      contentType,
      etag: res.headers.get('etag') ?? undefined,
      lastModified: res.headers.get('last-modified') ?? undefined,
      sha256: fingerprint(body, contentType),
    };
  } catch (e) {
    if (e instanceof Disallowed)
      return {
        kind: 'disallowed',
        note: 'robots.txt of the redirect target disallows it',
      };
    return { kind: 'error', note: (e as Error).message.slice(0, 300) };
  }
}

class Disallowed extends Error {}
