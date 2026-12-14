/**
 * Estimated CO₂ avoided (design/CO2-TRACKING-DESIGN.md): country-specific
 * factors with two-admin verification, country policies, automatic
 * availability, corrections, certificate sale periods, discovery (dataset,
 * watch-only, blocked, robots.txt) against a local fixture server, expiry
 * warnings and the additive energy history block. Factor values are test data.
 */
import { createHash, randomBytes } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { DiscoveryService } from '../src/co2/discovery/discovery.service';
import { localDay, localMidnight } from '../src/solar/read/energy-calendar';
import { startApi, TestApi } from './support/app';
import { adminToken, call, db, provision, signup } from './support/http';

const TZ = 'Europe/Berlin';
const H = 3600_000;
const oid = () => randomBytes(12).toString('hex');

let t: TestApi;
const prisma = db();
let A: string; // seeded admin
let B: string;
let C: string;

// ---- fixture web server -----------------------------------------------------
const files: Record<string, { status?: number; type: string; body: string }> =
  {};
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const f = files[req.url ?? ''];
    if (!f) {
      res.writeHead(404).end('not found');
      return;
    }
    const etag = `"${createHash('sha1').update(f.body).digest('hex')}"`;
    if ((f.status ?? 200) === 200 && req.headers['if-none-match'] === etag) {
      res.writeHead(304).end();
      return;
    }
    res
      .writeHead(f.status ?? 200, { 'content-type': f.type, etag })
      .end(f.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  files['/robots.txt'] = {
    type: 'text/plain',
    body: 'User-agent: *\nDisallow: /private/\n',
  };

  t = await startApi({
    EMISSION_DISCOVERY_ALLOW_LOOPBACK: 'true',
    EMISSION_DISCOVERY_SCHEDULE: 'false',
  });
  A = await adminToken(t.api);
  B = await extraAdmin('co2-b');
  C = await extraAdmin('co2-c');
}, 120_000);

afterAll(async () => {
  await prisma.$disconnect();
  await t.close();
  await new Promise((r) => server.close(r));
});

async function extraAdmin(prefix: string) {
  const u = await signup(t.api, prefix);
  await prisma.user.update({
    where: { id: u.user.id },
    data: { role: 'ADMIN' },
  });
  return u.token;
}

const rawPost = (token: string, path: string, body: unknown = {}) =>
  call(t.api, 'POST', path, { token, body });
/**
 * Like the admin page: a verification, a source review, approval or enable
 * names the revision the admin looked at (the current one, unless given).
 */
const post = async (token: string, path: string, body: unknown = {}) => {
  const m = /^\/admin\/emission-factors\/([a-f0-9]{24})\/verify$/.exec(path);
  const src =
    /^\/admin\/emission-sources\/([a-f0-9]{24})\/(licence-review|approve|enable)$/.exec(
      path,
    );
  const b = body as { revision?: number };
  if (m && b && b.revision === undefined) {
    const f = await prisma.emissionFactor.findUnique({ where: { id: m[1] } });
    return rawPost(token, path, { ...b, revision: f?.revision ?? 1 });
  }
  if (src && b && b.revision === undefined) {
    const s = await prisma.emissionSource.findUnique({ where: { id: src[1] } });
    return rawPost(token, path, { ...b, revision: s?.revision ?? 1 });
  }
  return rawPost(token, path, body);
};
const patch = (token: string, path: string, body: unknown) =>
  call(t.api, 'PATCH', path, { token, body });
const get = (token: string, path: string) =>
  call(t.api, 'GET', path, { token });

/** A site with 6 kWh of PV on one settled-or-not day 10 days ago (Berlin). */
async function site(prefix: string) {
  const owner = await signup(t.api, prefix);
  const p = await provision(t.api, A, owner.user.id);
  await prisma.installation.update({
    where: { id: p.installation.id },
    data: { lastSeenAt: new Date() },
  });
  const day = localDay(new Date(Date.now() - 10 * 86400_000), TZ);
  const start = localMidnight(day, TZ).getTime();
  await prisma.solarSample.createMany({
    data: [10, 11, 12].map((h) => ({
      siteId: p.site.id,
      installationId: p.installation.id,
      ingestId: oid(),
      deviceKind: 'SYSTEM' as const,
      deviceExternalId: 'sys',
      ts: new Date(start + h * H + 15 * 60_000),
      metrics: { pv_power_w: 2000 },
    })),
  });
  const energy = async () => {
    const r = await call(
      t.api,
      'GET',
      `/solar/sites/${p.site.id}/energy?range=30d&tz=site`,
      { token: owner.token },
    );
    expect(r.status).toBe(200);
    const d = r.data.data;
    return {
      co2: d.co2,
      bucket: d.buckets.find((b: { key: string }) => b.key === day),
      data: d,
    };
  };
  return { id: p.site.id, day, energy };
}

