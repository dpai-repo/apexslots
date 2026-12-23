// ── Apex Slots authoritative game server (spec §3.2) ──────────────────────
// Node + Socket.io. The server owns the RaceSim for every room: clients send
// inputs only (throttle / brake / lane-change edge), the server validates
// speeds implicitly by simulating, and broadcasts state snapshots at 18 Hz.
// Players who drop out are taken over by AI drivers so races never stall.

import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFile, rename } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Server, type Socket } from 'socket.io';
import { TrackSpline, fullValidation } from '../shared/spline.js';
import { RaceSim, CarInput, IDLE_INPUT, statsForLoadout } from '../shared/sim.js';
import { isKnownBody } from '../shared/bodies.js';
import { AiDriver } from '../shared/ai.js';
import { isKnownKind, officialTracks, TrackDefinition } from '../shared/trackModel.js';
import { MAX_DRIVER_NAME } from '../src/store/save.js';

const PORT = (() => {
  const raw = process.env.PORT ?? '3001';
  const parsed = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    console.error(`[apexslots] invalid PORT "${raw}": expected an integer in 1-65535`);
    process.exit(1);
  }
  return parsed;
})();
const HOST = process.env.HOST; // bind override, e.g. HOST=127.0.0.1 behind a reverse proxy (scripts/deploy.sh)
const MAX_PLAYERS = 6; // spec §3.1 — six lanes, six racers
const INPUT_LEASE_MS = 150; // no fresh input within this window → neutral (pause/network loss must not latch throttle)
const DNF_AFTER_MS = 30_000; // no progress (s/lap) for this long → DNF, so an idle car can't block the race forever

interface Seat {
  socketId: string | null; // null = AI filler (or a dropped human awaiting resume)
  ownerHash: string | null; // handshake ownerId hash; binds a seat for resume, NEVER broadcast
  name: string;
  color: string;
  levels: [number, number, number, number];
  bodyId: string;
  ready: boolean;
  carId: string | null;
  isAI: boolean;
}

type RoomState = 'lobby' | 'racing' | 'finished' | 'closed';

interface Room {
  code: string;
  hostId: string; // current host SOCKET id (changes on reconnect/migration)
  hostOwnerHash: string | null; // ownerHash of the seat currently entitled to host rights
  state: RoomState;
  public: boolean; // quick-match may only drop players into public rooms
  results: ReturnType<RaceSim['snapshot']> | null; // retained after finish for spectators/rematch
  seats: Seat[];
  track: TrackDefinition;
  laps: number;
  weather: 'dry' | 'wet' | 'storm';
  pitRule: boolean; // host-set at room creation; GP pit enforcement only when true
  sim: RaceSim | null;
  drivers: Map<string, AiDriver>;
  inputs: Map<string, CarInput>;
  inputAt: Map<string, number>; // carId → last input wall-time (lease)
  progress: Map<string, { s: number; lap: number; at: number }>; // carId → last progress sample (DNF)
  laneEdges: Set<string>;
  timer: NodeJS.Timeout | null;
  startedAt: number;
}

const rooms = new Map<string, Room>();
const COLORS = ['#e3402e', '#2e7fe3', '#f2b705', '#37b24d', '#9b59d0', '#ff7a1a'];

// ── Payload validation (never trust socket payloads) ───────────────────────
// Every handler validates types before use; the safe() wrapper below turns
// any residual throw into a dropped event, never a process crash.
const WEATHERS = new Set(['dry', 'wet', 'storm']);
const DIFFICULTIES = new Set(['Beginner', 'Easy', 'Medium', 'Technical', 'Expert']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function cleanName(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, MAX_DRIVER_NAME) : fallback;
}
/** Room code: exactly six alphanumerics after trim/upper (the makeCode charset); else null. */
function validRoomCode(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const code = v.trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(code) ? code : null;
}
/** Generic bad-code error: never echo raw caller input back to them. */
const INVALID_CODE_MSG = 'No room with that code.';
/** Four upgrade levels, each a finite number clamped to 0..10; null if malformed. */
function validLevels(v: unknown): [number, number, number, number] | null {
  if (!Array.isArray(v) || v.length !== 4) return null;
  const out: number[] = [];
  for (const n of v) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    out.push(Math.min(10, Math.max(0, Math.trunc(n))));
  }
  return out as [number, number, number, number];
}
/** Lap count: undefined → fallback; finite number → clamped 1..8; else null. */
function validLaps(v: unknown, fallback = 3): number | null {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(8, Math.max(1, Math.trunc(v)));
}
/** Weather union: undefined → 'dry'; known string → it; anything else → null. */
function validWeather(v: unknown): Room['weather'] | null {
  if (v === undefined) return 'dry';
  return typeof v === 'string' && WEATHERS.has(v) ? (v as Room['weather']) : null;
}
/** Pit-rule flag: undefined → false; boolean → it; anything else → null. */
function validPitRule(v: unknown): boolean | null {
  if (v === undefined) return false;
  return typeof v === 'boolean' ? v : null;
}
function optString(v: unknown, max: number): string | undefined | null {
  if (v === undefined) return undefined;
  return typeof v === 'string' && v.length <= max ? v : null;
}
/** Body selection: known catalog id, else the starter body. */
function validBodyId(v: unknown): string {
  return isKnownBody(v) ? v : 'studio-gt';
}
/** Server-owned stats for a seat (levels were validated/clamped at join). */
function seatStats(seat: Seat) {
  return statsForLoadout(seat.levels, seat.bodyId);
}
const BOT_NAMES = ['Vex', 'Marla', 'Koda', 'Iris', 'Dex', 'Nova'];

// ── Published-track registry (Hub sharing, persisted as JSON) ──────────────
// Ownership: clients present a per-install secret token in the socket
// handshake auth (`ownerId` field). The server stores only its SHA-256 hash
// and NEVER broadcasts the token or hash — lists are personalised with a
// `mine` flag instead. Legacy entries that carried a plaintext ownerId
// (previously broadcast, hence compromised) load as unowned: they stay
// visible but can neither be overwritten nor deleted by anyone.
type TrackStatus = 'pending' | 'approved' | 'rejected' | 'hidden';
const TRACK_STATUSES = new Set<string>(['pending', 'approved', 'rejected', 'hidden']);
interface PublishedTrack {
  def: TrackDefinition;
  ownerHash: string | null;
  plays: number;
  publishedAt: number;
  status: TrackStatus; // moderation lifecycle: others see 'approved' only
  submittedAt: number; // when the current version was (re)submitted
  updatedAt: number; // last publish/moderation change (ratings/reports don't touch it)
  version: number; // bumps on every (re)publish of the same id
  ratingSum: number;
  ratingCount: number;
  ratings: Record<string, number>; // ownerHash → stars 1..5; persisted, NEVER broadcast
  reports: number;
}
const registry = new Map<string, PublishedTrack>();
const MAX_TRACKS = 500;
const DATA_FILE = join(process.cwd(), 'server-data', 'published-tracks.json');

