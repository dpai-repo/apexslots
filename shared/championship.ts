// ── Grand Prix championship ────────────────────────────────────────────────
// A 7-round championship over every official circuit (easiest → hardest, the
// officialTracks() order) with a fixed entrant roster, a points table and an
// end-of-championship purse. Pure deterministic logic (seeded RNG only, no
// DOM/Three) so it is shared by the client UI and headless tests; persistence
// lives in src/store/save.ts via sanitizeChampionship().

import { officialTracks } from './trackModel.js';
import { BODIES, isKnownBody } from './bodies.js';
import { clampLevel } from './sim.js';

export type GpWeather = 'dry' | 'wet' | 'storm';

export interface GpEntrant {
  id: string; // 'player' or 'ai-0'…
  name: string;
  color: string;
  body: string;
  levels: [number, number, number, number]; // upgrade levels 0..10
}

export interface GpStandingEntry {
  entrantId: string;
  name: string;
  color: string;
  position: number; // 1..6 in that round
  finished: boolean;
  dnf: boolean;
  bestLap: number | null;
}

export interface GpRoundResult {
  roundIndex: number;
  trackId: string;
  standings: GpStandingEntry[]; // sorted by position
}

export interface ChampionshipState {
  roster: GpEntrant[]; // 6 entrants, fixed for the whole championship
  roundIndex: number; // next round to race (0..GP_ROUNDS.length; == length when complete)
  points: Record<string, number>; // entrantId → championship points
  roundResults: GpRoundResult[];
  pursePaid: boolean;
}

export interface GpRound {
  roundIndex: number;
  trackId: string;
  trackName: string;
  laps: number;
  weather: GpWeather;
}

// Single driver-name limit for EVERY name consumer: save load, Garage input,
// GP roster creation/sanitising and the server's cleanName. Shared home here
// (dependency-free) so src/store/save.ts can re-export it without an import
// cycle — save.ts already imports this module, not the other way round.
export const MAX_DRIVER_NAME = 16;

export const GP_POINTS = [10, 8, 6, 4, 2, 1]; // per round, by finishing position
export const GP_PURSE = [500, 250, 125]; // final championship position 1..3 (4th+ pays 0)
export const GP_ROUND_LAPS = 3;
export const PLAYER_ENTRANT_ID = 'player';

const GP_WEATHER_PROGRESSION: GpWeather[] = ['dry', 'dry', 'wet', 'dry', 'wet', 'storm', 'dry'];

/** The 7 championship rounds: every official track, easiest → hardest. */
export const GP_ROUNDS: GpRound[] = officialTracks().map((t, i) => ({
  roundIndex: i,
  trackId: t.id,
  trackName: t.name,
  laps: GP_ROUND_LAPS,
  weather: GP_WEATHER_PROGRESSION[i] ?? 'dry',
}));

// ── Roster creation (seeded, deterministic for a given seed) ───────────────

const AI_NAME_POOL = [
  'Vex Marlowe', 'Marla Koda', 'Dex Armitage', 'Iris Bellamy',
  'Nova Reyes', 'Tomas Lindqvist', 'Sable Quinn', 'Rurik Voss',
];
const AI_COLOR_POOL = ['#2e7fe3', '#f2b705', '#37b24d', '#9b59d0', '#20c2b2', '#ff7a1a', '#e26ee3', '#7a8a99'];

function seededRng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ChampionshipPlayerInput {
  name: string;
  color: string;
  body: string;
  levels: readonly number[];
}

/**
 * Create a championship: the player plus 5 AI entrants with stable
 * names/colours/bodies/levels drawn from `seed`, shuffled into a fixed
 * starting order reused every round.
 */