const UBA = {
  countryCode: 'DE',
  basis: 'GRID_AVERAGE',
  gas: 'CO2',
  includesUpstream: false,
  denominator: 'CONSUMPTION',
  year: 2025,
  value: 344,
  unit: 'g/kWh',
  dataStatus: 'ESTIMATED',
  origin: 'PUBLISHED',
  publisher: 'Umweltbundesamt',
  publisherKind: 'GOVERNMENT',
  title:
    'Entwicklung der spezifischen Treibhausgas-Emissionen des deutschen Strommix 1990–2025',
  edition: 'Climate Change 16/2026',
  sourceUrl: 'https://www.umweltbundesamt.de/publikationen/example',
  sourceLocator: 'Tabelle 1, p. 11',
  retrievedAt: '2026-12-14T00:00:00Z',
  licence: 'test licence',
  displayPermitted: true,
};

async function verifiedFactor(over: Record<string, unknown> = {}) {
  const r = await post(A, '/admin/emission-factors', { ...UBA, ...over });
  expect(r.status).toBe(201);
  const id = r.data.data.id;
  expect(
    (
      await post(B, `/admin/emission-factors/${id}/verify`, {
        checked: 'value, unit, year at Tabelle 1',
      })
    ).status,
  ).toBe(201);
  const v = await post(C, `/admin/emission-factors/${id}/verify`, {
    checked: 'value, unit, year at Tabelle 1',
  });
  expect(v.data.data.status).toBe('VERIFIED');
  return id as string;
}

async function activePolicy(body: Record<string, unknown>) {
  const r = await post(A, '/admin/emission-policies', body);
  expect(r.status).toBe(201);
  await post(B, `/admin/emission-policies/${r.data.data.id}/approve`);
  const a = await post(C, `/admin/emission-policies/${r.data.data.id}/approve`);
  expect(a.data.data.status).toBe('ACTIVE');
  return r.data.data.id as string;
}

describe('site country (ISO code, picked by an admin)', () => {
  it('validates the code and region and audits the change', async () => {
    const s = await site('co2-loc');
    expect(
      (await patch(A, `/admin/sites/${s.id}`, { countryCode: 'Germany' }))
        .status,
    ).toBe(400);
    expect(
      (await patch(A, `/admin/sites/${s.id}`, { gridRegion: 'DE-X' })).status,
    ).toBe(400); // no country yet
    expect(
      (
        await patch(A, `/admin/sites/${s.id}`, {
          countryCode: 'my',
          gridRegion: 'ID-JAMALI',
        })
      ).status,
    ).toBe(400);
    const ok = await patch(A, `/admin/sites/${s.id}`, {
      countryCode: 'my',
      gridRegion: 'my-sabah',
    });
    expect(ok.data.data).toMatchObject({
      countryCode: 'MY',
      gridRegion: 'MY-SABAH',
    });
    // another country clears the old country's region
    const de = await patch(A, `/admin/sites/${s.id}`, { countryCode: 'DE' });
    expect(de.data.data).toMatchObject({ countryCode: 'DE', gridRegion: null });
    expect(
      (await patch(A, `/admin/sites/${s.id}`, { countryCode: null })).data.data,
    ).toMatchObject({
      countryCode: null,
      gridRegion: null,
    });
    const audit = await prisma.emissionAuditEntry.count({
      where: { entity: 'Site', entityId: s.id },
    });
    expect(audit).toBe(3);
  });
});

