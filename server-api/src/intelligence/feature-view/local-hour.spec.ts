import {
  hourSlots,
  localHourKey,
  localHourParts,
  localHourStart,
} from './local-hour';

const at = (iso: string) => new Date(iso);

describe('localHourKey (same format as MongoDB %Y-%m-%dT%H%z)', () => {
  it.each([
    ['2026-01-15T10:20:00Z', 'Europe/Berlin', '2026-01-15T11+0100'],
    ['2026-07-15T10:20:00Z', 'Europe/Berlin', '2026-07-15T12+0200'],
    ['2026-07-15T10:20:00Z', 'UTC', '2026-07-15T10+0000'],
    ['2026-07-15T10:20:00Z', 'Asia/Kolkata', '2026-07-15T15+0530'],
    ['2026-07-15T10:20:00Z', 'Asia/Kathmandu', '2026-07-15T16+0545'],
    ['2026-07-15T02:20:00Z', 'America/New_York', '2026-07-14T22-0400'],
    ['2026-07-15T23:59:59Z', 'Africa/Kigali', '2026-07-16T01+0200'],
  ])('%s in %s → %s', (iso, tz, key) => {
    expect(localHourKey(at(iso), tz)).toBe(key);
  });

  it('round-trips to the UTC start of the hour', () => {
    expect(localHourStart('2026-07-15T15+0530')?.toISOString()).toBe(
      '2026-07-15T09:30:00.000Z',
    );
    expect(localHourStart('2026-07-14T22-0400')?.toISOString()).toBe(
      '2026-07-15T02:00:00.000Z',
    );
    expect(localHourStart('nonsense')).toBeNull();
  });

  it('gives local date, hour and ISO weekday', () => {
    // 2026-12-14 is a Monday, 2026-12-20 a Sunday.
    expect(localHourParts('2026-12-14T07+0100')).toEqual({
      date: '2026-12-14',
      hour: 7,
      weekday: 1,
    });
    expect(localHourParts('2026-12-20T23+0100').weekday).toBe(7);
  });
});

describe('hourSlots', () => {
  const late = at('2030-01-01T00:00:00Z');

  it('has 24 hours on a normal day, starting at local midnight', () => {
    const s = hourSlots('2026-06-10', '2026-06-10', 'Europe/Berlin', late);
    expect(s).toHaveLength(24);
    expect(s[0]).toEqual({
      key: '2026-06-10T00+0200',
      start: at('2026-06-09T22:00:00Z'),
    });
    expect(s[23].key).toBe('2026-06-10T23+0200');
  });

  it('has 23 hours when clocks go forward and 25 when they go back', () => {
    const spring = hourSlots('2026-03-29', '2026-03-29', 'Europe/Berlin', late);
    expect(spring).toHaveLength(23);
    expect(spring.map((h) => h.key)).not.toContain('2026-03-29T02+0100');
    const autumn = hourSlots('2026-10-25', '2026-10-25', 'Europe/Berlin', late);
    expect(autumn).toHaveLength(25);
    expect(autumn.map((h) => h.key)).toEqual(
      expect.arrayContaining(['2026-10-25T02+0200', '2026-10-25T02+0100']),
    );
  });

  it('starts half-hour zones on the half hour', () => {
    const s = hourSlots('2026-06-10', '2026-06-10', 'Asia/Kolkata', late);
    expect(s).toHaveLength(24);
    expect(s[0].start.toISOString()).toBe('2026-06-09T18:30:00.000Z');
    expect(s.every((h) => h.key.endsWith('+0530'))).toBe(true);
  });

  it('leaves out the running hour and the future', () => {
    const now = at('2026-06-10T09:40:00Z'); // 11:40 in Berlin
    const s = hourSlots('2026-06-10', '2026-06-11', 'Europe/Berlin', now);
    expect(s).toHaveLength(11); // 00:00 … 10:00 local, complete
    expect(s[s.length - 1].key).toBe('2026-06-10T10+0200');
  });

  it('covers several days in order', () => {
    const s = hourSlots('2026-06-10', '2026-06-12', 'UTC', late);
    expect(s).toHaveLength(72);
    for (let i = 1; i < s.length; i++)
      expect(s[i].start.getTime() - s[i - 1].start.getTime()).toBe(3600_000);
  });
});