function tokenHash(v: unknown): string | null {
  if (typeof v !== 'string' || v.length < 8 || v.length > 128) return null;
  return createHash('sha256').update(v).digest('hex');
}
// Admin identity: a client whose handshake ownerId hashes to the same value
// as ADMIN_TOKEN (server env) is an admin. Unset/short env → null → no admins.
const ADMIN_HASH = tokenHash(process.env.ADMIN_TOKEN);
function isAdminHash(ownerHash: string | null): boolean {
  return !!ownerHash && !!ADMIN_HASH && ownerHash === ADMIN_HASH;
}
function cleanEpoch(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function cleanCount(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0;
}
function sanitizeRatings(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(v)) return out;
  for (const [k, val] of Object.entries(v)) {
    if (!k || typeof val !== 'number' || !Number.isFinite(val)) continue;
    out[k] = Math.min(5, Math.max(1, Math.trunc(val)));
  }
  return out;
}

function loadRegistry() {
  try {
    if (existsSync(DATA_FILE)) {
      const arr = JSON.parse(readFileSync(DATA_FILE, 'utf8')) as Array<Record<string, unknown>>;
      if (Array.isArray(arr)) {
        for (const e of arr) {
          const def = (e?.def ?? null) as TrackDefinition | null;
          if (!def?.id || typeof def.id !== 'string') continue;
          // Legacy entries (pre-moderation) migrate to 'approved' with
          // version 1 and no ratings/reports — they stay visible as before.
          const publishedAt = cleanEpoch(e.publishedAt, Date.now());
          const submittedAt = cleanEpoch(e.submittedAt, publishedAt);
          const ratings = sanitizeRatings(e.ratings);
          const hasRatings = isRecord(e.ratings);
          registry.set(def.id, {
            def,
            ownerHash: typeof e.ownerHash === 'string' ? e.ownerHash : null,
            plays: cleanCount(e.plays),
            publishedAt,
            status: typeof e.status === 'string' && TRACK_STATUSES.has(e.status) ? (e.status as TrackStatus) : 'approved',
            submittedAt,
            updatedAt: cleanEpoch(e.updatedAt, submittedAt),
            version: typeof e.version === 'number' && Number.isFinite(e.version) ? Math.max(1, Math.trunc(e.version)) : 1,
            // When a ratings record is stored it is authoritative for sum/count.
            ratingSum: hasRatings ? Object.values(ratings).reduce((s, n) => s + n, 0) : cleanCount(e.ratingSum),
            ratingCount: hasRatings ? Object.keys(ratings).length : cleanCount(e.ratingCount),
            ratings,
            reports: cleanCount(e.reports),
          });
        }
      }
    }
  } catch { /* start with an empty registry */ }
}
let saveTimer: NodeJS.Timeout | null = null;
function saveRegistry() {
  if (saveTimer) return; // debounce: publish/race bursts write at most ~4x/s, async
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      mkdirSync(dirname(DATA_FILE), { recursive: true });
      // Atomic-ish: write a temp file, then rename over the registry so a
      // crash mid-write can't leave a truncated JSON behind.
      const tmp = `${DATA_FILE}.tmp`;
      writeFile(tmp, JSON.stringify([...registry.values()], null, 1), (err) => {
        if (err) return; /* best-effort */
        rename(tmp, DATA_FILE, () => { /* best-effort */ });
      });
    } catch { /* persistence is best-effort */ }
  }, 250);
}
loadRegistry();

