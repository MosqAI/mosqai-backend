// A trap photographs the same chamber again and again, so a picture is not a set
// of new catches. This turns each picture into "how many are new since the last
// reset" (the rule the earlier AI service applied, now that the AI is stateless).
import type { Species } from '../generated/prisma/client.js';

export type Kind = Species | 'UNIDENTIFIED';
export type Counted = Partial<Record<Kind, number>>;

export interface PreviousFrame {
  reset: boolean;
  /** Mosquitoes visible in that picture. */
  detected: number;
  /** Mosquitoes counted since the last reset, after that picture. */
  total: number;
  counted: Counted;
}

/**
 * @param recent newest first; at least `window` entries when that many exist.
 * @param window a new total is accepted once it is the median of this many
 *   pictures, so a single false detection cannot raise the count. 1 disables it.
 */
export function countFrame<T extends { species: Species | null; confidence: number }>(
  seen: T[],
  recent: PreviousFrame[],
  window: number,
) {
  const baseline = recent[0]?.total ?? 0;
  const values = [seen.length];
  for (const frame of recent) {
    if (frame.reset || values.length >= window) break;
    values.push(frame.detected);
  }
  // Before a reset, or before a new trap's first picture, the chamber was empty.
  while (values.length < window) values.push(0);
  const smoothed = values.sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];

  const newCount = Math.max(0, smoothed - baseline);
  const counted: Counted = { ...recent[0]?.counted };
  if (recent[0]?.reset) for (const kind of Object.keys(counted)) delete counted[kind as Kind];

  // The new ones are those beyond what has already been counted of each kind,
  // most confident first.
  const alreadySeen: Counted = {};
  const fresh = [...seen]
    .sort((a, b) => b.confidence - a.confidence)
    .filter((s) => {
      const kind: Kind = s.species ?? 'UNIDENTIFIED';
      alreadySeen[kind] = (alreadySeen[kind] ?? 0) + 1;
      return alreadySeen[kind] > (counted[kind] ?? 0);
    })
    .slice(0, newCount);
  for (const s of fresh) {
    const kind: Kind = s.species ?? 'UNIDENTIFIED';
    counted[kind] = (counted[kind] ?? 0) + 1;
  }
  // Confirmed by earlier pictures but not pointable in this one: kind unknown.
  const missing = newCount - fresh.length;
  if (missing > 0) counted.UNIDENTIFIED = (counted.UNIDENTIFIED ?? 0) + missing;

  return { newCount, total: Math.max(baseline, smoothed), fresh, counted };
}
