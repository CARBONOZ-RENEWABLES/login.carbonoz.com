/**
 * Local hours of a site, keyed exactly like MongoDB's
 * `$dateToString: { format: '%Y-%m-%dT%H%z', timezone }`
 * ("2026-10-25T02+0100"). The offset is part of the key, so the repeated
 * hour of a DST fall-back stays two hours, and +05:30 / +05:45 zones work.
 * Pure functions, no I/O.
 */
import { addDays, localMidnight } from 'src/solar/read/energy-calendar';

export const HOUR_MS = 3600_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** "GMT+05:30" → "+0530"; "GMT" → "+0000". */
function offsetOf(name: string): string {
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  return m ? `${m[1]}${m[2]}${m[3] ?? '00'}` : '+0000';
}

/** Key of the local hour containing `date` in `tz`. */
export function localHourKey(date: Date, tz: string): string {
  const p: Record<string, string> = {};
  for (const part of formatter(tz).formatToParts(date))
    p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}${offsetOf(p.timeZoneName)}`;
}

const KEY = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})([+-])(\d{2})(\d{2})$/;

/** UTC instant at which a local hour key starts; null for a malformed key. */
export function localHourStart(key: string): Date | null {
  const m = KEY.exec(key);
  if (!m) return null;
  const [, y, mo, d, h, sign, oh, om] = m;
  const offsetMin = (sign === '-' ? -1 : 1) * (+oh * 60 + +om);
  return new Date(Date.UTC(+y, +mo - 1, +d, +h) - offsetMin * 60_000);
}

/** Local calendar fields of a key: date, hour 0–23, ISO weekday 1 (Mon)–7 (Sun). */
export function localHourParts(key: string) {
  const date = key.slice(0, 10);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return {
    date,
    hour: +key.slice(11, 13),
    weekday: weekday === 0 ? 7 : weekday,
  };
}

export interface HourSlot {
  key: string;
  start: Date;
}

/**
 * Every complete local hour of the local days [fromDay, toDay] in `tz` that
 * has ended by `now`. A local day has 23, 24 or 25 hours. Hours still running
 * are left out: a partial hour is not a smaller hour.
 */
export function hourSlots(
  fromDay: string,
  toDay: string,
  tz: string,
  now: Date,
): HourSlot[] {
  const start = localMidnight(fromDay, tz).getTime();
  const end = Math.min(
    localMidnight(addDays(toDay, 1), tz).getTime(),
    now.getTime(),
  );
  const out: HourSlot[] = [];
  for (let t = start; t + HOUR_MS <= end; t += HOUR_MS) {
    const at = new Date(t);
    out.push({ key: localHourKey(at, tz), start: at });
  }
  return out;
}
