import { TrackDefinition } from '../../shared/trackModel.js';

export interface GhostLap {
  trackId: string;
  lapTime: number;
  samples: Array<{ t: number; s: number; lateral: number }>; // ~12 Hz by lap time
}

export interface SaveData {
  ownerId: string; // per-install SECRET token for published-track ownership: sent in socket handshake auth, stored server-side only as a hash, never broadcast
  name: string;
  credits: number;
  upgrades: { top: number; acc: number; grip: number; lane: number }; // 0..10 each
  ownedBodies: string[];
  selectedBody: string;
  color: string;
  customTracks: TrackDefinition[]; // player-published local tracks
  communityPlays: Record<string, number>;
  bestLaps: Record<string, GhostLap>;
  races: number;
  wins: number;
  muted: boolean;
}

const KEY = 'apexslots-save-v1';

export function defaultSave(): SaveData {
  return {
    ownerId: '',
    name: 'Rookie',
    credits: 250,
    upgrades: { top: 0, acc: 0, grip: 0, lane: 0 },
    ownedBodies: ['studio-gt'],
    selectedBody: 'studio-gt',
    color: '#e3402e',
    customTracks: [],
    communityPlays: {},
    bestLaps: {},
    races: 0,
    wins: 0,
    muted: false,
  };
}

export function loadSave(): SaveData {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaultSave();
    const parsed = JSON.parse(raw) as Partial<SaveData>;
    const merged = { ...defaultSave(), ...parsed, upgrades: { ...defaultSave().upgrades, ...(parsed.upgrades ?? {}) } };
    // v1 (grid) tracks are incompatible with the piece-catalog editor — drop them.
    merged.customTracks = (merged.customTracks ?? []).filter((t) => t && t.version === 2 && Array.isArray(t.pieces));
    if (!merged.ownerId) {
      merged.ownerId = `owner-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
      try { localStorage.setItem(KEY, JSON.stringify(merged)); } catch { /* storage unavailable */ }
    }
    return merged;
  } catch {
    return defaultSave();
  }
}

export function persistSave(save: SaveData) {
  try { localStorage.setItem(KEY, JSON.stringify(save)); } catch { /* storage full/blocked */ }
}

export const UPGRADE_COST = (level: number) => 120 + level * 110;
export const MAX_LEVEL = 10;
