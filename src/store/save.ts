import { TrackDefinition, validateTrackShape } from '../../shared/trackModel.js';
import { BODIES } from '../../shared/bodies.js';
import { ChampionshipState, sanitizeChampionship, MAX_DRIVER_NAME } from '../../shared/championship.js';

export interface GhostLap {
  trackId: string;
  lapTime: number;
  samples: Array<{ t: number; s: number; lateral: number }>; // ~12 Hz by lap time
  updated?: number; // Date.now() when recorded; quota pruning drops least-recent first (missing = oldest)
}

export interface SaveData {
  ownerId: string; // per-install SECRET token for published-track ownership + seat resume: sent in socket handshake auth, stored server-side only as a hash, never broadcast
  adminToken: string; // OPTIONAL separate admin credential (handshake `adminToken`), independent of ownerId; '' = not an admin on this profile
  name: string;
  credits: number;
  upgrades: { top: number; acc: number; grip: number; lane: number }; // 0..10 each
  ownedBodies: string[];
  selectedBody: string;
  color: string;
  customTracks: TrackDefinition[]; // player-published local tracks
  communityPlays: Record<string, number>;
  bestLaps: Record<string, GhostLap>;
  championship: ChampionshipState | null; // in-progress/completed Grand Prix, if any
  races: number;
  wins: number;
  muted: boolean;
}

const KEY = 'apexslots-save-v1';

// Single driver-name limit — defined in shared/championship.ts (shared home,
// no import cycle); re-exported here for Garage/server callers.
export { MAX_DRIVER_NAME };

export function defaultSave(): SaveData {
  return {
    ownerId: '',
    adminToken: '',
    name: 'Rookie',
    credits: 250,
    upgrades: { top: 0, acc: 0, grip: 0, lane: 0 },
    ownedBodies: ['studio-gt'],
    selectedBody: 'studio-gt',
    color: '#e3402e',
    customTracks: [],
    communityPlays: {},
    bestLaps: {},
    championship: null,
    races: 0,
    wins: 0,
    muted: false,
  };
}

// ── Strict load: localStorage is untrusted input (corruption/tampering must
// degrade to defaults per-field, never crash screens expecting arrays/maps).
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function finiteNum(v: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : fallback;
}
function levelNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(10, Math.max(0, Math.trunc(v))) : 0;
}