function computePublishedListFor(ownerHash: string | null, isAdmin = false) {
  // Personalised visibility: everyone sees approved tracks; owners also see
  // their own pending/rejected/hidden submissions; admins see everything.
  // Token/hash/ratings are never included — only the `mine`/`isAdmin` flags.
  return [...registry.values()]
    .filter((e) => isAdmin || e.status === 'approved' || (!!ownerHash && e.ownerHash === ownerHash))
    .map((e) => ({
      def: e.def, plays: e.plays, publishedAt: e.publishedAt,
      status: e.status, submittedAt: e.submittedAt, updatedAt: e.updatedAt, version: e.version,
      ratingSum: e.ratingSum, ratingCount: e.ratingCount, reports: e.reports,
      mine: !!ownerHash && e.ownerHash === ownerHash,
      isAdmin,
    }));
}
type PublishedList = ReturnType<typeof computePublishedListFor>;
// Per-(ownerHash,isAdmin) cache: one broadcast to many sockets computes each
// distinct personalisation once instead of rebuilding the full registry per
// socket. Every registry-mutation path invalidates it (the immediate
// broadcast below, and scheduleBroadcastTracks for trivial changes), and
// mutations are always followed synchronously by one of those calls, so a
// cached list never outlives the change that should have replaced it.
const publishedListCache = new Map<string, PublishedList>();
function publishedListFor(ownerHash: string | null, isAdmin = false): PublishedList {
  const key = `${ownerHash ?? ''}\0${isAdmin ? '1' : '0'}`;
  const hit = publishedListCache.get(key);
  if (hit) return hit;
  const list = computePublishedListFor(ownerHash, isAdmin);
  publishedListCache.set(key, list);
  return list;
}
function invalidatePublishedListCache() {
  publishedListCache.clear();
}
// Trivial registry changes (race-start plays, ratings, reports) coalesce
// into one broadcast: dirty-flag + short trailing debounce, capped so a
// sustained burst still lands within ~1s of the first change. Publish /
// moderate / delete stay immediate via broadcastTracks(), which cancels any
// pending coalesced flush (the immediate emit carries those changes too).
const TRACKS_BROADCAST_DEBOUNCE_MS = 250;
const TRACKS_BROADCAST_MAX_WAIT_MS = 1000;
let tracksBroadcastTimer: NodeJS.Timeout | null = null;
let tracksBroadcastSince = 0;
function emitTracksNow() {
  invalidatePublishedListCache();
  for (const sock of io.sockets.sockets.values()) {
    sock.emit('published-tracks', publishedListFor(
      (sock.data.ownerHash as string | null) ?? null, sock.data.isAdmin === true));
  }
}
function broadcastTracks() {
  if (tracksBroadcastTimer) {
    clearTimeout(tracksBroadcastTimer);
    tracksBroadcastTimer = null;
    tracksBroadcastSince = 0;
  }
  emitTracksNow();
}
function scheduleBroadcastTracks() {
  invalidatePublishedListCache();
  const now = Date.now();
  if (tracksBroadcastTimer) clearTimeout(tracksBroadcastTimer);
  else tracksBroadcastSince = now;
  const waitMs = Math.max(0, Math.min(
    TRACKS_BROADCAST_DEBOUNCE_MS,
    TRACKS_BROADCAST_MAX_WAIT_MS - (now - tracksBroadcastSince)));
  tracksBroadcastTimer = setTimeout(() => {
    tracksBroadcastTimer = null;
    tracksBroadcastSince = 0;
    emitTracksNow();
  }, waitMs);
}
function sanitizeTrack(raw: unknown): TrackDefinition | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 2 || !Array.isArray(raw.pieces) || raw.pieces.length < 3 || raw.pieces.length > 200) return null;
  const id = optString(raw.id, 128), name = optString(raw.name, 128), author = optString(raw.author, 128), blurb = optString(raw.blurb, 500);
  if (id === null || name === null || author === null || blurb === null) return null;
  if (raw.difficulty !== undefined && (typeof raw.difficulty !== 'string' || !DIFFICULTIES.has(raw.difficulty))) return null;
  if (raw.createdAt !== undefined && (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt))) return null;
  if (raw.startHeadingDeg !== undefined && (typeof raw.startHeadingDeg !== 'number' || !Number.isFinite(raw.startHeadingDeg))) return null;
  // Normalise to a canonical definition built only from validated fields —
  // malformed pieces (nulls, numbers, unknown kinds) are rejected outright.
  const pieces: TrackDefinition['pieces'] = [];
  for (let i = 0; i < raw.pieces.length; i++) {
    const p: unknown = raw.pieces[i];
    if (!isRecord(p) || typeof p.kind !== 'string' || !isKnownKind(p.kind)) return null;
    if (p.dir !== undefined && p.dir !== 'L' && p.dir !== 'R') return null;
    if (p.id !== undefined && (typeof p.id !== 'string' || p.id.length > 64)) return null;
    pieces.push({ id: typeof p.id === 'string' && p.id ? p.id : `p${i}`, kind: p.kind, dir: p.dir === 'L' ? 'L' : 'R' });
  }
  return {
    id: id ?? '', name: name || 'Untitled Circuit', author: author || 'anon', version: 2, pieces,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    ...(raw.difficulty ? { difficulty: raw.difficulty as TrackDefinition['difficulty'] } : {}),
    ...(blurb ? { blurb } : {}),
    ...(typeof raw.startHeadingDeg === 'number' ? { startHeadingDeg: raw.startHeadingDeg } : {}),
  };
}
function resolveTrack(payload: { trackId?: unknown; trackDef?: unknown }, viewerHash: string | null = null, isAdmin = false): TrackDefinition | null {
  if (payload.trackDef !== undefined) {
    const def = sanitizeTrack(payload.trackDef);
    if (!def) return null;
    return fullValidation(def).ok ? def : null;
  }
  const trackId = typeof payload.trackId === 'string' ? payload.trackId : undefined;
  // A registry track addressed by id is only raceable when visible to the
  // caller (approved for everyone; own/admin for the rest) — moderation
  // must not be bypassable by guessing an id. (Listing-driven clients send
  // trackDef, which is validated above whatever the status.)
  const reg = trackId ? registry.get(trackId) : undefined;
  const regVisible = reg && (isAdmin || reg.status === 'approved' || (!!viewerHash && reg.ownerHash === viewerHash));
  return officialTracks().find((t) => t.id === trackId)
    ?? (regVisible ? reg?.def : undefined)
    ?? officialTracks()[0];
}
function registerTrack(def: TrackDefinition, ownerHash: string, isAdmin = false): PublishedTrack {
  const existing = registry.get(def.id);
  const now = Date.now();
  const entry: PublishedTrack = {
    def,
    ownerHash,
    plays: existing?.plays ?? 0,
    publishedAt: existing?.publishedAt ?? now,
    // New submissions wait in the moderation queue; admins publish straight
    // to approved. Re-publishing own track bumps the version and (outside
    // admin) sends content back through pending, even if it was approved.
    status: isAdmin ? 'approved' : 'pending',
    submittedAt: now,
    updatedAt: now,
    version: existing ? existing.version + 1 : 1,
    ratingSum: existing?.ratingSum ?? 0,
    ratingCount: existing?.ratingCount ?? 0,
    ratings: existing?.ratings ?? {},
    reports: existing?.reports ?? 0,
  };
  registry.set(def.id, entry);
  saveRegistry();
  return entry;
}
/** Fresh server-generated track id, collision-checked against the registry. */
function freshTrackId(): string {
  let id = '';
  do { id = `pub-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`; } while (registry.has(id));
  return id;
}

const httpServer = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, rooms: rooms.size })); return; }
  res.writeHead(404); res.end();
});
const io = new Server(httpServer, { cors: { origin: '*' }, maxHttpBufferSize: 256_000 });

// Last-resort backstop: per-handler safe() wrappers should catch everything
// reachable from socket events; this keeps an unexpected throw in a timer
// from taking every room down with the process.
process.on('uncaughtException', (e) => { console.error('[apexslots] uncaughtException (contained)', e); });

function makeCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function publicRoom(room: Room, selfSocketId?: string) {
  return {
    code: room.code,
    hostId: room.hostId,
    laps: room.laps,
    weather: room.weather,
    pitRule: room.pitRule,
    trackName: room.track.name,
    trackId: room.track.id,
    seats: room.seats.map((s, i) => ({
      slot: i, name: s.name, color: s.color, ready: s.ready,
      connected: !!s.socketId, isAI: s.isAI,
      you: !!selfSocketId && s.socketId === selfSocketId,
    })),
  };
}

function emitLobby(room: Room) {
  for (const seat of room.seats) {
    if (seat.socketId) io.to(seat.socketId).emit('lobby', publicRoom(room, seat.socketId));
  }
}