describe('two-admin verification, policies and automatic availability', () => {
  it('a German site gets an estimate only after factor and policy are each approved by two admins', async () => {
    const s = await site('co2-de');
    // no country yet
    let e = await s.energy();
    expect(e.co2).toMatchObject({
      estimate: true,
      available: false,
      unavailableReason: 'no-country',
    });
    expect(e.bucket).toMatchObject({
      pvKwh: 6,
      co2AvoidedKg: null,
      co2Unavailable: 'no-country',
    });

    await patch(A, `/admin/sites/${s.id}`, { countryCode: 'DE' });
    expect((await s.energy()).co2.unavailableReason).toBe('no-policy');

    const draft = await post(A, '/admin/emission-factors', UBA);
    const id = draft.data.data.id;
    expect(draft.data.data).toMatchObject({ status: 'DRAFT', gPerKwh: 344 });
    // the creator cannot verify; the same admin cannot count twice
    expect(
      (await post(A, `/admin/emission-factors/${id}/verify`, { checked: 'x' }))
        .status,
    ).toBe(403);
    expect(
      (await post(B, `/admin/emission-factors/${id}/verify`, { checked: 'x' }))
        .data.data.status,
    ).toBe('DRAFT');
    expect(
      (await post(B, `/admin/emission-factors/${id}/verify`, { checked: 'x' }))
        .status,
    ).toBe(409);

    // policy proposed and approved once: still unavailable
    const pol = await post(A, '/admin/emission-policies', {
      countryCode: 'DE',
      basis: 'GRID_AVERAGE',
    });
    // one open proposal per country
    const dup = await post(B, '/admin/emission-policies', {
      countryCode: 'DE',
      basis: 'GRID_AVERAGE',
    });
    expect(dup.status).toBe(409);
    expect(String(dup.data.message)).toMatch(/already open/);
    expect(
      (await post(A, `/admin/emission-policies/${pol.data.data.id}/approve`))
        .status,
    ).toBe(403);
    await post(B, `/admin/emission-policies/${pol.data.data.id}/approve`);
    expect((await s.energy()).co2.unavailableReason).toBe('no-policy');
    expect(
      (await post(C, `/admin/emission-policies/${pol.data.data.id}/approve`))
        .data.data.status,
    ).toBe('ACTIVE');
    // policy active, factor still a draft
    expect((await s.energy()).co2.unavailableReason).toBe('no-verified-factor');

    // second verification: available, with no switch to flip
    expect(
      (await post(C, `/admin/emission-factors/${id}/verify`, { checked: 'x' }))
        .data.data.status,
    ).toBe('VERIFIED');
    e = await s.energy();
    expect(e.co2).toMatchObject({
      available: true,
      unavailableReason: null,
      countryCode: 'DE',
      basis: 'GRID_AVERAGE',
      gas: 'CO2',
    });
    // 6 kWh × 344 g = 2.064 kg; 2025 factor carried forward into 2026
    expect(e.bucket).toMatchObject({
      co2AvoidedKg: 2.1,
      co2FactorIds: [id],
      co2CarriedForward: true,
      co2Unavailable: null,
    });
    expect(e.co2.factors[0]).toMatchObject({
      year: 2025,
      value: 344,
      unit: 'g/kWh',
      publisher: 'Umweltbundesamt',
      edition: 'Climate Change 16/2026',
      sourceLocator: 'Tabelle 1, p. 11',
    });
    // measured values are unchanged by the CO₂ block
    expect(e.bucket.pvKwh).toBe(6);
  });

  it('a Rwandan site never receives the German factor', async () => {
    const s = await site('co2-rw');
    await patch(A, `/admin/sites/${s.id}`, { countryCode: 'RW' });
    let e = await s.energy();
    expect(e.co2.unavailableReason).toBe('no-policy');
    await activePolicy({ countryCode: 'RW', basis: 'MARGIN' });
    e = await s.energy();
    expect(e.co2).toMatchObject({
      available: false,
      unavailableReason: 'no-verified-factor',
      factors: [],
    });
    expect(e.bucket.co2AvoidedKg).toBeNull();
  });

  it('a verified factor without display permission is not used; display can be revoked', async () => {
    const s = await site('co2-mu');
    await patch(A, `/admin/sites/${s.id}`, { countryCode: 'MU' });
    await activePolicy({ countryCode: 'MU', basis: 'GRID_AVERAGE' });
    await verifiedFactor({
      countryCode: 'MU',
      value: 0.7521,
      unit: 't/MWh',
      year: 2026,
      displayPermitted: false,
      publisher: 'CEB',
    });
    expect((await s.energy()).co2.unavailableReason).toBe('no-verified-factor');
    const ok = await verifiedFactor({
      countryCode: 'MU',
      value: 0.75,
      unit: 't/MWh',
      year: 2026,
      publisher: 'CEB (test)',
    });
    expect((await s.energy()).bucket.co2AvoidedKg).toBe(4.5); // 6 kWh × 750 g
    await post(A, `/admin/emission-factors/${ok}/revoke-display`, {
      reason: 'licence withdrawn',
    });
    expect((await s.energy()).co2.unavailableReason).toBe('no-verified-factor');
  });
});

