// ── Apex Slots authoritative game server (spec §3.2) ──────────────────────
// Node + Socket.io. The server owns the RaceSim for every room: clients send
// inputs only (throttle / brake / lane-change edge), the server validates
// speeds implicitly by simulating, and broadcasts state snapshots at 18 Hz.
// Players who drop out are taken over by AI drivers so races never stall.

import { createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

/** Positive-integer env cap (APEX_MAX_*): invalid values fail loudly at boot. */
function envCap(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`[apexslots] invalid ${name} "${raw}": expected a positive integer`);
    process.exit(1);
  }
  return parsed;
}
// Admission caps (Session 6): identities are self-minted, so the only abuse
// bounds that survive reconnects are global and per-IP, never per-socket.
//
// Default review (Phase 1) — 24 sockets/IP and 30/min per IP bucket are
// DELIBERATELY unchanged: a legitimate client holds one socket per tab, so
// 24 covers a large household/shared NAT plus stray tabs while still
// capping one IP's Sybil flood at 24 of the global 1000 sockets, and
// 30/min per kind is far above human-paced publish/rate/report/room/rejoin
// rates (the per-socket 10/min layer stays stricter for a single
// connection). Operators with a known large NAT behind one public address
// (school, LAN event, café) may raise these via the APEX_* env vars below,
// accepting the weaker per-IP abuse bound — see README "Operations".
const MAX_ROOMS = envCap('APEX_MAX_ROOMS', 200);
const MAX_SOCKETS = envCap('APEX_MAX_SOCKETS', 1000);
const MAX_SOCKETS_PER_IP = envCap('APEX_MAX_SOCKETS_PER_IP', 24);
// Forwarded client-IP headers are spoofable unless a trusted local proxy
// terminates in front of us AND overwrites them; deploy.sh sets this only
// when the game server binds loopback. Never enable it on a publicly bound
// server — direct clients could then forge X-Real-IP/X-Forwarded-For.
const TRUST_PROXY = process.env.APEX_TRUST_PROXY === '1' || process.env.APEX_TRUST_PROXY === 'true';
if (TRUST_PROXY && HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
  console.error('[apexslots] WARNING: APEX_TRUST_PROXY is on but HOST is not loopback — forwarded headers are trusted, so direct clients can spoof per-IP identity. Bind loopback behind the local proxy (deploy.sh does this).');
}
const MAX_PLAYERS = 6; // spec §3.1 — six lanes, six racers
const INPUT_LEASE_MS = 150; // no fresh input within this window → neutral (pause/network loss must not latch throttle)
const DNF_AFTER_MS = 30_000; // no progress (s/lap) for this long → DNF, so an idle car can't block the race forever
// Empty-room grace (Phase 2): a lobby/finished room whose last seated socket
// DROPS is retained this long instead of closing instantly, so the dropped
// owner can still reclaim their seat (the solo-host lobby rejoin was dead
// because the room vanished with the drop). Grace rooms stay in `rooms`, so
// they count against MAX_ROOMS and their code cannot be reissued. Joining /
// rejoining / starting a race cancels the timer. Intentional switches
// (detachFromCurrentRoom) still close an abandoned lobby immediately.
const ROOM_GRACE_MS = envCap('APEX_ROOM_GRACE_MS', 60_000);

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
  graceTimer: NodeJS.Timeout | null; // empty-room grace countdown (lobby/finished, Phase 2)
  rematchPending: boolean; // finished→lobby rematch reset awaiting replay to rejoiners (Phase 2)
  startedAt: number;
}

const rooms = new Map<string, Room>();
const COLORS = ['#e3402e', '#2e7fe3', '#f2b705', '#37b24d', '#9b59d0', '#ff7a1a'];