/** race-start payload for one recipient (seat slot, or -1 for a spectator). */
function raceStartPayload(room: Room, mySlot: number) {
  return {
    code: room.code,
    track: room.track,
    laps: room.laps,
    weather: room.weather,
    pitRule: room.pitRule,
    carIds: room.seats.map((s) => s.carId),
    grid: room.seats.map((s) => ({ name: s.name, color: s.color, isAI: s.isAI || !s.socketId, body: s.bodyId, stats: seatStats(s) })),
    mySlot,
    myCarId: mySlot >= 0 ? (room.seats[mySlot]?.carId ?? null) : null,
  };
}

/** Immediate full snapshot for a (re)joining socket — late-join path. */
function snapshotPayload(room: Room) {
  return room.sim ? { tick: room.sim.time, cars: room.sim.snapshot(), standings: room.sim.standings().map((c) => c.id) } : null;
}

/**
 * Seat-bound resume (Session 4): a human seat belongs to the handshake
 * ownerId (stored only as a server-side hash), not to one socket id, so a
 * dropped client can reclaim the SAME seat on a fresh socket. Preference:
 * a cleanly disconnected seat, then a zombie seat (stale socket id no
 * longer connected), then — only for an explicit rejoin-room — a live seat
 * whose old socket is taken over (kicked). join-room never steals a live
 * seat, so a second window of the same install can still join normally.
 */
function findResumableSeat(room: Room, ownerHash: string | null, allowLiveTakeover: boolean): Seat | undefined {
  if (!ownerHash) return undefined;
  const mine = room.seats.filter((s) => s.ownerHash === ownerHash);
  return mine.find((s) => !s.socketId)
    ?? mine.find((s) => !!s.socketId && !io.sockets.sockets.has(s.socketId))
    ?? (allowLiveTakeover ? mine.find((s) => !!s.socketId) : undefined);
}

/**
 * Bind a seat to a (new) socket: join the room channel, drop the AI driver
 * and stale leased input for that car, restore host rights if this seat
 * still owns them and no host transfer happened while it was away, and
 * kick any superseded old socket. Assignment happens BEFORE the kick so
 * the old socket's disconnect handler finds no seat pointing at it.
 */
function bindSeatToSocket(room: Room, socket: Socket, seat: Seat) {
  const wasHostSeat = !!seat.ownerHash && room.hostOwnerHash === seat.ownerHash;
  const hostSocketAlive = room.seats.some((s) => s !== seat && s.socketId === room.hostId);
  const oldSocketId = seat.socketId;
  seat.socketId = socket.id;
  seat.isAI = false;
  seat.ready = room.state === 'lobby' ? false : true;
  if (seat.carId) {
    room.drivers.delete(seat.carId);
    room.inputs.delete(seat.carId);
    room.inputAt.delete(seat.carId);
    room.laneEdges.delete(seat.carId);
  }
  if (wasHostSeat && !hostSocketAlive) room.hostId = socket.id;
  socket.join(room.code);
  if (oldSocketId && oldSocketId !== socket.id) io.sockets.sockets.get(oldSocketId)?.disconnect(true);
}

/**
 * Resume payloads for a rebound seat. Always includes the race-start /
 * room-joined handshake (same shape as startRace) so a Lobby-context
 * reconnect — e.g. the drop spanned the race-start broadcast — can still
 * transition into the race; an in-place GameCanvas rejoin has no
 * race-start listener (Lobby offs its handlers on unmount) and simply
 * consumes the snapshot stream / results replay.
 */
function emitResumePayloads(room: Room, socket: Socket, seat: Seat) {
  const slot = room.seats.indexOf(seat);
  socket.emit('room-rejoined', {
    code: room.code, playerId: socket.id, mySlot: slot, myCarId: seat.carId, spectating: false,
  });
  if (room.state === 'finished') {
    socket.emit('room-joined', { code: room.code, playerId: socket.id });
    socket.emit('race-start', raceStartPayload(room, slot));
    const replay = retainedResultsPayload(room);
    if (replay) socket.emit('race-finished', replay);
    return;
  }
  if (room.sim) {
    socket.emit('race-start', raceStartPayload(room, slot));
    const snap = snapshotPayload(room);
    if (snap) socket.emit('snapshot', snap);
    return;
  }
  socket.emit('room-joined', { code: room.code, playerId: socket.id });
  emitLobby(room);
}

function addHumanSeat(room: Room, socketId: string, name: unknown, levels: [number, number, number, number], bodyId: string, ownerHash: string | null = null): boolean {
  if (room.seats.filter((s) => s.socketId).length >= MAX_PLAYERS) return false;
  const slot = room.seats.findIndex((s) => !s.socketId && s.isAI);
  // A dropped human seat is preserved for resume, never reused here — and
  // with all six slots taken there is nowhere to put a seventh car.
  if (slot < 0 && room.seats.length >= MAX_PLAYERS) return false;
  const seat: Seat = {
    socketId, ownerHash, name: cleanName(name, `Player ${room.seats.length + 1}`),
    color: COLORS[room.seats.length % COLORS.length],
    levels, bodyId, ready: false, carId: null, isAI: false,
  };
  if (slot >= 0) room.seats[slot] = seat; else room.seats.push(seat);
  return true;
}

function fillBots(room: Room, target: number) {
  while (room.seats.length < Math.min(MAX_PLAYERS, target)) {
    const i = room.seats.length;
    room.seats.push({
      socketId: null, ownerHash: null, name: BOT_NAMES[i % BOT_NAMES.length], color: COLORS[i % COLORS.length],
      levels: [2, 2, 2, 2], bodyId: 'studio-gt', ready: true, carId: null, isAI: true,
    });
  }
}

