// Adversarial socket tests: malformed payloads must be rejected and the
// server must stay alive. Run against a running server:
//   npm run server &  npm run test:server
import { io, type Socket } from 'socket.io-client';
import { officialTracks } from '../shared/trackModel.js';

const url = process.env.APEX_SERVER ?? 'http://localhost:3001';
let failures = 0;
const check = (n: string, c: boolean, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!c) failures++; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function healthy(): Promise<boolean> {
  try { const r = await fetch(new URL('/health', url)); return r.ok; } catch { return false; }
}
function connect(ownerId: string | null = 'sectest-owner-token'): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(url, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 8000);
  });
}
const once = (s: Socket, ev: string, ms = 2500) => new Promise<unknown>((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  s.once(ev, (v: unknown) => { clearTimeout(t); resolve(v); });
});

check('server healthy at start', await healthy());

const a = await connect();

// publish-track with null / unknown-kind pieces: rejected, server alive.
a.emit('publish-track', { track: { version: 2, pieces: [null, null, null], id: 'x' }, ownerId: 'a' });
const pub1 = await once(a, 'publish-result') as { ok: boolean } | null;
check('publish null pieces rejected', pub1?.ok === false);
check('server alive after null pieces', await healthy());

a.emit('publish-track', { track: { version: 2, pieces: [{ kind: 'nope', id: '1', dir: 'R' }, { kind: 'straight', id: '2', dir: 'R' }, { kind: 'straight', id: '3', dir: 'R' }], id: 123 }, ownerId: 'a' });
const pub2 = await once(a, 'publish-result') as { ok: boolean } | null;
check('publish bad kind / numeric id rejected', pub2?.ok === false);
check('server alive after bad publish', await healthy());

// Non-string name must not crash create-room.
a.emit('create-room', { name: 123, levels: [0, 0, 0, 0] });
await Promise.race([once(a, 'room-created', 1500), once(a, 'error-msg', 1500)]);
check('server alive after numeric name', await healthy());

// Invalid weather / laps / levels rejected with error-msg, no room created.
for (const [label, payload] of [
  ['godmode weather', { name: 'A', levels: [0, 0, 0, 0], weather: 'godmode' }],
  ['laps string', { name: 'A', levels: [0, 0, 0, 0], laps: 'abc' }],
  ['levels string', { name: 'A', levels: 'nope' }],
  ['pitRule string', { name: 'A', levels: [0, 0, 0, 0], pitRule: 'yes' }],
  ['null payload', null],
] as const) {
  a.emit('create-room', payload);
  const err = await once(a, 'error-msg');
  check(`create-room rejects ${label}`, typeof err === 'string');
  check(`server alive after ${label}`, await healthy());
}

// quick-match with godmode weather rejected.
a.emit('quick-match', { name: 'A', levels: [0, 0, 0, 0], weather: 'godmode' });
const qerr = await once(a, 'error-msg');
check('quick-match rejects godmode weather', typeof qerr === 'string');

// Race flow: start a race, then hammer input with garbage.
const b = await connect();
b.emit('create-room', { name: 'Host', levels: [0, 0, 0, 0] });
const created = await once(b, 'room-created') as { code: string } | null;
check('valid create-room works', !!created?.code);
const startedP = once(b, 'race-start', 6000);
b.emit('start-race');
const started = await startedP;
check('valid race starts', started !== null);
let snapshots = 0;
b.on('snapshot', () => snapshots++);
for (const bad of [null, undefined, 'x', 42, [], { throttle: 'fast', brake: {} }, { throttle: 5, brake: -1 }]) {
  b.emit('input', bad);
  await wait(120);
}
await wait(800);
check('server alive after garbage inputs', await healthy());
check('snapshots still flowing after garbage inputs', snapshots > 3, `snapshots=${snapshots}`);

// Server-owned stats: clamped levels + validated body, broadcast in grid.
// Level-0 + Vortex (+2 top, +1 grip, +1 acc) must arrive as 32/23/19/1.2 —
// never the old STOCK_STATS special case, never unclamped cheats.
const c = await connect();
c.emit('create-room', { name: 'Stats', levels: [0, 0, 0, 0], bodyId: 'vortex' });
await once(c, 'room-created');
const statsStartP = once(c, 'race-start', 6000);
c.emit('start-race');
const statsStart = await statsStartP as { grid: Array<{ stats?: { topSpeed: number; acceleration: number; grip: number; laneChangeSpeed: number }; body?: string }> } | null;
const mine = statsStart?.grid?.[0];
check('server stats: level-0 Vortex = 32/23/19/1.2',
  mine?.stats?.topSpeed === 32 && mine?.stats?.acceleration === 23 && mine?.stats?.grip === 19 && mine?.stats?.laneChangeSpeed === 1.2 && mine?.body === 'vortex',
  JSON.stringify(mine));

