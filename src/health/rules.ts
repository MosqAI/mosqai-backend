import { addDays, kigaliDay } from '../common/kigali.js';
import type { CaseClassification, CaseProgress, ReportBasis, TestStatus } from '../generated/prisma/client.js';

export interface CaseFacts {
  basis: ReportBasis;
  testStatus: TestStatus;
  testType?: string | null;
  testDate?: Date | null;
}

/**
 * The only place a report gets its classification. "Test-confirmed" still means
 * the household reported it: it needs a positive result, a test this disease
 * recognises and the date of that test. Anything less is kept apart as unverified.
 */
export function classify(facts: CaseFacts, knownTests: string[]): CaseClassification {
  if (facts.testStatus === 'NEGATIVE') return 'TESTED_NEGATIVE';
  if (facts.testStatus === 'POSITIVE') {
    const documented = facts.testDate && facts.testType && knownTests.includes(facts.testType);
    return documented ? 'TEST_CONFIRMED' : 'UNVERIFIED';
  }
  // Told of a diagnosis, or says "tested", with no result to show for it.
  if (facts.basis === 'PROVIDER') return 'UNVERIFIED';
  if (facts.basis === 'TEST' && facts.testStatus !== 'AWAITING') return 'UNVERIFIED';
  return 'SUSPECTED';
}

export const isFinished = (progress: CaseProgress) => progress === 'RECOVERED' || progress === 'CLOSED';

/** Next follow-up from the disease's configured days; after the last one, weekly until finished. */
export function nextFollowUp(
  reportedAt: Date,
  days: number[],
  progress: CaseProgress,
  now = new Date(),
): Date | null {
  if (isFinished(progress) || !days.length) return null;
  const next = [...days]
    .sort((a, b) => a - b)
    .map((n) => addDays(reportedAt, n))
    .find((d) => d > now);
  return next ?? addDays(now, 7);
}

/** A date the household typed: real, not in the future and within the last year. */
export function plausibleDate(iso: string, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return false;
  const today = kigaliDay(now);
  return d <= today && d >= addDays(today, -366);
}