function startRace(room: Room) {
  const reg = registry.get(room.track.id);
  if (reg) { reg.plays++; saveRegistry(); scheduleBroadcastTracks(); }
  let spline: TrackSpline;
  try {
    spline = new TrackSpline(room.track);
  } catch {
    io.to(room.code).emit('error-msg', 'That track failed validation on the server.');
    return;
  }
  const sim = new RaceSim(spline, { laps: room.laps, weather: room.weather, pitRule: room.pitRule });
  room.drivers.clear();
  room.inputs.clear();
  room.inputAt.clear();
  room.progress.clear();
  room.seats.forEach((seat, i) => {
    const stats = seatStats(seat);
    const car = sim.addCar(seat.name, seat.color, stats, seat.isAI || !seat.socketId, i);
    seat.carId = car.id;
    if (!seat.socketId || seat.isAI) room.drivers.set(car.id, new AiDriver(0.72 + Math.random() * 0.26, (i + 1) * 2654435761));
  });
  room.sim = sim;
  room.state = 'racing';
  room.results = null;
  // Shared 3.2 s countdown on every client: the clock starts together.
  setTimeout(() => { if (room.sim === sim && !sim.started) sim.start(); }, 3200);
  room.seats.forEach((seat, slot) => {
    const payload = {
      code: room.code,
      track: room.track,
      laps: room.laps,
      weather: room.weather,
      pitRule: room.pitRule,
      carIds: room.seats.map((s) => s.carId),
      grid: room.seats.map((s) => ({ name: s.name, color: s.color, isAI: s.isAI || !s.socketId, body: s.bodyId, stats: seatStats(s) })),
      mySlot: slot,
      myCarId: seat.carId,
    };
    if (seat.socketId) io.to(seat.socketId).emit('race-start', payload);
  });

  const STEP = 1 / 60;
  let acc = 0;
  let last = Date.now();
  let snapshotAt = 0;
  room.timer = setInterval(() => {
    if (!room.sim) return;
    const now = Date.now();
    acc += Math.min(0.25, (now - last) / 1000);
    last = now;
    while (acc >= STEP) {
      // AI takeover for disconnected seats
      for (const seat of room.seats) {
        if (seat.carId && !seat.socketId && !room.drivers.has(seat.carId)) {
          room.drivers.set(seat.carId, new AiDriver(0.85, 777000 + room.seats.indexOf(seat) * 131));
        }
      }
      const inputs = new Map<string, CarInput>();
      for (const car of sim.cars) {
        const driver = room.drivers.get(car.id);
        if (driver) {
          inputs.set(car.id, driver.drive(sim, car, STEP));
        } else {
          // Input lease: pause/tab-hide/network loss must not latch the
          // last throttle — stale inputs decay to neutral after 150ms.
          const fresh = room.inputAt.has(car.id) && now - room.inputAt.get(car.id)! <= INPUT_LEASE_MS;
          const inp = fresh ? (room.inputs.get(car.id) ?? IDLE_INPUT) : IDLE_INPUT;
          const lc = room.laneEdges.has(car.id);
          if (lc) room.laneEdges.delete(car.id);
          inputs.set(car.id, { ...inp, laneChange: lc });
        }
      }
      sim.step(STEP, inputs);
      acc -= STEP;
    }
    // DNF timeout: a car making no progress (idle human, stuck) is retired
    // so the race can finish instead of leaking the room forever.
    if (sim.started) {
      for (const car of sim.cars) {
        if (car.finished || car.dnf) continue;
        const prev = room.progress.get(car.id);
        if (!prev || prev.s !== car.s || prev.lap !== car.lap) {
          room.progress.set(car.id, { s: car.s, lap: car.lap, at: now });
        } else if (now - prev.at > DNF_AFTER_MS) {
          sim.markDnf(car);
        }
      }
    }
    const events = sim.drainEvents();
    if (events.length) io.to(room.code).emit('race-events', events);
    if (now - snapshotAt > 55) { // ~18 Hz snapshots
      snapshotAt = now;
      io.to(room.code).emit('snapshot', { tick: sim.time, cars: sim.snapshot(), standings: sim.standings().map((c) => c.id) });
    }
    if (sim.finished) {
      room.state = 'finished';
      room.results = sim.snapshot();
      io.to(room.code).emit('race-finished', {
        cars: room.results,
        standings: sim.standings().map((c) => c.id),
        hostId: room.hostId,
        code: room.code,
      });
      // Nobody left to show results/rematch to: close the room outright.
      if (room.seats.every((s) => !s.socketId)) closeRoom(room);
      else stopRoom(room);
    }
  }, 16);
}

function stopRoom(room: Room) {
  if (room.timer) { clearInterval(room.timer); room.timer = null; }
}

/** Authoritative results payload from retained post-finish snapshots. */
function retainedResultsPayload(room: Room) {
  if (!room.results) return null;
  const standings = [...room.results]
    .sort((a, b) => ((a.finishPosition ?? Number.MAX_SAFE_INTEGER) - (b.finishPosition ?? Number.MAX_SAFE_INTEGER))
      || (b.lap - a.lap) || (b.s - a.s))
    .map((c) => c.id);
  return { cars: room.results, standings, hostId: room.hostId, code: room.code };
}

/** Fully retire a room: stop the sim, drop all state, leave the registry. */
function closeRoom(room: Room) {
  stopRoom(room);
  room.state = 'closed';
  room.sim = null;
  room.results = null;
  room.drivers.clear();
  room.inputs.clear();
  room.inputAt.clear();
  room.progress.clear();
  room.laneEdges.clear();
  rooms.delete(room.code);
}

