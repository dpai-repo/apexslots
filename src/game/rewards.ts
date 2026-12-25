// Race-end credit bonuses (pure payout logic, extracted from App.tsx so the
// conditions are unit-testable headlessly; semantics unchanged).
import type { RaceResultRow } from './types.js';

export const CLEAN_RACING_BONUS = 5;

/**
 * Clean Racing Bonus: the player's own row finished (not DNF) with zero real
 * collisions earns +5. Deslots don't affect it and anti-grief phasing
 * pass-throughs never count as collisions (they are not in `collisions`).
 * Returns 0 when there is no player row or any condition fails.
 */
export function cleanRacingBonus(rows: readonly RaceResultRow[]): number {
  const playerRow = rows.find((r) => r.isPlayer);
  return playerRow && playerRow.finished && !playerRow.dnf && playerRow.collisions === 0
    ? CLEAN_RACING_BONUS
    : 0;
}
