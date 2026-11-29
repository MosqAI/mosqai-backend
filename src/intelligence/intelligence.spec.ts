import type { CaptureDay } from '../generated/prisma/client.js';
import { areaCounts, buckets, calendarRange, mosquitoes, nationalCounts, type CaseRow } from './aggregate.js';
import { suppress } from './privacy.js';
import { csvCell } from './reports.service.js';

const cell = (value: number, households = value, population = 30) => ({ value, households, population });

describe('suppress', () => {
  it('shows zero and large cells', () => expect(suppress([cell(0), cell(9)])).toEqual([0, 9]));
  it('masks by households, not people', () => expect(suppress([cell(20, 1)])).toEqual([null]));
  it('hides areas with too few sharing households', () => expect(suppress([cell(0, 0, 4)])).toEqual([null]));
  it('hides a second cell so the first cannot be found by subtraction', () =>
    expect(suppress([cell(2), cell(9), cell(6), cell(0)])).toEqual([null, 9, null, 0]));
  it('needs no second cell when two are already hidden', () =>
    expect(suppress([cell(2), cell(3), cell(6)])).toEqual([null, null, 6]));
  it('still protects the only small cell next to an empty suppressed area', () =>
    expect(suppress([cell(0, 0, 2), cell(2), cell(8)])).toEqual([null, null, null]));
});

describe('aggregation', () => {
  const row = (householdId: string, classification: CaseRow['classification'], areaId = 'a'): CaseRow => ({
    householdId, areaId, classification, people: 2, diseaseCode: 'malaria', reportedAt: new Date(),
  });
  it('keeps classifications apart and leaves negatives out of affected households', () => {
    const out = nationalCounts([row('1', 'SUSPECTED'), row('2', 'TEST_CONFIRMED'), row('3', 'UNVERIFIED'), row('4', 'TESTED_NEGATIVE')]);
    expect(out.cases).toEqual({ SUSPECTED: 2, TEST_CONFIRMED: 2, UNVERIFIED: 2, TESTED_NEGATIVE: 2 });
    expect(out.households).toBe(3);
  });
  it('never returns a small area count', () => {
    const out = areaCounts([row('1', 'TEST_CONFIRMED')], ['a'], new Map([['a', 20]])).get('a')!;
    expect(out.cases.TEST_CONFIRMED).toBeNull();
    expect(out.suppressed).toBe(true);
  });
  it('treats unreported days as unknown and leaves today out', () => {
    const today = new Date('2026-11-22');
    const day = (d: string, culex: number, reported = true) =>
      ({ date: new Date(d), reported, culex, anopheles: 0, aedes: 0, other: 0, unidentified: 3 }) as CaptureDay;
    const range = { from: new Date('2026-11-19'), to: today };
    const m = mosquitoes([day('2026-11-19', 5), day('2026-11-20', 99, false), day('2026-11-22', 50)], range, 1, today);
    expect(m).toMatchObject({ captures: 8, rate: 8, reportedDays: 1, possibleDays: 3 });
    expect(mosquitoes([], range, 1, today).captures).toBeNull();
  });
});

describe('calendarRange', () => {
  const now = new Date('2026-11-22T10:00:00Z'); // a Sunday
  const iso = (r: { from: Date; to: Date }) => [r.from, r.to].map((d) => d.toISOString().slice(0, 10));
  it('week', () => expect(iso(calendarRange('WEEKLY', false, now))).toEqual(['2026-11-09', '2026-11-15']));
  it('week to date', () => expect(iso(calendarRange('WEEKLY', true, now))).toEqual(['2026-11-16', '2026-11-22']));
  it('month', () => expect(iso(calendarRange('MONTHLY', false, now))).toEqual(['2026-10-01', '2026-10-31']));
  it('month across a year', () =>
    expect(iso(calendarRange('MONTHLY', false, new Date('2027-01-05T10:00:00Z')))).toEqual(['2026-12-01', '2026-12-31']));
  it('year', () => expect(iso(calendarRange('YEARLY', false, now))).toEqual(['2025-01-01', '2025-12-31']));
});

describe('buckets', () => {
  const r = (from: string, to: string) => ({ from: new Date(from), to: new Date(to) });
  const sizes = (from: string, to: string) =>
    buckets(r(from, to)).map((b) => Math.round((b.to.getTime() - b.from.getTime()) / 86_400_000) + 1);
  it('days for a month', () => expect(sizes('2026-10-25', '2026-11-23')).toEqual(Array(30).fill(1)));
  it('equal weeks-ish for 90 days', () => expect(sizes('2026-08-26', '2026-11-23')).toEqual(Array(15).fill(6)));
  it('calendar months for a year', () => {
    const b = buckets(r('2025-11-24', '2026-11-23'));
    expect(b).toHaveLength(13);
    expect(b[1].from.toISOString().slice(0, 10)).toBe('2025-12-01');
    expect(b.at(-1)!.to.toISOString().slice(0, 10)).toBe('2026-11-23');
  });
});

describe('csvCell', () => {
  it('neutralises formulas', () => expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"'));
  it('keeps negative numbers', () => expect(csvCell(-3)).toBe('"-3"'));
});