const d = await connect();
d.emit('create-room', { name: 'Cheat', levels: [1000, 1000, 1000, 1000], bodyId: 'not-a-body' });
await once(d, 'room-created');
const cheatStartP = once(d, 'race-start', 6000);
d.emit('start-race');
const cheatStart = await cheatStartP as { grid: Array<{ stats?: { topSpeed: number; grip: number }; body?: string }> } | null;
const cheatMine = cheatStart?.grid?.[0];
check('server stats: levels clamped to 10, unknown body = starter',
  cheatMine?.stats?.topSpeed === 48 && cheatMine?.stats?.grip === 60 && cheatMine?.body === 'studio-gt',
  JSON.stringify(cheatMine));

// Pit-rule flag (Phase 4): host-set boolean at room creation; weather no
// longer implies it — a wet online race is unenforced unless the host opted in.
{
  const w = await connect();
  w.emit('create-room', { name: 'Wet', levels: [0, 0, 0, 0], weather: 'wet' });
  await once(w, 'room-created');
  const wetStartP = once(w, 'race-start', 6000);
  w.emit('start-race');
  const wetStart = await wetStartP as { weather?: string; pitRule?: boolean } | null;
  check('wet online race: pitRule defaults false (no enforcement)', wetStart?.weather === 'wet' && wetStart?.pitRule === false, JSON.stringify(wetStart));
  w.disconnect();

  const pr = await connect();
  pr.emit('create-room', { name: 'Pit', levels: [0, 0, 0, 0], pitRule: true });
  await once(pr, 'room-created');
  const pitStartP = once(pr, 'race-start', 6000);
  pr.emit('start-race');
  const pitStart = await pitStartP as { pitRule?: boolean } | null;
  check('host pitRule=true reaches race-start payload', pitStart?.pitRule === true, JSON.stringify(pitStart));
  pr.disconnect();
}

// Private rooms must not be dropped into by quick-match.
const p1 = await connect();
p1.emit('create-room', { name: 'Priv', levels: [0, 0, 0, 0] });
const privCreated = await once(p1, 'room-created') as { code: string } | null;
const p2 = await connect();
const qJoinP = Promise.race([once(p2, 'room-created', 3000), once(p2, 'room-joined', 3000)]) as Promise<{ code: string } | null>;
p2.emit('quick-match', { name: 'Q', levels: [0, 0, 0, 0] });
const qJoined = await qJoinP;
check('quick-match does not enter private room', !!privCreated && !!qJoined && qJoined.code !== privCreated.code,
  `priv=${privCreated?.code} quick=${qJoined?.code}`);
p1.disconnect();
p2.disconnect();

// Input lease: after inputs stop, the server car must decay to neutral
// instead of latching the last throttle (pause/network-loss safety).
const e = await connect();
e.emit('create-room', { name: 'Lease', levels: [2, 2, 2, 2] });
await once(e, 'room-created');
const leaseStartP = once(e, 'race-start', 6000);
e.emit('start-race');
await leaseStartP;
type SnapCar = { throttle: number; speed: number };
let lastThrottle = 1, seenMoving = false;
e.on('snapshot', (p: { cars: SnapCar[] }) => {
  const mine2 = p.cars[0];
  if (mine2) { lastThrottle = mine2.throttle; if (mine2.speed > 3) seenMoving = true; }
});
const driveTimer = setInterval(() => e.emit('input', { throttle: 1, brake: 0, laneChange: false }), 80);
await wait(6500); // includes the 3.2s shared countdown before the sim starts
clearInterval(driveTimer); // inputs stop entirely (as on pause/tab-hide)
await wait(1800);
check('car moved under live input', seenMoving);
check('throttle lease-decays to neutral after inputs stop', lastThrottle < 0.1, `lastThrottle=${lastThrottle.toFixed(2)}`);