describe('corrections and withdrawals', () => {
  it('the old value stays in use until the correction is verified by two admins', async () => {
    const s = await site('co2-th');
    await patch(A, `/admin/sites/${s.id}`, { countryCode: 'TH' });
    await activePolicy({ countryCode: 'TH', basis: 'GRID_AVERAGE' });
    const old = await verifiedFactor({
      countryCode: 'TH',
      value: 0.4682,
      unit: 't/MWh',
      year: 2026,
      publisher: 'TGO',
    });
    expect((await s.energy()).bucket.co2AvoidedKg).toBe(2.8); // 6 × 468.2 g

    expect(
      (await patch(A, `/admin/emission-factors/${old}`, { value: 0.5 })).status,
    ).toBe(409); // verified: no edits
    const corr = await post(A, `/admin/emission-factors/${old}/correct`, {
      value: 0.5,
    });
    expect(corr.data.data).toMatchObject({ status: 'DRAFT', correctsId: old });
    expect((await s.energy()).bucket.co2AvoidedKg).toBe(2.8);
    await post(B, `/admin/emission-factors/${corr.data.data.id}/verify`, {
      checked: 'x',
    });
    await post(C, `/admin/emission-factors/${corr.data.data.id}/verify`, {
      checked: 'x',
    });
    const e = await s.energy();
    expect(e.bucket).toMatchObject({
      co2AvoidedKg: 3,
      co2FactorIds: [corr.data.data.id],
    });
    const superseded = await prisma.emissionFactor.findUnique({
      where: { id: old },
    });
    expect(superseded).toMatchObject({ supersededById: corr.data.data.id });

    await post(A, `/admin/emission-factors/${corr.data.data.id}/withdraw`, {
      reason: 'wrong table',
    });
    expect((await s.energy()).co2.unavailableReason).toBe('no-verified-factor');
  });

  it('a correction cannot silently hide or re-enable display, nor race another correction', async () => {
    const v = await verifiedFactor({
      countryCode: 'CL',
      publisher: 'CEN',
      year: 2024,
    });
    const verifyAs = (tok: string, id: string) =>
      post(tok, `/admin/emission-factors/${id}/verify`, { checked: 'x' });
    // A correction not marked displayable would remove the estimates.
    const hidden = await post(A, `/admin/emission-factors/${v}/correct`, {
      value: 300,
      displayPermitted: false,
    });
    const r = await verifyAs(B, hidden.data.data.id);
    expect(r.status).toBe(409);
    expect(String(r.data.message)).toMatch(/not marked as displayable/);
    // Revoking display also revokes it on pending corrections (copied permission).
    const pending = await post(A, `/admin/emission-factors/${v}/correct`, {
      value: 310,
    });
    expect(pending.data.data.displayPermitted).toBe(true);
    await verifyAs(B, pending.data.data.id);
    await post(A, `/admin/emission-factors/${v}/revoke-display`, {
      reason: 'licence',
    });
    const after = await prisma.emissionFactor.findUnique({
      where: { id: pending.data.data.id },
    });
    expect(after).toMatchObject({ displayPermitted: false, revision: 2 });
    expect(
      await prisma.emissionFactorVerification.count({
        where: { factorId: pending.data.data.id },
      }),
    ).toBe(0);

    // Two corrections of one factor: only the first verified one replaces it.
    const w = await verifiedFactor({
      countryCode: 'CL',
      publisher: 'CEN',
      year: 2025,
    });
    const c1 = await post(A, `/admin/emission-factors/${w}/correct`, {
      value: 320,
    });
    const c2 = await post(A, `/admin/emission-factors/${w}/correct`, {
      value: 330,
    });
    await verifyAs(B, c1.data.data.id);
    await verifyAs(C, c1.data.data.id);
    const late = await verifyAs(B, c2.data.data.id);
    expect(late.status).toBe(409);
    expect(String(late.data.message)).toMatch(/already replaced/);
  });

  it('editing a draft clears earlier verifications', async () => {
    const d = await post(A, '/admin/emission-factors', {
      ...UBA,
      countryCode: 'AT',
      publisher: 'X',
    });
    await post(B, `/admin/emission-factors/${d.data.data.id}/verify`, {
      checked: 'x',
    });
    await patch(A, `/admin/emission-factors/${d.data.data.id}`, { value: 120 });
    expect(
      await prisma.emissionFactorVerification.count({
        where: { factorId: d.data.data.id },
      }),
    ).toBe(0);
    // A verification of the values seen before an edit is refused.
    const stale = await rawPost(
      C,
      `/admin/emission-factors/${d.data.data.id}/verify`,
      { checked: 'saw the old value', revision: 1 },
    );
    expect(stale.status).toBe(409);
    expect(String(stale.data.message)).toMatch(/edited after you opened it/);
    // Whoever edited the draft counts like its creator.
    await patch(B, `/admin/emission-factors/${d.data.data.id}`, { value: 121 });
    expect(
      (
        await post(B, `/admin/emission-factors/${d.data.data.id}/verify`, {
          checked: 'own edit',
        })
      ).status,
    ).toBe(403);
    await post(C, `/admin/emission-factors/${d.data.data.id}/verify`, {
      checked: 'x',
    });
    // An old-revision row (e.g. a verify racing an edit) never counts.
    await prisma.emissionFactorVerification.create({
      data: {
        factorId: d.data.data.id,
        adminId: 'someone',
        checked: 'old',
        revision: 1,
      },
    });
    expect(
      (
        await prisma.emissionFactor.findUnique({
          where: { id: d.data.data.id },
        })
      )?.status,
    ).toBe('DRAFT');
    expect(
      (await post(A, '/admin/emission-factors', { ...UBA, origin: 'DERIVED' }))
        .status,
    ).toBe(400); // no derivation
  });
});