export function loadSave(): SaveData {
  let merged: SaveData = defaultSave();
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (isRecord(parsed)) {
      const d = defaultSave();

      const upgrades = isRecord(parsed.upgrades) ? parsed.upgrades : {};
      const ownedBodies = Array.isArray(parsed.ownedBodies)
        ? [...new Set(parsed.ownedBodies.filter((b): b is string => typeof b === 'string' && BODIES.some((x) => x.id === b)))]
        : [];
      if (!ownedBodies.includes('studio-gt')) ownedBodies.unshift('studio-gt');

      const communityPlays: Record<string, number> = {};
      if (isRecord(parsed.communityPlays)) {
        for (const [k, v] of Object.entries(parsed.communityPlays)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) communityPlays[k.slice(0, 128)] = Math.trunc(v);
        }
      }

      const bestLaps: Record<string, GhostLap> = {};
      if (isRecord(parsed.bestLaps)) {
        for (const [k, v] of Object.entries(parsed.bestLaps)) {
          if (!isRecord(v) || typeof v.lapTime !== 'number' || !Number.isFinite(v.lapTime) || v.lapTime <= 0) continue;
          if (!Array.isArray(v.samples)) continue;
          const samples = v.samples
            .filter((s): s is { t: number; s: number; lateral: number } =>
              isRecord(s) && typeof s.t === 'number' && Number.isFinite(s.t)
              && typeof s.s === 'number' && Number.isFinite(s.s)
              && typeof s.lateral === 'number' && Number.isFinite(s.lateral))
            .slice(0, 5000);
          bestLaps[k.slice(0, 128)] = { trackId: k.slice(0, 128), lapTime: v.lapTime, samples };
          // Recency stamp for quota pruning (Phase 3); legacy ghosts without
          // one are treated as the oldest.
          if (typeof v.updated === 'number' && Number.isFinite(v.updated) && v.updated > 0) {
            bestLaps[k.slice(0, 128)].updated = v.updated;
          }
        }
      }

      const races = finiteNum(parsed.races, 0);
      merged = {
        ownerId: typeof parsed.ownerId === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(parsed.ownerId) ? parsed.ownerId : '',
        adminToken: typeof parsed.adminToken === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(parsed.adminToken) ? parsed.adminToken : '',
        name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.slice(0, MAX_DRIVER_NAME) : d.name,
        credits: finiteNum(parsed.credits, d.credits),
        upgrades: {
          top: levelNum(upgrades.top), acc: levelNum(upgrades.acc),
          grip: levelNum(upgrades.grip), lane: levelNum(upgrades.lane),
        },
        ownedBodies,
        selectedBody: typeof parsed.selectedBody === 'string' && ownedBodies.includes(parsed.selectedBody) ? parsed.selectedBody : 'studio-gt',
        color: typeof parsed.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.color) ? parsed.color : d.color,
        // v1 (grid) tracks are incompatible with the piece-catalog editor — drop them.
        customTracks: Array.isArray(parsed.customTracks)
          ? parsed.customTracks.map((t) => validateTrackShape(t)).filter((t): t is TrackDefinition => t !== null)
          : [],
        communityPlays,
        bestLaps,
        // Corrupted championship state degrades to "no championship", never a crash.
        championship: sanitizeChampionship(parsed.championship),
        races,
        wins: Math.min(finiteNum(parsed.wins, 0), races),
        muted: typeof parsed.muted === 'boolean' ? parsed.muted : d.muted,
      };
    }
  } catch {
    // getItem threw (storage blocked) or the payload is corrupt: defaults.
    merged = defaultSave();
  }
  if (!merged.ownerId) {
    // Mint a candidate on EVERY identity-less path — fresh install, blocked
    // storage, legacy/corrupt save (Phase 3). It is retained in memory even
    // when this first persist fails: the session still needs a working
    // identity for publish ownership and seat resume, and the next successful
    // persist fixes it for good. Once persisted, the id never changes again
    // (a token that differed on every load would orphan published tracks).
    const candidateId = mintOwnerId();
    try {
      const res = persistSave({ ...merged, ownerId: candidateId });
      // Adopt exactly what reached storage — a quota-pruned mint must not
      // leave the returned save divergent from the persisted one.
      if (res.ok) return res.save;
    } catch { /* storage unavailable — keep the in-memory candidate */ }
    merged = { ...merged, ownerId: candidateId };
  }
  return merged;
}

/**
 * Mint a fresh ownerId candidate. randomUUID requires a secure context;
 * getRandomValues is available wherever crypto exists (including insecure
 * contexts), so it replaces the old Math.random token. The last-resort
 * fallback (no crypto at all) is an ephemeral candidate. Every form fits the
 * ownerId regex enforced on load and by the server.
 */