// Track ownership: handshake-token identity only. Another client must not
// be able to overwrite or delete a published track, owner tokens/hashes
// must never appear in broadcasts, and anonymous publish is rejected.
{
  const ownId = `pub-sectest-${Date.now().toString(36)}`;
  const base = structuredClone(officialTracks()[0]);
  const o1 = await connect('owner-token-alpha');
  const o2 = await connect('owner-token-beta');
  type PubEntry = { def: { id: string; name: string }; mine: boolean };
  let list1: PubEntry[] = [], list2: PubEntry[] = [];
  o1.on('published-tracks', (l: PubEntry[]) => { list1 = Array.isArray(l) ? l : []; });
  o2.on('published-tracks', (l: PubEntry[]) => { list2 = Array.isArray(l) ? l : []; });
  await wait(600);

  o1.emit('publish-track', { track: { ...base, id: ownId, name: 'OwnerTrack' } });
  const r1 = await once(o1, 'publish-result') as { ok: boolean; id?: string } | null;
  await wait(600);
  const mine1 = list1.find((e) => e.def.id === ownId);
  const mine2 = list2.find((e) => e.def.id === ownId);
  check('owner publish accepted under its id', r1?.ok === true && r1?.id === ownId, JSON.stringify(r1));
  check('broadcast personalised: mine=true only for owner', mine1?.mine === true && mine2?.mine === false);
  check('no owner token/hash in broadcast payloads',
    !JSON.stringify([list1, list2]).includes('owner-token') && !/ownerHash|ownerId/.test(JSON.stringify(list1)));

  // Attacker republishes the same id with a defaced def: server must issue
  // a FRESH id, leaving the owner's entry untouched.
  o2.emit('publish-track', { track: { ...base, id: ownId, name: 'Defaced' } });
  const r2 = await once(o2, 'publish-result') as { ok: boolean; id?: string } | null;
  await wait(600);
  check('overwrite attempt gets fresh id, original intact',
    r2?.ok === true && r2?.id !== ownId && list1.find((e) => e.def.id === ownId)?.def.name === 'OwnerTrack',
    JSON.stringify(r2));
  const stolenId = r2?.id;

  // Attacker tries to delete the owner's track (even spoofing ownerId).
  o2.emit('delete-track', { id: ownId, ownerId: 'owner-token-alpha' });
  await wait(600);
  check('non-owner delete rejected, track intact', list1.some((e) => e.def.id === ownId && e.def.name === 'OwnerTrack'));

  // Anonymous (no handshake token) cannot publish at all.
  const anon = await connect(null);
  anon.emit('publish-track', { track: { ...base, id: `pub-anon-${Date.now().toString(36)}` } });
  const r3 = await once(anon, 'publish-result') as { ok: boolean } | null;
  check('anonymous publish rejected', r3?.ok === false);
  anon.disconnect();

  // Owner cleanup: delete own track plus the attacker's fresh-id copy is
  // deletable by the attacker (proves delete still works for the owner).
  o2.emit('delete-track', { id: stolenId });
  o1.emit('delete-track', { id: ownId });
  await wait(800);
  check('owner delete works', !list1.some((e) => e.def.id === ownId) && !list2.some((e) => e.def.id === stolenId));
  o1.disconnect();
  o2.disconnect();
}

// Finished-room lifecycle: idle racers DNF at 30s, race-finished is the
// authoritative payload, a late spectator gets the retained results, and
// only the host can rematch (resetting the room to lobby).
const f = await connect();
f.emit('create-room', { name: 'Fin', levels: [2, 2, 2, 2], laps: 1 });
const finCreated = await once(f, 'room-created') as { code: string } | null;
const g = await connect();
check('second racer created finished-test room', !!finCreated?.code);
g.emit('join-room', { code: finCreated!.code, name: 'Guest', levels: [2, 2, 2, 2] });
await once(g, 'room-joined');
const finStartP = once(f, 'race-start', 6000);
f.emit('start-race');
await finStartP;
console.log('  (waiting ~35s for idle racers to DNF and the race to finish…)');
const finPayload = await once(f, 'race-finished', 90_000) as { cars: Array<{ dnf: boolean; finished: boolean }>; standings: string[]; hostId: string } | null;
check('race-finished payload authoritative (cars+standings+hostId)',
  !!finPayload && finPayload.cars.length === 2 && finPayload.standings.length === 2 && finPayload.hostId === f.id,
  finPayload ? `hostIdMatch=${finPayload.hostId === f.id}` : 'timeout');

const h = await connect();
const hStartP = once(h, 'race-start', 4000);
h.emit('join-room', { code: finCreated!.code, name: 'Late', levels: [0, 0, 0, 0] });
await hStartP;
h.emit('request-results');
const hReplay = await once(h, 'race-finished', 4000) as { cars: unknown[] } | null;
check('late spectator receives retained results', !!hReplay && hReplay.cars.length === 2);

g.emit('rematch');
const gLobby = await once(g, 'lobby', 1500);
check('non-host rematch rejected', gLobby === null);

const fLobbyP = once(f, 'lobby', 4000);
f.emit('rematch');
const fLobby = await fLobbyP as { code: string; seats: unknown[] } | null;
check('host rematch resets room to lobby', !!fLobby && fLobby.code === finCreated!.code && fLobby.seats.length === 2);

a.disconnect();
b.disconnect();
c.disconnect();
d.disconnect();
e.disconnect();
f.disconnect();
g.disconnect();
h.disconnect();
console.log(failures === 0 ? '\nSECURITY TEST PASSED' : `\n${failures} FAILED`);
process.exit(failures ? 1 : 0);
