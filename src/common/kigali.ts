// Calendar days in Africa/Kigali (UTC+2, no DST).
export const DAY = 86_400_000;
const OFFSET = 2 * 3_600_000;

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);
/** Today's Kigali date, as the UTC midnight used for @db.Date columns. */
export const kigaliDay = (at = new Date()) => new Date(isoDay(new Date(at.getTime() + OFFSET)));
/** The instant at which a Kigali date begins. */
export const dayStart = (date: Date) => new Date(date.getTime() - OFFSET);
export const addDays = (date: Date, n: number) => new Date(date.getTime() + n * DAY);