describe('certificate sale periods (D5)', () => {
  it('hide the estimate only once a second admin verified the evidence', async () => {
    const s = await site('co2-sale');
    await patch(A, `/admin/sites/${s.id}`, { countryCode: 'BR' });
    await activePolicy({ countryCode: 'BR', basis: 'GRID_AVERAGE' });
    await verifiedFactor({
      countryCode: 'BR',
      value: 0.0461,
      unit: 't/MWh',
      year: 2026,
      publisher: 'MCTI',
    });
    expect((await s.energy()).bucket.co2AvoidedKg).toBe(0.3); // 6 × 46.1 g = 0.2766 kg
    const sale = await post(A, `/admin/sites/${s.id}/certificate-sales`, {
      periodFrom: s.day,
      periodTo: s.day,
      registry: 'I-REC via Redex',
      deviceRef: 'DEV-1',
      evidenceRef: 'REDEMPTION-123',
    });
    expect(sale.status).toBe(201);
    let e = await s.energy();
    expect(e.bucket.co2AvoidedKg).toBe(0.3); // not verified yet
    expect(e.co2.certificateNote).toBe(false); // unverified periods have no effect (6a)
    expect(
      (
        await post(
          A,
          `/admin/sites/${s.id}/certificate-sales/${sale.data.data.id}/verify`,
        )
      ).status,
    ).toBe(403);
    await post(
      B,
      `/admin/sites/${s.id}/certificate-sales/${sale.data.data.id}/verify`,
    );
    e = await s.energy();
    expect(e.bucket).toMatchObject({
      co2AvoidedKg: null,
      co2Unavailable: 'certificates-sold',
      co2UnavailableDays: 1,
    });
    expect(e.co2.available).toBe(true); // the site can have estimates; this day can't
    expect(e.co2.certificateNote).toBe(true); // verified: certificates exist here

    // Withdrawing a verified sale needs two admins: the first only requests.
    const wd = `/admin/sites/${s.id}/certificate-sales/${sale.data.data.id}/withdraw`;
    const req = await post(C, wd, { reason: 'entered for the wrong site' });
    expect(req.data.data).toMatchObject({
      withdrawnAt: null,
      withdrawRequestedBy: expect.any(String),
    });
    expect((await s.energy()).bucket.co2AvoidedKg).toBeNull(); // still hidden
    expect((await post(C, wd, { reason: 'again' })).status).toBe(403);
    await post(A, wd, { reason: 'confirmed: wrong site' });
    expect((await s.energy()).bucket.co2AvoidedKg).toBe(0.3);
    expect(
      await prisma.adminNotification.count({
        where: { dedupeKey: `sale-withdrawn:${sale.data.data.id}` },
      }),
    ).toBe(1);
    expect(
      (
        await post(A, `/admin/sites/${s.id}/certificate-sales`, {
          periodFrom: '2026-02-30',
          periodTo: '2026-03-01',
          registry: 'r',
          deviceRef: 'd',
          evidenceRef: 'e',
        })
      ).status,
    ).toBe(400);
  });
});