export function createChampionship(player: ChampionshipPlayerInput, seed: number): ChampionshipState {
  const rng = seededRng(seed);
  const shuffle = <T,>(arr: T[]): T[] => {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const playerName = player.name.trim() ? player.name.trim().slice(0, MAX_DRIVER_NAME) : 'Rookie';
  const playerColor = /^#[0-9a-fA-F]{6}$/.test(player.color) ? player.color : '#e3402e';
  const names = shuffle(AI_NAME_POOL.filter((n) => n !== playerName)).slice(0, 5);
  const colors = shuffle(AI_COLOR_POOL.filter((c) => c !== playerColor)).slice(0, 5);
  const bodies = shuffle(BODIES.map((b) => b.id)).slice(0, 5);
  const entrants: GpEntrant[] = names.map((name, i) => ({
    id: `ai-${i}`,
    name,
    color: colors[i],
    body: bodies[i % bodies.length],
    levels: [0, 1, 2, 3].map(() => Math.floor(rng() * 4)) as GpEntrant['levels'],
  }));
  const roster = shuffle([
    {
      id: PLAYER_ENTRANT_ID,
      name: playerName,
      color: playerColor,
      body: isKnownBody(player.body) ? player.body : 'studio-gt',
      levels: [0, 1, 2, 3].map((i) => clampLevel(player.levels?.[i])) as GpEntrant['levels'],
    },
    ...entrants,
  ]);
  const points: Record<string, number> = {};
  for (const e of roster) points[e.id] = 0;
  return { roster, roundIndex: 0, points, roundResults: [], pursePaid: false };
}

// ── Scoring ────────────────────────────────────────────────────────────────

/** Championship points for a round result. DNFs score 0 regardless of position. */
export function pointsForPosition(position: number, finished: boolean, dnf: boolean): number {
  if (!finished || dnf) return 0;
  return GP_POINTS[position - 1] ?? 0;
}

export function purseForPosition(championshipPosition: number): number {
  return GP_PURSE[championshipPosition - 1] ?? 0;
}

export interface ChampionshipStandingRow {
  entrantId: string;
  name: string;
  color: string;
  isPlayer: boolean;
  points: number;
  wins: number; // tie-break 1
  bestLaps: number; // tie-break 2: rounds with the fastest finished lap
  position: number; // 1-based, after tie-breaks
}

/**
 * Points table: points desc, then wins, then fastest laps, then name.
 * Points come from the stored tally (maintained by applyRoundResult and
 * recomputed from roundResults by sanitizeChampionship on load).
 */
export function championshipStandings(state: ChampionshipState): ChampionshipStandingRow[] {
  const rows = state.roster.map((e) => ({
    entrantId: e.id, name: e.name, color: e.color, isPlayer: e.id === PLAYER_ENTRANT_ID,
    points: state.points[e.id] ?? 0, wins: 0, bestLaps: 0, position: 0,
  }));
  const byId = new Map(rows.map((r) => [r.entrantId, r]));
  for (const result of state.roundResults) {
    let fastestId: string | null = null;
    let fastestLap = Infinity;
    for (const s of result.standings) {
      const row = byId.get(s.entrantId);
      if (!row) continue;
      if (s.position === 1 && s.finished && !s.dnf) row.wins++;
      if (s.finished && !s.dnf && s.bestLap !== null && s.bestLap < fastestLap) {
        fastestLap = s.bestLap;
        fastestId = s.entrantId;
      }
    }
    if (fastestId) byId.get(fastestId)!.bestLaps++;
  }
  rows.sort((a, b) =>
    b.points - a.points || b.wins - a.wins || b.bestLaps - a.bestLaps
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  rows.forEach((r, i) => { r.position = i + 1; });
  return rows;
}

export function isChampionshipComplete(state: ChampionshipState): boolean {
  return state.roundIndex >= GP_ROUNDS.length;
}

export function playerChampionshipPosition(state: ChampionshipState): number {
  return championshipStandings(state).find((r) => r.isPlayer)?.position ?? 0;
}

export interface RoundRowInput {
  entrantId: string;
  position: number;
  finished: boolean;
  dnf: boolean;
  bestLap: number | null;
}

export interface ApplyRoundResult {
  state: ChampionshipState; // unchanged (same reference) when not applied
  applied: boolean;
  purseAwarded: number; // >0 only on the completing application
}

/**
 * Apply one round's result exactly once: the result must name the state's
 * current round, so re-firing a finished race (restart/rematch paths) after
 * the championship has advanced is a no-op. On the final round the purse is
 * awarded (once) by final position.
 */
export function applyRoundResult(state: ChampionshipState, roundIndex: number, rows: RoundRowInput[]): ApplyRoundResult {
  const unchanged: ApplyRoundResult = { state, applied: false, purseAwarded: 0 };
  if (state.roundIndex >= GP_ROUNDS.length || roundIndex !== state.roundIndex) return unchanged;
  if (rows.length !== state.roster.length) return unchanged;
  const entrantById = new Map(state.roster.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const positions = new Set<number>();
  for (const r of rows) {
    if (!entrantById.has(r.entrantId) || seen.has(r.entrantId)) return unchanged;
    if (!Number.isInteger(r.position) || r.position < 1 || r.position > state.roster.length || positions.has(r.position)) return unchanged;
    if (typeof r.finished !== 'boolean' || typeof r.dnf !== 'boolean') return unchanged;
    if (!(r.bestLap === null || (typeof r.bestLap === 'number' && Number.isFinite(r.bestLap) && r.bestLap > 0))) return unchanged;
    seen.add(r.entrantId);
    positions.add(r.position);
  }
  const standings: GpStandingEntry[] = [...rows]
    .sort((a, b) => a.position - b.position)
    .map((r) => {
      const e = entrantById.get(r.entrantId)!;
      return {
        entrantId: r.entrantId, name: e.name, color: e.color,
        position: r.position, finished: r.finished, dnf: r.dnf, bestLap: r.bestLap,
      };
    });
  const points = { ...state.points };
  for (const s of standings) points[s.entrantId] = (points[s.entrantId] ?? 0) + pointsForPosition(s.position, s.finished, s.dnf);
  let next: ChampionshipState = {
    ...state,
    points,
    roundIndex: state.roundIndex + 1,
    roundResults: [...state.roundResults, { roundIndex: state.roundIndex, trackId: GP_ROUNDS[state.roundIndex].trackId, standings }],
  };
  let purseAwarded = 0;
  if (isChampionshipComplete(next) && !next.pursePaid) {
    purseAwarded = purseForPosition(playerChampionshipPosition(next));
    next = { ...next, pursePaid: true };
  }
  return { state: next, applied: true, purseAwarded };
}

// ── Strict sanitising for persisted state (localStorage is untrusted) ──────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sanitizeLevels(v: unknown): GpEntrant['levels'] | null {
  if (!Array.isArray(v) || v.length !== 4) return null;
  if (!v.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  return v.map((n) => clampLevel(n)) as GpEntrant['levels'];
}

/**
 * Rebuild a ChampionshipState from untrusted data, or null when it is not a
 * coherent championship (the caller then treats the save as having none).
 * Points are recomputed from the round results, never trusted as stored.
 */
export function sanitizeChampionship(raw: unknown): ChampionshipState | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.roster) || raw.roster.length !== 6) return null;
  const roster: GpEntrant[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const e of raw.roster) {
    if (!isRecord(e) || typeof e.id !== 'string' || !e.id || e.id.length > 64) return null;
    if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 64) return null;
    if (typeof e.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(e.color)) return null;
    const levels = sanitizeLevels(e.levels);
    if (!levels || ids.has(e.id) || names.has(e.name)) return null;
    ids.add(e.id);
    names.add(e.name);
    roster.push({
      id: e.id, name: e.name.slice(0, MAX_DRIVER_NAME), color: e.color,
      body: typeof e.body === 'string' && isKnownBody(e.body) ? e.body : 'studio-gt',
      levels,
    });
  }
  if (!ids.has(PLAYER_ENTRANT_ID)) return null;

  if (!Array.isArray(raw.roundResults) || raw.roundResults.length > GP_ROUNDS.length) return null;
  const roundResults: GpRoundResult[] = [];
  const entrantById = new Map(roster.map((e) => [e.id, e]));
  for (let i = 0; i < raw.roundResults.length; i++) {
    const r: unknown = raw.roundResults[i];
    if (!isRecord(r) || r.roundIndex !== i || r.trackId !== GP_ROUNDS[i].trackId) return null;
    if (!Array.isArray(r.standings) || r.standings.length !== roster.length) return null;
    const seen = new Set<string>();
    const positions = new Set<number>();
    const standings: GpStandingEntry[] = [];
    for (const s of r.standings) {
      if (!isRecord(s) || typeof s.entrantId !== 'string') return null;
      const entrant = entrantById.get(s.entrantId);
      if (!entrant || seen.has(s.entrantId)) return null;
      if (typeof s.position !== 'number' || !Number.isInteger(s.position) || s.position < 1 || s.position > roster.length || positions.has(s.position)) return null;
      if (typeof s.finished !== 'boolean' || typeof s.dnf !== 'boolean') return null;
      if (!(s.bestLap === null || (typeof s.bestLap === 'number' && Number.isFinite(s.bestLap) && s.bestLap > 0))) return null;
      seen.add(s.entrantId);
      positions.add(s.position);
      standings.push({
        entrantId: s.entrantId, name: entrant.name, color: entrant.color,
        position: s.position, finished: s.finished, dnf: s.dnf, bestLap: s.bestLap as number | null,
      });
    }
    standings.sort((a, b) => a.position - b.position);
    roundResults.push({ roundIndex: i, trackId: GP_ROUNDS[i].trackId, standings });
  }

  const points: Record<string, number> = {};
  for (const e of roster) points[e.id] = 0;
  for (const result of roundResults) {
    for (const s of result.standings) points[s.entrantId] += pointsForPosition(s.position, s.finished, s.dnf);
  }
  const complete = roundResults.length >= GP_ROUNDS.length;
  return {
    roster,
    roundIndex: roundResults.length,
    points,
    roundResults,
    pursePaid: complete && raw.pursePaid === true,
  };
}