io.on('connection', (socket) => {
  let myRoom: Room | null = null;
  socket.data.ownerHash = tokenHash((socket.handshake.auth as { ownerId?: unknown } | undefined)?.ownerId);
  socket.data.isAdmin = isAdminHash(socket.data.ownerHash);
  socket.emit('published-tracks', publishedListFor(socket.data.ownerHash, socket.data.isAdmin === true));

  // Error boundary: a malformed payload must never crash the process.
  const safe = <A extends unknown[]>(event: string, fn: (...args: A) => void) => socket.on(event, (...args: A) => {
    try { fn(...args); } catch (e) {
      console.error(`[apexslots] handler '${event}' failed`, e);
      try { socket.emit('error-msg', 'Invalid request.'); } catch { /* socket gone */ }
    }
  });
  const publishTimes: number[] = [];
  const reportTimes: number[] = [];
  const rateTimes: number[] = [];

  safe('create-room', (raw: unknown) => {
    if (!isRecord(raw)) { socket.emit('error-msg', 'Invalid room data.'); return; }
    const weather = validWeather(raw.weather);
    const laps = validLaps(raw.laps);
    const pitRule = validPitRule(raw.pitRule);
    const levels = raw.levels === undefined ? [0, 0, 0, 0] as [number, number, number, number] : validLevels(raw.levels);
    if (!weather || laps === null || !levels || pitRule === null) { socket.emit('error-msg', 'Invalid room options (weather/laps/upgrades).'); return; }
    const track = resolveTrack(raw, (socket.data.ownerHash as string | null) ?? null, socket.data.isAdmin === true);
    if (!track) { socket.emit('error-msg', 'That custom track failed validation on the server.'); return; }
    const room: Room = {
      code: makeCode(), hostId: socket.id, hostOwnerHash: (socket.data.ownerHash as string | null) ?? null,
      seats: [{
        socketId: socket.id, ownerHash: (socket.data.ownerHash as string | null) ?? null,
        name: cleanName(raw.name, 'Player 1'),
        color: COLORS[0], levels, bodyId: validBodyId(raw.bodyId),
        ready: false, carId: null, isAI: false,
      }],
      track, laps, weather, pitRule,
      state: 'lobby', public: false, results: null,
      sim: null, drivers: new Map(), inputs: new Map(), inputAt: new Map(), progress: new Map(), laneEdges: new Set(),
      timer: null, startedAt: 0,
    };
    rooms.set(room.code, room);
    myRoom = room;
    socket.join(room.code);
    socket.emit('room-created', { code: room.code, playerId: socket.id });
    emitLobby(room);
  });

  safe('join-room', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const levels = payload.levels === undefined ? [0, 0, 0, 0] as [number, number, number, number] : validLevels(payload.levels);
    if (!levels) { socket.emit('error-msg', 'Invalid upgrade levels.'); return; }
    const code = validRoomCode(payload.code);
    if (!code) { socket.emit('error-msg', INVALID_CODE_MSG); return; }
    const room = rooms.get(code);
    if (!room) { socket.emit('error-msg', INVALID_CODE_MSG); return; }
    // Seat-bound resume first (Session 4): a returning client whose
    // handshake ownerId owns a disconnected seat in this room reclaims
    // THAT seat (same slot/car) instead of spectating or taking a new one.
    const resumable = findResumableSeat(room, (socket.data.ownerHash as string | null) ?? null, false);
    if (resumable) {
      if (myRoom && myRoom !== room) socket.leave(myRoom.code);
      myRoom = room;
      bindSeatToSocket(room, socket, resumable);
      emitResumePayloads(room, socket, resumable);
      if (room.sim || room.state === 'finished') emitLobby(room);
      return;
    }
    // Finished room: replay the retained authoritative results immediately
    // instead of trapping the spectator on a dead race screen.
    if (room.state === 'finished') {
      socket.join(room.code);
      myRoom = room;
      socket.emit('room-joined', { code: room.code, playerId: socket.id, spectating: true });
      socket.emit('race-start', raceStartPayload(room, -1));
      const replay = retainedResultsPayload(room);
      if (replay) socket.emit('race-finished', replay);
      return;
    }
    // Spectator join: races in progress accept unlimited viewers (spec §3.1).
    // They receive the same snapshot stream; they just don't drive a car.
    if (room.sim) {
      socket.join(room.code);
      myRoom = room;
      socket.emit('room-joined', { code: room.code, playerId: socket.id, spectating: true });
      socket.emit('race-start', raceStartPayload(room, -1));
      const snap = snapshotPayload(room);
      if (snap) socket.emit('snapshot', snap);
      return;
    }
    if (room.seats.filter((s) => s.socketId).length >= MAX_PLAYERS) { socket.emit('error-msg', 'That room is full (6 racers max).'); return; }
    const slot = room.seats.findIndex((s) => !s.socketId && s.isAI);
    if (slot < 0 && room.seats.length >= MAX_PLAYERS) { socket.emit('error-msg', 'That room is full (6 racers max).'); return; }
    const seat: Seat = {
      socketId: socket.id, ownerHash: (socket.data.ownerHash as string | null) ?? null,
      name: cleanName(payload.name, `Player ${room.seats.length + 1}`),
      color: COLORS[room.seats.length % COLORS.length],
      levels, bodyId: validBodyId(payload.bodyId), ready: false, carId: null, isAI: false,
    };
    if (slot >= 0) room.seats[slot] = seat; else room.seats.push(seat);
    myRoom = room;
    socket.join(room.code);
    socket.emit('room-joined', { code: room.code, playerId: socket.id });
    emitLobby(room);
  });

  // Seat-bound reconnect (Session 4): a client whose socket dropped
  // mid-session reconnects on a NEW socket id; it reclaims its original
  // seat here (matched by handshake ownerId hash) via the same late-join
  // snapshot path spectators use. Spectators (no seat) may rejoin the
  // room channel the same way by flagging `spectator: true`.
  safe('rejoin-room', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const code = validRoomCode(payload.code);
    if (!code) { socket.emit('error-msg', INVALID_CODE_MSG); return; }
    const room = rooms.get(code);
    if (!room) { socket.emit('error-msg', INVALID_CODE_MSG); return; }
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    const seat = findResumableSeat(room, ownerHash, true);
    if (seat) {
      if (myRoom && myRoom !== room) socket.leave(myRoom.code);
      myRoom = room;
      bindSeatToSocket(room, socket, seat);
      emitResumePayloads(room, socket, seat);
      if (room.sim || room.state === 'finished') emitLobby(room);
      return;
    }
    if (payload.spectator === true) {
      if (myRoom && myRoom !== room) socket.leave(myRoom.code);
      myRoom = room;
      socket.join(room.code);
      socket.emit('room-rejoined', { code: room.code, playerId: socket.id, mySlot: -1, myCarId: null, spectating: true });
      if (room.state === 'finished') {
        const replay = retainedResultsPayload(room);
        if (replay) socket.emit('race-finished', replay);
      } else if (room.sim) {
        const snap = snapshotPayload(room);
        if (snap) socket.emit('snapshot', snap);
      } else {
        socket.emit('lobby', publicRoom(room, socket.id));
      }
      return;
    }
    socket.emit('error-msg', ownerHash
      ? 'Rejoin failed: no disconnected seat for this client in that room.'
      : 'Rejoin failed: reconnect needs a client identity — your seat cannot be resumed anonymously.');
  });

  // Public quick-match (spec §3.1): drop into the first open lobby, or open
  // one and auto-fill with racers after a short wait so nobody queues forever.
  safe('quick-match', (raw: unknown) => {
    const payload: Record<string, unknown> = isRecord(raw) ? raw : {};
    const weather = validWeather(payload.weather);
    const laps = validLaps(payload.laps);
    const pitRule = validPitRule(payload.pitRule);
    const levels = payload.levels === undefined ? [0, 0, 0, 0] as [number, number, number, number] : validLevels(payload.levels);
    if (!weather || laps === null || !levels || pitRule === null) { socket.emit('error-msg', 'Invalid match options (weather/laps/upgrades).'); return; }
    const name = cleanName(payload.name, 'Player');
    const open = [...rooms.values()].find((r) => r.state === 'lobby' && r.public && !r.sim && r.seats.length < MAX_PLAYERS);
    let room: Room;
    let created = false;
    if (open && addHumanSeat(open, socket.id, name, levels, validBodyId(payload.bodyId), (socket.data.ownerHash as string | null) ?? null)) {
      room = open;
    } else {
      const pool = [...officialTracks(), ...[...registry.values()].filter((e) => e.status === 'approved').map((e) => e.def)];
      room = {
        code: makeCode(), hostId: socket.id, hostOwnerHash: (socket.data.ownerHash as string | null) ?? null,
        seats: [{ socketId: socket.id, ownerHash: (socket.data.ownerHash as string | null) ?? null, name, color: COLORS[0], levels, bodyId: validBodyId(payload.bodyId), ready: true, carId: null, isAI: false }],
        track: pool[Math.floor(Math.random() * pool.length)],
        laps, weather, pitRule,
        state: 'lobby', public: true, results: null,
        sim: null, drivers: new Map(), inputs: new Map(), inputAt: new Map(), progress: new Map(), laneEdges: new Set(),
        timer: null, startedAt: 0,
      };
      rooms.set(room.code, room);
      created = true;
    }
    myRoom = room;
    socket.join(room.code);
    socket.emit(created ? 'room-created' : 'room-joined', { code: room.code, playerId: socket.id });
    emitLobby(room);
    if (created) {
      setTimeout(() => {
        if (rooms.get(room.code) === room && !room.sim) {
          fillBots(room, MAX_PLAYERS);
          emitLobby(room);
          startRace(room);
        }
      }, 7000);
    }
  });

  safe('set-ready', (ready: unknown) => {
    // Boolean only: truthy strings/numbers ('false', 1) must not flip the seat.
    if (!myRoom || typeof ready !== 'boolean') return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (seat) { seat.ready = ready; emitLobby(myRoom); }
  });

  safe('add-bots', (count: unknown) => {
    if (!myRoom || myRoom.hostId !== socket.id) return;
    const n = typeof count === 'number' && Number.isFinite(count) ? Math.trunc(count) : 2;
    fillBots(myRoom, Math.min(MAX_PLAYERS, Math.max(2, n)));
    emitLobby(myRoom);
  });

  safe('set-track', (payload: unknown) => {
    if (!myRoom || myRoom.hostId !== socket.id || myRoom.sim) return;
    const norm = typeof payload === 'string' ? { trackId: payload } : (isRecord(payload) ? payload : {});
    const t = resolveTrack(norm, (socket.data.ownerHash as string | null) ?? null, socket.data.isAdmin === true);
    if (t) { myRoom.track = t; emitLobby(myRoom); }
    else socket.emit('error-msg', 'That custom track failed validation on the server.');
  });

  // ── Published-track registry (Hub sharing) ──
  safe('publish-track', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    // Rate-limit publishes: each one rewrites the registry file.
    const now = Date.now();
    while (publishTimes.length && now - publishTimes[0] > 60_000) publishTimes.shift();
    if (publishTimes.length >= 10) { socket.emit('publish-result', { ok: false, error: 'Publishing too fast — try again shortly.' }); return; }
    publishTimes.push(now);
    // Ownership comes only from the handshake token — payload owner fields
    // are ignored (they were broadcast publicly under the old scheme).
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    if (!ownerHash) { socket.emit('publish-result', { ok: false, error: 'Connect with a client identity to publish tracks.' }); return; }
    const def = sanitizeTrack(payload.track);
    if (!def) { socket.emit('publish-result', { ok: false, error: 'Malformed track data.' }); return; }
    // Server id policy: a client id is honoured only if well-formed, not an
    // official id, and either free or already owned by this caller. Anything
    // else gets a fresh server id — overwriting someone else's track is
    // impossible even if you know its id and def.
    const existing = def.id ? registry.get(def.id) : undefined;
    const idOk = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(def.id) && !def.id.startsWith('official-');
    if (!idOk || (existing && existing.ownerHash !== ownerHash)) def.id = freshTrackId();
    if (!existing && registry.size >= MAX_TRACKS) { socket.emit('publish-result', { ok: false, error: 'Track registry is full.' }); return; }
    const v = fullValidation(def);
    if (!v.ok) {
      socket.emit('publish-result', { ok: false, error: v.issues[0] ?? 'Track failed validation.' });
      return;
    }
    const entry = registerTrack(def, ownerHash, isAdminHash(ownerHash));
    socket.emit('publish-result', { ok: true, id: def.id, status: entry.status, version: entry.version });
    broadcastTracks();
  });

  safe('delete-track', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) return;
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    if (!ownerHash || entry.ownerHash !== ownerHash) {
      socket.emit('error-msg', 'You can only delete your own published tracks.');
      return;
    }
    registry.delete(entry.def.id);
    saveRegistry();
    broadcastTracks();
  });

  // Real ratings: one vote per owner hash, integer stars clamped 1..5.
  // Anonymous callers (no handshake token) cannot rate, and a track can only
  // be rated when visible to the caller (approved, own, or admin).
  safe('rate-track', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const fail = (error: string) => socket.emit('rate-result', { ok: false, error });
    // Rate-limited like publish/report (10/min per socket).
    const now = Date.now();
    while (rateTimes.length && now - rateTimes[0] > 60_000) rateTimes.shift();
    if (rateTimes.length >= 10) { fail('Rating too fast — try again shortly.'); return; }
    rateTimes.push(now);
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    if (!ownerHash) { fail('Connect with a client identity to rate tracks.'); return; }
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) { fail('Unknown track.'); return; }
    if (!(isAdminHash(ownerHash) || entry.status === 'approved' || entry.ownerHash === ownerHash)) {
      fail('That track is not available to rate.'); return;
    }
    if (typeof payload.stars !== 'number' || !Number.isFinite(payload.stars)) { fail('Stars must be a number from 1 to 5.'); return; }
    const stars = Math.min(5, Math.max(1, Math.trunc(payload.stars)));
    const prev = entry.ratings[ownerHash];
    if (prev === undefined) {
      entry.ratings[ownerHash] = stars;
      entry.ratingCount++;
      entry.ratingSum += stars;
    } else {
      entry.ratings[ownerHash] = stars; // re-rate adjusts the existing vote in place
      entry.ratingSum += stars - prev;
    }
    saveRegistry();
    socket.emit('rate-result', { ok: true, id: entry.def.id, stars, ratingSum: entry.ratingSum, ratingCount: entry.ratingCount });
    scheduleBroadcastTracks();
  });

  // Moderation (admin only — see ADMIN_HASH): approve/reject/hide/unhide.
  // Unhide restores a hidden track to 'approved'.
  safe('moderate-track', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const fail = (error: string) => socket.emit('moderate-result', { ok: false, error });
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    if (!isAdminHash(ownerHash)) { fail('Admin access required.'); return; }
    const action = payload.action;
    if (action !== 'approve' && action !== 'reject' && action !== 'hide' && action !== 'unhide') {
      fail('Invalid moderation action.'); return;
    }
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) { fail('Unknown track.'); return; }
    entry.status = action === 'approve' || action === 'unhide' ? 'approved' : action === 'reject' ? 'rejected' : 'hidden';
    entry.updatedAt = Date.now();
    saveRegistry();
    socket.emit('moderate-result', { ok: true, id: entry.def.id, status: entry.status });
    broadcastTracks();
  });

  // Reports flag a track for admins; rate-limited like publishes (10/min).
  safe('report-track', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const fail = (error: string) => socket.emit('report-result', { ok: false, error });
    const now = Date.now();
    while (reportTimes.length && now - reportTimes[0] > 60_000) reportTimes.shift();
    if (reportTimes.length >= 10) { fail('Reporting too fast — try again shortly.'); return; }
    reportTimes.push(now);
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) { fail('Unknown track.'); return; }
    entry.reports++;
    saveRegistry();
    socket.emit('report-result', { ok: true, id: entry.def.id, reports: entry.reports });
    scheduleBroadcastTracks();
  });

  safe('start-race', () => {
    if (!myRoom || myRoom.hostId !== socket.id || myRoom.sim) return;
    if (myRoom.seats.length < 2) { fillBots(myRoom, 4); }
    startRace(myRoom);
  });

  // Inputs only — the client never claims a position (spec §3.2 anti-cheat).
  safe('input', (raw: unknown) => {
    if (!isRecord(raw) || !myRoom?.sim) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (!seat?.carId) return;
    const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0; };
    myRoom.inputs.set(seat.carId, { throttle: num(raw.throttle), brake: num(raw.brake), laneChange: false });
    myRoom.inputAt.set(seat.carId, Date.now());
    if (raw.laneChange === true) myRoom.laneEdges.add(seat.carId);
  });

  safe('reset-request', () => {
    if (!myRoom?.sim) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    const car = seat?.carId ? myRoom.sim.cars.find((c) => c.id === seat.carId) : undefined;
    if (car) myRoom.sim.resetCar(car);
  });

  // Rematch (Session 4): host resets a finished room back to lobby state
  // (same seats). Success is fanned out to EVERY room member (seats and
  // spectators) as 'rematch-reset' so non-hosts auto-transition to the
  // lobby instead of stranding on the results screen; guard failures are
  // surfaced to the requester (error-msg, plus a socket ack if asked).
  safe('rematch', (ack?: unknown) => {
    const reply = (p: { ok: boolean; error?: string }) => {
      if (typeof ack === 'function') (ack as (payload: unknown) => void)(p);
    };
    const fail = (error: string) => { socket.emit('error-msg', error); reply({ ok: false, error }); };
    if (!myRoom) { fail('Rematch failed: you are not in a room.'); return; }
    if (myRoom.hostId !== socket.id) { fail('Rematch failed: only the host can start a rematch.'); return; }
    if (myRoom.state !== 'finished') { fail('Rematch failed: the race has not finished yet.'); return; }
    myRoom.sim = null;
    myRoom.results = null;
    myRoom.state = 'lobby';
    myRoom.drivers.clear();
    myRoom.inputs.clear();
    myRoom.inputAt.clear();
    myRoom.progress.clear();
    myRoom.laneEdges.clear();
    for (const seat of myRoom.seats) {
      seat.carId = null;
      seat.ready = seat.isAI || !seat.socketId;
    }
    emitLobby(myRoom);
    io.to(myRoom.code).emit('rematch-reset', { code: myRoom.code });
    reply({ ok: true });
  });

  // A spectator who joined a finished room asks for the retained results
  // once its listener is mounted (the join-time replay can race mounting).
  safe('request-results', () => {
    if (!myRoom || myRoom.state !== 'finished') return;
    const replay = retainedResultsPayload(myRoom);
    if (replay) socket.emit('race-finished', replay);
  });

  // A returning client (same socket, back-to-lobby after rematch) asks for
  // the current lobby state instead of joining as a new seat.
  safe('request-lobby', () => {
    if (!myRoom) return;
    if (myRoom.seats.some((s) => s.socketId === socket.id)) emitLobby(myRoom);
  });

  safe('disconnect', () => {
    if (!myRoom) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (seat) {
      seat.socketId = null;
      // Keep isAI=false on a human seat: the seat stays resumable by its
      // ownerHash (rejoin-room / join-room), the lobby shows "AI
      // takeover", and the race timer drives the car with AI while
      // socketless (genuinely absent seats stay AI-driven indefinitely).
      seat.ready = true;
    }
    // Empty lobby (whoever left last): retire the room, host or not.
    if (myRoom.state === 'lobby' && myRoom.seats.every((s) => !s.socketId)) {
      closeRoom(myRoom);
      return;
    }
    // Host migration: next connected human inherits host rights (hostId
    // and its owner entitlement move together; a seat that later rejoins
    // only regains host rights if no transfer happened while it was away).
    if (myRoom.hostId === socket.id) {
      const next = myRoom.seats.find((s) => s.socketId);
      if (next?.socketId) { myRoom.hostId = next.socketId; myRoom.hostOwnerHash = next.ownerHash; }
      else if (myRoom.state === 'finished') { closeRoom(myRoom); return; }
      // Racing with nobody connected: AI takeover runs the race out and
      // the finish path closes the room.
    }
    emitLobby(myRoom);
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`[apexslots] authoritative server on ${HOST ?? '*'}:${PORT}`);
});