describe('discovery (design 7a)', () => {
  const discovery = () => t.app.get(DiscoveryService);

  async function approvedSource(body: Record<string, unknown>) {
    const r = await post(A, '/admin/emission-sources', body);
    expect(r.status).toBe(201);
    const id = r.data.data.id;
    expect(r.data.data.enabled).toBe(false);
    expect((await post(A, `/admin/emission-sources/${id}/enable`)).status).toBe(
      409,
    ); // no review
    expect(
      (await post(A, `/admin/emission-sources/${id}/check-now`)).data.data
        .outcome,
    ).toBe('not-enabled');
    expect(
      (await post(A, `/admin/emission-sources/${id}/approve`)).status,
    ).toBe(409); // review first
    await post(A, `/admin/emission-sources/${id}/licence-review`, {
      note: 'test fixture: display and automated access allowed',
    });
    expect(
      (await post(A, `/admin/emission-sources/${id}/approve`)).status,
    ).toBe(403); // creator
    await post(B, `/admin/emission-sources/${id}/approve`);
    expect((await post(B, `/admin/emission-sources/${id}/enable`)).status).toBe(
      409,
    ); // one approval
    await post(C, `/admin/emission-sources/${id}/approve`);
    expect(
      (await post(B, `/admin/emission-sources/${id}/enable`)).data.data.enabled,
    ).toBe(true);
    return id as string;
  }

  const csv = (fr: number, de = 380) =>
    [
      'Area,ISO 3 code,Year,Variable,Unit,Value',
      `France,FRA,2026,CO2 intensity,gCO2e/kWh,${fr}`,
      `Germany,DEU,2026,CO2 intensity,gCO2e/kWh,${de}`,
      'Japan,JPN,2026,CO2 intensity,gCO2e/kWh,450',
    ].join('\n');

  it('retries a failed import, also after the mapping is fixed for an unchanged file', async () => {
    files['/data/retry.csv'] = {
      type: 'text/csv',
      body: 'iso2,year,gco2\nPE,2026,250\n',
    };
    const mapping = (value: string) => ({
      columns: { country: 'iso2', year: 'year', value },
      countryFormat: 'alpha2',
      unit: 'g/kWh',
      factor: {
        basis: 'GRID_AVERAGE',
        gas: 'CO2',
        includesUpstream: false,
        denominator: 'CONSUMPTION',
        dataStatus: 'FINAL',
        title: 'Retry fixture',
      },
    });
    const id = await approvedSource({
      name: 'Retry fixture',
      publisher: 'Fixture ministry',
      publisherKind: 'GOVERNMENT',
      access: 'DATASET',
      format: 'csv',
      watchUrls: [`${base}/data/retry.csv`],
      countries: ['PE'],
      mapping: mapping('wrong column'),
      licence: 'fixture licence',
    });
    const check = async () =>
      (await post(A, `/admin/emission-sources/${id}/check-now`)).data.data;
    expect((await check()).outcome).toBe('error');
    expect((await check()).outcome).toBe('error'); // retried, not "unchanged"
    // Fixing the mapping disables the source; after review and approvals the
    // unchanged file is imported with the new mapping.
    await patch(A, `/admin/emission-sources/${id}`, {
      mapping: mapping('gco2'),
    });
    await post(A, `/admin/emission-sources/${id}/licence-review`, {
      note: 'fixture',
    });
    await post(B, `/admin/emission-sources/${id}/approve`);
    await post(C, `/admin/emission-sources/${id}/approve`);
    await post(B, `/admin/emission-sources/${id}/enable`);
    expect((await check()).outcome).toBe('drafts-created');
    expect(
      await prisma.emissionFactor.count({
        where: { importedFromSourceId: id, countryCode: 'PE', value: 250 },
      }),
    ).toBe(1);
  });

  it('reviews, approvals and enabling apply only to the settings the admin saw', async () => {
    const r = await post(A, '/admin/emission-sources', {
      name: 'Race fixture',
      publisher: 'Fixture ministry',
      publisherKind: 'GOVERNMENT',
      access: 'WATCH_ONLY',
      watchUrls: [`${base}/race/a`],
      licence: 'fixture licence',
    });
    const id = r.data.data.id as string;
    expect(r.data.data.revision).toBe(1);
    const src = `/admin/emission-sources/${id}`;
    await post(A, `${src}/licence-review`, { note: 'checked a' });
    await post(B, `${src}/approve`);
    await post(C, `${src}/approve`);
    // A material change lands between the approvals and the enable click.
    const upd = await patch(A, src, { watchUrls: [`${base}/race/b`] });
    expect(upd.data.data).toMatchObject({ revision: 2, approvedBy: [] });
    const stale = await rawPost(B, `${src}/enable`, { revision: 1 });
    expect(stale.status).toBe(409);
    expect(String(stale.data.message)).toMatch(/changed after you opened/);
    // Review and approvals of the old settings are refused too.
    expect(
      (await rawPost(A, `${src}/licence-review`, { note: 'a', revision: 1 }))
        .status,
    ).toBe(409);
    expect((await rawPost(B, `${src}/approve`, { revision: 1 })).status).toBe(
      409,
    );
    // Without a revision the request is invalid.
    expect((await rawPost(B, `${src}/approve`, {})).status).toBe(400);
    // An edit based on an old revision is refused; a cosmetic one keeps it.
    expect((await patch(A, src, { licence: 'x', revision: 1 })).status).toBe(
      409,
    );
    expect(
      (await patch(A, src, { name: 'Race fixture 2', revision: 2 })).data.data
        .revision,
    ).toBe(2);
    const now = await prisma.emissionSource.findUnique({ where: { id } });
    expect(now).toMatchObject({
      enabled: false,
      approvedBy: [],
      licenceReviewedAt: null,
    });
    // The current revision goes through the normal two-admin steps.
    await post(A, `${src}/licence-review`, { note: 'checked b' });
    await post(B, `${src}/approve`);
    await post(C, `${src}/approve`);
    expect((await post(B, `${src}/enable`)).data.data.enabled).toBe(true);
  });

  it('rejects unsafe URLs and invalid mappings', async () => {
    const bad = await post(A, '/admin/emission-sources', {
      name: 'x',
      publisher: 'x',
      publisherKind: 'GOVERNMENT',
      access: 'WATCH_ONLY',
      watchUrls: ['https://10.0.0.1/a'],
      licence: 'x',
    });
    expect(bad.status).toBe(400);
    const badMap = await post(A, '/admin/emission-sources', {
      name: 'x',
      publisher: 'x',
      publisherKind: 'GOVERNMENT',
      access: 'DATASET',
      watchUrls: [`${base}/a.csv`],
      format: 'csv',
      mapping: { columns: {} },
      licence: 'x',
    });
    expect(badMap.status).toBe(400);
  });

  it('imports DRAFTs only, proposes policies, makes a country available after two-admin steps, then drafts corrections', async () => {
    files['/data/fr.csv'] = { type: 'text/csv', body: csv(56) };
    const fr = await site('co2-fr');
    await patch(A, `/admin/sites/${fr.id}`, { countryCode: 'FR' });
    const id = await approvedSource({
      name: 'Fixture dataset',
      publisher: 'Fixture Statistics Office',
      publisherKind: 'GOVERNMENT',
      access: 'DATASET',
      watchUrls: [`${base}/data/fr.csv`],
      format: 'csv',
      mapping: {
        columns: {
          country: 'ISO 3 code',
          year: 'Year',
          value: 'Value',
          unit: 'Unit',
        },
        countryFormat: 'alpha3',
        filters: { Variable: 'CO2 intensity' },
        unitMap: { 'gCO2e/kWh': 'g/kWh' },
        factor: {
          basis: 'GRID_AVERAGE',
          gas: 'CO2E',
          includesUpstream: false,
          denominator: 'GENERATION',
          dataStatus: 'FINAL',
          title: 'Fixture grid factors',
        },
      },
      licence: 'fixture licence',
    });

    const run = await post(A, `/admin/emission-sources/${id}/check-now`);
    expect(run.data.data.outcome).toBe('drafts-created');
    const drafts = await prisma.emissionFactor.findMany({
      where: { importedFromSourceId: id },
    });
    // FR and DE have sites; JP has none and is out of scope
    expect(drafts.map((d) => d.countryCode).sort()).toEqual(['DE', 'FR']);
    for (const d of drafts)
      expect(d).toMatchObject({
        status: 'DRAFT',
        displayPermitted: false,
        createdBy: 'discovery',
        importLocator: expect.stringMatching(/^row \d+$/),
      });
    // FR had no policy: a DRAFT proposal; DE already has an active policy: none
    const proposals = await prisma.emissionCountryPolicy.findMany({
      where: {
        proposedBy: 'discovery',
        countryCode: { in: ['FR', 'DE', 'JP'] },
      },
    });
    expect(proposals.map((p) => [p.countryCode, p.status])).toEqual([
      ['FR', 'DRAFT'],
    ]);
    expect(
      await prisma.adminNotification.count({
        where: { kind: 'drafts-created' },
      }),
    ).toBeGreaterThan(0);
    expect((await fr.energy()).co2.unavailableReason).toBe('no-policy');

    // unchanged file: nothing new (conditional request → 304)
    expect(
      (await post(A, `/admin/emission-sources/${id}/check-now`)).data.data
        .outcome,
    ).toBe('unchanged');

    // the source changes before anyone verified: the outdated draft is replaced
    files['/data/fr.csv'] = { type: 'text/csv', body: csv(55) };
    await post(A, `/admin/emission-sources/${id}/check-now`);
    const frDrafts = await prisma.emissionFactor.findMany({
      where: { importedFromSourceId: id, countryCode: 'FR' },
      orderBy: { createdAt: 'asc' },
    });
    expect(frDrafts.map((d) => [d.value, d.status])).toEqual([
      [56, 'REJECTED'],
      [55, 'DRAFT'],
    ]);

    // admins: confirm the licence on the draft, verify twice, approve the proposal twice → available
    const frDraft = frDrafts[1].id;
    expect(
      (
        await patch(A, `/admin/emission-factors/${frDraft}`, {
          displayPermitted: true,
        })
      ).status,
    ).toBe(200);
    // A edited the draft (display permission): A may no longer verify it.
    expect(
      (
        await post(A, `/admin/emission-factors/${frDraft}/verify`, {
          checked: 'row 2 against the file',
        })
      ).status,
    ).toBe(403);
    await post(C, `/admin/emission-factors/${frDraft}/verify`, {
      checked: 'row 2 against the file',
    }); // creator is "discovery"
    expect((await fr.energy()).co2.unavailableReason).toBe('no-policy');
    await post(B, `/admin/emission-factors/${frDraft}/verify`, {
      checked: 'row 2 against the file',
    });
    expect((await fr.energy()).co2.unavailableReason).toBe('no-policy');
    await post(B, `/admin/emission-policies/${proposals[0].id}/approve`);
    await post(C, `/admin/emission-policies/${proposals[0].id}/approve`);
    let e = await fr.energy();
    expect(e.co2).toMatchObject({ available: true, gas: 'CO2E' });
    expect(e.bucket.co2AvoidedKg).toBe(0.3); // 6 × 55 g = 0.33 kg

    // a revision of a verified value: a DRAFT correction, the verified one stays in use
    files['/data/fr.csv'] = { type: 'text/csv', body: csv(60) };
    expect(
      (await post(A, `/admin/emission-sources/${id}/check-now`)).data.data
        .correctionsCreated,
    ).toBe(1);
    const corr = await prisma.emissionFactor.findFirst({
      where: { correctsId: frDraft },
    });
    expect(corr).toMatchObject({
      status: 'DRAFT',
      value: 60,
      displayPermitted: false,
    });
    e = await fr.energy();
    expect(e.bucket.co2FactorIds).toEqual([frDraft]);

    // changing what is fetched disables the source and clears approvals
    const upd = await patch(A, `/admin/emission-sources/${id}`, {
      watchUrls: [`${base}/data/other.csv`],
    });
    expect(upd.data.data).toMatchObject({
      enabled: false,
      approvedBy: [],
      licenceReviewedAt: null,
    });
  });

  it('watch-only sources raise tasks; bot checks and robots.txt are respected, never worked around', async () => {
    files['/uba/page'] = {
      type: 'text/html',
      body: '<h1>Strommix</h1><p>2025: 344 g</p><script>x=1</script>',
    };
    const watch = await approvedSource({
      name: 'Fixture publication page',
      publisher: 'Fixture Agency',
      publisherKind: 'GOVERNMENT',
      access: 'WATCH_ONLY',
      watchUrls: [`${base}/uba/page`],
      licence: 'fixture',
    });
    expect(
      (await post(A, `/admin/emission-sources/${watch}/check-now`)).data.data,
    ).toMatchObject({ outcome: 'task-created', draftsCreated: 0 });
    files['/uba/page'] = {
      type: 'text/html',
      body: '<h1>Strommix</h1>\n<p>2025:   344 g</p><script>x=2</script>',
    };
    expect(
      (await post(A, `/admin/emission-sources/${watch}/check-now`)).data.data
        .outcome,
    ).toBe('unchanged');
    files['/uba/page'] = {
      type: 'text/html',
      body: '<h1>Strommix</h1><p>2025: 344 g</p><p>2026: 330 g</p>',
    };
    expect(
      (await post(A, `/admin/emission-sources/${watch}/check-now`)).data.data
        .outcome,
    ).toBe('task-created');
    const tasks = await get(A, '/admin/emission-tasks');
    expect(
      tasks.data.data.filter((x: { sourceId: string }) => x.sourceId === watch),
    ).toHaveLength(2);
    expect(
      await prisma.emissionFactor.count({
        where: { importedFromSourceId: watch },
      }),
    ).toBe(0);

    files['/blocked'] = {
      status: 403,
      type: 'text/html',
      body: '<html>Request unsuccessful. Incapsula incident ID: 1</html>',
    };
    const blocked = await approvedSource({
      name: 'Fixture blocked',
      publisher: 'Fixture UN',
      publisherKind: 'INTERGOVERNMENTAL',
      access: 'WATCH_ONLY',
      watchUrls: [`${base}/blocked`],
      licence: 'fixture',
    });
    expect(
      (await post(A, `/admin/emission-sources/${blocked}/check-now`)).data.data
        .outcome,
    ).toBe('blocked');
    expect(
      await prisma.emissionTask.count({
        where: { sourceId: blocked, kind: 'source-blocked' },
      }),
    ).toBe(1);
    expect(
      await prisma.adminNotification.count({
        where: { kind: 'source-blocked' },
      }),
    ).toBe(1);

    files['/private/x'] = { type: 'text/html', body: 'secret' };
    const robots = await approvedSource({
      name: 'Fixture robots',
      publisher: 'Fixture R',
      publisherKind: 'GOVERNMENT',
      access: 'WATCH_ONLY',
      watchUrls: [`${base}/private/x`],
      licence: 'fixture',
    });
    expect(
      (await post(A, `/admin/emission-sources/${robots}/check-now`)).data.data
        .outcome,
    ).toBe('disallowed');

    // closing a task
    const one = tasks.data.data[0];
    expect(
      (
        await post(A, `/admin/emission-tasks/${one.id}/close`, {
          status: 'DONE',
          note: 'entered as draft',
        })
      ).status,
    ).toBe(201);
  });

  it('the daily run checks only due, enabled sources and takes a lock', async () => {
    const first = await discovery().runDue(
      new Date(Date.now() + 2 * 86400_000),
    );
    expect(first).not.toBeNull();
    expect((first ?? []).every((r) => r.outcome !== 'not-enabled')).toBe(true);
    // immediately again: nothing is due
    expect(await discovery().runDue()).toEqual([]);
  });

  it('warns before a country’s newest factor ages out', async () => {
    // TH: verified 2026 factor withdrawn above; add 2024 so coverage ends 2026-12-31 (2 years carry-forward)
    await verifiedFactor({
      countryCode: 'TH',
      value: 0.47,
      unit: 't/MWh',
      year: 2024,
      publisher: 'TGO 2024',
    });
    const n = await discovery().checkExpiry(new Date('2026-12-14T12:00:00Z'));
    expect(n).toBeGreaterThan(0);
    const warn = await prisma.adminNotification.findFirst({
      where: {
        kind: 'factor-expiring',
        dedupeKey: { startsWith: 'expiry:TH' },
      },
    });
    expect(warn?.title).toMatch(/until 2026-12-31/);
    // once per key
    await discovery().checkExpiry(new Date('2026-12-14T12:00:00Z'));
    expect(
      await prisma.adminNotification.count({
        where: { dedupeKey: { startsWith: 'expiry:TH' } },
      }),
    ).toBe(1);
  });
});

