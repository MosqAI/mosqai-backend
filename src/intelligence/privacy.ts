// Small-number suppression for everything broken down by area. This lowers the
// chance of recognising a household; it is not formal anonymisation.

/** Areas with fewer sharing households show no health numbers at all. */
export const MIN_AREA_HOUSEHOLDS = 5;
/** A cell built from 1 to 4 households is hidden. */
export const MIN_CELL_HOUSEHOLDS = 5;

export interface Cell {
  value: number;
  /** Distinct households behind the value. */
  households: number;
  /** Sharing households in the cell's area. */
  population: number;
}

/**
 * Masks one column (null = withheld). When exactly one non-zero cell would be
 * masked it could be recovered by subtracting the others from the total, so the
 * smallest remaining non-zero cell is withheld with it.
 */
export function suppress(cells: Cell[]): (number | null)[] {
  const out: (number | null)[] = cells.map((c) =>
    c.population < MIN_AREA_HOUSEHOLDS || (c.households > 0 && c.households < MIN_CELL_HOUSEHOLDS) ? null : c.value,
  );
  const hidden = cells.filter((c, i) => out[i] === null && c.value > 0);
  if (hidden.length === 1) {
    let pick = -1;
    out.forEach((v, i) => {
      if (v !== null && v > 0 && (pick < 0 || v < cells[pick].value)) pick = i;
    });
    if (pick >= 0) out[pick] = null;
  }
  return out;
}

export const householdBand = (size: number) => (size <= 3 ? '1-3' : size <= 6 ? '4-6' : '7+');
