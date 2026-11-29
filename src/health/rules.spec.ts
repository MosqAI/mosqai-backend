import { classify, nextFollowUp, plausibleDate } from './rules.js';

const RDT = 'Rapid diagnostic test (RDT)';
const testDate = new Date('2026-11-20');

describe('classify', () => {
  it.each([
    ['symptoms only', { basis: 'SYMPTOMS', testStatus: 'NOT_TESTED' }, 'SUSPECTED'],
    ['waiting for a result', { basis: 'TEST', testStatus: 'AWAITING' }, 'SUSPECTED'],
    ['told of a diagnosis', { basis: 'PROVIDER', testStatus: 'NOT_TESTED' }, 'UNVERIFIED'],
    ['says tested, no result', { basis: 'TEST', testStatus: 'UNKNOWN' }, 'UNVERIFIED'],
    ['positive, no type', { basis: 'TEST', testStatus: 'POSITIVE', testDate }, 'UNVERIFIED'],
    ['positive, no date', { basis: 'TEST', testStatus: 'POSITIVE', testType: RDT }, 'UNVERIFIED'],
    ['positive, unknown test', { basis: 'TEST', testStatus: 'POSITIVE', testType: 'trap', testDate }, 'UNVERIFIED'],
    ['positive, documented', { basis: 'SYMPTOMS', testStatus: 'POSITIVE', testType: RDT, testDate }, 'TEST_CONFIRMED'],
    ['negative', { basis: 'PROVIDER', testStatus: 'NEGATIVE' }, 'TESTED_NEGATIVE'],
  ] as const)('%s', (_, facts, expected) => {
    expect(classify(facts, [RDT])).toBe(expected);
  });
});

describe('follow-up', () => {
  const at = new Date('2026-11-10T10:00:00Z');
  it('uses the configured days, then weekly', () => {
    expect(nextFollowUp(at, [3, 1, 7], 'OPEN', at)).toEqual(new Date('2026-11-11T10:00:00Z'));
    const late = new Date('2026-11-22T10:00:00Z');
    expect(nextFollowUp(at, [1, 3, 7], 'IMPROVING', late)).toEqual(new Date('2026-11-29T10:00:00Z'));
  });
  it('stops when finished', () => {
    expect(nextFollowUp(at, [1], 'RECOVERED', at)).toBeNull();
    expect(nextFollowUp(at, [1], 'CLOSED', at)).toBeNull();
  });
});

describe('plausibleDate', () => {
  const now = new Date('2026-11-22T23:30:00Z'); // already the 23rd in Kigali
  it.each([
    ['2026-11-23', true],
    ['2026-11-24', false],
    ['2026-02-30', false],
    ['2024-01-01', false],
    ['22/11/2026', false],
  ])('%s', (value, ok) => expect(plausibleDate(value, now)).toBe(ok));
});