// ── Per-IP admission (Session 6) ────────────────────────────────────────────
// Per-socket buckets reset on every reconnect and ownerIds are self-minted,
// so publish/report/rate abuse controls must key on the client IP instead
// (the per-socket buckets stay as a second, stricter layer).
function normalizeIp(ip: string): string {
  let s = ip.trim().toLowerCase();
  if (s.startsWith('[')) { const end = s.indexOf(']'); if (end > 0) s = s.slice(1, end); }
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  return s.startsWith('::ffff:') ? s.slice('::ffff:'.length) : s;
}
function parseIpv4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}
/** Expand an IPv6 address (incl. embedded IPv4 tail) to 8 groups, or null. */
function ipv6Groups(raw: string): number[] | null {
  let s = raw;
  const embedded = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (embedded) {
    const v4 = parseIpv4(embedded[1]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, embedded.index)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const side = (t: string): number[] | null => {
    if (t === '') return [];
    const out: number[] = [];
    for (const g of t.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = side(halves[0]);
  const right = halves.length === 2 ? side(halves[1]) : null;
  if (!left || (halves.length === 2 && !right)) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - (right?.length ?? 0);
  if (missing < 0) return null;
  return [...left, ...Array(missing).fill(0), ...(right ?? [])];
}
function isValidIp(s: string): boolean {
  return parseIpv4(s) !== null || ipv6Groups(s) !== null;
}
/**
 * Bucket identity for an address. IPv6 is aggregated by /64: most networks
 * delegate a /64 (or a larger block carved into /64s) to one customer/site
 * and privacy-extension clients rotate addresses freely inside it, so
 * per-address accounting would be trivially bypassable. Trade-off: every
 * distinct user behind the same /64 genuinely shares one socket cap and
 * buckets (false sharing), e.g. a university /64 with many students —
 * operators in that situation raise the APEX_* caps. IPv4 is unchanged: it
 * has no comparable freely-rotatable delegation, and aggregating it would
 * punish unrelated customers of an ISP block.
 */
function aggregateIp(normalized: string): string {
  const v4 = parseIpv4(normalized);
  if (v4) return v4.join('.');
  const g = ipv6Groups(normalized);
  if (!g) return normalized;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff].join('.');
  }
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
}
function headerFirst(v: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(v) ? v.join(',') : v;
  const first = joined?.split(',')[0]?.trim();
  return first ? first : undefined;
}
function headerLast(v: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(v) ? v.join(',') : v;
  if (!joined) return undefined;
  const parts = joined.split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}
/**
 * Client-IP identity for admission accounting — the hop the LOCAL PROXY set,
 * never a client-controlled hop (Phase 1):
 * 1. Without APEX_TRUST_PROXY, forwarded headers are ignored entirely and
 *    the socket remote address is the identity.
 * 2. With it (loopback behind the deployed proxy only):
 *    a. X-Real-IP first — nginx sets it unconditionally to $remote_addr
 *       (proxy_set_header overwrites any client-sent value) and the Apache
 *       snippet overwrites it via RequestHeader; it is the proxy's own
 *       observation of its direct peer.
 *    b. Otherwise the LAST X-Forwarded-For entry — $proxy_add_x_forwarded_for
 *       (nginx) and mod_proxy (Apache) APPEND the real client IP, so the
 *       last hop is proxy-set; every earlier entry is client-supplied and
 *       spoofable. The first entry is never used.
 *    c. Otherwise the socket remote address (the proxy itself, typically
 *       loopback): proxied clients then share one bucket — fail-closed
 *       sharing, preferable to trusting forgeable headers. Operators must
 *       configure the proxy headers above for per-client identity.
 * Invalid header values are ignored (fall through to the next source).
 */
function clientIpOf(socket: Socket): string {
  const socketIp = normalizeIp(socket.handshake.address || 'unknown');
  if (!TRUST_PROXY) return aggregateIp(socketIp);
  const headers = socket.handshake.headers;
  const realIp = normalizeIp(headerFirst(headers['x-real-ip']) ?? '');
  if (realIp && isValidIp(realIp)) return aggregateIp(realIp);
  const xffIp = normalizeIp(headerLast(headers['x-forwarded-for']) ?? '');
  if (xffIp && isValidIp(xffIp)) return aggregateIp(xffIp);
  return aggregateIp(socketIp);
}
const socketsByIp = new Map<string, number>();
interface IpBuckets { publish: number[]; report: number[]; rate: number[]; room: number[]; rejoin: number[]; join: number[] }
const bucketsByIp = new Map<string, IpBuckets>();
const IP_LIMITS: Record<keyof IpBuckets, number> = {
  publish: envCap('APEX_IP_PUBLISH_PER_MIN', 30),
  report: envCap('APEX_IP_REPORT_PER_MIN', 30),
  rate: envCap('APEX_IP_RATE_PER_MIN', 30),
  room: envCap('APEX_IP_ROOM_PER_MIN', 30),
  rejoin: envCap('APEX_IP_REJOIN_PER_MIN', 30),
  // Plain (non-resume) joins — new lobby seat or spectator. Deliberately more
  // generous than the rejoin bucket (Phase 6): joining a room is a normal,
  // human-paced action (a handful per minute even for a busy household/NAT),
  // so this bound only stops spectator floods / room-code probing, never a
  // legitimate join. Seat-RESUME attempts via join-room are throttled by the
  // stricter shared 'rejoin' bucket instead (SECURITY-1), because each one is
  // a (code × owner) guess. Operators behind a large NAT raise it like the rest.
  join: envCap('APEX_IP_JOIN_PER_MIN', 60),
};
let lastBucketSweep = 0;
function sweepIpBuckets(now: number) {
  if (now - lastBucketSweep < 60_000) return;
  lastBucketSweep = now;
  for (const [ip, b] of bucketsByIp) {
    let empty = true;
    for (const kind of Object.keys(b) as Array<keyof IpBuckets>) {
      while (b[kind].length && now - b[kind][0] > 60_000) b[kind].shift();
      if (b[kind].length) empty = false;
    }
    if (empty) bucketsByIp.delete(ip);
  }
}
/** Consume one per-IP token for `kind` in the trailing minute; false = limited. */
function ipBucketAllow(ip: string, kind: keyof IpBuckets): boolean {
  const now = Date.now();
  sweepIpBuckets(now);
  let b = bucketsByIp.get(ip);
  if (!b) { b = { publish: [], report: [], rate: [], room: [], rejoin: [], join: [] }; bucketsByIp.set(ip, b); }
  const arr = b[kind];
  while (arr.length && now - arr[0] > 60_000) arr.shift();
  if (arr.length >= IP_LIMITS[kind]) return false;
  arr.push(now);
  return true;
}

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
// Registry admission accounting (Session 6): MAX_TRACKS caps APPROVED tracks
// (the visible library) and is enforced at approval time; pending/rejected
// junk never consumes it, so junk can no longer deadlock publishing — an
// admin purge (moderate-track {action:'purge'} or admin delete-track) frees
// space. TOTAL bounds storage, PER_OWNER bounds one self-minted identity.
// Re-publishing an existing track consumes no new slot in any cap, and
// admins bypass the per-owner/approved caps (never the total one).
const MAX_TRACKS = envCap('APEX_MAX_TRACKS', 500); // approved cap
const MAX_TRACKS_TOTAL = envCap('APEX_MAX_TRACKS_TOTAL', 2000);
const MAX_TRACKS_PER_OWNER = envCap('APEX_MAX_TRACKS_PER_OWNER', 25);
function approvedTrackCount(): number {
  let n = 0;
  for (const e of registry.values()) if (e.status === 'approved') n++;
  return n;
}
// Fixed data dir anchored at this file (server/../server-data), NOT cwd: a
// service started from another directory must not silently come up with an
// empty registry next to a healthy one. APEX_DATA_DIR overrides (tests and
// the systemd unit pin it explicitly); a RELATIVE override resolves against
// the repo root for the same reason (Phase 4) — never against whatever cwd
// the launcher happened to have.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.APEX_DATA_DIR
  ? resolve(REPO_ROOT, process.env.APEX_DATA_DIR)
  : join(REPO_ROOT, 'server-data');
const DATA_FILE = join(DATA_DIR, 'published-tracks.json');
const BAK_FILE = `${DATA_FILE}.bak`;
const LOCK_FILE = join(DATA_DIR, 'server.lock');
const PID_FILE = join(DATA_DIR, 'server.pid');
let saveBlocked = false; // set when a corrupt file could not be quarantined OR the data-dir lock was lost: saves then refuse to write
let serverReady = false; // readiness (/health): true only after the registry load settled without blocking saves
// Ongoing save health (Phase 4): /health must reflect CURRENT save failures,
// not just load-time blockage. Set on any failed write (incl. dir-fsync),
// cleared by the next successful one; the retry loop keeps attempting.
let lastSaveError: string | null = null;
let lastSaveErrorAt = 0;
function noteSaveFailure(e: unknown) { lastSaveError = String(e); lastSaveErrorAt = Date.now(); }
function noteSaveSuccess() { lastSaveError = null; lastSaveErrorAt = 0; }
// .bak anti-poisoning (Phase 4): the last-good backup is only ever rotated
// from a main file we KNOW is good — either we wrote it ourselves (digest
// matches the payload) or it is the boot-loaded file after every loaded
// entry passed fullValidation. An externally modified/corrupted main never
// overwrites .bak; the save still writes a fresh main from memory.
// Phase 7: a self-write only establishes trust once the boot validation pass
// has COMPLETED — while it is pending, memory (and thus the payload) can
// still hold unchecked geometry, so .bak must not rotate from it.
let mainDigest: string | null = null; // sha256 of the known-good main contents
let mainTrusted = false;
let bootMainDigest: string | null = null; // digest of the main file as loaded at boot
let bootQuarantined = 0; // entries quarantined by the boot validation pass
let bootValidationDone = false; // gates mainTrusted on self-writes (Phase 7)
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
// Exclusive-writer lock (Phase 4, race-safe in Phase 7): two servers on one
// data dir would clobber each other's registry (each holds its own in-memory
// copy and rewrites the whole file). Primary mode: an flock(2) held by a
// coprocess for our whole lifetime — the kernel releases it on ANY death
// (crash/SIGKILL included), so there is no stale-pid logic and no PID-reuse
// false positive. The lock file still carries our pid (+ a per-boot token)
// for operators, and server.pid carries the REAL server pid (tsx/npm wrappers
// spawn children). deploy.sh's nohup fallback SIGTERMs that pid. Fallback
// mode (no util-linux flock, or APEX_LOCK_FLOCK=0): the Phase-4 link(2) lock,
// hardened — stale takeover re-verifies the exact dead content before
// unlink, a settle recheck catches a racing takeover, and EVERY save
// re-verifies lock ownership so a displaced writer aborts instead of writing.
let lockHeld = false;
let lockMode: 'flock' | 'link' | null = null;
let lockChild: ChildProcess | null = null; // flock parent; its stdin pipe is the crash watchdog
let lockCatPid = 0; // the exec'd cat that holds the flock fd (SIGTERM-immune)
const LOCK_TOKEN = randomUUID(); // per-boot identity: pid alone is reusable, pid+token is not
let lockContent = ''; // exact bytes we wrote into LOCK_FILE
let lockWatchTimer: NodeJS.Timeout | null = null;
let flockFailReason = ''; // stderr of a failed flock attempt (refusal diagnostics)

function tokenHash(v: unknown): string | null {
  if (typeof v !== 'string' || v.length < 8 || v.length > 128) return null;
  return createHash('sha256').update(v).digest('hex');
}
// Admin identity: a client presenting ADMIN_TOKEN (server env) is an admin.
// The credential is INDEPENDENT of ownerId (the per-install publishing/seat
// identity): clients send it as the separate handshake `adminToken` auth
// field, so admin rights never overwrite the owner's personal identity.
// Legacy clients that present the token AS ownerId are still accepted.
// Unset/short env → null → no admins.
const ADMIN_HASH = tokenHash(process.env.ADMIN_TOKEN);
function isAdminHash(ownerHash: string | null): boolean {
  return !!ownerHash && !!ADMIN_HASH && ownerHash === ADMIN_HASH;
}
if (!ADMIN_HASH) console.error('[apexslots] ADMIN_TOKEN unset/short — admin moderation and purge are disabled');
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

/** Parse + validate one registry payload. Throws on unreadable/non-array JSON. */
function parseRegistryContents(raw: string, path: string): PublishedTrack[] {
  const arr = JSON.parse(raw) as unknown;
  if (!Array.isArray(arr)) throw new Error('registry file is not a JSON array');
  const out: PublishedTrack[] = [];
  let skipped = 0;
  for (const e of arr) {
    if (!isRecord(e)) { skipped++; continue; }
    // Validate defs on load with the same structural gate as publish:
    // malformed pieces/kinds never resurrect into the live registry.
    const def = sanitizeTrack(e.def);
    if (!def || !def.id) { skipped++; continue; }
    // Legacy entries (pre-moderation) migrate to 'approved' with
    // version 1 and no ratings/reports — they stay visible as before.
    const publishedAt = cleanEpoch(e.publishedAt, Date.now());
    const submittedAt = cleanEpoch(e.submittedAt, publishedAt);
    const ratings = sanitizeRatings(e.ratings);
    const hasRatings = isRecord(e.ratings);
    out.push({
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
  if (skipped) console.error(`[apexslots] registry ${path}: skipped ${skipped} invalid entr${skipped === 1 ? 'y' : 'ies'} on load`);
  return out;
}
/** Move a corrupt file aside, preserved for the operator. Never deletes. */
function quarantineFile(path: string): boolean {
  const q = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, q);
    console.error(`[apexslots] CORRUPT registry file quarantined (preserved, not overwritten): ${path} -> ${q}`);
    return true;
  } catch (err) {
    console.error(`[apexslots] CORRUPT registry file ${path} could NOT be quarantined (${String(err)}); saves are BLOCKED rather than overwriting it — fix directory ownership/permissions`, err);
    saveBlocked = true;
    return false;
  }
}
function loadRegistry() {
  const bootT0 = Date.now();
  if (existsSync(DATA_FILE)) {
    try {
      const raw = readFileSync(DATA_FILE, 'utf8');
      const entries = parseRegistryContents(raw, DATA_FILE);
      for (const en of entries) registry.set(en.def.id, en);
      bootMainDigest = sha256(raw);
      mainDigest = bootMainDigest; // trust deferred until the validation pass confirms it
      console.log(`[apexslots] registry loaded: ${entries.length} tracks from ${DATA_FILE} (parse+sanitize ${Date.now() - bootT0} ms)`);
      startLoadValidation(entries);
      return;
    } catch (err) {
      console.error(`[apexslots] registry file ${DATA_FILE} is corrupt/unreadable: ${String(err)}`, err);
      if (!quarantineFile(DATA_FILE)) return; // loud, and saves stay blocked
      // Fall through to the last-good backup below.
    }
  }
  if (existsSync(BAK_FILE)) {
    try {
      const entries = parseRegistryContents(readFileSync(BAK_FILE, 'utf8'), BAK_FILE);
      for (const en of entries) registry.set(en.def.id, en);
      console.error(`[apexslots] registry recovered from last-good backup ${BAK_FILE}: ${entries.length} tracks (parse+sanitize ${Date.now() - bootT0} ms)`);
      startLoadValidation(entries);
      return;
    } catch (err) {
      console.error(`[apexslots] backup registry ${BAK_FILE} is also corrupt/unreadable: ${String(err)}`, err);
      quarantineFile(BAK_FILE);
    }
  }
  console.log('[apexslots] no usable registry file — starting empty (any corrupt file was quarantined above, never overwritten)');
  // Nothing to validate: complete immediately so self-writes can establish
  // trust (Phase 7 gates mainTrusted on bootValidationDone).
  startLoadValidation([]);
}
// ── Boot geometry validation (Phase 4) ──────────────────────────────────────
// Structural sanitising on load is not enough: a tampered file can carry
// well-shaped but geometrically impossible tracks (open loops, impossible
// curvature) that would resurrect into races. Every loaded entry therefore
// goes through the SAME fullValidation gate as publishing. Measured cost at
// the 2,000-track cap: ~6–20 ms per track (~13–14 s total on the dev host —
// reproduce with scripts/bench-boot.ts) — far too slow to
// block boot, so validation runs ASYNCHRONOUSLY in time-budgeted chunks and
// loaded tracks are UNAVAILABLE (not listed, not raceable, not quick-match
// pool, not rateable) until checked. Invalid entries are quarantined to a
// preserved .invalid- file exactly like corrupt files, never just dropped.
// Entries published at runtime already passed fullValidation in the handler
// and are marked available immediately.
const validatedIds = new Set<string>();
let validationQueue: PublishedTrack[] = [];
let validationPending = 0;
let validationStartedAt = 0;
function startLoadValidation(entries: PublishedTrack[]) {
  validationQueue = entries.slice();
  validationPending = validationQueue.length;
  validationStartedAt = Date.now();
  if (!validationQueue.length) { completeBootValidation(); return; }
  console.log(`[apexslots] background fullValidation of ${validationQueue.length} loaded tracks started — they stay unavailable until checked`);
  setImmediate(validateChunk);
}
function validateChunk() {
  const t0 = Date.now();
  const invalid: PublishedTrack[] = [];
  // Time-budgeted chunk (~40 ms) so a cap-sized registry never wedges the
  // event loop: sockets, races and /health stay responsive during the pass.
  while (validationQueue.length && Date.now() - t0 < 40) {
    const en = validationQueue.shift()!;
    validationPending--;
    // A publish/delete may have replaced this entry while it sat in the
    // queue — the live entry was already validated by the publish handler.
    if (registry.get(en.def.id) !== en) continue;
    let ok = false;
    try { ok = fullValidation(en.def).ok; } catch { ok = false; }
    if (ok) validatedIds.add(en.def.id);
    else { registry.delete(en.def.id); invalid.push(en); }
  }
  if (invalid.length) quarantineInvalidEntries(invalid);
  if (validationQueue.length) { setImmediate(validateChunk); return; }
  completeBootValidation();
}
function completeBootValidation() {
  // Phase 7: from here on every registry entry is validated (boot-loaded ones
  // checked, runtime ones checked in the publish handler), so self-writes may
  // establish trust. Before this point they must NOT (the .bak trust window).
  bootValidationDone = true;
  // The boot-loaded main becomes known-good (eligible for .bak rotation)
  // only if every loaded entry passed AND no save has replaced it since.
  if (bootMainDigest !== null && mainDigest === bootMainDigest && bootQuarantined === 0) mainTrusted = true;
  invalidatePublishedListCache();
  if (validatedIds.size || bootQuarantined) {
    console.log(`[apexslots] registry validation complete in ${Date.now() - validationStartedAt} ms: ${validatedIds.size} tracks available, ${bootQuarantined} quarantined`);
    broadcastTracks(); // newly available (or removed) tracks reach every client
  }
}
/** Preserve geometrically invalid entries for the operator; never delete. */
function quarantineInvalidEntries(entries: PublishedTrack[]) {
  let q = `${DATA_FILE}.invalid-${Date.now()}`;
  for (let n = 1; existsSync(q); n++) q = `${DATA_FILE}.invalid-${Date.now()}-${n}`;
  try {
    writeFileSync(q, JSON.stringify(entries, null, 1));
    bootQuarantined += entries.length;
    console.error(`[apexslots] ${entries.length} geometrically invalid registry entr${entries.length === 1 ? 'y' : 'ies'} quarantined (preserved, not overwritten): ${q}`);
    saveRegistry(); // persist the pruned registry
  } catch (err) {
    console.error(`[apexslots] invalid registry entries could NOT be quarantined (${String(err)}); saves are BLOCKED rather than overwriting unpreserved data`, err);
    saveBlocked = true;
  }
}
// ── Exclusive-writer lock & pidfile (Phase 4; race-safe flock in Phase 7) ───
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } // alive, owned by another user
}
function readPidFile(path: string): number | null {
  try {
    const n = Number.parseInt(readFileSync(path, 'utf8').trim().split('\n')[0], 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}
function readLockContent(): string | null {
  try { return readFileSync(LOCK_FILE, 'utf8'); } catch { return null; }
}
/** The flock is held by the exec'd cat, NOT by the flock parent (which dies
 * on a cgroup-wide SIGTERM while cat — SIGTERM-immune — keeps the fd). */
function catAlive(): boolean {
  if (!lockCatPid) return false;
  try { process.kill(lockCatPid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
/** Ownership re-verification, run at EVERY save (both lock modes): a writer
 * displaced by a racing boot must abort before it writes, never clobber. */
function lockStillOurs(): boolean {
  if (!lockHeld) return false;
  if (lockMode === 'flock' && !catAlive()) return false;
  return readLockContent() === lockContent;
}
function noteLockLost(why: string) {
  lockHeld = false;
  saveBlocked = true;
  if (lockWatchTimer) { clearInterval(lockWatchTimer); lockWatchTimer = null; }
  console.error(`[apexslots] DATA-DIR LOCK LOST (${why}) — saves BLOCKED: another writer may own ${DATA_DIR}. Restart this server to re-acquire the lock; never run two servers on one data dir.`);
  noteSaveFailure(new Error(`data-dir lock lost: ${why}`));
}
function assertLockOwnership() {
  if (lockStillOurs()) return;
  const why = lockMode === 'flock' ? 'lock holder process died' : 'lock file no longer carries our pid+token (displaced by another booting server?)';
  noteLockLost(why);
  throw new Error('data-dir lock lost — refusing to write');
}
function onLockChildExit() {
  if (!lockHeld || shuttingDown) return; // expected release on shutdown
  // systemd SIGTERMs the whole cgroup: the flock parent dies but cat keeps
  // the fd (trap "" TERM survives exec) — the lock is NOT lost while we flush.
  if (catAlive()) return;
  noteLockLost('lock holder process exited');
}
function startLockWatch() {
  if (lockMode !== 'flock') return;
  // Prompt detection even on a quiet server (no saves to trigger the check).
  lockWatchTimer = setInterval(() => {
    if (!lockHeld || shuttingDown) return;
    if (!catAlive()) noteLockLost('lock holder process died');
  }, 5000);
  lockWatchTimer.unref();
}
const FLOCK_HANDSHAKE = 'apexlock-ok';
/**
 * Primary lock (Phase 7): flock(2) via util-linux flock(1), held for the
 * process lifetime by a coprocess chain `flock → sh → exec cat`:
 *  - flock forks; parent and cat both hold the lock fd on LOCK_FILE's inode.
 *  - cat ignores SIGTERM (the shell trap survives exec), so a cgroup-wide
 *    SIGTERM never releases the lock before our shutdown flush completes.
 *  - cat blocks on the stdin pipe WE keep open. Any death of this server —
 *    crash or SIGKILL included — closes the pipe, cat sees EOF and exits, and
 *    the KERNEL releases the flock. No stale-pid logic, no PID-reuse false
 *    positive, no takeover race: flock -n arbitrates concurrent boots.
 * The handshake line reports cat's pid (sh's pid survives exec) so ownership
 * can be re-verified at every save. Resolves 'unavailable' when flock(1) is
 * missing (non-Linux dev hosts) → hardened link-lock fallback.
 */
function tryFlockLock(): Promise<'acquired' | 'refused' | 'unavailable'> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn('flock', ['-n', LOCK_FILE, 'sh', '-c', `trap "" TERM; echo ${FLOCK_HANDSHAKE} $$; exec cat`],
        { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { resolve('unavailable'); return; }
    let out = '';
    let settled = false;
    const finish = (r: 'acquired' | 'refused' | 'unavailable') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish('refused'); }, 5000);
    child.on('error', () => { finish('unavailable'); }); // ENOENT: no flock binary → fallback
    child.stderr?.on('data', (d: Buffer) => { flockFailReason += d.toString(); });
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      const m = out.match(new RegExp(`${FLOCK_HANDSHAKE} (\\d+)`));
      if (m && !settled) {
        lockChild = child;
        lockCatPid = Number(m[1]);
        child.on('exit', () => { onLockChildExit(); });
        finish('acquired');
      }
    });
    child.on('exit', () => { finish('refused'); }); // exited before the handshake → contention/error
  });
}
/**
 * Acquire the exclusive writer lock on DATA_DIR. A live holder → refuse to
 * start (exit 1): a second server would clobber the registry. With flock the
 * kernel auto-releases on holder death, so a crashed predecessor never blocks
 * the next boot. An unwritable dir (permissions) degrades to saveBlocked/503
 * — the same semantics as an unquarantinable corrupt file — instead of dying.
 */
