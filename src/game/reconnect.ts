// Pure reconnect decision logic (Phase 8), extracted from GameCanvas / Lobby /
// RaceScreen so the client halves of the rejoin fixes are test-locked without
// a browser harness (scripts/clienttest.ts). Dependency-free: runs under plain
// Node/tsx exactly like the shared sim modules.

/** rejoin-room payload shape (S4 + the Phase-2 additive discriminator). */
export interface RejoinPayload { code: string; spectator: boolean; slot?: number; carId?: string }

export interface RejoinIntent {
  roomCode: string;
  spectator: boolean;
  playerIndex: number; // our seat slot (drivers only)
  serverCarIds: Array<string | null> | null;
  serverFinished: boolean; // results reached → the carId may already be stale
  /** A prior attempt's carId was rejected: the race advanced (rematch+start
   *  while dropped), so the carId is from a prior generation. Retry by slot
   *  and NEVER resend it — resending loops forever (Phase 8A). */
  carIdRejected?: boolean;
}

/**
 * Build the rejoin-room payload for an in-race GameCanvas reconnect.
 * `slot` is stable across rematches (the server preserves seat order), so it
 * is always sent for a driver; `carId` disambiguates a multi-seat owner's
 * cars but is only attached while the race is live and not already rejected
 * as stale (Phase 6C wiring, Phase 8A stale-carId recovery).
 */
export function buildRejoinPayload(i: RejoinIntent): RejoinPayload {
  const payload: RejoinPayload = { code: i.roomCode, spectator: i.spectator };
  if (!i.spectator) {
    payload.slot = i.playerIndex;
    const intendedCarId = i.serverCarIds?.[i.playerIndex];
    if (!i.serverFinished && !i.carIdRejected && intendedCarId) payload.carId = intendedCarId;
  }
  return payload;
}

/** True when a race-start payload carries a DIFFERENT car generation than
 *  the one this client mounted with (rematch assigns fresh carIds). */
export function carIdsChanged(next: Array<string | null> | null | undefined, current: Array<string | null> | null | undefined): boolean {
  if (!Array.isArray(next) || !Array.isArray(current) || next.length === 0 || current.length === 0) return false;
  if (next.length !== current.length) return true;
  return next.some((id, i) => id !== current[i]);
}

/**
 * RaceScreen revival decision (Phase 6D, completed in Phase 8A):
 * - 'racing' + sitting on results → revive (the original post-rematch fix);
 * - 'racing' + a NEW car generation while mid-race → revive (a drop spanning
 *   rematch+start must land in the new race, not a stale local sim);
 * - 'finished' + a NEW car generation → revive (refresh stale results with
 *   the newer race's authoritative replay);
 * - same generation → never revive (a normal mid-race rejoin re-sends
 *   race-start; remounting would restart the local countdown);
 * - no roomState (older server) → never revive.
 */
export function shouldReviveOnRaceStart(a: {
  roomState?: string;
  payloadCarIds?: Array<string | null> | null;
  currentCarIds: Array<string | null> | null;
  onResults: boolean;
}): boolean {
  if (a.roomState !== 'racing' && a.roomState !== 'finished') return false;
  const changed = carIdsChanged(a.payloadCarIds, a.currentCarIds);
  if (a.roomState === 'racing') return a.onResults || changed;
  return changed;
}

/** Additive hostId from a room-rejoined / race-finished payload, or null.
 *  Reconciles the results screen's host rights after a migration that
 *  happened while this client was dropped (Phase 8A). */
export function hostIdFromPayload(p: unknown): string | null {
  if (!p || typeof p !== 'object') return null;
  const hid = (p as { hostId?: unknown }).hostId;
  return typeof hid === 'string' && hid.length > 0 ? hid : null;
}