describe('admin views', () => {
  it('coverage lists countries in use with today’s availability and reasons', async () => {
    const r = await get(A, '/admin/emission-coverage');
    expect(r.status).toBe(200);
    const rw = r.data.data.countries.find(
      (c: { countryCode: string }) => c.countryCode === 'RW',
    );
    expect(rw).toMatchObject({
      name: 'Rwanda',
      policy: { basis: 'MARGIN' },
      verifiedFactors: 0,
    });
    expect(rw.sites[0]).toMatchObject({
      availableToday: false,
      reason: 'no-verified-factor',
    });
    const de = r.data.data.countries.find(
      (c: { countryCode: string }) => c.countryCode === 'DE',
    );
    expect(
      de.sites.some((s: { availableToday: boolean }) => s.availableToday),
    ).toBe(true);
  });

  it('notifications are listed per admin and can be marked read; users cannot reach admin routes', async () => {
    const list = await get(B, '/admin/notifications?unread=true');
    expect(list.data.data.length).toBeGreaterThan(0);
    const id = list.data.data[0].id;
    await post(B, `/admin/notifications/${id}/read`);
    const again = await get(B, '/admin/notifications?unread=true');
    expect(again.data.data.some((n: { id: string }) => n.id === id)).toBe(
      false,
    );
    expect(
      (await get(A, '/admin/notifications?unread=true')).data.data.some(
        (n: { id: string }) => n.id === id,
      ),
    ).toBe(true);
    const user = await signup(t.api, 'co2-user');
    expect((await get(user.token, '/admin/emission-factors')).status).toBe(403);
    expect(
      (await get(user.token, '/co2/reference')).data.data.countries,
    ).toHaveLength(249);
  });
});