async function acquireDataDirLock() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    console.error(`[apexslots] cannot create registry data dir ${DATA_DIR} — saves blocked`, err);
    saveBlocked = true;
    return;
  }
  // Writability probe ('a' creates without truncating a live holder's pid).
  try {
    const fd = openSync(LOCK_FILE, 'a');
    closeSync(fd);
  } catch (err) {
    console.error(`[apexslots] cannot write lock file in ${DATA_DIR} — saves blocked (directory ownership/permissions?)`, err);
    saveBlocked = true;
    return;
  }
  lockContent = `${process.pid}\n${LOCK_TOKEN}\n`;
  if (process.env.APEX_LOCK_FLOCK !== '0') {
    const r = await tryFlockLock();
    if (r === 'acquired') {
      lockMode = 'flock';
      lockHeld = true;
      try {
        writeFileSync(LOCK_FILE, lockContent); // operator visibility: holder pid + boot token
      } catch (err) {
        console.error('[apexslots] lock acquired but its pid content is unwritable — saves blocked', err);
        saveBlocked = true;
      }
      startLockWatch();
      return;
    }
    if (r === 'refused') {
      const holder = readPidFile(LOCK_FILE);
      if (holder !== null && pidAlive(holder)) {
        console.error(`[apexslots] REFUSING TO START: another server (pid ${holder}) holds the lock on ${DATA_DIR} — two writers would clobber the registry. Stop it first, or use a different APEX_DATA_DIR.`);
      } else {
        console.error(`[apexslots] REFUSING TO START: could not acquire the data-dir lock on ${DATA_DIR}${flockFailReason ? ` (${flockFailReason.trim()})` : ''}`);
      }
      process.exit(1);
    }
    console.error('[apexslots] flock(1) unavailable — using the link-based lock fallback (set APEX_LOCK_FLOCK=0 to force it)');
  }
  await acquireLinkLock();
}
/**
 * Fallback lock (no util-linux flock): Phase-4 link(2) of a unique temp file,
 * hardened for Phase 7. The lock content carries pid + a per-boot token;
 * stale takeover only unlinks when the content is STILL exactly the dead
 * bytes we judged (a fresh live lock never matches), a settle recheck catches
 * a racing takeover microseconds later, and every save re-verifies ownership
 * (assertLockOwnership) so a displaced writer aborts before writing.
 */
