// Pure aggregation shared by the dashboard endpoints and generated reports.
import { addDays, DAY, isoDay, kigaliDay } from '../common/kigali.js';
import type { CaptureDay, CaseClassification } from '../generated/prisma/client.js';
import { suppress } from './privacy.js';

export const CLASSES = ['SUSPECTED', 'TEST_CONFIRMED', 'UNVERIFIED', 'TESTED_NEGATIVE'] as const;
export type Classes<T> = Record<CaseClassification, T>;

/** Inclusive Kigali dates. */
export interface Range {
  from: Date;
  to: Date;
}
export const rangeDays = (r: Range) => Math.round((r.to.getTime() - r.from.getTime()) / DAY) + 1;
export const before = (r: Range): Range => ({ from: addDays(r.from, -rangeDays(r)), to: addDays(r.from, -1) });
export const yearBefore = (r: Range): Range => ({ from: addDays(r.from, -364), to: addDays(r.to, -364) });
export const rolling = (days: number, now = new Date()): Range => {
  const to = kigaliDay(now);
  return { from: addDays(to, 1 - days), to };
};

/** A calendar week (Monday to Sunday), month or year: the last finished one, or the current one to date. */
export function calendarRange(cadence: 'WEEKLY' | 'MONTHLY' | 'YEARLY', current: boolean, now = new Date()): Range {
  const today = kigaliDay(now);
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  if (cadence === 'WEEKLY') {
    const monday = addDays(today, -((today.getUTCDay() + 6) % 7));
    return current ? { from: monday, to: today } : { from: addDays(monday, -7), to: addDays(monday, -1) };
  }
  const utc = (year: number, month: number) => new Date(Date.UTC(year, month, 1));
  const start = cadence === 'MONTHLY' ? utc(y, m) : utc(y, 0);
  if (current) return { from: start, to: today };
  return { from: cadence === 'MONTHLY' ? utc(y, m - 1) : utc(y - 1, 0), to: addDays(start, -1) };
}

/**
 * Equal-length chart buckets, so no short stub reads as a dip: days up to a month,
 * then the first even split into 20 or fewer, otherwise calendar months.
 */
export function buckets(range: Range): Range[] {
  const n = rangeDays(range);
  const size = n <= 31 ? 1 : [7, 6, 5, 10, 9, 15, 30].find((s) => n % s === 0 && n / s <= 20);
  if (size) return Array.from({ length: n / size }, (_, i) => ({ from: addDays(range.from, i * size), to: addDays(range.from, i * size + size - 1) }));
  const out: Range[] = [];
  for (let from = range.from; from <= range.to; ) {
    const next = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const to = addDays(next, -1) < range.to ? addDays(next, -1) : range.to;
    out.push({ from, to });
    from = next;
  }
  return out;
}

export const rangeOut = (r: Range) => ({ from: isoDay(r.from), to: isoDay(r.to), days: rangeDays(r) });

// ---- Mosquitoes -------------------------------------------------------------

export const captured = (r: Pick<CaptureDay, 'anopheles' | 'culex' | 'aedes' | 'other' | 'unidentified'>) =>
  r.anopheles + r.culex + r.aedes + r.other + r.unidentified;

/**
 * Captures in a range. Today is left out (it is unfinished), days without a report
 * are unknown, and change compares captures per reporting trap-day.
 */
export function mosquitoes(rows: CaptureDay[], range: Range, traps: number, today = kigaliDay()) {
  const list = rows.filter((r) => r.reported && r.date >= range.from && r.date <= range.to && r.date < today);
  const lastFull = range.to < today ? range.to : addDays(today, -1);
  const possible = traps * Math.max(0, rangeDays({ from: range.from, to: lastFull }));
  const sum = (k: 'anopheles' | 'culex' | 'aedes' | 'other' | 'unidentified') => list.reduce((a, r) => a + r[k], 0);
  const total = list.reduce((a, r) => a + captured(r), 0);
  return {
    captures: list.length ? total : null,
    rate: list.length ? total / list.length : null,
    reportedDays: list.length,
    possibleDays: possible,
    coverage: possible ? Math.min(1, list.length / possible) : null,
    species: {
      ANOPHELES: sum('anopheles'),
      CULEX: sum('culex'),
      AEDES: sum('aedes'),
      OTHER: sum('other'),
      UNIDENTIFIED: sum('unidentified'),
    },
  };
}
export const change = (now: number | null, then: number | null) => (now !== null && then ? now / then - 1 : null);

// ---- Health reports ---------------------------------------------------------

export interface CaseRow {
  householdId: string;
  areaId: string;
  diseaseCode: string;
  classification: CaseClassification;
  people: number;
  reportedAt: Date;
}

export const inRange = <T extends { reportedAt: Date }>(rows: T[], r: Range) =>
  rows.filter((row) => {
    const day = kigaliDay(row.reportedAt);
    return day >= r.from && day <= r.to;
  });

export function nationalCounts(rows: CaseRow[]) {
  const cases = Object.fromEntries(
    CLASSES.map((c) => [c, rows.filter((r) => r.classification === c).reduce((a, r) => a + r.people, 0)]),
  ) as Classes<number>;
  // A household that tested negative is not an affected one.
  const affected = rows.filter((r) => r.classification !== 'TESTED_NEGATIVE');
  return { cases, households: new Set(affected.map((r) => r.householdId)).size };
}

export interface AreaCounts {
  suppressed: boolean;
  cases: Classes<number | null>;
  households: number | null;
}

/** Per-area counts with small numbers withheld, column by column. */
export function areaCounts(rows: CaseRow[], areaIds: string[], population: Map<string, number>) {
  const column = (keep: (r: CaseRow) => boolean, measure: 'people' | 'households') =>
    suppress(
      areaIds.map((id) => {
        const list = rows.filter((r) => r.areaId === id && keep(r));
        const households = new Set(list.map((r) => r.householdId)).size;
        return {
          households,
          value: measure === 'households' ? households : list.reduce((a, r) => a + r.people, 0),
          population: population.get(id) ?? 0,
        };
      }),
    );
  const columns = CLASSES.map((c) => column((r) => r.classification === c, 'people'));
  const households = column((r) => r.classification !== 'TESTED_NEGATIVE', 'households');
  return new Map<string, AreaCounts>(
    areaIds.map((id, i) => {
      const cases = Object.fromEntries(CLASSES.map((c, k) => [c, columns[k][i]])) as Classes<number | null>;
      const suppressed = households[i] === null || Object.values(cases).includes(null);
      return [id, { suppressed, cases, households: households[i] }];
    }),
  );
}
