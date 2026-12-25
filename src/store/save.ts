import { TrackDefinition, validateTrackShape } from '../../shared/trackModel.js';
import { BODIES } from '../../shared/bodies.js';
import { ChampionshipState, sanitizeChampionship } from '../../shared/championship.js';

export interface GhostLap {
  trackId: string;
  lapTime: number;
  samples: Array<{ t: number; s: number; lateral: number }>; // ~12 Hz by lap time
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

export const MAX_DRIVER_NAME = 16; // single driver-name limit: save load, Garage input, server cleanName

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
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaultSave();
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return defaultSave();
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
      }
    }

    const races = finiteNum(parsed.races, 0);
    const merged: SaveData = {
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
    if (!merged.ownerId) {
      // Mint a candidate and keep it ONLY if it actually persists: a
      // token that never reached storage would differ on every load,
      // orphaning tracks published under it. crypto.randomUUID() fits
      // the ownerId regex above; old tokens stay valid server-side.
      const candidateId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `owner-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
      if (persistSave({ ...merged, ownerId: candidateId })) merged.ownerId = candidateId;
    }
    return merged;
  } catch {
    return defaultSave();
  }
}

/**
 * Persist the save; returns false when storage is full/blocked so callers
 * can surface it (toast) instead of silently losing purchases/rewards.
 * On quota failure, retries with a pruned COPY — oldest ghost laps first
 * (regenerable), then oldest custom tracks (publishTrack prepends newest)
 * — never mutating the caller's save.
 */
export function persistSave(save: SaveData): boolean {
  let candidate = save;
  for (;;) {
    try {
      localStorage.setItem(KEY, JSON.stringify(candidate));
      return true;
    } catch {
      const ghostIds = Object.keys(candidate.bestLaps);
      if (ghostIds.length > 0) {
        const drop = Math.max(1, Math.floor(ghostIds.length / 4));
        const bestLaps = { ...candidate.bestLaps };
        for (const id of ghostIds.slice(0, drop)) delete bestLaps[id];
        candidate = { ...candidate, bestLaps };
        continue;
      }
      if (candidate.customTracks.length > 0) {
        const drop = Math.max(1, Math.floor(candidate.customTracks.length / 4));
        candidate = { ...candidate, customTracks: candidate.customTracks.slice(0, candidate.customTracks.length - drop) };
        continue;
      }
      return false;
    }
  }
}

export const UPGRADE_COST = (level: number) => 120 + level * 110;
export const MAX_LEVEL = 10;