export function mintOwnerId(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  }
  return `owner-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

export interface PruneStep {
  save: SaveData; // pruned COPY — the input is never mutated
  prunedGhosts: string[]; // track ids whose ghost laps were dropped this step
  prunedTracks: string[]; // custom-track ids dropped this step
}

/**
 * One quota-relief step: drop the oldest quarter of ghost laps by RECENCY
 * (GhostLap.updated; missing timestamp = oldest, insertion order breaks ties)
 * — ghosts are regenerable. Only when no ghosts remain, drop the oldest
 * quarter of custom tracks (publishTrack prepends newest, so the tail is
 * oldest). Returns null when nothing is left to prune. Pure (no storage
 * access) so tests can drive the policy directly.
 */
export function pruneStep(save: SaveData): PruneStep | null {
  const ghostIds = Object.keys(save.bestLaps);
  if (ghostIds.length > 0) {
    const byRecency = [...ghostIds].sort((a, b) => (save.bestLaps[a].updated ?? 0) - (save.bestLaps[b].updated ?? 0));
    const drop = Math.max(1, Math.floor(ghostIds.length / 4));
    const prunedGhosts = byRecency.slice(0, drop);
    const bestLaps = { ...save.bestLaps };
    for (const id of prunedGhosts) delete bestLaps[id];
    return { save: { ...save, bestLaps }, prunedGhosts, prunedTracks: [] };
  }
  if (save.customTracks.length > 0) {
    const drop = Math.max(1, Math.floor(save.customTracks.length / 4));
    const prunedTracks = save.customTracks.slice(save.customTracks.length - drop).map((t) => t.id);
    return {
      save: { ...save, customTracks: save.customTracks.slice(0, save.customTracks.length - drop) },
      prunedGhosts: [],
      prunedTracks,
    };
  }
  return null;
}

export interface PersistResult {
  ok: boolean; // false = storage full/blocked even after pruning everything prunable
  save: SaveData; // EXACTLY what reached storage (=== input when nothing was pruned); on failure, the last pruned candidate (NOT persisted)
  prunedGhosts: string[]; // track ids whose ghost laps were dropped to fit quota
  prunedTracks: string[]; // custom-track ids dropped to fit quota
}

/**
 * Persist the save. On quota failure, retries with pruned COPIES (pruneStep)
 * and reports what was dropped so UI callers can adopt the pruned state and
 * tell the player — storage and UI must never silently diverge (Phase 3).
 * Never mutates the caller's save.
 */
export function persistSave(save: SaveData): PersistResult {
  let candidate = save;
  const prunedGhosts: string[] = [];
  const prunedTracks: string[] = [];
  for (;;) {
    try {
      localStorage.setItem(KEY, JSON.stringify(candidate));
      return { ok: true, save: candidate, prunedGhosts, prunedTracks };
    } catch {
      const step = pruneStep(candidate);
      if (!step) return { ok: false, save: candidate, prunedGhosts, prunedTracks };
      candidate = step.save;
      prunedGhosts.push(...step.prunedGhosts);
      prunedTracks.push(...step.prunedTracks);
    }
  }
}

export const SAVE_FAILURE_TOAST = "⚠ Couldn't save — browser storage is full or blocked. Progress since the last successful save may be lost on reload.";

/**
 * Pure adoption policy for UI callers (Phase 3): after a persist, the
 * in-memory save must equal what actually reached storage. Success adopts
 * the (possibly pruned) result; failure keeps the in-memory save and surfaces
 * the failure. Any pruning is toasted — custom-track loss is called out
 * distinctly because user tracks are NOT regenerable (ghosts can be re-run).
 */
export function adoptPersistResult(next: SaveData, res: PersistResult): { save: SaveData; toast: string | null } {
  if (!res.ok) return { save: next, toast: SAVE_FAILURE_TOAST };
  const ng = res.prunedGhosts.length;
  const nt = res.prunedTracks.length;
  if (ng === 0 && nt === 0) return { save: res.save, toast: null };
  const ghosts = `${ng} ghost lap${ng === 1 ? '' : 's'}`;
  if (nt === 0) {
    return { save: res.save, toast: `⚠ Storage full — dropped ${ghosts} (oldest first) to fit your save. Ghosts can be re-recorded; nothing else was lost.` };
  }
  const tracks = `${nt} custom track${nt === 1 ? '' : 's'}`;
  const tail = ng > 0 ? ` and ${ghosts}` : '';
  return {
    save: res.save,
    toast: `⚠ Storage full — deleted ${tracks}${tail} to fit your save. Custom tracks are NOT regenerable — restore them from a share link or JSON backup if you have one.`,
  };
}

export const UPGRADE_COST = (level: number) => 120 + level * 110;
export const MAX_LEVEL = 10;