async function acquireLinkLock() {
  const tmp = `${LOCK_FILE}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  // process.exit() skips finally blocks — every refusal path must drop the
  // temp lock itself so a refused boot never strands a .tmp- file.
  const dropTmp = () => { try { unlinkSync(tmp); } catch { /* already gone */ } };
  try {
    writeFileSync(tmp, lockContent);
  } catch (err) {
    console.error(`[apexslots] cannot write lock file in ${DATA_DIR} — saves blocked (directory ownership/permissions?)`, err);
    saveBlocked = true;
    return;
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(tmp, LOCK_FILE); // atomic: EEXIST when another server holds it
        if (readLockContent() !== lockContent) {
          console.error('[apexslots] REFUSING TO START: lost the data-dir lock race to another booting server');
          dropTmp();
          process.exit(1);
        }
        // Settle recheck: a racer that judged the OLD lock stale before our
        // link may unlink us microseconds later. Let that interleaving
        // surface, then re-verify; per-save checks cover anything later.
        await new Promise((r) => setTimeout(r, 50));
        if (readLockContent() !== lockContent) {
          console.error('[apexslots] REFUSING TO START: lost the data-dir lock race to another booting server (stale-takeover race)');
          dropTmp();
          process.exit(1);
        }
        lockMode = 'link';
        lockHeld = true;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const holder = readPidFile(LOCK_FILE);
        if (holder !== null && pidAlive(holder)) {
          console.error(`[apexslots] REFUSING TO START: another server (pid ${holder}) holds the lock on ${DATA_DIR} — two writers would clobber the registry. Stop it first, or use a different APEX_DATA_DIR.`);
          dropTmp();
          process.exit(1);
        }
        // Stale lock (dead/unreadable pid): remove ONLY if the content is
        // still exactly what we judged dead — never a fresh live lock that
        // landed since. The settle recheck + per-save ownership verification
        // close the remaining microscopic window.
        const observed = readLockContent();
        try { if (readLockContent() === observed) unlinkSync(LOCK_FILE); } catch { /* another process raced us */ }
      }
    }
    console.error(`[apexslots] REFUSING TO START: could not acquire the data-dir lock on ${DATA_DIR} after retries`);
    dropTmp();
    process.exit(1);
  } catch (err) {
    console.error(`[apexslots] cannot create lock file in ${DATA_DIR} — saves blocked`, err);
    saveBlocked = true;
  } finally {
    dropTmp();
  }
}
/** Server-written pidfile: the REAL server pid (tsx/npm wrappers spawn children). */
function writePidFile() {
  try {
    const tmp = `${PID_FILE}.tmp-${process.pid}`;
    writeFileSync(tmp, `${process.pid}\n`);
    renameSync(tmp, PID_FILE);
  } catch (err) {
    console.error('[apexslots] could not write pidfile (non-fatal)', err);
  }
}
function releaseDataDirLock() {
  if (!lockHeld) return;
  lockHeld = false;
  if (lockWatchTimer) { clearInterval(lockWatchTimer); lockWatchTimer = null; }
  if (lockMode === 'flock') {
    // EOF on the watchdog pipe makes cat exit; SIGKILL belts-and-braces it
    // (cat ignores SIGTERM by design). The kernel then releases the flock.
    try { lockChild?.stdin?.end(); } catch { /* gone */ }
    try { lockChild?.kill('SIGKILL'); } catch { /* gone */ }
    if (lockCatPid) { try { process.kill(lockCatPid, 'SIGKILL'); } catch { /* gone */ } }
    lockChild = null;
    lockCatPid = 0;
  }
  try { if (readLockContent() === lockContent) unlinkSync(LOCK_FILE); } catch { /* gone */ }
  try { if (readPidFile(PID_FILE) === process.pid) unlinkSync(PID_FILE); } catch { /* gone */ }
}
/** Stranded temp files from a crashed writer (the lock guarantees we're alone). */
function cleanStrandedTemps() {
  const prefixes = [`${basename(DATA_FILE)}.tmp-`, `${basename(BAK_FILE)}.tmp-`, `${basename(LOCK_FILE)}.tmp-`, `${basename(PID_FILE)}.tmp-`];
  try {
    for (const f of readdirSync(DATA_DIR)) {
      if (!prefixes.some((p) => f.startsWith(p))) continue;
      try {
        unlinkSync(join(DATA_DIR, f));
        console.error(`[apexslots] cleaned stranded temp file from a previous run: ${f}`);
      } catch { /* raced/unwritable — non-fatal */ }
    }
  } catch { /* dir unreadable — saveBlocked path already reports it */ }
}
// ── Serialized persistence ──────────────────────────────────────────────────
// One chained async writer at a time; each write goes to a UNIQUE temp file,
// is fsynced, the previous main file is preserved as last-good .bak (also
// temp+rename+fsync) ONLY while it still matches the last known-good digest
// (Phase 4 anti-poisoning), then rename over the main file and fsync the dir.
// Save errors — including a failed dir fsync — are logged loudly, feed
// /health (503 until the next success) and are retried, never swallowed. A
// synchronous variant serves the SIGTERM/SIGINT flush. Debounce kept
// (≤ ~4 writes/s).
let saveTimer: NodeJS.Timeout | null = null;
let saveDirty = false;
let saveChain: Promise<void> = Promise.resolve();
let saveSeq = 0;
let shuttingDown = false;
function saveRegistry() {
  if (saveBlocked) {
    console.error(`[apexslots] registry save SKIPPED: saves are blocked (an unquarantinable corrupt file, or a lost data-dir lock — see the error log); operator intervention required`);
    return;
  }
  saveDirty = true;
  if (saveTimer || shuttingDown) return;
  saveTimer = setTimeout(() => { saveTimer = null; void flushSaveAsync(); }, 250);
}
// Write honesty (Phase 4): a failed directory fsync means the rename may not
// survive a crash — that IS a save failure, so it propagates to the caller
// (feeds lastSaveError → /health 503) instead of being logged and swallowed.
function fsyncDirSync(dir: string) {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
async function fsyncDirAsync(dir: string) {
  const fh = await fsp.open(dir, 'r');
  try { await fh.sync(); } finally { await fh.close(); }
}
async function fsyncFileAsync(path: string) {
  const fh = await fsp.open(path, 'r+');
  try { await fh.sync(); } finally { await fh.close(); }
}
function fsyncFileSync(path: string) {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
/**
 * Rotate main→.bak ONLY from a known-good main (Phase 4 anti-poisoning):
 * the on-disk bytes must still hash to the last state we validated/wrote.
 * An externally corrupted or modified main is NEVER copied over the
 * last-good backup — the save proceeds and replaces main from memory.
 * Returns the temp path used (for cleanup on later failure), or null.
 */
async function rotateBakIfGoodAsync(): Promise<string | null> {
  if (!existsSync(DATA_FILE)) return null;
  if (!mainTrusted || mainDigest === null) {
    console.error('[apexslots] .bak rotation skipped: main file is not yet a validated known-good state — last-good backup preserved');
    return null;
  }
  if (sha256(await fsp.readFile(DATA_FILE)) !== mainDigest) {
    console.error('[apexslots] .bak rotation skipped: main file changed on disk since the last good write (external corruption/modification?) — last-good backup preserved');
    return null;
  }
  const bakTmp = `${BAK_FILE}.tmp-${process.pid}-${++saveSeq}`;
  try {
    await fsp.copyFile(DATA_FILE, bakTmp);
    await fsyncFileAsync(bakTmp);
    await fsp.rename(bakTmp, BAK_FILE);
  } catch (e) {
    try { await fsp.rm(bakTmp, { force: true }); } catch { /* never leave a stranded .bak temp */ }
    throw e;
  }
  return bakTmp;
}
function rotateBakIfGoodSync(): string | null {
  if (!existsSync(DATA_FILE)) return null;
  if (!mainTrusted || mainDigest === null) {
    console.error('[apexslots] .bak rotation skipped: main file is not yet a validated known-good state — last-good backup preserved');
    return null;
  }
  if (sha256(readFileSync(DATA_FILE)) !== mainDigest) {
    console.error('[apexslots] .bak rotation skipped: main file changed on disk since the last good write (external corruption/modification?) — last-good backup preserved');
    return null;
  }
  const bakTmp = `${BAK_FILE}.tmp-${process.pid}-${++saveSeq}`;
  try {
    copyFileSync(DATA_FILE, bakTmp);
    fsyncFileSync(bakTmp);
    renameSync(bakTmp, BAK_FILE);
  } catch (e) {
    try { unlinkSync(bakTmp); } catch { /* never leave a stranded .bak temp */ }
    throw e;
  }
  return bakTmp;
}
/** Synchronous flush payload (shutdown path): same temp+fsync+.bak+rename dance. */
function writeRegistrySync() {
  assertLockOwnership(); // Phase 7: a displaced writer aborts, never clobbers
  mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify([...registry.values()], null, 1);
  const tmp = `${DATA_FILE}.tmp-${process.pid}-${++saveSeq}`;
  let bakTmp: string | null = null;
  try {
    writeFileSync(tmp, payload);
    fsyncFileSync(tmp);
    bakTmp = rotateBakIfGoodSync();
    renameSync(tmp, DATA_FILE);
    fsyncDirSync(DATA_DIR);
    mainDigest = sha256(payload);
    // Phase 7: trust only once boot validation completed — a self-write while
    // it is pending can carry unchecked geometry, which must never reach .bak.
    mainTrusted = bootValidationDone;
    noteSaveSuccess();
  } catch (e) {
    noteSaveFailure(e);
    try { unlinkSync(tmp); } catch { /* temp may not exist */ }
    if (bakTmp) { try { unlinkSync(bakTmp); } catch { /* already renamed/gone */ } }
    throw e;
  }
}
async function flushSaveAsync(): Promise<void> {
  if (saveBlocked) return;
  saveChain = saveChain.then(async () => {
    while (saveDirty) {
      saveDirty = false;
      const payload = JSON.stringify([...registry.values()], null, 1);
      const tmp = `${DATA_FILE}.tmp-${process.pid}-${++saveSeq}`;
      let bakTmp: string | null = null;
      try {
        assertLockOwnership(); // Phase 7: a displaced writer aborts, never clobbers
        await fsp.mkdir(DATA_DIR, { recursive: true });
        await fsp.writeFile(tmp, payload);
        await fsyncFileAsync(tmp);
        bakTmp = await rotateBakIfGoodAsync();
        await fsp.rename(tmp, DATA_FILE);
        await fsyncDirAsync(DATA_DIR);
        mainDigest = sha256(payload);
        // Phase 7: trust only once boot validation completed (see writeRegistrySync).
        mainTrusted = bootValidationDone;
        noteSaveSuccess(); // /health recovers on the next successful write
      } catch (e) {
        console.error(`[apexslots] FAILED to save track registry to ${DATA_FILE} — changes since the last good write are at risk; will retry (/health reports 503 until a save succeeds)`, e);
        noteSaveFailure(e);
        try { await fsp.rm(tmp, { force: true }); } catch { /* temp may not exist */ }
        if (bakTmp) { try { await fsp.rm(bakTmp, { force: true }); } catch { /* already renamed/gone */ } }
        saveDirty = true;
        if (!shuttingDown && !saveTimer && !saveBlocked) {
          saveTimer = setTimeout(() => { saveTimer = null; void flushSaveAsync(); }, 2000);
        }
        break;
      }
    }
  });
  await saveChain;
}

function computePublishedListFor(ownerHash: string | null, isAdmin = false) {
  // Personalised visibility: everyone sees approved tracks; owners also see
  // their own pending/rejected/hidden submissions; admins see everything.
  // Boot-loaded tracks stay invisible to EVERYONE until the background
  // fullValidation pass checked them (Phase 4). Token/hash/ratings are never
  // included — only the `mine`/`isAdmin` flags.
  return [...registry.values()]
    .filter((e) => validatedIds.has(e.def.id) && (isAdmin || e.status === 'approved' || (!!ownerHash && e.ownerHash === ownerHash)))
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
// Bounded (Phase 4): distinct owner identities are self-minted, so between
// invalidations an unbounded cache would grow with every connecting owner.
// LRU cap — an evicted personalisation only costs one recompute.
const PUBLISHED_LIST_CACHE_MAX = 256;
function publishedListFor(ownerHash: string | null, isAdmin = false): PublishedList {
  const key = `${ownerHash ?? ''}\0${isAdmin ? '1' : '0'}`;
  const hit = publishedListCache.get(key);
  if (hit) {
    publishedListCache.delete(key); // refresh recency
    publishedListCache.set(key, hit);
    return hit;
  }
  const list = computePublishedListFor(ownerHash, isAdmin);
  publishedListCache.set(key, list);
  if (publishedListCache.size > PUBLISHED_LIST_CACHE_MAX) {
    const oldest = publishedListCache.keys().next().value;
    if (oldest !== undefined) publishedListCache.delete(oldest);
  }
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
  // caller (approved for everyone; own/admin for the rest) AND checked by the
  // boot validation pass — moderation must not be bypassable by guessing an
  // id, and an unchecked geometry must never enter a race. (Listing-driven
  // clients send trackDef, which is validated above whatever the status.)
  const reg = trackId ? registry.get(trackId) : undefined;
  const regVisible = reg && validatedIds.has(reg.def.id) && (isAdmin || reg.status === 'approved' || (!!viewerHash && reg.ownerHash === viewerHash));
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
  validatedIds.add(def.id); // the publish handler already ran fullValidation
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
  const path = (req.url ?? '').split('?')[0];
  if (path === '/health') {
    // Readiness-aware (Session 6) AND ongoing-save-aware (Phase 4): 200 only
    // once the registry load settled, saves are not blocked, and the most
    // recent save attempt SUCCEEDED. A failing write path (disk full,
    // permissions, fsync failure) answers 503 until the retry loop lands a
    // good write, so deploys/load balancers stop routing here instead of
    // falsely reporting healthy. Live counts aid operators.
    const ok = serverReady && !saveBlocked && lastSaveError === null;
    const body = {
      ok, ready: ok,
      rooms: rooms.size, sockets: io.sockets.sockets.size, tracks: registry.size,
      pendingValidation: validationPending, // loaded tracks not yet fullValidation-checked (unavailable)
      lock: lockHeld ? lockMode : 'none', // Phase 7: 'flock' (kernel-arbitrated) or 'link' (fallback)
      ...(ok ? {} : { reason: (!serverReady || saveBlocked) ? 'registry-unavailable' : 'save-failing' }),
      ...(lastSaveError !== null ? { saveError: lastSaveError, saveErrorAt: lastSaveErrorAt } : {}),
    };
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404); res.end();
});
const io = new Server(httpServer, { cors: { origin: '*' }, maxHttpBufferSize: 256_000 });

// Admission middleware (Session 6): global socket cap + per-IP socket cap,
// enforced before any room/state exists for the connection. Counts are
// incremented on connection and released on disconnect (handler below).
io.use((socket, next) => {
  const ip = clientIpOf(socket);
  socket.data.clientIp = ip;
  if (io.sockets.sockets.size >= MAX_SOCKETS) {
    console.error(`[apexslots] rejecting connection: global socket cap (${MAX_SOCKETS}) reached`);
    next(new Error('Server is full — try again shortly.'));
    return;
  }
  if ((socketsByIp.get(ip) ?? 0) >= MAX_SOCKETS_PER_IP) {
    console.error(`[apexslots] rejecting connection: per-IP socket cap (${MAX_SOCKETS_PER_IP}) reached for ${ip}`);
    next(new Error('Too many connections from this address.'));
    return;
  }
  next();
});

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
    // Additive (Phase 6): lets a client sitting on the results screen tell a
    // post-rematch NEW race ('racing') from a finished-room replay ('finished')
    // and revive into the race instead of stranding on stale results.
    roomState: room.state,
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
 * longer connected). Phase 6: a LIVE seat is NEVER taken over — the old
 * "kick the live socket" fallback let a same-owner spectating/second tab
 * evict the driving tab, so rejoin-room now only reclaims disconnected or
 * zombie seats (a driver whose old socket is still live server-side gets a
 * visible, ack-gated rejection and retries once the server reaps it).
 */
function findResumableSeat(room: Room, ownerHash: string | null, match?: { slot?: number; carId?: string }): Seat | undefined {
  if (!ownerHash) return undefined;
  let mine = room.seats.filter((s) => s.ownerHash === ownerHash);
  // Optional seat discriminator (Phase 2): a multi-seat owner resumes the
  // INTENDED car. A present-but-unmatched discriminator yields no seat (the
  // caller rejects) — never a silent fallback to a different owned seat.
  if (match && (match.slot !== undefined || match.carId !== undefined)) {
    mine = mine.filter((s) =>
      (match.slot === undefined || room.seats.indexOf(s) === match.slot)
      && (match.carId === undefined || s.carId === match.carId));
  }
  return mine.find((s) => !s.socketId)
    ?? mine.find((s) => !!s.socketId && !io.sockets.sockets.has(s.socketId));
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
  const prevHostId = room.hostId;
  seat.socketId = socket.id;
  seat.isAI = false;
  // Same-seat lobby resume preserves the ready flag (Phase 2): a reconnect
  // blip must not silently un-ready a seat the player already marked.
  if (room.state !== 'lobby') seat.ready = true;
  if (seat.carId) {
    room.drivers.delete(seat.carId);
    room.inputs.delete(seat.carId);
    room.inputAt.delete(seat.carId);
    room.laneEdges.delete(seat.carId);
  }
  if (wasHostSeat && !hostSocketAlive) room.hostId = socket.id;
  else if (!io.sockets.sockets.has(room.hostId)) {
    // Host socket is dead (everyone dropped, or the migration target left):
    // the first live seat back becomes host so Rematch keeps working.
    room.hostId = socket.id;
    room.hostOwnerHash = seat.ownerHash;
  }
  cancelRoomGrace(room); // someone is back: the room is no longer empty
  socket.join(room.code);
  if (room.state === 'finished' && room.hostId !== prevHostId) {
    io.to(room.code).emit('host-change', { code: room.code, hostId: room.hostId });
  }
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
    hostId: room.hostId, // additive (Phase 2): current host for the results screen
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
  // Lobby resume. A rematch that fired while this client was offline reset
  // the room to lobby; replay the reset so a client still sitting on the
  // results screen transitions instead of stranding there (Phase 2).
  if (room.rematchPending) socket.emit('rematch-reset', { code: room.code });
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
  room.rematchPending = false; // a new race supersedes any pending rematch replay
  cancelRoomGrace(room);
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
      roomState: room.state, // additive (Phase 6), matches raceStartPayload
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
      // Nobody seated to show results/rematch to: retain the room for a
      // short grace window (Phase 2) so a dropped solo host can rejoin and
      // rematch, instead of vanishing the instant the race finishes.
      stopRoom(room);
      retireWhenEmpty(room);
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
  cancelRoomGrace(room);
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

/** Cancel a pending empty-room grace timer (someone came back / race started). */
function cancelRoomGrace(room: Room) {
  if (room.graceTimer) { clearTimeout(room.graceTimer); room.graceTimer = null; }
}

/**
 * Retire a lobby/finished room nobody is seated in — but only after a grace
 * window (Phase 2). A dropped solo host must be able to rejoin their lobby:
 * instant close made rejoin-room fail with "No room with that code." and
 * stranded the client on a dead screen. Any bind (join/rejoin/resume) or
 * race start cancels the timer; expiry closes only if still empty, still in
 * lobby/finished, and still the registered room for its code.
 */
function retireWhenEmpty(room: Room) {
  if (room.state !== 'lobby' && room.state !== 'finished') return;
  if (!room.seats.every((s) => !s.socketId)) return;
  cancelRoomGrace(room);
  room.graceTimer = setTimeout(() => {
    room.graceTimer = null;
    if (rooms.get(room.code) !== room) return;
    if (room.state !== 'lobby' && room.state !== 'finished') return;
    if (!room.seats.every((s) => !s.socketId)) return;
    // A seatless spectator may still be watching the channel: don't pull the
    // room out from under them. Their eventual disconnect re-arms the grace.
    const channel = io.sockets.adapter.rooms.get(room.code);
    if (channel && channel.size > 0) return;
    closeRoom(room);
  }, ROOM_GRACE_MS);
  room.graceTimer.unref();
}

/**
 * Host migration after the host socket went away: the next connected seat
 * inherits host rights (hostId + owner entitlement move together). In
 * finished state the results screen keys its Rematch button off hostId, so
 * every remaining member is told the new host via an additive `host-change`
 * broadcast (the original race-finished payload is now stale on their side).
 */
function migrateHostIfNeeded(room: Room, goneSocketId: string) {
  if (room.hostId !== goneSocketId) return;
  const next = room.seats.find((s) => s.socketId);
  if (next?.socketId) {
    room.hostId = next.socketId;
    room.hostOwnerHash = next.ownerHash;
    if (room.state === 'finished') io.to(room.code).emit('host-change', { code: room.code, hostId: room.hostId });
    return;
  }
  if (room.state === 'finished') { retireWhenEmpty(room); return; }
  // Racing with nobody connected: AI takeover runs the race out and the
  // finish path retires the room (via grace).
}

/**
 * Net room count for cap checks (Phase 4): when this socket replaces its OWN
 * room and the detach will close it (lobby/finished with no other seated
 * socket), the replacement is net-zero — at-cap must not block a host from
 * re-creating their own lobby. A room that survives the detach (racing, or
 * other players seated) still counts against the cap.
 */
function roomCountAfterDetach(myRoom: Room | null, socketId: string): number {
  const closesOwn = !!myRoom && rooms.has(myRoom.code)
    && (myRoom.state === 'lobby' || myRoom.state === 'finished')
    && myRoom.seats.every((s) => !s.socketId || s.socketId === socketId);
  return rooms.size - (closesOwn ? 1 : 0);
}

io.on('connection', (socket) => {
  let myRoom: Room | null = null;
  const handshakeAuth = socket.handshake.auth as { ownerId?: unknown; adminToken?: unknown } | undefined;
  socket.data.ownerHash = tokenHash(handshakeAuth?.ownerId);
  socket.data.isAdmin = isAdminHash(socket.data.ownerHash) || isAdminHash(tokenHash(handshakeAuth?.adminToken));
  const myIp: string = typeof socket.data.clientIp === 'string' ? socket.data.clientIp : clientIpOf(socket);
  socket.data.clientIp = myIp;
  let ipCounted = false;
  const countIpSocket = () => {
    if (ipCounted) return;
    ipCounted = true;
    socketsByIp.set(myIp, (socketsByIp.get(myIp) ?? 0) + 1);
  };
  const releaseIpSocket = () => {
    if (!ipCounted) return;
    ipCounted = false;
    const n = (socketsByIp.get(myIp) ?? 1) - 1;
    if (n <= 0) socketsByIp.delete(myIp); else socketsByIp.set(myIp, n);
  };
  countIpSocket();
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
  const rejoinTimes: number[] = [];

  // Switching rooms must release the old seat (Session 6): repeated
  // create-room used to orphan the previous lobby forever — its seat kept
  // pointing at this socket, host rights stayed stuck there, and the room
  // was never retired. This mirrors the disconnect cleanup for the old
  // room only; the new room then binds the socket fresh.
  const detachFromCurrentRoom = () => {
    if (!myRoom) return;
    const room = myRoom;
    myRoom = null;
    socket.leave(room.code);
    const seat = room.seats.find((s) => s.socketId === socket.id);
    if (seat) { seat.socketId = null; seat.ready = true; }
    // Intentional switch (create/join another room): an abandoned lobby or
    // finished room with nobody left closes immediately — no grace, the
    // owner chose to leave. Grace is for involuntary drops (disconnect).
    if ((room.state === 'lobby' || room.state === 'finished') && room.seats.every((s) => !s.socketId)) { closeRoom(room); return; }
    migrateHostIfNeeded(room, socket.id);
    emitLobby(room);
  };

  safe('create-room', (raw: unknown) => {
    if (!isRecord(raw)) { socket.emit('error-msg', 'Invalid room data.'); return; }
    const weather = validWeather(raw.weather);
    const laps = validLaps(raw.laps);
    const pitRule = validPitRule(raw.pitRule);
    const levels = raw.levels === undefined ? [0, 0, 0, 0] as [number, number, number, number] : validLevels(raw.levels);
    if (!weather || laps === null || !levels || pitRule === null) { socket.emit('error-msg', 'Invalid room options (weather/laps/upgrades).'); return; }
    const track = resolveTrack(raw, (socket.data.ownerHash as string | null) ?? null, socket.data.isAdmin === true);
    if (!track) { socket.emit('error-msg', 'That custom track failed validation on the server.'); return; }
    if (roomCountAfterDetach(myRoom, socket.id) >= MAX_ROOMS) { socket.emit('error-msg', 'Server is full — try again shortly.'); return; }
    if (!ipBucketAllow(myIp, 'room')) { socket.emit('error-msg', 'Creating rooms too fast — try again shortly.'); return; }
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
      timer: null, graceTimer: null, rematchPending: false, startedAt: 0,
    };
    detachFromCurrentRoom(); // a second create-room releases the first lobby instead of orphaning it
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
    // SECURITY-1 (Phase 6): the seat-resume attempt below is a guess at
    // (room code × seat owner token) exactly like rejoin-room, so it must be
    // throttled identically — otherwise join-room is an unthrottled bypass of
    // the rejoin anti-token-guessing gate. EVERY identified attempt counts
    // (a wrong guess must not be free), sharing the SAME per-socket 10/min
    // rejoinTimes + per-IP 'rejoin' bucket as rejoin-room so alternating the
    // two handlers cannot double the allowance. Anonymous joins carry no
    // ownerHash, cannot resume a seat, and skip this layer (bounded by 'join').
    const joinOwnerHash = (socket.data.ownerHash as string | null) ?? null;
    if (joinOwnerHash) {
      const now = Date.now();
      while (rejoinTimes.length && now - rejoinTimes[0] > 60_000) rejoinTimes.shift();
      if (rejoinTimes.length >= 10) { socket.emit('error-msg', 'Rejoining too fast — try again shortly.'); return; }
      rejoinTimes.push(now);
      if (!ipBucketAllow(myIp, 'rejoin')) { socket.emit('error-msg', 'Rejoining too fast — try again shortly.'); return; }
    }
    // Phase 8C: parse + apply the seat discriminator exactly like rejoin-room,
    // so a manual re-join resumes the INTENDED car (multi-seat owner) instead
    // of the first owned seat. A malformed value is rejected outright; a
    // present-but-unmatched discriminator never silently falls back to a
    // different owned seat or to spectating.
    let joinMatch: { slot?: number; carId?: string } | undefined;
    if (payload.slot !== undefined || payload.carId !== undefined) {
      const slotOk = payload.slot === undefined
        || (typeof payload.slot === 'number' && Number.isInteger(payload.slot) && payload.slot >= 0 && payload.slot < MAX_PLAYERS);
      const carOk = payload.carId === undefined
        || (typeof payload.carId === 'string' && payload.carId.length > 0 && payload.carId.length <= 64);
      if (!slotOk || !carOk) { socket.emit('error-msg', 'Invalid join request.'); return; }
      joinMatch = {};
      if (typeof payload.slot === 'number') joinMatch.slot = payload.slot;
      if (typeof payload.carId === 'string') joinMatch.carId = payload.carId;
    }
    // Seat-bound resume first (Session 4): a returning client whose
    // handshake ownerId owns a disconnected seat in this room reclaims
    // THAT seat (same slot/car) instead of spectating or taking a new one.
    const resumable = findResumableSeat(room, joinOwnerHash, joinMatch);
    if (resumable) {
      if (myRoom && myRoom !== room) detachFromCurrentRoom();
      myRoom = room;
      bindSeatToSocket(room, socket, resumable);
      emitResumePayloads(room, socket, resumable);
      if (room.sim || room.state === 'finished') emitLobby(room);
      return;
    }
    // Phase 8C: a discriminator that matched no resumable seat is a visible
    // rejection (like rejoin-room), not a silent spectate/new-seat fallback.
    if (joinMatch) { socket.emit('error-msg', 'Join failed: that seat is not yours to resume in this room.'); return; }
    // Plain join (new seat / spectator): a generous per-IP bound that does not
    // throttle human-paced joins but caps spectator floods and the observable
    // wrong-guess-spectates oracle (Phase 6). Anonymous joins hit only this.
    if (!ipBucketAllow(myIp, 'join')) { socket.emit('error-msg', 'Joining too fast — try again shortly.'); return; }
    // Finished room: replay the retained authoritative results immediately
    // instead of trapping the spectator on a dead race screen.
    if (room.state === 'finished') {
      if (myRoom && myRoom !== room) detachFromCurrentRoom();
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
      if (myRoom && myRoom !== room) detachFromCurrentRoom();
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
    if (myRoom && myRoom !== room) detachFromCurrentRoom();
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
    // Rate-limited like publish/report/rate (Phase 1): a rejoin attempt is a
    // guess at (room code × seat owner token), and tokenHash accepts any
    // 8–128-char string, so low-entropy custom tokens are brute-forceable
    // unless attempts are throttled. Per-socket 10/min stops a loop on one
    // connection; the per-IP bucket (APEX_IP_REJOIN_PER_MIN, default 30)
    // stops reconnecting with a fresh socket/identity per guess. Every
    // attempt counts, like publish — legitimate rejoins are ~1 per drop.
    const now = Date.now();
    while (rejoinTimes.length && now - rejoinTimes[0] > 60_000) rejoinTimes.shift();
    if (rejoinTimes.length >= 10) { socket.emit('error-msg', 'Rejoining too fast — try again shortly.'); return; }
    rejoinTimes.push(now);
    if (!ipBucketAllow(myIp, 'rejoin')) { socket.emit('error-msg', 'Rejoining too fast — try again shortly.'); return; }
    const payload = isRecord(raw) ? raw : {};
    const code = validRoomCode(payload.code);
    if (!code) { socket.emit('error-msg', INVALID_CODE_MSG); return; }
    const room = rooms.get(code);
    if (!room) { socket.emit('error-msg', INVALID_CODE_MSG); return; }
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    // Optional seat discriminator (Phase 2): validate types when present. A
    // multi-seat owner sends the slot/carId it intends to resume; a malformed
    // value is rejected outright rather than silently ignored.
    let match: { slot?: number; carId?: string } | undefined;
    if (payload.slot !== undefined || payload.carId !== undefined) {
      const slotOk = payload.slot === undefined
        || (typeof payload.slot === 'number' && Number.isInteger(payload.slot) && payload.slot >= 0 && payload.slot < MAX_PLAYERS);
      const carOk = payload.carId === undefined
        || (typeof payload.carId === 'string' && payload.carId.length > 0 && payload.carId.length <= 64);
      if (!slotOk || !carOk) { socket.emit('error-msg', 'Invalid rejoin request.'); return; }
      match = {};
      if (typeof payload.slot === 'number') match.slot = payload.slot;
      if (typeof payload.carId === 'string') match.carId = payload.carId;
    }
    const spectator = payload.spectator === true;
    // A rejoin must NEVER live-take-over a live driving socket (Phase 6): it
    // may only reclaim a cleanly disconnected seat or a zombie seat (stale
    // socket id the server no longer holds). allowLiveTakeover=false removes
    // the old "kick the live seat" fallback, which let a same-owner spectating
    // / second tab evict the driving tab. A spectating rejoin (spectator:true)
    // never even looks for a seat; a driver rejoin with no disconnected seat
    // is rejected (ack-gate intact) rather than kicking a live driver.
    const seat = spectator ? undefined : findResumableSeat(room, ownerHash, match);
    if (seat) {
      if (myRoom && myRoom !== room) detachFromCurrentRoom();
      myRoom = room;
      bindSeatToSocket(room, socket, seat);
      emitResumePayloads(room, socket, seat);
      if (room.sim || room.state === 'finished') emitLobby(room);
      return;
    }
    if (spectator) {
      if (myRoom && myRoom !== room) detachFromCurrentRoom();
      myRoom = room;
      cancelRoomGrace(room); // a watcher is present: keep the room alive
      socket.join(room.code);
      socket.emit('room-rejoined', { code: room.code, playerId: socket.id, mySlot: -1, myCarId: null, spectating: true, hostId: room.hostId });
      if (room.state === 'finished') {
        // Phase 8: mirror the join-room spectator path — race-start carries
        // the room context (roomState 'finished'), then the retained replay
        // refreshes the results. A results-screen spectator reconciles hostId
        // and (for a newer generation) revives instead of stranding.
        socket.emit('race-start', raceStartPayload(room, -1));
        const replay = retainedResultsPayload(room);
        if (replay) socket.emit('race-finished', replay);
      } else if (room.sim) {
        // Phase 8: a spectator rejoining a RACING room gets race-start exactly
        // like the join-room spectator path — a results-screen spectator whose
        // drop spanned rematch+start revives into the new race (the client's
        // roomState-'racing' revival listener) instead of stranding on stale
        // results with only a snapshot stream it cannot map.
        socket.emit('race-start', raceStartPayload(room, -1));
        const snap = snapshotPayload(room);
        if (snap) socket.emit('snapshot', snap);
      } else {
        // Lobby-state spectator: replay a pending rematch reset so a client
        // on the results screen transitions, then give it the room context.
        if (room.rematchPending) socket.emit('rematch-reset', { code: room.code });
        socket.emit('lobby', publicRoom(room, socket.id));
      }
      return;
    }
    // Phase 8B: distinguish a half-open window / second tab ("your seat is
    // still connected elsewhere" — retryable once the server reaps the old
    // socket or the other tab closes) from "not yours to resume" (no owned
    // seat matches). The live-seat check targets exactly the seats the caller
    // asked for, so a wrong discriminator still reads "not yours" — multi-seat
    // disambiguation and the ack-gate are unchanged.
    const owned = ownerHash ? room.seats.filter((s) => s.ownerHash === ownerHash) : [];
    const targeted = match
      ? owned.filter((s) => (match.slot === undefined || room.seats.indexOf(s) === match.slot)
          && (match.carId === undefined || s.carId === match.carId))
      : owned;
    if (targeted.some((s) => !!s.socketId && io.sockets.sockets.has(s.socketId))) {
      socket.emit('error-msg', 'Rejoin failed: your seat is still connected elsewhere — close that tab (or wait a moment for the server to release a dropped connection), then retry.');
      return;
    }
    if (match) { socket.emit('error-msg', 'Rejoin failed: that seat is not yours to resume in this room.'); return; }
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
      if (roomCountAfterDetach(myRoom, socket.id) >= MAX_ROOMS) { socket.emit('error-msg', 'Server is full — try again shortly.'); return; }
      if (!ipBucketAllow(myIp, 'room')) { socket.emit('error-msg', 'Creating rooms too fast — try again shortly.'); return; }
      const pool = [...officialTracks(), ...[...registry.values()].filter((e) => e.status === 'approved' && validatedIds.has(e.def.id)).map((e) => e.def)];
      room = {
        code: makeCode(), hostId: socket.id, hostOwnerHash: (socket.data.ownerHash as string | null) ?? null,
        seats: [{ socketId: socket.id, ownerHash: (socket.data.ownerHash as string | null) ?? null, name, color: COLORS[0], levels, bodyId: validBodyId(payload.bodyId), ready: true, carId: null, isAI: false }],
        track: pool[Math.floor(Math.random() * pool.length)],
        laps, weather, pitRule,
        state: 'lobby', public: true, results: null,
        sim: null, drivers: new Map(), inputs: new Map(), inputAt: new Map(), progress: new Map(), laneEdges: new Set(),
        timer: null, graceTimer: null, rematchPending: false, startedAt: 0,
      };
      rooms.set(room.code, room);
      created = true;
    }
    if (myRoom && myRoom !== room) detachFromCurrentRoom();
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
    // Per-IP publish budget: a fresh socket+self-minted identity must not
    // reset the allowance (Session 6 Sybil guard).
    if (!ipBucketAllow(myIp, 'publish')) { socket.emit('publish-result', { ok: false, error: 'Publishing too fast — try again shortly.' }); return; }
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
    let existing = def.id ? registry.get(def.id) : undefined;
    const idOk = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(def.id) && !def.id.startsWith('official-');
    if (!idOk || (existing && existing.ownerHash !== ownerHash)) def.id = freshTrackId();
    // Recompute after any fresh-id reassignment: the pre-check entry is NOT
    // this publish (an attacker's overwrite attempt must consume a new slot,
    // and must be able to be rejected when the registry is full).
    existing = def.id ? registry.get(def.id) : undefined;
    if (!existing) {
      // Cap accounting (Session 6): pending submissions consume storage
      // (TOTAL) and per-owner slots, never the approved library cap — that
      // cap is enforced at approval time, so pending junk cannot deadlock
      // publishing, and an admin purge always frees room again.
      const isAdminCaller = socket.data.isAdmin === true;
      if (!isAdminCaller) {
        let ownerCount = 0;
        for (const e of registry.values()) if (e.ownerHash === ownerHash) ownerCount++;
        if (ownerCount >= MAX_TRACKS_PER_OWNER) {
          socket.emit('publish-result', { ok: false, error: 'You have too many submitted tracks — delete one first.' });
          return;
        }
      }
      if (registry.size >= MAX_TRACKS_TOTAL) { socket.emit('publish-result', { ok: false, error: 'Track registry is full.' }); return; }
    }
    const v = fullValidation(def);
    if (!v.ok) {
      socket.emit('publish-result', { ok: false, error: v.issues[0] ?? 'Track failed validation.' });
      return;
    }
    const entry = registerTrack(def, ownerHash, socket.data.isAdmin === true);
    socket.emit('publish-result', { ok: true, id: def.id, status: entry.status, version: entry.version });
    broadcastTracks();
  });

  safe('delete-track', (raw: unknown) => {
    const payload = isRecord(raw) ? raw : {};
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) return;
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    // Owners delete their own; admins may delete anyone's (purge path).
    if (socket.data.isAdmin !== true && (!ownerHash || entry.ownerHash !== ownerHash)) {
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
    if (!ipBucketAllow(myIp, 'rate')) { fail('Rating too fast — try again shortly.'); return; }
    const ownerHash = (socket.data.ownerHash as string | null) ?? null;
    if (!ownerHash) { fail('Connect with a client identity to rate tracks.'); return; }
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) { fail('Unknown track.'); return; }
    if (!validatedIds.has(entry.def.id) || !(socket.data.isAdmin === true || entry.status === 'approved' || entry.ownerHash === ownerHash)) {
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
    if (socket.data.isAdmin !== true) { fail('Admin access required.'); return; }
    const action = payload.action;
    if (action !== 'approve' && action !== 'reject' && action !== 'hide' && action !== 'unhide' && action !== 'purge') {
      fail('Invalid moderation action.'); return;
    }
    const entry = typeof payload.id === 'string' ? registry.get(payload.id) : undefined;
    if (!entry) { fail('Unknown track.'); return; }
    // Purge (Session 6): admin-only permanent removal of ANY track,
    // including pending junk — the escape hatch that keeps registry caps
    // from ever deadlocking (delete-track was owner-only).
    if (action === 'purge') {
      registry.delete(entry.def.id);
      saveRegistry();
      socket.emit('moderate-result', { ok: true, id: entry.def.id, status: 'purged', purged: true });
      broadcastTracks();
      return;
    }
    // Approved-library cap, enforced at approval time (admin publishes
    // bypass it — they go straight to approved — so keep this check on
    // the moderation path only).
    if ((action === 'approve' || action === 'unhide') && entry.status !== 'approved' && approvedTrackCount() >= MAX_TRACKS) {
      fail(`Approved-track limit (${MAX_TRACKS}) reached — purge a track first.`);
      return;
    }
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
    if (!ipBucketAllow(myIp, 'report')) { fail('Reporting too fast — try again shortly.'); return; }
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
    myRoom.rematchPending = true; // replayed to clients that rejoin while offline (Phase 2)
    cancelRoomGrace(myRoom);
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
    if (myRoom.seats.some((s) => s.socketId === socket.id)) { emitLobby(myRoom); return; }
    // Seatless member (spectator) in a LOBBY-state room: give it the room
    // context so a rematch/rejoin lands in the lobby, not the create/join UI
    // (Phase 2). Mid-race/finished spectators still get nothing here (S7).
    if (myRoom.state === 'lobby') socket.emit('lobby', publicRoom(myRoom, socket.id));
  });

  safe('disconnect', () => {
    releaseIpSocket();
    if (!myRoom) return;
    const seat = myRoom.seats.find((s) => s.socketId === socket.id);
    if (seat) {
      seat.socketId = null;
      // Keep isAI=false on a human seat: it stays resumable by ownerHash
      // (rejoin-room / join-room), the lobby shows "AI takeover", and the
      // race timer AI-drives the car while socketless. ready is left as the
      // player set it so a same-seat lobby resume preserves it (Phase 2);
      // the disconnected display ignores ready anyway.
    }
    // Involuntary drop of the last seated socket in a lobby/finished room:
    // retain for a grace window instead of closing instantly, so the dropped
    // owner can still rejoin their seat (Phase 2 — solo-host lobby rejoin).
    if ((myRoom.state === 'lobby' || myRoom.state === 'finished') && myRoom.seats.every((s) => !s.socketId)) {
      retireWhenEmpty(myRoom);
      return;
    }
    // Host migration: next connected human inherits host rights; in finished
    // state the new host is broadcast so its Rematch button works (Phase 2).
    migrateHostIfNeeded(myRoom, socket.id);
    emitLobby(myRoom);
  });
});

// Boot sequence (Phase 4): lock the data dir exclusively BEFORE touching the
// registry, clean stranded temps from any crashed predecessor, publish our
// real pid, then load + start the background geometry validation. Runs after
// all module definitions so the empty-registry completion path can safely
// touch the list cache. Phase 7: lock acquisition is async (flock handshake).
await acquireDataDirLock(); // exits when another live server owns this data dir
if (lockHeld) { cleanStrandedTemps(); writePidFile(); }
loadRegistry();
serverReady = !saveBlocked;
if (!serverReady) console.error('[apexslots] NOT READY: /health will report 503 until the registry save blockage above is resolved by an operator');

httpServer.listen(PORT, HOST, () => {
  console.log(`[apexslots] authoritative server on ${HOST ?? '*'}:${PORT}`);
});

// Shutdown flush (Session 6): systemd stops the service with SIGTERM — drain
// any in-flight serialized write, synchronously flush whatever is still
// dirty (fsynced, .bak preserved), then exit. Bounded so a wedged fs can
// never hang the stop forever.
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[apexslots] ${signal} received — flushing registry and shutting down`);
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const force = setTimeout(() => {
    console.error('[apexslots] shutdown timed out — forcing exit');
    process.exit(1);
  }, 5000);
  force.unref();
  try {
    await saveChain;
    if (saveDirty) {
      if (saveBlocked) {
        console.error('[apexslots] registry NOT flushed on shutdown: saves are blocked (unquarantinable corrupt file or lost data-dir lock — see the error log)');
      } else {
        saveDirty = false;
        writeRegistrySync();
        console.log('[apexslots] registry flushed on shutdown');
      }
    }
  } catch (e) {
    console.error('[apexslots] registry flush on shutdown FAILED', e);
  }
  for (const room of rooms.values()) stopRoom(room);
  clearTimeout(force);
  try { io.close(); } catch { /* already closed */ }
  try { httpServer.close(); } catch { /* already closed */ }
  releaseDataDirLock(); // next instance may boot immediately after we exit
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
// Best-effort lock/pidfile release on any exit path (incl. the forced-exit
// timeout above). Phase 7: with flock, even a SIGKILL/crash releases the lock
// — the kernel closes our watchdog pipe, the holder coprocess exits, and the
// flock is dropped. No stale-lock state can survive us.
process.on('exit', releaseDataDirLock);
