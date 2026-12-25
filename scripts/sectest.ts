// Adversarial socket tests: malformed payloads must be rejected and the
// server must stay alive. Run against a running server:
//   npm run server &  npm run test:server
import { io, type Socket } from 'socket.io-client';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { officialTracks } from '../shared/trackModel.js';

const url = process.env.APEX_SERVER ?? 'http://localhost:3001';
let failures = 0;
const check = (n: string, c: boolean, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!c) failures++; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function healthy(): Promise<boolean> {
  try { const r = await fetch(new URL('/health', url)); return r.ok; } catch { return false; }
}
let connectSeq = 0;
function connect(ownerId: string | null = `sectest-owner-${++connectSeq}`): Promise<Socket> {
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

// Session 5: set-ready boolean guard + exact-6 join codes. Non-boolean
// ready values must not flip the seat (the old !!ready coerced 'false'/1
// to ready); malformed codes get one generic error that never echoes the
// raw input back.
{
  const srHost = await connect();
  const srGuest = await connect();
  srHost.emit('create-room', { name: 'ReadyHost', levels: [0, 0, 0, 0] });
  const srCreated = await once(srHost, 'room-created') as { code: string } | null;
  check('set-ready test room created', !!srCreated?.code);
  const srJoinP = once(srGuest, 'room-joined', 4000);
  // Lowercase is normalised server-side and must still join.
  srGuest.emit('join-room', { code: srCreated!.code.toLowerCase(), name: 'ReadyGuest', levels: [0, 0, 0, 0] });
  check('join-room accepts lowercase 6-char code (normalised)', (await srJoinP) !== null);
  type ReadyLobbySeat = { ready: boolean; you: boolean };
  const lobbyFor = async (s: Socket): Promise<ReadyLobbySeat[] | null> => {
    const p = once(s, 'lobby', 4000) as Promise<{ seats: ReadyLobbySeat[] } | null>;
    s.emit('request-lobby');
    return (await p)?.seats ?? null;
  };
  for (const bad of ['yes', 'false', 1, 0, null, {}, []]) srGuest.emit('set-ready', bad);
  await wait(500);
  const readyAfterBad = (await lobbyFor(srGuest))?.find((s) => s.you);
  check('set-ready ignores non-boolean values (seat stays unready)', readyAfterBad?.ready === false, JSON.stringify(readyAfterBad));
  const readyP = once(srGuest, 'lobby', 4000) as Promise<{ seats: ReadyLobbySeat[] } | null>;
  srGuest.emit('set-ready', true);
  const readyTrue = (await readyP)?.seats.find((s) => s.you);
  check('set-ready boolean true marks the seat ready', readyTrue?.ready === true, JSON.stringify(readyTrue));
  srGuest.emit('set-ready', 'false');
  await wait(500);
  const readyAfterString = (await lobbyFor(srGuest))?.find((s) => s.you);
  check("set-ready string 'false' does not clear a ready seat", readyAfterString?.ready === true, JSON.stringify(readyAfterString));
  const unreadyP = once(srGuest, 'lobby', 4000) as Promise<{ seats: ReadyLobbySeat[] } | null>;
  srGuest.emit('set-ready', false);
  const readyFalse = (await unreadyP)?.seats.find((s) => s.you);
  check('set-ready boolean false clears the seat', readyFalse?.ready === false, JSON.stringify(readyFalse));
  srGuest.disconnect();
  srHost.disconnect();
  await wait(300);

  const probe = await connect();
  const badCodes: Array<[string, unknown]> = [
    ['too short', 'ABC12'],
    ['too long', 'ABC1234'],
    ['symbol marker', 'XYZZY!'],
    ['whitespace only', '   '],
    ['numeric code', 123456],
    ['missing code', undefined],
    ['well-formed but unknown', 'QQQQQQ'],
    ['padded unknown', '  qqqqqq  '],
  ];
  for (const [label, badCode] of badCodes) {
    const errP = once(probe, 'error-msg', 4000);
    probe.emit('join-room', { code: badCode, name: 'Probe', levels: [0, 0, 0, 0] });
    const err = await errP as string | null;
    check(`join-room rejects ${label} with the generic error (raw input never echoed)`,
      err === 'No room with that code.', JSON.stringify(err));
  }
  const rejErrP = once(probe, 'error-msg', 4000);
  probe.emit('rejoin-room', { code: 'BAD!XY' });
  const rejErr = await rejErrP as string | null;
  check('rejoin-room rejects malformed code with the generic error (no echo)', rejErr === 'No room with that code.', JSON.stringify(rejErr));
  probe.disconnect();
}

// Session 7: lobby-phase adversarial cases — add-bots (host-only, count
// default/cap), set-track (host-only, resolvable ids, malformed defs,
// garbage payloads), request-lobby from non-seats, and further bogus join
// payload shapes. All must be ignored/rejected without state changes.
{
  const advHost = await connect();
  advHost.emit('create-room', { name: 'AdvHost', levels: [0, 0, 0, 0] });
  const advCreated = await once(advHost, 'room-created') as { code: string } | null;
  check('s7 lobby-adversarial room created', !!advCreated?.code);
  type AdvLobby = { trackId: string; seats: Array<{ you: boolean }> } | null;
  const lobbyOf = async (s: Socket): Promise<AdvLobby> => {
    const p = once(s, 'lobby', 4000) as Promise<AdvLobby>;
    s.emit('request-lobby');
    return await p;
  };

  // request-lobby from a socket that is in no room: no lobby, no crash.
  const lone = await connect();
  const loneLobbyP = once(lone, 'lobby', 700);
  lone.emit('request-lobby', { garbage: 'x' });
  lone.emit('request-lobby');
  check('s7: request-lobby from a socket in no room gets no lobby event',
    (await loneLobbyP) === null && await healthy());
  lone.disconnect();

  // add-bots: non-numeric count defaults to a 2-seat field (host alone -> 2).
  // (Settle-then-request-lobby pattern: a one-shot lobby listener can be
  // satisfied by an earlier broadcast still in flight on this socket.)
  advHost.emit('add-bots', 'x');
  await wait(600);
  const defBotsLobby = await lobbyOf(advHost);
  check('s7: add-bots with a non-numeric count defaults to 2 seats', defBotsLobby?.seats.length === 2,
    `seats=${defBotsLobby?.seats.length}`);

  // Guest joins (takes the bot slot), then tries to add bots: host-only.
  const advGuest = await connect();
  // Counter (not a one-shot listener) for the no-lobby assertions below:
  // emitLobby broadcasts from earlier steps can still be in flight on this
  // socket when a one-shot listener registers.
  let advGuestLobbyCount = 0;
  advGuest.on('lobby', () => { advGuestLobbyCount++; });
  const advJoinP = once(advGuest, 'room-joined', 4000);
  advGuest.emit('join-room', { code: advCreated!.code, name: 'AdvGuest', levels: [0, 0, 0, 0] });
  check('s7: adversarial guest joined', (await advJoinP) !== null);
  await wait(600); // settle the join-time lobby broadcast before baselining the counter
  const guestLobbyCountBeforeBots = advGuestLobbyCount;
  advGuest.emit('add-bots', 6);
  await wait(800);
  check("s7: add-bots from a non-host is silently ignored (no lobby, seats unchanged)",
    advGuestLobbyCount === guestLobbyCountBeforeBots && (await lobbyOf(advGuest))?.seats.length === 2,
    `lobbies=${guestLobbyCountBeforeBots}->${advGuestLobbyCount}`);

  // Host add-bots with an absurd count caps at the 6-seat field.
  advHost.emit('add-bots', 999);
  await wait(600);
  const capBotsLobby = await lobbyOf(advHost);
  check('s7: add-bots count is capped at 6 seats', capBotsLobby?.seats.length === 6,
    `seats=${capBotsLobby?.seats.length}`);

  // set-track: host applies a valid official id (object and bare-string forms).
  const track0 = officialTracks()[0], track1 = officialTracks()[1];
  advHost.emit('set-track', { trackId: track1.id });
  await wait(600);
  check('s7: host set-track to a valid official track applies', (await lobbyOf(advHost))?.trackId === track1.id);

  // Non-host set-track is silently ignored: no lobby, track unchanged.
  await wait(600); // settle the host set-track broadcast to the guest seat
  const guestLobbyCountBeforeSet = advGuestLobbyCount;
  advGuest.emit('set-track', { trackId: track0.id });
  await wait(800);
  check('s7: set-track from a non-host is silently ignored (track unchanged)',
    advGuestLobbyCount === guestLobbyCountBeforeSet && (await lobbyOf(advGuest))?.trackId === track1.id);

  // Bogus trackId: resolveTrack falls back to the first official track.
  advHost.emit('set-track', { trackId: 'no-such-track-id' });
  await wait(600);
  check('s7: host set-track with a bogus trackId falls back to the first official track',
    (await lobbyOf(advHost))?.trackId === track0.id);

  // TrackDef that sanitizes but fails full validation (a 4-piece circle far
  // under MIN_LAP_LENGTH): rejected with error-msg, current track kept.
  const badDefErrP = once(advHost, 'error-msg', 4000);
  advHost.emit('set-track', { trackDef: { version: 2, id: 'bad-def', name: 'Bad', author: 'x', createdAt: 1, pieces: [
    { id: 'p0', kind: 'curve-r2-90', dir: 'R' }, { id: 'p1', kind: 'curve-r2-90', dir: 'R' },
    { id: 'p2', kind: 'curve-r2-90', dir: 'R' }, { id: 'p3', kind: 'curve-r2-90', dir: 'R' }] } });
  const badDefErr = await badDefErrP as string | null;
  check('s7: host set-track with a malformed trackDef is rejected, track unchanged',
    badDefErr === 'That custom track failed validation on the server.'
    && (await lobbyOf(advHost))?.trackId === track0.id, String(badDefErr));

  // Bare-string payload form applies too.
  advHost.emit('set-track', track1.id);
  await wait(600);
  check('s7: host set-track accepts a bare trackId string payload', (await lobbyOf(advHost))?.trackId === track1.id);

  // Garbage set-track payloads: no crash, track stays resolvable.
  for (const bad of [null, 42, [], {}, { trackId: 123 }, { trackDef: 'nope' }]) advHost.emit('set-track', bad);
  await wait(700);
  check('s7: server alive and track sane after garbage set-track payloads',
    await healthy() && (await lobbyOf(advHost))?.trackId === track0.id);

  // add-bots / set-track / request-lobby from a socket in no room: no-ops.
  const stray = await connect();
  stray.emit('add-bots', 6);
  stray.emit('set-track', { trackId: track0.id });
  stray.emit('reset-request');
  const strayLobbyP = once(stray, 'lobby', 700);
  stray.emit('request-lobby');
  check('s7: lobby controls from a roomless socket are no-ops (server alive)',
    (await strayLobbyP) === null && await healthy());
  stray.disconnect();
  advGuest.disconnect();
  advHost.disconnect();
  await wait(300);

  // Further bogus join-code payload shapes (Session-5 covered short/long/
  // symbol/numeric/missing; these add non-object payloads, object/array
  // codes, internal whitespace, and well-formed-but-unknown codes).
  const probe2 = await connect();
  const bogusJoins: Array<[string, unknown]> = [
    ['null payload', null],
    ['string payload', 'ABC123'],
    ['array payload', ['ABC123']],
    ['object code', { code: { $gt: '' }, name: 'P', levels: [0, 0, 0, 0] }],
    ['array code', { code: ['ABC123'], name: 'P', levels: [0, 0, 0, 0] }],
    ['code with internal space', { code: 'AB C12', name: 'P', levels: [0, 0, 0, 0] }],
    ['well-formed unknown digits', { code: '000000', name: 'P', levels: [0, 0, 0, 0] }],
    ['well-formed unknown mixed case', { code: 'aB3xY9', name: 'P', levels: [0, 0, 0, 0] }],
  ];
  for (const [label, payload] of bogusJoins) {
    const errP = once(probe2, 'error-msg', 4000);
    probe2.emit('join-room', payload);
    const err = await errP as string | null;
    check(`s7: join-room rejects ${label} with the generic error (no echo)`,
      err === 'No room with that code.', JSON.stringify(err));
  }
  const rejUnknownP = once(probe2, 'error-msg', 4000);
  probe2.emit('rejoin-room', { code: 'ZZZZ99' });
  check('s7: rejoin-room with a well-formed unknown code gets the generic error',
    (await rejUnknownP as string | null) === 'No room with that code.');
  check('s7: server alive after bogus join payloads', await healthy());
  probe2.disconnect();
}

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

// Session 7: input clamping asserted on snapshots, reset-request guards,
// mid-race set-track, and spectator request-lobby/reset-request no-ops.
{
  const host = await connect();
  type ClampCar = {
    id: string; throttle: number; speed: number; gripRatio: number; lateral: number;
    s: number; penaltyTime: number; deslothed: boolean;
  };
  host.emit('create-room', { name: 'ClampHost', levels: [0, 0, 0, 0], laps: 2 });
  const clampCreated = await once(host, 'room-created') as { code: string } | null;
  check('s7 clamp-test room created', !!clampCreated?.code);
  const clampStartP = once(host, 'race-start', 6000);
  // Snapshot invariants are collected from the very first snapshot: every
  // snapshot of the host car must stay inside the clamped input/physics
  // envelope no matter what garbage is hammered at the input handler.
  let clampViolations = 0;
  let clampSnapshots = 0;
  let maxClampThrottle = 0;
  let maxClampSpeed = 0;
  const latestMine: { car: ClampCar | null } = { car: null };
  let myCarId = '';
  let myTopSpeed = 30;
  host.on('snapshot', (p: { cars: ClampCar[] }) => {
    const mine = p.cars.find((c) => c.id === myCarId);
    if (!mine) return;
    clampSnapshots++;
    latestMine.car = mine;
    maxClampThrottle = Math.max(maxClampThrottle, mine.throttle);
    maxClampSpeed = Math.max(maxClampSpeed, mine.speed);
    const bad = !Number.isFinite(mine.throttle) || mine.throttle < 0 || mine.throttle > 1
      || !Number.isFinite(mine.speed) || mine.speed < 0 || mine.speed > myTopSpeed * 1.05 + 0.01
      || !Number.isFinite(mine.gripRatio) || mine.gripRatio < 0
      || !Number.isFinite(mine.lateral) || Math.abs(mine.lateral) > 1.9 + 1e-9
      || !Number.isFinite(mine.s);
    if (bad) clampViolations++;
  });
  host.emit('start-race');
  const clampStart = await clampStartP as {
    myCarId: string; mySlot: number;
    grid: Array<{ stats?: { topSpeed: number } }>;
  } | null;
  myCarId = clampStart?.myCarId ?? '';
  myTopSpeed = clampStart?.grid?.[clampStart.mySlot]?.stats?.topSpeed ?? 30;
  check('s7 clamp-test race starts with server-owned stats', !!clampStart && !!myCarId && myTopSpeed === 30,
    JSON.stringify(clampStart?.grid?.[0]));

  // Hammer out-of-range / wrong-typed inputs (including the shared 3.2s
  // countdown): throttle 5/9 must arrive clamped to 1, brake -2 to 0, and
  // the car must still actually drive on the clamped values.
  const extremeCycle: unknown[] = [
    { throttle: 5, brake: -2, laneChange: false },
    { throttle: 9, brake: -1, laneChange: 'yes' },
    { throttle: 'fast', brake: {}, laneChange: false },
    { throttle: 5, brake: 0, laneChange: false },
  ];
  let cycleIdx = 0;
  const extremeTimer = setInterval(() => { host.emit('input', extremeCycle[cycleIdx++ % extremeCycle.length]); }, 80);
  {
    const t0 = Date.now();
    while (Date.now() - t0 < 12_000 && maxClampSpeed <= 5) await wait(250);
  }
  clearInterval(extremeTimer);
  check('s7 input clamping: snapshots keep throttle in [0,1], speed finite within top-speed cap, grip/lateral bounded',
    clampSnapshots > 10 && clampViolations === 0 && maxClampThrottle > 0.5 && maxClampThrottle <= 1 && maxClampSpeed > 5,
    `snaps=${clampSnapshots} violations=${clampViolations} maxThrottle=${maxClampThrottle.toFixed(2)} maxSpeed=${maxClampSpeed.toFixed(1)}`);
  check('s7: server alive after extreme inputs', await healthy());

  // Brake clamp: brake 5 must still stop the car (clamped to 1, not >1
  // teleports, never negative speed — violations above cover the latter).
  const speedBeforeBrake = latestMine.car?.speed ?? 0;
  const brakeTimer = setInterval(() => host.emit('input', { throttle: 0, brake: 5, laneChange: false }), 80);
  await wait(2200);
  clearInterval(brakeTimer);
  const speedAfterBrake = latestMine.car?.speed ?? 99;
  check('s7 input clamping: brake 5 decelerates the car toward a stop (snapshot speed falls, never negative)',
    speedBeforeBrake > 3 && speedAfterBrake < speedBeforeBrake - 2 && speedAfterBrake >= 0 && clampViolations === 0,
    `before=${speedBeforeBrake.toFixed(1)} after=${speedAfterBrake.toFixed(1)}`);

  // reset-request spam while NOT deslothed: resetCar refuses, so no penalty
  // and no state change may appear in snapshots.
  const penaltyBeforeSpam = latestMine.car?.penaltyTime ?? -1;
  for (let i = 0; i < 10; i++) { host.emit('reset-request', { bogus: i }); await wait(90); }
  await wait(500);
  check('s7: reset-request spam while not deslothed applies no penalty',
    latestMine.car !== null && !latestMine.car.deslothed && latestMine.car.penaltyTime === penaltyBeforeSpam && clampViolations === 0,
    `before=${penaltyBeforeSpam} after=${latestMine.car?.penaltyTime}`);
  // reset-request with no room / no race is a no-op (fresh roomless socket).
  const loneSocket = await connect();
  loneSocket.emit('reset-request');
  loneSocket.disconnect();
  check('s7: server alive after roomless reset-request', await healthy());

  // Spectator mid-race: request-lobby gets nothing (seat-only), and its
  // reset-request spam cannot penalize or move the host's car.
  const spec = await connect();
  const specStartP = once(spec, 'race-start', 5000);
  spec.emit('join-room', { code: clampCreated!.code, name: 'Spec', levels: [0, 0, 0, 0] });
  const specStart = await specStartP as { mySlot: number; myCarId: string | null } | null;
  check('s7: mid-race joiner spectates', specStart?.mySlot === -1 && specStart?.myCarId === null,
    JSON.stringify({ mySlot: specStart?.mySlot, myCarId: specStart?.myCarId }));
  const specLobbyP = once(spec, 'lobby', 700);
  spec.emit('request-lobby');
  check('s7: request-lobby from a spectator gets no lobby event', (await specLobbyP) === null);
  for (let i = 0; i < 5; i++) spec.emit('reset-request');
  await wait(500);
  check('s7: reset-request from a spectator does not penalize the host car',
    latestMine.car?.penaltyTime === penaltyBeforeSpam, `penalty=${latestMine.car?.penaltyTime}`);
  spec.disconnect();
  await wait(600); // let the disconnect emitLobby broadcast settle

  // set-track mid-race (host): silently ignored — no lobby, no error, and
  // the snapshot stream keeps flowing. Counters (not one-shot listeners)
  // so a stale broadcast from an earlier step cannot false-positive.
  let raceLobbySeen = 0;
  let raceErrorSeen = 0;
  host.on('lobby', () => { raceLobbySeen++; });
  host.on('error-msg', () => { raceErrorSeen++; });
  await wait(300);
  const snapsBeforeTrack = clampSnapshots;
  const lobbySeenBeforeTrack = raceLobbySeen;
  const errorSeenBeforeTrack = raceErrorSeen;
  host.emit('set-track', { trackId: officialTracks()[1].id });
  await wait(900);
  check('s7: set-track during a race is silently ignored (no lobby/error, snapshots continue)',
    raceLobbySeen === lobbySeenBeforeTrack && raceErrorSeen === errorSeenBeforeTrack
    && clampSnapshots > snapsBeforeTrack && await healthy(),
    `snaps ${snapsBeforeTrack}->${clampSnapshots} lobbies=${raceLobbySeen} errors=${raceErrorSeen}`);

  // Legitimate path: full throttle until the car deslots, then ONE
  // reset-request must clear it immediately with the +3s manual penalty
  // (the free 3s auto-reset would clear it later with no penalty).
  const gasTimer = setInterval(() => host.emit('input', { throttle: 1, brake: 0, laneChange: false }), 80);
  let sawDeslot = false;
  {
    const t0 = Date.now();
    while (Date.now() - t0 < 45_000) {
      if (latestMine.car?.deslothed) { sawDeslot = true; break; }
      await wait(200);
    }
  }
  const penaltyAtDeslot = latestMine.car?.penaltyTime ?? -1;
  let clearedFast = false;
  if (sawDeslot) {
    host.emit('reset-request');
    const t0 = Date.now();
    while (Date.now() - t0 < 2000) {
      if (latestMine.car && !latestMine.car.deslothed) { clearedFast = true; break; }
      await wait(120);
    }
  }
  clearInterval(gasTimer);
  check('s7: reset-request on a deslothed car clears it fast with the +3s manual penalty',
    sawDeslot && clearedFast && latestMine.car !== null && latestMine.car.penaltyTime === penaltyAtDeslot + 3,
    `sawDeslot=${sawDeslot} clearedFast=${clearedFast} penalty ${penaltyAtDeslot}->${latestMine.car?.penaltyTime}`);
  host.disconnect();
  await wait(300);
}

// Track ownership: handshake-token identity only. Another client must not
// be able to overwrite or delete a published track, owner tokens/hashes
// must never appear in broadcasts, and anonymous publish is rejected.
{
  const ownId = `pub-sectest-${Date.now().toString(36)}`;
  const base = structuredClone(officialTracks()[0]);
  const o1 = await connect('owner-token-alpha');
  const o2 = await connect('owner-token-beta');
  type PubEntry = { def: { id: string; name: string }; mine: boolean; status?: string; ratingSum?: number; ratingCount?: number };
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
  // Phase 7: a fresh submission is 'pending' — the owner sees it (mine=true),
  // other clients don't see it at all until an admin approves it.
  check('pending: owner sees own submission (mine=true, status=pending), other client does not see it',
    mine1?.mine === true && mine1?.status === 'pending' && mine2 === undefined, JSON.stringify([mine1, mine2]));
  check('no owner token/hash in broadcast payloads',
    !JSON.stringify([list1, list2]).includes('owner-token') && !/ownerHash|ownerId|ratings/.test(JSON.stringify(list1)));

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

// ── Phase 7 Hub backend: moderation lifecycle, real ratings, reports ──
// Runs against an isolated spawned server (temp cwd → its own registry file,
// ADMIN_TOKEN set) so the admin flows are exercised regardless of how the
// main test server was started. Also seeds a legacy-format registry entry
// to verify migration to 'approved'.
{
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = mkdtempSync(join(tmpdir(), 'apexslots-hubtest-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const hubUrl = `http://127.0.0.1:${port}`;
  const adminToken = 'sectest-admin-token';
  const legacyDef = { ...structuredClone(officialTracks()[0]), id: 'legacy-hub-track', name: 'Legacy Track' };
  // Session 6: the data dir is fixed (not cwd-relative); APEX_DATA_DIR pins
  // this isolated server to its temp registry, seeded in legacy format.
  writeFileSync(join(dataDir, 'published-tracks.json'),
    JSON.stringify([{ def: legacyDef, ownerHash: 'legacy-owner-hash-value', plays: 7, publishedAt: 123456789 }]));
  const child = spawn(join(root, 'node_modules', '.bin', 'tsx'), [join(root, 'server', 'server.ts')],
    { cwd: dataDir, env: { ...process.env, PORT: String(port), ADMIN_TOKEN: adminToken, APEX_DATA_DIR: dataDir }, stdio: 'ignore' });
  type HubEntry = { def: { id: string; name: string }; mine: boolean; plays?: number; status?: string; version?: number; ratingSum?: number; ratingCount?: number; reports?: number; isAdmin?: boolean };
  const connectHub = (ownerId: string | null): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(hubUrl, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('hub connect timeout')), 8000);
  });
  const waitFor = async (pred: () => boolean, ms = 8000): Promise<boolean> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (pred()) return true; await wait(100); }
    return pred();
  };
  const emitResult = async (s: Socket, ev: string, payload: unknown, resEv: string) => {
    const p = once(s, resEv, 4000);
    s.emit(ev, payload);
    return await p as Record<string, unknown> | null;
  };
  const sockets: Socket[] = [];
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(new URL('/health', hubUrl))).ok; } catch { /* not up yet */ }
      if (!up) await wait(200);
    }
    check('hub-test server (isolated, ADMIN_TOKEN set) starts', up);
    if (up) {
      const stamp = Date.now().toString(36);
      const trackId = `hub-sectest-${stamp}`;
      const track2Id = `hub-sectest2-${stamp}`;
      const adminTrackId = `hub-sectest-admin-${stamp}`;
      const base = structuredClone(officialTracks()[0]);
      const ownerA = await connectHub('hub-owner-alpha');
      const otherB = await connectHub('hub-owner-beta');
      const admin = await connectHub(adminToken);
      const anon = await connectHub(null);
      sockets.push(ownerA, otherB, admin, anon);
      let listA: HubEntry[] = [], listB: HubEntry[] = [], listAdmin: HubEntry[] = [];
      ownerA.on('published-tracks', (l: HubEntry[]) => { listA = Array.isArray(l) ? l : []; });
      otherB.on('published-tracks', (l: HubEntry[]) => { listB = Array.isArray(l) ? l : []; });
      admin.on('published-tracks', (l: HubEntry[]) => { listAdmin = Array.isArray(l) ? l : []; });

      // Submit → pending: owner + admin see it, other clients don't.
      const pub = await emitResult(ownerA, 'publish-track', { track: { ...base, id: trackId, name: 'HubTrack' } }, 'publish-result');
      check('hub publish accepted as pending v1', pub?.ok === true && pub?.status === 'pending' && pub?.version === 1, JSON.stringify(pub));
      check('hub broadcasts arrive', await waitFor(() => listA.some((e) => e.def.id === trackId) && listB.length > 0));
      const legacyB = listB.find((e) => e.def.id === 'legacy-hub-track');
      check('legacy registry entry migrates to approved (visible to others, plays/version kept, unrated)',
        legacyB?.status === 'approved' && legacyB?.plays === 7 && legacyB?.version === 1 && legacyB?.ratingCount === 0, JSON.stringify(legacyB));
      check('pending invisible to other client, visible to owner+admin (isAdmin flagged)',
        !listB.some((e) => e.def.id === trackId)
        && listA.find((e) => e.def.id === trackId)?.status === 'pending'
        && listA.find((e) => e.def.id === trackId)?.mine === true
        && listAdmin.find((e) => e.def.id === trackId)?.status === 'pending'
        && listAdmin.find((e) => e.def.id === trackId)?.isAdmin === true);
      check('no token/hash/ratings in hub broadcasts',
        !JSON.stringify([listA, listB, listAdmin]).includes('hub-owner')
        && !JSON.stringify([listA, listB, listAdmin]).includes(adminToken)
        && !JSON.stringify([listA, listB, listAdmin]).includes('legacy-owner-hash-value')
        && !/ownerHash|ownerId|"ratings"/.test(JSON.stringify(listB)));

      // Non-admin moderation + rating a pending track are rejected.
      const modNo = await emitResult(otherB, 'moderate-track', { id: trackId, action: 'approve' }, 'moderate-result');
      check('non-admin moderation rejected', modNo?.ok === false
        && listA.find((e) => e.def.id === trackId)?.status === 'pending', JSON.stringify(modNo));
      const ratePending = await emitResult(otherB, 'rate-track', { id: trackId, stars: 5 }, 'rate-result');
      check('rating a pending (invisible) track rejected', ratePending?.ok === false, JSON.stringify(ratePending));

      // Admin approves → both see it as approved.
      const modOk = await emitResult(admin, 'moderate-track', { id: trackId, action: 'approve' }, 'moderate-result');
      check('admin approve accepted', modOk?.ok === true && modOk?.status === 'approved', JSON.stringify(modOk));
      check('approved track visible to other client', await waitFor(() => listB.find((e) => e.def.id === trackId)?.status === 'approved'));

      // Ratings: clamp, dedupe (re-rate adjusts), anonymous + malformed rejected.
      const r1 = await emitResult(otherB, 'rate-track', { id: trackId, stars: 5 }, 'rate-result');
      check('rate 5★ recorded (sum=5,count=1)', r1?.ok === true && r1?.ratingSum === 5 && r1?.ratingCount === 1, JSON.stringify(r1));
      const r2 = await emitResult(otherB, 'rate-track', { id: trackId, stars: 3 }, 'rate-result');
      check('re-rate dedupes to one vote (sum=3,count=1)', r2?.ok === true && r2?.ratingSum === 3 && r2?.ratingCount === 1, JSON.stringify(r2));
      const r3 = await emitResult(otherB, 'rate-track', { id: trackId, stars: 99 }, 'rate-result');
      check('stars clamped to 5 (sum=5,count=1)', r3?.ok === true && r3?.stars === 5 && r3?.ratingSum === 5 && r3?.ratingCount === 1, JSON.stringify(r3));
      const rAnon = await emitResult(anon, 'rate-track', { id: trackId, stars: 5 }, 'rate-result');
      check('anonymous rate rejected', rAnon?.ok === false, JSON.stringify(rAnon));
      const rBad = await emitResult(otherB, 'rate-track', { id: trackId, stars: 'five' }, 'rate-result');
      check('non-numeric stars rejected', rBad?.ok === false, JSON.stringify(rBad));
      const r4 = await emitResult(ownerA, 'rate-track', { id: trackId, stars: 0 }, 'rate-result');
      check('second voter, 0★ clamped to 1 (sum=6,count=2)', r4?.ok === true && r4?.ratingSum === 6 && r4?.ratingCount === 2, JSON.stringify(r4));

      // Session 5: rate-track is rate-limited like publish/report (10/min
      // per socket), and a rapid burst of ratings coalesces into about one
      // published-tracks broadcast that still lands within ~1s.
      let ratingCountAfterBurst = -1;
      {
        const burst = await connectHub('hub-rate-burst');
        sockets.push(burst);
        let burstBroadcasts = 0;
        ownerA.on('published-tracks', () => { burstBroadcasts++; });
        // Let the r4 rating's coalesced flush land first, so the baseline
        // ratingCount below is not a stale pre-r1 snapshot.
        await waitFor(() => listA.find((e) => e.def.id === trackId)?.ratingCount === 2, 3000);
        const countBefore = listA.find((e) => e.def.id === trackId)?.ratingCount ?? -1;
        burstBroadcasts = 0; // count only broadcasts caused by the burst itself
        let lastBurst: Record<string, unknown> | null = null;
        for (let i = 0; i < 10; i++) lastBurst = await emitResult(burst, 'rate-track', { id: trackId, stars: 5 }, 'rate-result');
        check('10 ratings from one socket accepted', lastBurst?.ok === true, JSON.stringify(lastBurst));
        const overRate = await emitResult(burst, 'rate-track', { id: trackId, stars: 5 }, 'rate-result');
        check('11th rating within a minute rate-limited', overRate?.ok === false && /too fast/.test(String(overRate?.error ?? '')), JSON.stringify(overRate));
        const burstEnd = Date.now();
        const landed = await waitFor(() => (listA.find((e) => e.def.id === trackId)?.ratingCount ?? -1) === countBefore + 1, 3000);
        ratingCountAfterBurst = countBefore + 1;
        const landedMs = Date.now() - burstEnd;
        await wait(600); // let any trailing flush land before counting broadcasts
        check('rating burst coalesced to ~1 broadcast, landing within ~1s',
          landed && landedMs <= 1500 && burstBroadcasts <= 2,
          `broadcasts=${burstBroadcasts} landedMs=${landedMs} countBefore=${countBefore}`);
        burst.disconnect();
      }

      // Reports: increments, rate-limited at 10/min like publishes.
      let lastReport: Record<string, unknown> | null = null;
      for (let i = 0; i < 10; i++) lastReport = await emitResult(otherB, 'report-track', { id: trackId }, 'report-result');
      check('10 reports accepted (reports=10)', lastReport?.ok === true && lastReport?.reports === 10, JSON.stringify(lastReport));
      const overReport = await emitResult(otherB, 'report-track', { id: trackId }, 'report-result');
      check('11th report within a minute rate-limited', overReport?.ok === false, JSON.stringify(overReport));

      // Admin-published tracks skip the queue (approved immediately).
      const pubAdmin = await emitResult(admin, 'publish-track', { track: { ...base, id: adminTrackId, name: 'AdminTrack' } }, 'publish-result');
      check('admin publish is approved immediately, visible to others',
        pubAdmin?.ok === true && pubAdmin?.status === 'approved'
        && await waitFor(() => listB.find((e) => e.def.id === adminTrackId)?.status === 'approved'), JSON.stringify(pubAdmin));

      // Reject → owner sees 'rejected', others don't; approve restores.
      await emitResult(ownerA, 'publish-track', { track: { ...base, id: track2Id, name: 'HubTrack2' } }, 'publish-result');
      await waitFor(() => listA.some((e) => e.def.id === track2Id && e.status === 'pending'));
      const rej = await emitResult(admin, 'moderate-track', { id: track2Id, action: 'reject' }, 'moderate-result');
      check('admin reject: owner sees rejected, other client does not',
        rej?.ok === true && rej?.status === 'rejected'
        && await waitFor(() => listA.find((e) => e.def.id === track2Id)?.status === 'rejected')
        && !listB.some((e) => e.def.id === track2Id), JSON.stringify(rej));
      const badAction = await emitResult(admin, 'moderate-track', { id: trackId, action: 'explode' }, 'moderate-result');
      check('invalid moderation action rejected', badAction?.ok === false, JSON.stringify(badAction));

      // Hide → invisible to others, owner/admin still see it; unhide restores.
      const hide = await emitResult(admin, 'moderate-track', { id: trackId, action: 'hide' }, 'moderate-result');
      check('admin hide: others lose it, owner sees hidden',
        hide?.ok === true && hide?.status === 'hidden'
        && await waitFor(() => listA.find((e) => e.def.id === trackId)?.status === 'hidden')
        && !listB.some((e) => e.def.id === trackId), JSON.stringify(hide));
      const unhide = await emitResult(admin, 'moderate-track', { id: trackId, action: 'unhide' }, 'moderate-result');
      check('admin unhide restores approved visibility',
        unhide?.ok === true && unhide?.status === 'approved'
        && await waitFor(() => listB.find((e) => e.def.id === trackId)?.status === 'approved'), JSON.stringify(unhide));

      // Owner re-publish: version bumps, back to pending, ratings/reports kept.
      const repub = await emitResult(ownerA, 'publish-track', { track: { ...base, id: trackId, name: 'HubTrack v2' } }, 'publish-result');
      check('owner re-publish bumps version and returns to pending',
        repub?.ok === true && repub?.status === 'pending' && repub?.version === 2, JSON.stringify(repub));
      check('re-published pending hidden from others, ratings preserved for owner',
        await waitFor(() => listA.find((e) => e.def.id === trackId)?.version === 2)
        && listA.find((e) => e.def.id === trackId)?.ratingCount === ratingCountAfterBurst
        && !listB.some((e) => e.def.id === trackId));

      // Session 5: race-start plays++ is a trivial change — its broadcast
      // is coalesced like ratings/reports, yet still lands within ~1s.
      {
        const playsBefore = listB.find((e) => e.def.id === adminTrackId)?.plays ?? 0;
        const playsT0 = Date.now();
        ownerA.emit('create-room', { name: 'PlaysRace', levels: [0, 0, 0, 0], trackId: adminTrackId });
        await once(ownerA, 'room-created', 4000);
        ownerA.emit('start-race');
        const playsLanded = await waitFor(() => (listB.find((e) => e.def.id === adminTrackId)?.plays ?? 0) > playsBefore, 3000);
        const playsMs = Date.now() - playsT0;
        check('race-start plays increment reaches other clients (coalesced) within ~1s',
          playsLanded && playsMs <= 2000, `playsBefore=${playsBefore} landedMs=${playsMs}`);
      }

      // Cleanup on the isolated server.
      ownerA.emit('delete-track', { id: trackId });
      ownerA.emit('delete-track', { id: track2Id });
      admin.emit('delete-track', { id: adminTrackId });
      check('hub cleanup deletes remove tracks', await waitFor(() =>
        !listA.some((e) => e.def.id === trackId) && !listB.some((e) => e.def.id === adminTrackId), 4000));
    }
  } finally {
    for (const s of sockets) { try { s.disconnect(); } catch { /* already gone */ } }
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    await wait(400);
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* already gone */ }
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// ── Session 4: mid-race disconnect, AI takeover, seat-bound rejoin ──
// A dropped host seat is AI-driven while socketless; only the seat's
// owner (handshake ownerId) can reclaim it — via rejoin-room on a fresh
// socket, or via join-room after a page reload — resuming the same
// slot/car with live input. Wrong-owner and anonymous attempts fail.
{
  const host = await connect('rejoin-host-token');
  const guest = await connect('rejoin-guest-token');
  host.emit('create-room', { name: 'RHost', levels: [2, 2, 2, 2], laps: 1 });
  const rCreated = await once(host, 'room-created') as { code: string } | null;
  check('rejoin-test room created', !!rCreated?.code);
  guest.emit('join-room', { code: rCreated!.code, name: 'RGuest', levels: [2, 2, 2, 2] });
  await once(guest, 'room-joined');
  const hostStartP = once(host, 'race-start', 6000);
  host.emit('start-race');
  const hostStart = await hostStartP as { mySlot: number; myCarId: string } | null;
  check('rejoin-test race starts, host in slot 0', hostStart?.mySlot === 0 && !!hostStart?.myCarId, JSON.stringify(hostStart));
  const myCarId = hostStart!.myCarId;
  const code = rCreated!.code;

  type RCar = { id: string; speed: number; throttle: number };
  const guestBox: { snap: RCar[] | null } = { snap: null };
  guest.on('snapshot', (p: { cars: RCar[] }) => { guestBox.snap = p.cars; });

  host.disconnect(); // network kill mid-race (during the shared countdown)
  await wait(700);

  // Wrong-owner rejoin must be rejected and must not bind the seat.
  const intruder = await connect('rejoin-intruder-token');
  const intrEvents: Array<{ e: string; v: unknown }> = [];
  for (const n of ['error-msg', 'room-rejoined']) intruder.on(n, (v: unknown) => intrEvents.push({ e: n, v }));
  intruder.emit('rejoin-room', { code });
  await wait(900);
  check('wrong-owner rejoin-room rejected with error-msg, no binding',
    intrEvents.some((x) => x.e === 'error-msg' && /Rejoin failed/.test(String(x.v)))
    && !intrEvents.some((x) => x.e === 'room-rejoined'), JSON.stringify(intrEvents));

  // Anonymous (no handshake identity) cannot reclaim a seat either.
  const anon = await connect(null);
  const anonErrP = once(anon, 'error-msg', 3000);
  anon.emit('rejoin-room', { code });
  const anonErr = await anonErrP;
  check('anonymous rejoin-room rejected', typeof anonErr === 'string' && /Rejoin failed/.test(anonErr), String(anonErr));

  // While socketless, the AI driver takes the car over (guest sees it move).
  const t0 = Date.now();
  let aiSpeed = 0;
  while (Date.now() - t0 < 15_000) {
    aiSpeed = Math.max(aiSpeed, guestBox.snap?.find((c) => c.id === myCarId)?.speed ?? 0);
    if (aiSpeed > 2) break;
    await wait(250);
  }
  check('AI takeover drives the disconnected seat', aiSpeed > 2, `maxSpeed=${aiSpeed.toFixed(1)}`);

  // Legit rejoin: same owner token, fresh socket (post-reconnect id).
  const host2 = await connect('rejoin-host-token');
  const h2Box: { snap: RCar[] | null; count: number } = { snap: null, count: 0 };
  host2.on('snapshot', (p: { cars: RCar[] }) => { h2Box.snap = p.cars; h2Box.count++; });
  const rejP = once(host2, 'room-rejoined', 5000);
  const rejStartP = once(host2, 'race-start', 5000);
  host2.emit('rejoin-room', { code });
  const rej = await rejP as { mySlot: number; myCarId: string; spectating: boolean } | null;
  check('rejoin-room resumes same seat (slot 0, same car)',
    rej?.mySlot === 0 && rej?.myCarId === myCarId && rej?.spectating === false, JSON.stringify(rej));
  const rejStart = await rejStartP as { mySlot: number; myCarId: string } | null;
  check('rejoin-room also re-sends race-start for the same seat (Lobby-context reconnect)',
    rejStart?.mySlot === 0 && rejStart?.myCarId === myCarId, JSON.stringify(rejStart));
  await wait(800);
  check('rejoined socket receives the snapshot stream', h2Box.count > 2, `snapshots=${h2Box.count}`);

  // Input from the rebound socket drives the car: brake to a stop…
  const brakeTimer = setInterval(() => host2.emit('input', { throttle: 0, brake: 1, laneChange: false }), 80);
  await wait(2400);
  clearInterval(brakeTimer);
  const stoppedSpeed = h2Box.snap?.find((c) => c.id === myCarId)?.speed ?? 99;
  check('rejoined seat accepts input (brake stops the car)', stoppedSpeed < 2, `speed=${stoppedSpeed.toFixed(1)}`);
  // …then throttle away again (AI driver was removed on rebind).
  const gasTimer = setInterval(() => host2.emit('input', { throttle: 1, brake: 0, laneChange: false }), 80);
  await wait(2400);
  clearInterval(gasTimer);
  const goSpeed = h2Box.snap?.find((c) => c.id === myCarId)?.speed ?? 0;
  check('rejoined seat accepts input (throttle moves the car)', goSpeed > 3, `speed=${goSpeed.toFixed(1)}`);

  // Page-reload path: join-room with the owner token also resumes the
  // disconnected seat instead of spectating.
  host2.disconnect();
  await wait(700);
  const host3 = await connect('rejoin-host-token');
  const jStartP = once(host3, 'race-start', 5000);
  host3.emit('join-room', { code, name: 'RHost', levels: [2, 2, 2, 2] });
  const jStart = await jStartP as { mySlot: number; myCarId: string } | null;
  check('join-room after reload resumes same seat (not spectating)',
    jStart?.mySlot === 0 && jStart?.myCarId === myCarId, JSON.stringify(jStart));

  host3.disconnect();
  guest.disconnect();
  intruder.disconnect();
  anon.disconnect();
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

// Non-host rematch: guard failure is surfaced (error-msg + ack), no reset.
const gErrP = once(g, 'error-msg', 3000);
const gLobbyP = once(g, 'lobby', 1500);
const gResetP = once(g, 'rematch-reset', 1500);
const gAckP = new Promise<unknown>((res) => g.emit('rematch', res));
const [gErr, gLobby, gReset, gAck] = await Promise.all([gErrP, gLobbyP, gResetP, gAckP]) as [unknown, unknown, unknown, { ok: boolean; error?: string } | null];
check('non-host rematch rejected with surfaced error (error-msg + ack), no lobby/reset',
  typeof gErr === 'string' && /Rematch failed/.test(gErr) && gAck?.ok === false && /Rematch failed/.test(gAck?.error ?? '')
  && gLobby === null && gReset === null, JSON.stringify([gErr, gAck]));

// Host rematch: EVERY room member (host, guest, spectator) gets the
// rematch-reset broadcast and auto-transitions; seats get the lobby.
const fLobbyP = once(f, 'lobby', 4000);
const fResetP = once(f, 'rematch-reset', 4000);
const gReset2P = once(g, 'rematch-reset', 4000);
const hResetP = once(h, 'rematch-reset', 4000);
const fAckP = new Promise<unknown>((res) => f.emit('rematch', res));
const [fLobby, fReset, gReset2, hReset, fAck] = await Promise.all([fLobbyP, fResetP, gReset2P, hResetP, fAckP]) as [
  { code: string; seats: unknown[] } | null, { code: string } | null, { code: string } | null, { code: string } | null, { ok: boolean } | null];
check('host rematch fan-out: rematch-reset reaches host, guest and spectator',
  fReset?.code === finCreated!.code && gReset2?.code === finCreated!.code && hReset?.code === finCreated!.code && fAck?.ok === true,
  JSON.stringify([fReset, gReset2, hReset, fAck]));
check('host rematch resets room to lobby', !!fLobby && fLobby.code === finCreated!.code && fLobby.seats.length === 2);

// ── Phase 2: online edge correctness ──
// Rejoin is ack-gated (a rejected rejoin sends error-msg and NO room-rejoined,
// so the client stays frozen/bannered — see the wrong-owner case above and the
// wrong-seat case below). Lobby grace keeps a dropped solo host's room alive;
// rematch missed while offline is replayed on rejoin; a migrated host is
// broadcast in finished state; a spectator rejoin never kicks a driven seat;
// and an optional slot/carId discriminator resumes the intended car.
// Phase 8E: this dense reconnect section runs on an ISOLATED throwaway server
// with a raised rejoin/join budget, so it never self-throttles under the main
// test server's shared 30/min per-IP rejoin bucket (timing sensitivity). The
// local `connect` shadows the main-server one; assertions are unchanged.
{
  const rootP2 = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dirP2 = mkdtempSync(join(tmpdir(), 'apexslots-p2-'));
  const portP2 = 20000 + Math.floor(Math.random() * 20000);
  const urlP2 = `http://127.0.0.1:${portP2}`;
  const childP2 = spawn(join(rootP2, 'node_modules', '.bin', 'tsx'), [join(rootP2, 'server', 'server.ts')],
    { cwd: rootP2, env: { ...process.env, PORT: String(portP2), APEX_DATA_DIR: dirP2, ADMIN_TOKEN: 'p2-admin-token',
      APEX_IP_REJOIN_PER_MIN: '1000', APEX_IP_JOIN_PER_MIN: '1000' }, stdio: 'ignore' });
  let upP2 = false;
  for (let i = 0; i < 50 && !upP2; i++) { try { upP2 = (await fetch(new URL('/health', urlP2))).ok; } catch { /* not up yet */ } if (!upP2) await wait(200); }
  check('p2 isolated reconnect server (raised rejoin budget) starts', upP2);
  const connect = (ownerId: string | null = `p2-owner-${++connectSeq}`): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(urlP2, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('p2 connect timeout')), 8000);
  });
  try {
  {
    // A) Lobby grace: solo host drops, room retained, owner rejoins own seat.
    const solo = await connect('p2-solo-host');
  solo.emit('create-room', { name: 'P2Solo', levels: [0, 0, 0, 0] });
  const soloCreated = await once(solo, 'room-created') as { code: string } | null;
  check('p2: solo lobby created', !!soloCreated?.code);
  solo.disconnect();
  await wait(600); // well within the grace window
  const solo2 = await connect('p2-solo-host');
  const soloRejP = once(solo2, 'room-rejoined', 4000);
  solo2.emit('rejoin-room', { code: soloCreated!.code });
  const soloRej = await soloRejP as { mySlot: number; spectating: boolean } | null;
  check('p2: lobby grace retains room — solo host rejoins own seat after drop',
    soloRej?.mySlot === 0 && soloRej?.spectating === false, JSON.stringify(soloRej));
  solo2.disconnect();
  await wait(200);
}
{
  // B) Spectator no-kick: a same-token spectator rejoin must never live-take
  //    over the owner's driven seat.
  const OWNER = 'p2-shared-token';
  const driver = await connect(OWNER);
  let driverDropped = false;
  driver.on('disconnect', () => { driverDropped = true; });
  driver.emit('create-room', { name: 'P2Drive', levels: [2, 2, 2, 2], laps: 2 });
  const dCreated = await once(driver, 'room-created') as { code: string } | null;
  const dStartP = once(driver, 'race-start', 6000);
  driver.emit('add-bots', 4);
  driver.emit('start-race');
  const dStart = await dStartP as { mySlot: number; myCarId: string } | null;
  check('p2: driver racing in slot 0', dStart?.mySlot === 0 && !!dStart?.myCarId, JSON.stringify(dStart));
  const spec = await connect(OWNER);
  const specStartP = once(spec, 'race-start', 5000);
  spec.emit('join-room', { code: dCreated!.code, name: 'P2Spec', levels: [0, 0, 0, 0] });
  const specStart = await specStartP as { mySlot: number } | null;
  check('p2: same-token mid-race joiner spectates (no live seat steal)', specStart?.mySlot === -1, JSON.stringify(specStart));
  spec.disconnect();
  await wait(400);
  const spec2 = await connect(OWNER);
  const specRejP = once(spec2, 'room-rejoined', 5000);
  spec2.emit('rejoin-room', { code: dCreated!.code, spectator: true });
  const specRej = await specRejP as { spectating: boolean; mySlot: number } | null;
  await wait(400);
  check('p2: spectator rejoin spectates, never live-takes-over the driven seat',
    specRej?.spectating === true && specRej?.mySlot === -1 && !driverDropped && driver.connected,
    JSON.stringify({ specRej, driverDropped, driverConnected: driver.connected }));
  driver.disconnect(); spec2.disconnect();
  await wait(200);
}
{
  // C) Wrong-seat rejection + correct discriminator (multi-seat owner).
  const OWNER = 'p2-multiseat';
  const s0 = await connect(OWNER);
  s0.emit('create-room', { name: 'P2Multi', levels: [2, 2, 2, 2], laps: 2 });
  const mCreated = await once(s0, 'room-created') as { code: string } | null;
  const s1 = await connect(OWNER); // same owner, second live seat
  const s1JoinedP = once(s1, 'room-joined', 4000);
  s1.emit('join-room', { code: mCreated!.code, name: 'P2Second', levels: [2, 2, 2, 2] });
  await s1JoinedP;
  const mStartP = once(s0, 'race-start', 6000);
  s0.emit('start-race');
  const mStart = await mStartP as { carIds: string[] } | null;
  const car0 = mStart?.carIds[0], car1 = mStart?.carIds[1];
  check('p2: multi-seat owner has two distinct cars', !!car0 && !!car1 && car0 !== car1, JSON.stringify(mStart?.carIds));
  s1.disconnect(); // seat 1 becomes resumable
  await wait(400);
  const w1 = await connect(OWNER);
  const w1Events: Array<{ e: string; v: unknown }> = [];
  for (const n of ['error-msg', 'room-rejoined']) w1.on(n, (v: unknown) => w1Events.push({ e: n, v }));
  w1.emit('rejoin-room', { code: mCreated!.code, carId: 'bogus-car-id' });
  await wait(700);
  check('p2: wrong-carId rejoin rejected (not yours to resume), no binding/ack',
    w1Events.some((x) => x.e === 'error-msg' && /not yours to resume/.test(String(x.v)))
    && !w1Events.some((x) => x.e === 'room-rejoined'), JSON.stringify(w1Events));
  w1.disconnect();
  const w2 = await connect(OWNER);
  const w2ErrP = once(w2, 'error-msg', 3000);
  const w2RejP = once(w2, 'room-rejoined', 1200);
  w2.emit('rejoin-room', { code: mCreated!.code, slot: 0, carId: car1 }); // slot0 owns car0, not car1
  const [w2Err, w2Rej] = await Promise.all([w2ErrP, w2RejP]);
  check('p2: mismatched slot/carId rejoin rejected, no binding/ack',
    typeof w2Err === 'string' && /not yours to resume/.test(w2Err) && w2Rej === null, JSON.stringify([w2Err, w2Rej]));
  w2.disconnect();
  const ok = await connect(OWNER);
  const okRejP = once(ok, 'room-rejoined', 5000);
  ok.emit('rejoin-room', { code: mCreated!.code, slot: 1, carId: car1 });
  const okRej = await okRejP as { mySlot: number; myCarId: string } | null;
  check('p2: correct slot/carId discriminator resumes the intended seat',
    okRej?.mySlot === 1 && okRej?.myCarId === car1, JSON.stringify(okRej));
  const bad = await connect(OWNER);
  const badErrP = once(bad, 'error-msg', 3000);
  bad.emit('rejoin-room', { code: mCreated!.code, slot: 'zero' });
  const badErr = await badErrP;
  check('p2: malformed slot discriminator rejected outright',
    typeof badErr === 'string' && /Invalid rejoin request/.test(badErr), String(badErr));
  s0.disconnect(); ok.disconnect(); bad.disconnect();
  await wait(200);
}
{
  // D/E) Migrated-host rematch + rematch-while-offline replay (one finish).
  const H = await connect('p2-fin-host');
  const G = await connect('p2-fin-guest');
  H.emit('create-room', { name: 'P2Fin', levels: [2, 2, 2, 2], laps: 1 });
  const fCreated = await once(H, 'room-created') as { code: string } | null;
  G.emit('join-room', { code: fCreated!.code, name: 'P2Guest', levels: [2, 2, 2, 2] });
  await once(G, 'room-joined');
  const fStartP = once(H, 'race-start', 6000);
  H.emit('start-race');
  await fStartP;
  console.log('  (p2: waiting ~35s for idle DNF finish…)');
  const fin = await once(H, 'race-finished', 90_000) as { hostId: string } | null;
  check('p2: finished room reached (host authoritative)', !!fin && fin.hostId === H.id, JSON.stringify(fin));
  const S = await connect('p2-fin-spec');
  const sStartP = once(S, 'race-start', 4000);
  S.emit('join-room', { code: fCreated!.code, name: 'P2Spec', levels: [0, 0, 0, 0] });
  await sStartP;
  // E) host drops in finished state → host-change broadcast to guest+spectator.
  const hostChangeP = once(G, 'host-change', 4000);
  const specHostChangeP = once(S, 'host-change', 4000);
  H.disconnect();
  const [hc, shc] = await Promise.all([hostChangeP, specHostChangeP]) as [{ hostId: string } | null, { hostId: string } | null];
  check('p2: host migration in finished state broadcasts new hostId to guest+spectator',
    hc?.hostId === G.id && shc?.hostId === G.id, JSON.stringify([hc, shc]));
  const gResetP = once(G, 'rematch-reset', 4000);
  const sResetP = once(S, 'rematch-reset', 4000);
  const gAckP = new Promise<unknown>((res) => G.emit('rematch', res));
  const [gReset, sReset, gAck] = await Promise.all([gResetP, sResetP, gAckP]) as [{ code: string } | null, { code: string } | null, { ok: boolean } | null];
  check('p2: migrated host rematch succeeds and fans out',
    gAck?.ok === true && gReset?.code === fCreated!.code && sReset?.code === fCreated!.code, JSON.stringify([gAck, gReset, sReset]));
  // D) H was offline during the rematch; rejoin replays rematch-reset + lobby.
  const H2 = await connect('p2-fin-host');
  const h2ResetP = once(H2, 'rematch-reset', 5000);
  const h2LobbyP = once(H2, 'lobby', 5000);
  const h2RejP = once(H2, 'room-rejoined', 5000);
  H2.emit('rejoin-room', { code: fCreated!.code });
  const [h2Reset, h2Lobby, h2Rej] = await Promise.all([h2ResetP, h2LobbyP, h2RejP]) as [{ code: string } | null, { code: string; seats: unknown[] } | null, { mySlot: number } | null];
  check('p2: rematch missed while offline is replayed on rejoin (rematch-reset + lobby)',
    h2Reset?.code === fCreated!.code && !!h2Lobby && h2Lobby.code === fCreated!.code && h2Rej?.mySlot === 0,
    JSON.stringify([h2Reset, h2Lobby?.code, h2Rej]));
  const sLobbyP = once(S, 'lobby', 4000);
  S.emit('request-lobby');
  const sLobby = await sLobbyP as { code: string; seats: Array<{ you: boolean }> } | null;
  check('p2: seatless spectator gets room context on request-lobby (lobby state)',
    !!sLobby && sLobby.code === fCreated!.code && sLobby.seats.every((s) => !s.you), JSON.stringify(sLobby?.code));
  H2.disconnect(); G.disconnect(); S.disconnect();
  await wait(200);
  }
  } finally {
    try { childP2.kill('SIGTERM'); } catch { /* gone */ }
    await wait(700);
    try { if (childP2.exitCode === null) childP2.kill('SIGKILL'); } catch { /* gone */ }
    rmSync(dirP2, { recursive: true, force: true });
  }
}

// ── Session 6: admission caps, registry-cap accounting, admin purge,
// per-IP limits, corrupt-registry quarantine/recovery ──
// Isolated throwaway servers (temp APEX_DATA_DIR, small env caps).
{
  const rootS6 = join(dirname(fileURLToPath(import.meta.url)), '..');
  const baseS6 = structuredClone(officialTracks()[0]);
  type S6Entry = { def: { id: string; name: string }; mine: boolean; status?: string; isAdmin?: boolean };
  const spawnS6 = async (extra: Record<string, string>, seed?: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-s6-'));
    seed?.(dir);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootS6, 'node_modules', '.bin', 'tsx'), [join(rootS6, 'server', 'server.ts')],
      { cwd: rootS6, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir, ...extra }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(new URL('/health', sUrl))).ok; } catch { /* not up yet */ }
      if (!up) await wait(200);
    }
    return { dir, sUrl, child, up };
  };
  const connectS6 = (sUrl: string, ownerId: string | null): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(sUrl, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('s6 connect timeout')), 8000);
  });
  const emitResS6 = async (s: Socket, ev: string, payload: unknown, resEv: string) => {
    const p = once(s, resEv, 4000);
    s.emit(ev, payload);
    return await p as Record<string, unknown> | null;
  };
  const killS6 = async (child: ReturnType<typeof spawn>) => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await wait(700);
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
  };
  const waitForS6 = async (pred: () => boolean, ms = 6000): Promise<boolean> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (pred()) return true; await wait(100); }
    return pred();
  };
  const healthOf = async (sUrl: string) => (await (await fetch(new URL('/health', sUrl))).json()) as { ok: boolean; rooms: number };
  const stamp = Date.now().toString(36);

  // Server A: approved-cap accounting at approval time, per-owner pending
  // slots, admin purge/delete, room cap + repeated-create orphan fix.
  {
    const srv = await spawnS6({
      ADMIN_TOKEN: 's6-admin-token', APEX_MAX_TRACKS: '2', APEX_MAX_TRACKS_TOTAL: '50',
      APEX_MAX_TRACKS_PER_OWNER: '2', APEX_MAX_ROOMS: '3',
      APEX_IP_PUBLISH_PER_MIN: '1000', APEX_IP_ROOM_PER_MIN: '1000',
    });
    check('s6 server A (registry/room caps) starts', srv.up);
    const socks: Socket[] = [];
    try {
      if (srv.up) {
        const ownA = await connectS6(srv.sUrl, 's6-owner-a');
        const ownB = await connectS6(srv.sUrl, 's6-owner-b');
        const adm = await connectS6(srv.sUrl, 's6-admin-token');
        socks.push(ownA, ownB, adm);
        let admList: S6Entry[] = [];
        adm.on('published-tracks', (l: S6Entry[]) => { admList = Array.isArray(l) ? l : []; });
        await wait(500);
        const t1 = `s6-a1-${stamp}`, t2 = `s6-a2-${stamp}`, t3 = `s6-a3-${stamp}`, tB = `s6-b1-${stamp}`;
        const pubA1 = await emitResS6(ownA, 'publish-track', { track: { ...baseS6, id: t1, name: 'S6 A1' } }, 'publish-result');
        const pubA2 = await emitResS6(ownA, 'publish-track', { track: { ...baseS6, id: t2, name: 'S6 A2' } }, 'publish-result');
        check('s6: owner publishes 2 pending within per-owner cap', pubA1?.ok === true && pubA2?.ok === true, JSON.stringify([pubA1, pubA2]));
        const pubA3Full = await emitResS6(ownA, 'publish-track', { track: { ...baseS6, id: t3, name: 'S6 A3' } }, 'publish-result');
        check('s6: 3rd new track from same owner rejected by per-owner cap', pubA3Full?.ok === false && /too many/.test(String(pubA3Full?.error ?? '')), JSON.stringify(pubA3Full));
        const pubB = await emitResS6(ownB, 'publish-track', { track: { ...baseS6, id: tB, name: 'S6 B1' } }, 'publish-result');
        check('s6: other owner pending publish unaffected by A’s pending junk', pubB?.ok === true && pubB?.status === 'pending', JSON.stringify(pubB));
        const apB = await emitResS6(adm, 'moderate-track', { id: tB, action: 'approve' }, 'moderate-result');
        const ap1 = await emitResS6(adm, 'moderate-track', { id: t1, action: 'approve' }, 'moderate-result');
        check('s6: admin approves up to the approved cap (2)', apB?.ok === true && ap1?.ok === true, JSON.stringify([apB, ap1]));
        const ap2 = await emitResS6(adm, 'moderate-track', { id: t2, action: 'approve' }, 'moderate-result');
        check('s6: approving past the approved cap rejected, track stays pending',
          ap2?.ok === false && /Approved-track limit/.test(String(ap2?.error ?? '')), JSON.stringify(ap2));
        const purgeNo = await emitResS6(ownA, 'moderate-track', { id: t2, action: 'purge' }, 'moderate-result');
        check('s6: non-admin purge rejected', purgeNo?.ok === false, JSON.stringify(purgeNo));
        const purgeOk = await emitResS6(adm, 'moderate-track', { id: t2, action: 'purge' }, 'moderate-result');
        check('s6: admin purge removes pending junk permanently',
          purgeOk?.ok === true && purgeOk?.status === 'purged'
          && await waitForS6(() => !admList.some((e) => e.def.id === t2)), JSON.stringify(purgeOk));
        const pubA3 = await emitResS6(ownA, 'publish-track', { track: { ...baseS6, id: t3, name: 'S6 A3' } }, 'publish-result');
        check('s6: after purge, owner can publish again (per-owner slot freed; no deadlock)', pubA3?.ok === true && pubA3?.status === 'pending', JSON.stringify(pubA3));
        adm.emit('delete-track', { id: tB }); // admin may delete another owner's track
        check('s6: admin delete-track frees an approved slot', await waitForS6(() => !admList.some((e) => e.def.id === tB)));
        const ap3 = await emitResS6(adm, 'moderate-track', { id: t3, action: 'approve' }, 'moderate-result');
        check('s6: approval succeeds once a slot is freed', ap3?.ok === true && ap3?.status === 'approved', JSON.stringify(ap3));

        // Room admission: repeated create-room must not orphan the first
        // lobby, and the global room cap must reject beyond MAX_ROOMS.
        const createOn = async (s: Socket) => {
          const p = once(s, 'room-created', 4000);
          s.emit('create-room', { name: 'S6Room', levels: [0, 0, 0, 0] });
          return await p as { code: string } | null;
        };
        const host = await connectS6(srv.sUrl, 's6-host');
        socks.push(host);
        const c1 = await createOn(host);
        const c2 = await createOn(host); // same socket, second lobby
        const roomsAfterRepeat = (await healthOf(srv.sUrl)).rooms;
        check('s6: repeated create-room leaves exactly one room (no orphan lobby)',
          !!c1?.code && !!c2?.code && c1.code !== c2.code && roomsAfterRepeat === 1,
          `c1=${c1?.code} c2=${c2?.code} rooms=${roomsAfterRepeat}`);
        const fill1 = await connectS6(srv.sUrl, 's6-fill-1');
        const fill2 = await connectS6(srv.sUrl, 's6-fill-2');
        socks.push(fill1, fill2);
        await createOn(fill1);
        await createOn(fill2);
        const late = await connectS6(srv.sUrl, 's6-late');
        socks.push(late);
        const fullErrP = once(late, 'error-msg', 4000);
        late.emit('create-room', { name: 'Late', levels: [0, 0, 0, 0] });
        const fullErr = await fullErrP as string | null;
        const roomsAtCap = (await healthOf(srv.sUrl)).rooms;
        check('s6: global room cap rejects creation beyond MAX_ROOMS',
          typeof fullErr === 'string' && /Server is full/.test(fullErr) && roomsAtCap === 3,
          `err=${String(fullErr)} rooms=${roomsAtCap}`);

        // Phase 4 net-count: at cap, a socket may replace its OWN empty lobby
        // (the detach closes it → net zero), but NOT when its old room would
        // survive the detach (racing) — that would exceed the cap.
        const replaceP = once(host, 'room-created', 4000);
        host.emit('create-room', { name: 'Replace', levels: [0, 0, 0, 0] });
        const replaced = await replaceP as { code: string } | null;
        const roomsAfterReplace = (await healthOf(srv.sUrl)).rooms;
        check('p4: at-cap create-room replacing own empty lobby succeeds (net-zero)',
          !!replaced?.code && roomsAfterReplace === 3, `rooms=${roomsAfterReplace}`);
        host.emit('add-bots', 4);
        await wait(300);
        host.emit('start-race');
        await once(host, 'race-start', 4000);
        const fullErr2P = once(host, 'error-msg', 4000);
        host.emit('create-room', { name: 'NoReplace', levels: [0, 0, 0, 0] });
        const fullErr2 = await fullErr2P as string | null;
        check('p4: at-cap create-room rejected when own old room is racing (survives detach)',
          typeof fullErr2 === 'string' && /Server is full/.test(fullErr2), String(fullErr2));
      }
    } finally {
      for (const s of socks) { try { s.disconnect(); } catch { /* gone */ } }
      await killS6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server B: per-IP socket cap + per-IP publish budget (fresh socket and
  // fresh self-minted ownerId per attempt must NOT reset either).
  {
    const srv = await spawnS6({
      ADMIN_TOKEN: 's6b-admin-token', APEX_MAX_SOCKETS_PER_IP: '3',
      APEX_IP_PUBLISH_PER_MIN: '3', APEX_MAX_TRACKS_TOTAL: '50', APEX_MAX_TRACKS_PER_OWNER: '50',
    });
    check('s6 server B (per-IP limits) starts', srv.up);
    const held: Socket[] = [];
    try {
      if (srv.up) {
        for (let i = 0; i < 3; i++) held.push(await connectS6(srv.sUrl, `s6b-held-${i}`));
        let fourthRejected = false;
        try {
          const s4 = await connectS6(srv.sUrl, 's6b-held-3');
          s4.disconnect();
        } catch { fourthRejected = true; }
        check('s6: per-IP socket cap rejects the 4th concurrent connection from one IP', fourthRejected);
        held[1].disconnect();
        held[2].disconnect();
        await wait(500); // let the server release those slots
        let lastOk: Record<string, unknown> | null = null;
        for (let i = 0; i < 3; i++) {
          const s = await connectS6(srv.sUrl, `s6b-pub-owner-${i}`);
          lastOk = await emitResS6(s, 'publish-track', { track: { ...baseS6, id: `s6b-pub-${i}-${stamp}`, name: `S6B Pub ${i}` } }, 'publish-result');
          s.disconnect();
          await wait(250);
        }
        check('s6: 3 publishes accepted within per-IP budget', lastOk?.ok === true, JSON.stringify(lastOk));
        const s5 = await connectS6(srv.sUrl, 's6b-pub-owner-fresh');
        held.push(s5);
        const over = await emitResS6(s5, 'publish-track', { track: { ...baseS6, id: `s6b-pub-over-${stamp}`, name: 'S6B Over' } }, 'publish-result');
        check('s6: per-IP publish budget blocks a fresh socket+identity from the same IP',
          over?.ok === false && /too fast/.test(String(over?.error ?? '')), JSON.stringify(over));
      }
    } finally {
      for (const s of held) { try { s.disconnect(); } catch { /* gone */ } }
      await killS6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server C1: corrupt main file at boot → quarantined (preserved), server
  // still serves, new writes land in a fresh valid main file.
  {
    const srv = await spawnS6({ ADMIN_TOKEN: 's6c-admin-token' }, (dir) => {
      writeFileSync(join(dir, 'published-tracks.json'), '{not json');
    });
    check('s6 server C1 (corrupt main) starts', srv.up);
    try {
      if (srv.up) {
        const s = await connectS6(srv.sUrl, 's6c-owner');
        const pub = await emitResS6(s, 'publish-track', { track: { ...baseS6, id: `s6c-pub-${stamp}`, name: 'S6C Pub' } }, 'publish-result');
        check('s6: publish works after corrupt-file boot', pub?.ok === true, JSON.stringify(pub));
        await wait(900); // debounced serialized write lands
        const files = readdirSync(srv.dir);
        const quarantined = files.find((f) => f.includes('.corrupt-'));
        check('s6: corrupt file quarantined byte-for-byte, never silently overwritten',
          !!quarantined && readFileSync(join(srv.dir, quarantined), 'utf8') === '{not json', files.join(','));
        const main = JSON.parse(readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8')) as unknown[];
        check('s6: fresh main registry is valid JSON with the new track', Array.isArray(main) && main.length === 1);
        s.disconnect();
      }
    } finally {
      await killS6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server C2: corrupt main + valid last-good .bak → recovers from .bak.
  {
    const bakDef = { ...structuredClone(officialTracks()[0]), id: `s6c-bak-${stamp}`, name: 'Bak Track' };
    const srv = await spawnS6({ ADMIN_TOKEN: 's6c-admin-token' }, (dir) => {
      writeFileSync(join(dir, 'published-tracks.json'), 'garbage!!');
      writeFileSync(join(dir, 'published-tracks.json.bak'),
        JSON.stringify([{ def: bakDef, ownerHash: 's6c-bak-owner', plays: 3, publishedAt: 123456789 }]));
    });
    check('s6 server C2 (corrupt main + valid .bak) starts', srv.up);
    try {
      if (srv.up) {
        const s = await connectS6(srv.sUrl, 's6c-viewer');
        let list: S6Entry[] = [];
        s.on('published-tracks', (l: S6Entry[]) => { list = Array.isArray(l) ? l : []; });
        check('s6: registry recovered from last-good .bak when main is corrupt',
          await waitForS6(() => list.some((e) => e.def.id === bakDef.id && e.status === 'approved')));
        const files = readdirSync(srv.dir);
        check('s6: corrupt main quarantined in .bak-recovery boot too', files.some((f) => f.includes('.corrupt-')), files.join(','));
        s.disconnect();
      }
    } finally {
      await killS6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server D: corrupt main in a READ-ONLY data dir → quarantine fails →
  // saves blocked → /health is readiness-aware (503), corrupt file intact.
  {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-s6d-'));
    writeFileSync(join(dir, 'published-tracks.json'), '{not json');
    chmodSync(dir, 0o555);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootS6, 'node_modules', '.bin', 'tsx'), [join(rootS6, 'server', 'server.ts')],
      { cwd: rootS6, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir, ADMIN_TOKEN: 's6d-admin-token' }, stdio: 'ignore' });
    try {
      let status = 0;
      let body: { ready?: boolean } = {};
      for (let i = 0; i < 50 && !status; i++) {
        try {
          const r = await fetch(new URL('/health', sUrl));
          status = r.status;
          body = await r.json() as { ready?: boolean };
        } catch { await wait(200); }
      }
      check('s6: unquarantinable corrupt registry → /health 503 readiness-aware',
        status === 503 && body.ready === false, `status=${status} body=${JSON.stringify(body)}`);
      check('s6: corrupt file left intact when quarantine is impossible',
        readFileSync(join(dir, 'published-tracks.json'), 'utf8') === '{not json');
    } finally {
      await killS6(child);
      try { chmodSync(dir, 0o755); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ── Phase 1: proxy-IP identity. The deployed nginx APPENDS the real IP
  // ($proxy_add_x_forwarded_for), so the first XFF hop is attacker-controlled:
  // rotating it must not reset socket slots or rate buckets. Identity must
  // come from X-Real-IP (proxy-set) or the LAST XFF hop, IPv6 must aggregate
  // by /64, garbage/missing headers must fall back to the socket address,
  // and without APEX_TRUST_PROXY forwarded headers must be ignored entirely.
  const connectProxy = (sUrl: string, headers: Record<string, string>, ownerId: string): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(sUrl, { transports: ['websocket'], timeout: 6000, auth: { ownerId }, extraHeaders: headers });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('proxy connect timeout')), 8000);
  });
  const connectAuth = (sUrl: string, auth: Record<string, string>): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(sUrl, { transports: ['websocket'], timeout: 6000, auth });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('auth connect timeout')), 8000);
  });
  const connectRejected = async (sUrl: string, headers: Record<string, string>, ownerId: string): Promise<boolean> => {
    try { const s = await connectProxy(sUrl, headers, ownerId); s.disconnect(); return false; }
    catch { return true; }
  };
  const dropAll = async (list: Socket[]) => {
    for (const s of list) { try { s.disconnect(); } catch { /* gone */ } }
    list.length = 0;
    await wait(600); // let the server release the per-IP slots
  };
  const rejoinErr = async (s: Socket): Promise<string | null> => {
    const p = once(s, 'error-msg', 3000) as Promise<string | null>;
    s.emit('rejoin-room', { code: 'ZZZZ99' });
    return await p;
  };

  // Server E: APEX_TRUST_PROXY on (as deploy.sh configures behind nginx),
  // tiny per-IP socket/publish/rejoin caps so sharing is observable.
  {
    const srv = await spawnS6({
      ADMIN_TOKEN: 'p1-admin-token', APEX_TRUST_PROXY: '1',
      APEX_MAX_SOCKETS_PER_IP: '3', APEX_IP_PUBLISH_PER_MIN: '3', APEX_IP_REJOIN_PER_MIN: '3',
      APEX_MAX_TRACKS_TOTAL: '50', APEX_MAX_TRACKS_PER_OWNER: '50',
    });
    check('p1 server E (trust-proxy identity) starts', srv.up);
    const heldE: Socket[] = [];
    try {
      if (srv.up) {
        // Rotating spoofed FIRST XFF hops, same proxy-appended LAST hop:
        // one shared identity → the 4th concurrent socket is rejected.
        for (let i = 0; i < 3; i++) {
          heldE.push(await connectProxy(srv.sUrl, { 'x-forwarded-for': `198.51.100.${11 + i}, 203.0.113.7` }, `p1-a-${i}`));
        }
        check('p1: rotating first-XFF with same last hop shares one socket bucket (4th rejected)',
          await connectRejected(srv.sUrl, { 'x-forwarded-for': '198.51.100.99, 203.0.113.7' }, 'p1-a-3'));
        await dropAll(heldE);

        // X-Real-IP (proxy-set, nginx $remote_addr) wins over XFF: same
        // X-Real-IP with rotating last hops still shares; a distinct
        // X-Real-IP gets its own bucket concurrently.
        for (let i = 0; i < 3; i++) {
          heldE.push(await connectProxy(srv.sUrl,
            { 'x-real-ip': '203.0.113.50', 'x-forwarded-for': `198.51.100.${21 + i}` }, `p1-b-${i}`));
        }
        check('p1: same X-Real-IP shares bucket despite rotating XFF (4th rejected)',
          await connectRejected(srv.sUrl, { 'x-real-ip': '203.0.113.50', 'x-forwarded-for': '198.51.100.29' }, 'p1-b-3'));
        const distinctReal = await connectProxy(srv.sUrl,
          { 'x-real-ip': '203.0.113.51', 'x-forwarded-for': '198.51.100.21' }, 'p1-b-distinct');
        check('p1: distinct X-Real-IP gets its own bucket (concurrent connect ok)', !!distinctReal);
        distinctReal.disconnect();
        await dropAll(heldE);

        // Missing headers → socket remote address identity; garbage
        // forwarded values are invalid and must fall back to it too.
        for (let i = 0; i < 3; i++) heldE.push(await connectProxy(srv.sUrl, {}, `p1-c-${i}`));
        check('p1: headerless sockets share the socket-address bucket (4th rejected)',
          await connectRejected(srv.sUrl, {}, 'p1-c-3'));
        check('p1: garbage X-Real-IP/XFF falls back to socket address (still rejected)',
          await connectRejected(srv.sUrl, { 'x-real-ip': 'not-an-ip', 'x-forwarded-for': 'also-not-an-ip' }, 'p1-c-garbage'));
        await dropAll(heldE);

        // IPv6 rotation inside one /64 shares a bucket; another /64 is new.
        const v6Same64 = ['2001:db8:1:2::1', '2001:db8:1:2:1::1', '2001:db8:1:2:ffff:ffff:ffff:ffff'];
        for (let i = 0; i < v6Same64.length; i++) {
          heldE.push(await connectProxy(srv.sUrl, { 'x-real-ip': v6Same64[i] }, `p1-d-${i}`));
        }
        check('p1: IPv6 addresses in the same /64 share one bucket (4th rejected)',
          await connectRejected(srv.sUrl, { 'x-real-ip': '2001:db8:1:2::dead' }, 'p1-d-3'));
        const other64 = await connectProxy(srv.sUrl, { 'x-real-ip': '2001:db8:1:3::1' }, 'p1-d-other');
        check('p1: IPv6 in a different /64 gets its own bucket', !!other64);
        other64.disconnect();
        await dropAll(heldE);

        // Publish bucket: rotating first-XFF (same last hop) must not reset
        // the per-IP publish allowance; a distinct last hop has its own.
        let pubOkCount = 0;
        for (let i = 0; i < 3; i++) {
          const s = await connectProxy(srv.sUrl, { 'x-forwarded-for': `198.51.100.${31 + i}, 203.0.113.200` }, 'p1-pub-owner');
          const r = await emitResS6(s, 'publish-track', { track: { ...baseS6, id: `p1-pub-${i}-${stamp}`, name: `P1 Pub ${i}` } }, 'publish-result');
          if (r?.ok === true) pubOkCount++;
          s.disconnect();
          await wait(250);
        }
        check('p1: 3 publishes accepted within per-IP publish budget (rotating first-XFF)', pubOkCount === 3, `ok=${pubOkCount}`);
        const sOver = await connectProxy(srv.sUrl, { 'x-forwarded-for': '198.51.100.39, 203.0.113.200' }, 'p1-pub-owner');
        const overPub = await emitResS6(sOver, 'publish-track', { track: { ...baseS6, id: `p1-pub-over-${stamp}`, name: 'P1 Over' } }, 'publish-result');
        check('p1: rotating first-XFF does not reset the per-IP publish bucket',
          overPub?.ok === false && /too fast/.test(String(overPub?.error ?? '')), JSON.stringify(overPub));
        sOver.disconnect();
        await wait(250);
        const sFresh = await connectProxy(srv.sUrl, { 'x-forwarded-for': '198.51.100.31, 203.0.113.201' }, 'p1-pub-owner');
        const freshPub = await emitResS6(sFresh, 'publish-track', { track: { ...baseS6, id: `p1-pub-fresh-${stamp}`, name: 'P1 Fresh' } }, 'publish-result');
        check('p1: distinct last-XFF hop has its own publish bucket', freshPub?.ok === true, JSON.stringify(freshPub));
        sFresh.disconnect();
        await wait(400);

        // Rejoin per-IP layer: 3 attempts on one socket exhaust the bucket;
        // a fresh socket rotating its first XFF (same last hop) is still
        // throttled, while a distinct identity is processed normally.
        const rj1 = await connectProxy(srv.sUrl, { 'x-forwarded-for': '198.51.100.41, 203.0.113.210' }, 'p1-rejoin-owner');
        let rjGeneric = 0;
        for (let i = 0; i < 3; i++) if ((await rejoinErr(rj1)) === 'No room with that code.') rjGeneric++;
        check('p1: first rejoin attempts processed (generic unknown-room error)', rjGeneric === 3, `generic=${rjGeneric}`);
        rj1.disconnect();
        await wait(400);
        const rj2 = await connectProxy(srv.sUrl, { 'x-forwarded-for': '198.51.100.42, 203.0.113.210' }, 'p1-rejoin-owner-2');
        const rjThrottled = await rejoinErr(rj2);
        check('p1: per-IP rejoin limit blocks a fresh socket with rotating first-XFF',
          rjThrottled !== null && /Rejoining too fast/.test(rjThrottled), String(rjThrottled));
        rj2.disconnect();
        await wait(250);
        const rj3 = await connectProxy(srv.sUrl, { 'x-forwarded-for': '198.51.100.41, 203.0.113.211' }, 'p1-rejoin-owner-3');
        const rjFresh = await rejoinErr(rj3);
        check('p1: distinct last-XFF identity is not rejoin-throttled', rjFresh === 'No room with that code.', String(rjFresh));
        rj3.disconnect();
      }
    } finally {
      await dropAll(heldE);
      await killS6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server F: APEX_TRUST_PROXY off — forwarded headers ignored entirely
  // (all clients share the socket-address bucket), and the per-socket
  // rejoin layer (10/min) throttles a looping socket even when the per-IP
  // budget is large.
  {
    const srv = await spawnS6({
      ADMIN_TOKEN: 'p1f-admin-token', APEX_TRUST_PROXY: '',
      APEX_MAX_SOCKETS_PER_IP: '3', APEX_IP_REJOIN_PER_MIN: '1000',
    });
    check('p1 server F (untrusted proxy headers) starts', srv.up);
    const heldF: Socket[] = [];
    try {
      if (srv.up) {
        for (let i = 0; i < 3; i++) {
          heldF.push(await connectProxy(srv.sUrl,
            { 'x-real-ip': `203.0.113.${61 + i}`, 'x-forwarded-for': `198.51.100.${61 + i}` }, `p1-f-${i}`));
        }
        check('p1: without APEX_TRUST_PROXY, distinct forged headers still share the socket bucket (4th rejected)',
          await connectRejected(srv.sUrl, { 'x-real-ip': '203.0.113.99', 'x-forwarded-for': '198.51.100.99' }, 'p1-f-3'));
        await dropAll(heldF);

        const rs = await connectProxy(srv.sUrl, {}, 'p1-f-rejoin');
        let processed = 0;
        for (let i = 0; i < 10; i++) if ((await rejoinErr(rs)) === 'No room with that code.') processed++;
        const eleventh = await rejoinErr(rs);
        check('p1: per-socket rejoin limit throttles the 11th attempt on one socket',
          processed === 10 && eleventh !== null && /Rejoining too fast/.test(eleventh),
          `processed=${processed} 11th=${String(eleventh)}`);
        rs.disconnect();
        await wait(400);
        const rs2 = await connectProxy(srv.sUrl, {}, 'p1-f-rejoin-2');
        const freshErr = await rejoinErr(rs2);
        check('p1: fresh socket under the per-IP rejoin budget is processed (socket layer was binding)',
          freshErr === 'No room with that code.', String(freshErr));
        rs2.disconnect();

        // Separate admin credential: adminToken grants admin rights WITHOUT
        // replacing the personal ownerId identity (publishes stay `mine`
        // under the personal ownerHash); a wrong adminToken is not admin.
        const sepAdm = await connectAuth(srv.sUrl, { ownerId: 'p1-sep-owner', adminToken: 'p1f-admin-token' });
        let sepList: S6Entry[] = [];
        sepAdm.on('published-tracks', (l: S6Entry[]) => { sepList = Array.isArray(l) ? l : []; });
        await wait(400);
        const sepPub = await emitResS6(sepAdm, 'publish-track',
          { track: { ...baseS6, id: `p1-sep-${stamp}`, name: 'P1 Sep Admin' } }, 'publish-result');
        check('p1: separate adminToken publishes straight to approved (ownerId identity kept)',
          sepPub?.ok === true && sepPub?.status === 'approved'
          && await waitForS6(() => sepList.some((e) => e.def.id === `p1-sep-${stamp}` && e.mine === true && e.isAdmin === true)),
          JSON.stringify(sepPub));
        const sepOwner = await connectS6(srv.sUrl, 'p1-sep-normal');
        await emitResS6(sepOwner, 'publish-track',
          { track: { ...baseS6, id: `p1-sep-pending-${stamp}`, name: 'P1 Sep Pending' } }, 'publish-result');
        const sepMod = await emitResS6(sepAdm, 'moderate-track', { id: `p1-sep-pending-${stamp}`, action: 'approve' }, 'moderate-result');
        check('p1: separate adminToken can moderate another owner\'s pending track', sepMod?.ok === true, JSON.stringify(sepMod));
        sepOwner.disconnect();
        sepAdm.disconnect();
        await wait(300);
        const wrongAdm = await connectAuth(srv.sUrl, { ownerId: 'p1-wrong-owner', adminToken: 'wrong-token-123' });
        const wrongPub = await emitResS6(wrongAdm, 'publish-track',
          { track: { ...baseS6, id: `p1-wrong-${stamp}`, name: 'P1 Wrong Admin' } }, 'publish-result');
        const wrongMod = await emitResS6(wrongAdm, 'moderate-track', { id: `p1-sep-pending-${stamp}`, action: 'reject' }, 'moderate-result');
        check('p1: wrong adminToken is not admin (publish pending, moderation rejected)',
          wrongPub?.ok === true && wrongPub?.status === 'pending' && wrongMod?.ok === false, JSON.stringify([wrongPub, wrongMod]));
        wrongAdm.disconnect();
      }
    } finally {
      await dropAll(heldF);
      await killS6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }
}

// ── Phase 4: ops durability — ongoing save health, .bak anti-poisoning,
// boot geometry quarantine, exclusive data-dir lock + pidfile ──
// Isolated throwaway servers (temp APEX_DATA_DIR), like the S6 block.
{
  const rootP4 = join(dirname(fileURLToPath(import.meta.url)), '..');
  const baseP4 = structuredClone(officialTracks()[0]);
  const stampP4 = Date.now().toString(36);
  const spawnP4 = async (extra: Record<string, string>, seed?: (dir: string) => void, cwd?: string, useDir?: string) => {
    const dir = useDir ?? mkdtempSync(join(tmpdir(), 'apexslots-p4-'));
    seed?.(dir);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootP4, 'node_modules', '.bin', 'tsx'), [join(rootP4, 'server', 'server.ts')],
      { cwd: cwd ?? rootP4, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir, ...extra }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(new URL('/health', sUrl))).ok; } catch { /* not up yet */ }
      if (!up) await wait(200);
    }
    return { dir, sUrl, child, up };
  };
  const connectP4 = (sUrl: string, ownerId: string): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(sUrl, { transports: ['websocket'], timeout: 6000, auth: { ownerId } });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('p4 connect timeout')), 8000);
  });
  const emitResP4 = async (s: Socket, ev: string, payload: unknown, resEv: string) => {
    const p = once(s, resEv, 4000);
    s.emit(ev, payload);
    return await p as Record<string, unknown> | null;
  };
  const killP4 = async (child: ReturnType<typeof spawn>) => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await wait(700);
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
  };
  const waitHealthP4 = async (sUrl: string, want: number, ms = 8000): Promise<{ status: number; body: Record<string, unknown> }> => {
    const t0 = Date.now();
    let status = 0; let body: Record<string, unknown> = {};
    while (Date.now() - t0 < ms) {
      try {
        const r = await fetch(new URL('/health', sUrl));
        status = r.status; body = await r.json() as Record<string, unknown>;
        if (status === want) return { status, body };
      } catch { /* not up yet */ }
      await wait(150);
    }
    return { status, body };
  };

  // Server G: save-failure health flip + corrupt-main/.bak survival +
  // stranded-temp cleanup. Disk failure is injected by making the data dir
  // read-only mid-run (the test user owns it, so chmod is effective).
  {
    const srv = await spawnP4({ ADMIN_TOKEN: 'p4g-admin-token' }, (dir) => {
      writeFileSync(join(dir, 'published-tracks.json.bak.tmp-999999-1'), 'stranded temp from a crashed writer');
    });
    check('p4 server G (durability) starts', srv.up);
    const socks: Socket[] = [];
    try {
      if (srv.up) {
        check('p4: stranded .bak temp file cleaned at boot',
          !readdirSync(srv.dir).some((f) => f.includes('.tmp-')), readdirSync(srv.dir).join(','));
        const s = await connectP4(srv.sUrl, 'p4g-owner');
        socks.push(s);
        const idA = `p4g-a-${stampP4}`, idB = `p4g-b-${stampP4}`, idC = `p4g-c-${stampP4}`, idD = `p4g-d-${stampP4}`;
        const pubA = await emitResP4(s, 'publish-track', { track: { ...baseP4, id: idA, name: 'P4 A' } }, 'publish-result');
        await wait(600); // save 1: main created (no .bak rotation from nothing)
        const pubB = await emitResP4(s, 'publish-track', { track: { ...baseP4, id: idB, name: 'P4 B' } }, 'publish-result');
        await wait(600); // save 2: known-good main rotated to .bak
        check('p4: two publishes accepted and persisted', pubA?.ok === true && pubB?.ok === true
          && (JSON.parse(readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>).length === 2);
        const bakGood = readFileSync(join(srv.dir, 'published-tracks.json.bak'));
        const bakEntries = JSON.parse(bakGood.toString('utf8')) as Array<{ def: { id: string } }>;
        check('p4: .bak holds the previous known-good generation', bakEntries.length === 1 && bakEntries[0].def.id === idA);

        // Disk failure: read-only dir → the next save fails → /health 503.
        chmodSync(srv.dir, 0o555);
        const pubC = await emitResP4(s, 'publish-track', { track: { ...baseP4, id: idC, name: 'P4 C' } }, 'publish-result');
        const fail = await waitHealthP4(srv.sUrl, 503);
        check('p4: publish still accepted in memory while the disk fails', pubC?.ok === true, JSON.stringify(pubC));
        check('p4: ongoing save failure flips /health to 503 (reason save-failing)',
          fail.status === 503 && fail.body.reason === 'save-failing' && fail.body.ready === false
          && typeof fail.body.saveError === 'string', JSON.stringify(fail.body));
        // Recovery: writable again → the retry loop lands a good write → 200.
        chmodSync(srv.dir, 0o755);
        const rec = await waitHealthP4(srv.sUrl, 200);
        const mainAfterRec = JSON.parse(readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>;
        check('p4: /health recovers to 200 on the next successful save (retry loop)',
          rec.status === 200 && rec.body.ok === true && mainAfterRec.some((e) => e.def.id === idC), JSON.stringify(rec.body));

        // .bak poisoning: externally corrupt main, then save — the last-good
        // backup must survive byte-for-byte and main must be rewritten valid.
        const bakBefore = readFileSync(join(srv.dir, 'published-tracks.json.bak'));
        writeFileSync(join(srv.dir, 'published-tracks.json'), 'externally corrupted main!!');
        const pubD = await emitResP4(s, 'publish-track', { track: { ...baseP4, id: idD, name: 'P4 D' } }, 'publish-result');
        await wait(700); // debounced save lands
        const bakAfter = readFileSync(join(srv.dir, 'published-tracks.json.bak'));
        const mainAfter = JSON.parse(readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>;
        check('p4: corrupt-main + save leaves .bak intact (no poisoning)',
          pubD?.ok === true && bakAfter.equals(bakBefore), `bak ${bakBefore.length}B -> ${bakAfter.length}B`);
        check('p4: main rewritten valid from memory after external corruption',
          mainAfter.length === 4 && mainAfter.some((e) => e.def.id === idD));
        check('p4: no stranded temp files after failure/recovery/corruption saves',
          !readdirSync(srv.dir).some((f) => f.includes('.tmp-')), readdirSync(srv.dir).join(','));
        check('p4: server healthy at the end of the durability phase', (await waitHealthP4(srv.sUrl, 200, 3000)).status === 200);
      }
    } finally {
      for (const s of socks) { try { s.disconnect(); } catch { /* gone */ } }
      try { chmodSync(srv.dir, 0o755); } catch { /* already gone */ }
      await killP4(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server G2: boot geometry validation — a structurally valid but
  // geometrically impossible entry is quarantined (preserved), the good one
  // becomes available, and only checked tracks are raceable.
  {
    const goodId = `p4g2-good-${stampP4}`, badId = `p4g2-bad-${stampP4}`;
    const badDef = { version: 2, id: badId, name: 'Bad Geometry', author: 'x', createdAt: 1, pieces: [
      { id: 'p0', kind: 'curve-r2-90', dir: 'R' }, { id: 'p1', kind: 'curve-r2-90', dir: 'R' },
      { id: 'p2', kind: 'curve-r2-90', dir: 'R' }, { id: 'p3', kind: 'curve-r2-90', dir: 'R' }] };
    const srv = await spawnP4({ ADMIN_TOKEN: 'p4g2-admin-token' }, (dir) => {
      writeFileSync(join(dir, 'published-tracks.json'), JSON.stringify([
        { def: { ...baseP4, id: goodId, name: 'Good Geometry' }, ownerHash: 'p4g2-owner', plays: 1, publishedAt: 1700000000000, status: 'approved' },
        { def: badDef, ownerHash: 'p4g2-owner', plays: 0, publishedAt: 1700000000000, status: 'approved' },
      ]));
    });
    check('p4 server G2 (boot geometry quarantine) starts', srv.up);
    const socks: Socket[] = [];
    try {
      if (srv.up) {
        const done = await waitHealthP4(srv.sUrl, 200); // pendingValidation drains fast for 2 tracks
        let settled = done.body.pendingValidation === 0;
        for (let i = 0; i < 30 && !settled; i++) { await wait(200); settled = (await waitHealthP4(srv.sUrl, 200, 1000)).body.pendingValidation === 0; }
        check('p4: boot validation pass completes (pendingValidation drains to 0)', settled, JSON.stringify(done.body));
        const s = await connectP4(srv.sUrl, 'p4g2-viewer');
        socks.push(s);
        let list: Array<{ def: { id: string } }> = [];
        s.on('published-tracks', (l: Array<{ def: { id: string } }>) => { list = Array.isArray(l) ? l : []; });
        await wait(500);
        check('p4: geometrically invalid entry quarantined, good entry available',
          list.some((e) => e.def.id === goodId) && !list.some((e) => e.def.id === badId), list.map((e) => e.def.id).join(','));
        const files = readdirSync(srv.dir);
        const qFile = files.find((f) => f.includes('.invalid-'));
        const qEntries = qFile ? JSON.parse(readFileSync(join(srv.dir, qFile), 'utf8')) as Array<{ def: { id: string } }> : [];
        check('p4: invalid entry preserved in a .invalid- quarantine file (never deleted)',
          !!qFile && qEntries.length === 1 && qEntries[0].def.id === badId, files.join(','));
        await wait(600); // post-quarantine save lands
        const mainNow = JSON.parse(readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>;
        check('p4: pruned registry persisted without the invalid entry',
          mainNow.length === 1 && mainNow[0].def.id === goodId);
        // Raceability: the checked good track resolves; the quarantined id
        // must NOT resurrect — it falls back to the first official track.
        const host = await connectP4(srv.sUrl, 'p4g2-host');
        socks.push(host);
        const lobbyTrack = async (trackId: string): Promise<string | null> => {
          const p = once(host, 'room-created', 4000) as Promise<{ code: string } | null>;
          host.emit('create-room', { name: 'P4G2', levels: [0, 0, 0, 0], trackId });
          const created = await p;
          if (!created?.code) return null;
          const lp = once(host, 'lobby', 4000) as Promise<{ trackId: string } | null>;
          host.emit('request-lobby');
          return (await lp)?.trackId ?? null;
        };
        check('p4: validated registry track is raceable by id', await lobbyTrack(goodId) === goodId);
        check('p4: quarantined track id does not resurrect into a race', await lobbyTrack(badId) === officialTracks()[0].id);
      }
    } finally {
      for (const s of socks) { try { s.disconnect(); } catch { /* gone */ } }
      await killP4(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Server H: exclusive data-dir lock — a second live writer is refused,
  // stale locks (dead pid / garbage) are taken over, the pidfile carries the
  // REAL server pid, and a clean shutdown releases both files.
  {
    const srv = await spawnP4({ ADMIN_TOKEN: 'p4h-admin-token' }, (dir) => {
      writeFileSync(join(dir, 'published-tracks.json'), '[]'); // main exists so byte-comparison below is meaningful
    });
    check('p4 server H (lock holder) starts', srv.up);
    let child2: ReturnType<typeof spawn> | null = null;
    let srv3: Awaited<ReturnType<typeof spawnP4>> | null = null;
    let srv4: Awaited<ReturnType<typeof spawnP4>> | null = null;
    try {
      if (srv.up) {
        const lockPid = Number.parseInt(readFileSync(join(srv.dir, 'server.lock'), 'utf8').trim(), 10);
        const pidFile = Number.parseInt(readFileSync(join(srv.dir, 'server.pid'), 'utf8').trim(), 10);
        let alive = false;
        try { process.kill(lockPid, 0); alive = true; } catch { /* dead */ }
        check('p4: lock + server-written pidfile carry the same live server pid',
          alive && lockPid === pidFile && lockPid !== srv.child.pid, `lock=${lockPid} pidfile=${pidFile} launcher=${srv.child.pid}`);
        const mainBefore = readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8').toString();

        // Second server on the SAME data dir must refuse to start.
        const port2 = 20000 + Math.floor(Math.random() * 20000);
        let out2 = '';
        child2 = spawn(join(rootP4, 'node_modules', '.bin', 'tsx'), [join(rootP4, 'server', 'server.ts')],
          { cwd: rootP4, env: { ...process.env, PORT: String(port2), APEX_DATA_DIR: srv.dir, ADMIN_TOKEN: 'p4h-admin-token' }, stdio: ['ignore', 'pipe', 'pipe'] });
        child2.stdout?.on('data', (d: Buffer) => { out2 += d.toString(); });
        child2.stderr?.on('data', (d: Buffer) => { out2 += d.toString(); });
        const exited = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), 15000);
          child2!.once('exit', () => { clearTimeout(t); resolve(true); });
        });
        check('p4: second server on the same data dir refuses to start (exit != 0)',
          exited && child2.exitCode !== null && child2.exitCode !== 0, `exited=${exited} code=${child2.exitCode}`);
        check('p4: refusal names the lock and the holding pid', /REFUSING TO START/.test(out2) && /lock/.test(out2) && out2.includes(String(lockPid)), out2.slice(-300));
        check('p4: lock holder unaffected by the refused second server',
          (await fetch(new URL('/health', srv.sUrl))).ok
          && readFileSync(join(srv.dir, 'published-tracks.json'), 'utf8').toString() === mainBefore);
        check('p4: refused boot strands no temp lock file',
          !readdirSync(srv.dir).some((f) => f.includes('.tmp-')), readdirSync(srv.dir).join(','));

        // Clean shutdown releases lock + pidfile.
        await killP4(srv.child);
        await wait(300);
        check('p4: clean shutdown releases lock and pidfile',
          !readdirSync(srv.dir).includes('server.lock') && !readdirSync(srv.dir).includes('server.pid'), readdirSync(srv.dir).join(','));

        // Stale lock with a DEAD pid → taken over.
        const dead = spawnSync(process.execPath, ['-e', '']); // exits immediately; pid cannot be reused this fast
        writeFileSync(join(srv.dir, 'server.lock'), `${dead.pid}\n`);
        srv3 = await spawnP4({ ADMIN_TOKEN: 'p4h-admin-token' }, undefined, undefined, srv.dir);
        check('p4: stale lock (dead pid) is taken over — server starts', srv3.up);
        if (srv3.up) {
          const newPid = Number.parseInt(readFileSync(join(srv.dir, 'server.lock'), 'utf8').trim(), 10);
          check('p4: taken-over lock now carries the new server pid', newPid !== dead.pid && newPid > 0);
        }
        await killP4(srv3.child);
        await wait(300);

        // Garbage lock content → treated as stale, taken over.
        writeFileSync(join(srv.dir, 'server.lock'), 'not-a-pid\n');
        srv4 = await spawnP4({ ADMIN_TOKEN: 'p4h-admin-token' }, undefined, undefined, srv.dir);
        check('p4: unreadable stale lock is taken over — server starts', srv4.up);
      }
    } finally {
      try { if (child2 && child2.exitCode === null) child2.kill('SIGKILL'); } catch { /* gone */ }
      if (srv3) await killP4(srv3.child);
      if (srv4) await killP4(srv4.child);
      await killP4(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Relative APEX_DATA_DIR resolves against the REPO ROOT, not the launcher
  // cwd (a service started elsewhere must not fork a second empty registry).
  {
    const relDir = `server-data-p4-rel-${stampP4}`;
    const otherCwd = mkdtempSync(join(tmpdir(), 'apexslots-p4-cwd-'));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootP4, 'node_modules', '.bin', 'tsx'), [join(rootP4, 'server', 'server.ts')],
      { cwd: otherCwd, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: relDir, ADMIN_TOKEN: 'p4rel-admin-token' }, stdio: 'ignore' });
    try {
      let up = false;
      for (let i = 0; i < 50 && !up; i++) {
        try { up = (await fetch(new URL('/health', sUrl))).ok; } catch { /* not up yet */ }
        if (!up) await wait(200);
      }
      check('p4: relative APEX_DATA_DIR server starts', up);
      check('p4: relative APEX_DATA_DIR resolved against repo root, not cwd',
        readdirSync(rootP4).includes(relDir) && !readdirSync(otherCwd).includes(relDir));
    } finally {
      await killP4(child);
      rmSync(join(rootP4, relDir), { recursive: true, force: true });
      rmSync(otherCwd, { recursive: true, force: true });
    }
  }
}

// ── Phase 6: online protocol security & edges ──
// A) SECURITY-1 join-room resume throttle (isolated servers, tiny caps).
// B) spectating-tab no-kick + pure spectator keeps channel.
// C) multi-seat rejoin discriminator resumes the intended car.
// D) post-rematch reconnect lands in the new race (roomState signal).
// E) gameplay needs no adminToken.
{
  const rootP6 = join(dirname(fileURLToPath(import.meta.url)), '..');
  const spawnP6 = async (extra: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-p6-'));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootP6, 'node_modules', '.bin', 'tsx'), [join(rootP6, 'server', 'server.ts')],
      { cwd: rootP6, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir, ...extra }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(new URL('/health', sUrl))).ok; } catch { /* not up yet */ }
      if (!up) await wait(200);
    }
    return { dir, sUrl, child, up };
  };
  const connectP6 = (sUrl: string, ownerId: string | null): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(sUrl, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('p6 connect timeout')), 8000);
  });
  const killP6 = async (child: ReturnType<typeof spawn>) => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await wait(700);
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
  };

  // A1) Per-IP layer: rotating ownerId guesses via join-room against a known
  //     code are throttled by the SAME shared 'rejoin' budget as rejoin-room.
  {
    const srv = await spawnP6({ ADMIN_TOKEN: 'p6a-admin-token', APEX_IP_REJOIN_PER_MIN: '3', APEX_IP_JOIN_PER_MIN: '1000' });
    check('p6 server A1 (join-resume per-IP throttle) starts', srv.up);
    try {
      if (srv.up) {
        const host = await connectP6(srv.sUrl, 'p6-secret-owner');
        host.emit('create-room', { name: 'P6Host', levels: [0, 0, 0, 0], laps: 2 });
        const created = await once(host, 'room-created') as { code: string } | null;
        const code = created!.code;
        host.emit('add-bots', 4);
        const hsP = once(host, 'race-start', 6000);
        host.emit('start-race');
        const hs = await hsP as { mySlot: number; myCarId: string } | null;
        const secretCar = hs!.myCarId;
        host.disconnect(); // seat 0 becomes a disconnected, resumable seat
        await wait(500);
        let spectated = 0, throttled = 0, stolen = 0;
        for (let i = 0; i < 5; i++) {
          const atk = await connectP6(srv.sUrl, `p6-guess-${i}`);
          const evs: Array<{ e: string; v: any }> = [];
          for (const n of ['room-joined', 'race-start', 'room-rejoined', 'error-msg']) atk.on(n, (v: unknown) => evs.push({ e: n, v }));
          atk.emit('join-room', { code, name: 'Atk', levels: [0, 0, 0, 0] });
          await wait(500);
          if (evs.some((x) => x.e === 'error-msg' && /Rejoining too fast/.test(String(x.v)))) throttled++;
          else if (evs.some((x) => x.e === 'race-start' && x.v?.mySlot === -1)) spectated++;
          if (evs.some((x) => (x.e === 'race-start' || x.e === 'room-rejoined') && (x.v?.mySlot === 0 || x.v?.myCarId === secretCar))) stolen++;
          atk.disconnect();
          await wait(150);
        }
        check('p6 A1: wrong ownerId guesses via join-room spectate within the rejoin budget', spectated === 3, `spectated=${spectated}`);
        check('p6 A1: join-room resume guesses throttled exactly like rejoin-room (beyond budget blocked)', throttled === 2, `throttled=${throttled}`);
        check('p6 A1: no rotating guess stole the disconnected seat', stolen === 0, `stolen=${stolen}`);
        const rj = await connectP6(srv.sUrl, 'p6-guess-rj');
        const rjErrP = once(rj, 'error-msg', 3000);
        rj.emit('rejoin-room', { code });
        const rjErr = await rjErrP;
        check('p6 A1: shared per-IP rejoin budget also throttles rejoin-room after join-room guesses',
          typeof rjErr === 'string' && /Rejoining too fast/.test(rjErr), String(rjErr));
        rj.disconnect();
      }
    } finally {
      await killP6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // A2) Per-socket layer: one socket looping join-room is throttled at 10/min
  //     even when the per-IP budget is large.
  {
    const srv = await spawnP6({ ADMIN_TOKEN: 'p6a2-admin-token', APEX_IP_REJOIN_PER_MIN: '1000', APEX_IP_JOIN_PER_MIN: '1000' });
    check('p6 server A2 (join-resume per-socket throttle) starts', srv.up);
    try {
      if (srv.up) {
        const host = await connectP6(srv.sUrl, 'p6a2-host');
        host.emit('create-room', { name: 'P6A2', levels: [0, 0, 0, 0], laps: 2 });
        const created = await once(host, 'room-created') as { code: string } | null;
        host.emit('add-bots', 4);
        const hsP = once(host, 'race-start', 6000);
        host.emit('start-race');
        await hsP;
        const loop = await connectP6(srv.sUrl, 'p6a2-loop');
        let processed = 0;
        for (let i = 0; i < 10; i++) {
          const evs: Array<{ e: string; v: any }> = [];
          for (const n of ['race-start', 'error-msg']) loop.on(n, (v: unknown) => evs.push({ e: n, v }));
          loop.emit('join-room', { code: created!.code, name: 'Loop', levels: [0, 0, 0, 0] });
          await wait(300);
          if (evs.some((x) => x.e === 'race-start')) processed++;
          loop.off('race-start'); loop.off('error-msg');
        }
        const evs11: Array<{ e: string; v: any }> = [];
        for (const n of ['race-start', 'error-msg']) loop.on(n, (v: unknown) => evs11.push({ e: n, v }));
        loop.emit('join-room', { code: created!.code, name: 'Loop', levels: [0, 0, 0, 0] });
        await wait(400);
        const eleventhThrottled = evs11.some((x) => x.e === 'error-msg' && /Rejoining too fast/.test(String(x.v)));
        check('p6 A2: per-socket join-room resume limit throttles the 11th attempt on one socket',
          processed === 10 && eleventhThrottled, `processed=${processed} 11thThrottled=${eleventhThrottled}`);
        loop.disconnect(); host.disconnect();
      }
    } finally {
      await killP6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // A3) Plain spectator joins get the generous per-IP 'join' bound (anonymous
  //     joins cannot resume, so only 'join' applies); human-paced joins pass.
  {
    const srv = await spawnP6({ ADMIN_TOKEN: 'p6a3-admin-token', APEX_IP_REJOIN_PER_MIN: '1000', APEX_IP_JOIN_PER_MIN: '3' });
    check('p6 server A3 (plain-join bound) starts', srv.up);
    try {
      if (srv.up) {
        const host = await connectP6(srv.sUrl, 'p6a3-host');
        host.emit('create-room', { name: 'P6A3', levels: [0, 0, 0, 0], laps: 2 });
        const created = await once(host, 'room-created') as { code: string } | null;
        host.emit('add-bots', 4);
        const hsP = once(host, 'race-start', 6000);
        host.emit('start-race');
        await hsP;
        let joined = 0, joinThrottled = 0;
        for (let i = 0; i < 4; i++) {
          const spec = await connectP6(srv.sUrl, null); // anonymous spectator
          const evs: Array<{ e: string; v: any }> = [];
          for (const n of ['race-start', 'error-msg']) spec.on(n, (v: unknown) => evs.push({ e: n, v }));
          spec.emit('join-room', { code: created!.code, name: 'Spec', levels: [0, 0, 0, 0] });
          await wait(400);
          if (evs.some((x) => x.e === 'error-msg' && /Joining too fast/.test(String(x.v)))) joinThrottled++;
          else if (evs.some((x) => x.e === 'race-start' && x.v?.mySlot === -1)) joined++;
          spec.disconnect();
          await wait(150);
        }
        check('p6 A3: anonymous spectator joins bounded by the per-IP join bucket (4th blocked)',
          joined === 3 && joinThrottled === 1, `joined=${joined} joinThrottled=${joinThrottled}`);
        host.disconnect();
      }
    } finally {
      await killP6(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // Phase 8E: B/C/D/E are dense reconnect sections — run them on an ISOLATED
  // server with a raised rejoin/join budget so they never self-throttle under
  // the main server's shared 30/min per-IP rejoin bucket. The local `connect`
  // shadows the main-server one; assertions are unchanged.
  {
    const srvB = await spawnP6({ ADMIN_TOKEN: 'p6b-admin-token', APEX_IP_REJOIN_PER_MIN: '1000', APEX_IP_JOIN_PER_MIN: '1000' });
    check('p6 B-E isolated reconnect server (raised rejoin budget) starts', srvB.up);
    const connect = (ownerId: string | null): Promise<Socket> => connectP6(srvB.sUrl, ownerId);
    try {
  // B) Spectating-tab guard: a same-owner rejoin never kicks the live driver;
  //    a spectator rejoin keeps the channel.
  {
    const OWNER = 'p6b-shared';
    const driver = await connect(OWNER);
    let driverDropped = false;
    driver.on('disconnect', () => { driverDropped = true; });
    driver.emit('create-room', { name: 'P6Drive', levels: [2, 2, 2, 2], laps: 2 });
    const dc = await once(driver, 'room-created') as { code: string } | null;
    const dsP = once(driver, 'race-start', 6000);
    driver.emit('add-bots', 4);
    driver.emit('start-race');
    const ds = await dsP as { mySlot: number; myCarId: string } | null;
    check('p6 B: driver racing in slot 0', ds?.mySlot === 0 && !!ds?.myCarId, JSON.stringify(ds));
    // Same-owner second tab rejoin WITHOUT spectator must NOT live-take-over.
    const tab2 = await connect(OWNER);
    tab2.emit('rejoin-room', { code: dc!.code });
    await wait(700);
    check('p6 B: same-owner non-spectator rejoin never kicks the live driving tab',
      !driverDropped && driver.connected, JSON.stringify({ driverDropped, connected: driver.connected }));
    tab2.disconnect();
    // Spectating rejoin (spectator:true) keeps the channel, driver untouched.
    const spec = await connect(OWNER);
    const specRejP = once(spec, 'room-rejoined', 5000);
    let specSnaps = 0;
    spec.on('snapshot', () => { specSnaps++; });
    spec.emit('rejoin-room', { code: dc!.code, spectator: true });
    const specRej = await specRejP as { spectating: boolean; mySlot: number } | null;
    await wait(600);
    check('p6 B: spectator rejoin spectates + keeps the channel, driver untouched',
      specRej?.spectating === true && specRej?.mySlot === -1 && specSnaps > 0 && !driverDropped && driver.connected,
      JSON.stringify({ specRej, specSnaps, driverDropped }));
    driver.disconnect(); spec.disconnect();
    await wait(200);
  }

  // C) Multi-seat discriminator: with both owned seats disconnected, the
  //    intended slot/carId resumes the RIGHT car (not the first); an
  //    unmatched discriminator is rejected visibly.
  {
    const OWNER = 'p6c-multiseat';
    const s0 = await connect(OWNER);
    s0.emit('create-room', { name: 'P6Multi', levels: [2, 2, 2, 2], laps: 2 });
    const mc = await once(s0, 'room-created') as { code: string } | null;
    const s1 = await connect(OWNER);
    const s1jP = once(s1, 'room-joined', 4000);
    s1.emit('join-room', { code: mc!.code, name: 'P6Second', levels: [2, 2, 2, 2] });
    await s1jP;
    const msP = once(s0, 'race-start', 6000);
    s0.emit('start-race');
    const ms = await msP as { carIds: string[] } | null;
    const car0 = ms?.carIds[0], car1 = ms?.carIds[1];
    check('p6 C: multi-seat owner has two distinct cars', !!car0 && !!car1 && car0 !== car1, JSON.stringify(ms?.carIds));
    s0.disconnect(); s1.disconnect(); // BOTH seats become resumable
    await wait(500);
    const back = await connect(OWNER);
    const backRejP = once(back, 'room-rejoined', 5000);
    back.emit('rejoin-room', { code: mc!.code, slot: 1, carId: car1 });
    const backRej = await backRejP as { mySlot: number; myCarId: string } | null;
    check('p6 C: discriminator resumes the INTENDED seat (slot 1 / car1), not the first',
      backRej?.mySlot === 1 && backRej?.myCarId === car1, JSON.stringify(backRej));
    const wrong = await connect(OWNER);
    const wrongErrP = once(wrong, 'error-msg', 3000);
    const wrongRejP = once(wrong, 'room-rejoined', 1200);
    wrong.emit('rejoin-room', { code: mc!.code, slot: 0, carId: car1 }); // slot 0 owns car0, not car1
    const [wErr, wRej] = await Promise.all([wrongErrP, wrongRejP]);
    check('p6 C: unmatched discriminator rejected visibly (no binding/ack)',
      typeof wErr === 'string' && /not yours to resume/.test(wErr) && wRej === null, JSON.stringify([wErr, wRej]));
    back.disconnect(); wrong.disconnect();
    await wait(200);
  }

  // D) Post-rematch new-race revival: a client on results that reconnects after
  //    a rematch already started gets race-start with roomState 'racing' and
  //    fresh carIds (the revival signal), not a stale finished-room replay.
  {
    const H = await connect('p6d-host');
    const G = await connect('p6d-guest');
    H.emit('create-room', { name: 'P6Fin', levels: [2, 2, 2, 2], laps: 1 });
    const fc = await once(H, 'room-created') as { code: string } | null;
    G.emit('join-room', { code: fc!.code, name: 'P6Guest', levels: [2, 2, 2, 2] });
    await once(G, 'room-joined');
    const fStartP = once(H, 'race-start', 6000);
    H.emit('start-race');
    const fStart = await fStartP as { carIds: string[] } | null;
    const oldCarIds = fStart!.carIds;
    console.log('  (p6 D: waiting ~35s for idle DNF finish…)');
    const fin = await once(H, 'race-finished', 90_000);
    check('p6 D: race finished', !!fin);
    // A late spectator to the FINISHED room gets roomState 'finished' (no revival).
    const LS = await connect('p6d-late');
    const lsStartP = once(LS, 'race-start', 4000);
    LS.emit('join-room', { code: fc!.code, name: 'Late', levels: [0, 0, 0, 0] });
    const lsStart = await lsStartP as { roomState?: string } | null;
    check('p6 D: finished-room replay carries roomState finished (not a revival)', lsStart?.roomState === 'finished', JSON.stringify(lsStart?.roomState));
    LS.disconnect();
    // G sits on results, then drops; host rematches and STARTS a new race.
    G.disconnect();
    await wait(400);
    const rAck = await new Promise<{ ok: boolean } | null>((res) => H.emit('rematch', res));
    check('p6 D: host rematch ok', rAck?.ok === true, JSON.stringify(rAck));
    const newStartP = once(H, 'race-start', 6000);
    H.emit('start-race');
    const newStart = await newStartP as { carIds: string[] } | null;
    const newCarIds = newStart!.carIds;
    check('p6 D: rematch started a NEW race (fresh carIds)',
      Array.isArray(newCarIds) && newCarIds.length === oldCarIds.length && newCarIds.every((id) => !oldCarIds.includes(id)),
      JSON.stringify({ oldCarIds, newCarIds }));
    // G reconnects as the fixed client (on results → slot-only rejoin).
    const G2 = await connect('p6d-guest');
    const gRejP = once(G2, 'room-rejoined', 5000);
    const gStartP = once(G2, 'race-start', 5000);
    let gSnaps = 0;
    G2.on('snapshot', () => { gSnaps++; });
    G2.emit('rejoin-room', { code: fc!.code, slot: 1 });
    const [gRej, gStart] = await Promise.all([gRejP, gStartP]) as [{ mySlot: number; spectating: boolean } | null, { roomState?: string; carIds?: string[] } | null];
    await wait(600);
    check('p6 D: post-rematch rejoin lands in the NEW race (room-rejoined + race-start racing + fresh carIds + snapshots)',
      gRej?.mySlot === 1 && gRej?.spectating === false && gStart?.roomState === 'racing'
      && Array.isArray(gStart?.carIds) && gStart!.carIds!.every((id) => !oldCarIds.includes(id)) && gSnaps > 0,
      JSON.stringify({ gRej, roomState: gStart?.roomState, gSnaps }));
    H.disconnect(); G2.disconnect();
    await wait(200);
  }

  // E) Gameplay needs no adminToken: an ownerId-only socket races fine and is
  //    not admin (the credential belongs to TrackHub/Editor sockets only).
  {
    const s = await connect('p6e-gamer'); // connect() sends ownerId only, no adminToken
    s.emit('create-room', { name: 'P6E', levels: [0, 0, 0, 0] });
    const c = await once(s, 'room-created') as { code: string } | null;
    check('p6 E: gameplay works with ownerId only (no adminToken needed)', !!c?.code);
    const modP = once(s, 'moderate-result', 3000);
    s.emit('moderate-track', { id: 'whatever', action: 'approve' });
    const mod = await modP as { ok: boolean } | null;
    check('p6 E: gameplay ownerId-only socket is not admin', mod?.ok === false, JSON.stringify(mod));
    s.disconnect();
  }
    } finally {
      await killP6(srvB.child);
      rmSync(srvB.dir, { recursive: true, force: true });
    }
  }
}

// ── Phase 7: data-dir lock concurrency & ops caveats ──
// A) concurrent-boot race on a stale lock → exactly one writer (flock primary
//    + hardened link fallback); B) SIGKILL auto-release takeover (no pid guess).
// C) .bak boot trust window: a self-write while boot validation is pending
//    must never rotate .bak from unvalidated geometry.
// D) redeploy-kill: deploy.sh stops the REAL server (identity-verified pid,
//    orphan sweep) and never kills an unrelated reused pid.
{
  const rootP7 = join(dirname(fileURLToPath(import.meta.url)), '..');
  const baseP7 = structuredClone(officialTracks()[0]);
  const stampP7 = Date.now().toString(36);
  const spawnP7 = (dir: string, extra: Record<string, string> = {}, quiet = false) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootP7, 'node_modules', '.bin', 'tsx'), [join(rootP7, 'server', 'server.ts')],
      { cwd: rootP7, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir, ADMIN_TOKEN: 'p7-admin-token', ...extra },
        stdio: quiet ? 'ignore' : ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
    return { dir, sUrl, child, getOut: () => out };
  };
  type P7Srv = ReturnType<typeof spawnP7>;
  const healthP7 = async (sUrl: string, ms = 12000): Promise<Record<string, unknown> | null> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { const r = await fetch(new URL('/health', sUrl)); if (r.ok) return await r.json() as Record<string, unknown>; } catch { /* not up yet */ }
      await wait(150);
    }
    return null;
  };
  const killP7 = async (s: P7Srv) => {
    try { s.child.kill('SIGTERM'); } catch { /* gone */ }
    await wait(800);
    try { if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGKILL'); } catch { /* gone */ }
  };
  const connectP7 = (sUrl: string, ownerId: string): Promise<Socket> => new Promise((resolve, reject) => {
    const sock = io(sUrl, { transports: ['websocket'], timeout: 6000, auth: { ownerId } });
    sock.on('connect', () => resolve(sock));
    sock.on('connect_error', reject);
    setTimeout(() => reject(new Error('p7 connect timeout')), 8000);
  });
  const publishP7 = async (sUrl: string, ownerId: string, id: string): Promise<boolean> => {
    const sock = await connectP7(sUrl, ownerId);
    const p = once(sock, 'publish-result', 4000) as Promise<{ ok: boolean } | null>;
    sock.emit('publish-track', { track: { ...baseP7, id, name: `P7 ${id}` } });
    const r = await p;
    sock.disconnect();
    return r?.ok === true;
  };
  const pidAliveP7 = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

  // A) Two servers race a STALE lock (dead pid content, no live holder) →
  //    exactly one writer; the other refuses (or is displaced at its save).
  for (const mode of ['flock', 'link'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-p7-race-'));
    const dead = spawnSync(process.execPath, ['-e', '']); // exits immediately; pid cannot be reused this fast
    writeFileSync(join(dir, 'server.lock'), `${dead.pid}\n`);
    const extra: Record<string, string> = mode === 'link' ? { APEX_LOCK_FLOCK: '0' } : {};
    const s1 = spawnP7(dir, extra), s2 = spawnP7(dir, extra);
    try {
      const [h1, h2] = await Promise.all([healthP7(s1.sUrl, 15000), healthP7(s2.sUrl, 15000)]);
      let survivors: P7Srv[] = [];
      if (h1) survivors.push(s1);
      if (h2) survivors.push(s2);
      if (survivors.length === 2) {
        // Rare link-mode interleaving: both passed boot. Force a save from
        // each — per-save ownership re-verification must displace exactly one.
        await publishP7(s1.sUrl, `p7a-force1-${stampP7}`, `p7a-force1-${stampP7}`);
        await publishP7(s2.sUrl, `p7a-force2-${stampP7}`, `p7a-force2-${stampP7}`);
        await wait(1200);
        survivors = [];
        if (await healthP7(s1.sUrl, 2000)) survivors.push(s1);
        if (await healthP7(s2.sUrl, 2000)) survivors.push(s2);
      }
      check(`p7 A (${mode}): concurrent stale-lock boot yields exactly one writer`, survivors.length === 1, `h1=${!!h1} h2=${!!h2}`);
      if (survivors.length === 1) {
        const winner = survivors[0];
        const loser = winner === s1 ? s2 : s1;
        const wh = await healthP7(winner.sUrl, 2000);
        check(`p7 A (${mode}): winner reports lock=${mode}`, wh?.lock === mode, JSON.stringify(wh?.lock));
        const loserOk = await healthP7(loser.sUrl, 1000);
        check(`p7 A (${mode}): the other server refused at boot or was displaced (never a second writer)`,
          loserOk === null && (/REFUSING TO START/.test(loser.getOut()) || /DATA-DIR LOCK LOST/.test(loser.getOut()) || loser.child.exitCode !== null),
          `code=${loser.child.exitCode} out=${loser.getOut().slice(-160)}`);
        const id = `p7a-win-${mode}-${stampP7}`;
        const ok = await publishP7(winner.sUrl, `p7a-${mode}`, id);
        await wait(600);
        const main = JSON.parse(readFileSync(join(dir, 'published-tracks.json'), 'utf8')) as Array<{ def: { id: string } }>;
        check(`p7 A (${mode}): the sole writer's publish persists`, ok && main.some((e) => e.def.id === id));
      }
    } finally {
      await killP7(s1); await killP7(s2);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // B) SIGKILL of the REAL server: the kernel releases the flock (watchdog
  //    pipe EOF), so the next boot takes over with no stale-pid logic — a
  //    reused pid in the leftover lock content can never cause a refusal.
  {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-p7-kill-'));
    const a = spawnP7(dir);
    let b: P7Srv | null = null;
    try {
      const h = await healthP7(a.sUrl);
      check('p7 B: server starts in flock mode', h?.lock === 'flock', JSON.stringify(h?.lock));
      const realPid = Number.parseInt(readFileSync(join(dir, 'server.pid'), 'utf8').trim(), 10);
      process.kill(realPid, 'SIGKILL'); // crash: no flush, no release handler
      await wait(700);
      check('p7 B: SIGKILL leaves the lock file behind (stale-looking)', existsSync(join(dir, 'server.lock')));
      b = spawnP7(dir);
      const hb = await healthP7(b.sUrl);
      check('p7 B: next boot takes over automatically (kernel auto-release, no pid-liveness guess)', !!hb);
      if (hb) {
        const newPid = Number.parseInt(readFileSync(join(dir, 'server.pid'), 'utf8').trim(), 10);
        check('p7 B: pidfile now carries the new real server pid', newPid !== realPid && pidAliveP7(newPid));
      }
    } finally {
      await killP7(a);
      if (b) await killP7(b);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // C) .bak boot trust window: seed enough valid tracks that boot validation
  //    runs for seconds; TWO runtime publishes + their debounced saves land
  //    INSIDE that window and must never rotate .bak from the unvalidated
  //    main. After the pass completes, trust establishes and .bak rotates.
  {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-p7-bak-'));
    const officials = officialTracks();
    // 700 valid tracks: boot validation runs ~5 s, so TWO runtime publishes +
    // their debounced saves land inside the pending window. The second save
    // is the dangerous one: if the first self-write wrongly established trust,
    // the second rotates .bak from a main that still holds unchecked geometry.
    const seed = Array.from({ length: 700 }, (_, i) => ({
      def: { ...structuredClone(officials[i % officials.length]), id: `p7c-seed-${i}-${stampP7}`, name: `Seed ${i}` },
      ownerHash: null, plays: 0, publishedAt: 1700000000000, status: 'approved',
    }));
    writeFileSync(join(dir, 'published-tracks.json'), JSON.stringify(seed));
    const s = spawnP7(dir);
    const socks: Socket[] = [];
    try {
      const h = await healthP7(s.sUrl);
      check('p7 C: seeded server starts with boot validation pending', !!h && (h.pendingValidation as number) > 0, `pending=${h?.pendingValidation}`);
      const sock = await connectP7(s.sUrl, 'p7c-owner');
      socks.push(sock);
      const mainPath = join(dir, 'published-tracks.json');
      const bakPath = join(dir, 'published-tracks.json.bak');
      // Publish + poll for the debounced save to LAND (a fixed wait can race
      // the in-flight temp+rename under load); record the window at landing.
      const pubAndLand = async (id: string): Promise<{ ok: boolean; landed: boolean; pending: number; bak: boolean }> => {
        const p = once(sock, 'publish-result', 4000) as Promise<{ ok: boolean } | null>;
        sock.emit('publish-track', { track: { ...baseP7, id, name: `P7 ${id}` } });
        const r = await p;
        let landed = false; let pending = -1; let bak = true;
        for (let i = 0; i < 50 && !landed; i++) {
          await wait(100);
          const hh = await healthP7(s.sUrl, 1000);
          const mm = JSON.parse(readFileSync(mainPath, 'utf8')) as Array<{ def: { id: string } }>;
          if (mm.some((e) => e.def.id === id)) { landed = true; pending = hh?.pendingValidation as number; bak = existsSync(bakPath); }
        }
        return { ok: r?.ok === true, landed, pending, bak };
      };
      const id1 = `p7c-pub1-${stampP7}`, id2 = `p7c-pub2-${stampP7}`;
      const w1 = await pubAndLand(id1);
      const w2 = await pubAndLand(id2);
      check('p7 C: self-writes during pending validation persist to main', w1.ok && w1.landed && w2.ok && w2.landed);
      check('p7 C: both saves landed while validation was still pending', w1.pending > 0 && w2.pending > 0, `pending=${w1.pending},${w2.pending}`);
      check('p7 C: .bak NEVER rotated from unvalidated main (trust window closed)', !w1.bak && !w2.bak, `bak=${w1.bak},${w2.bak}`);
      let done = false;
      for (let i = 0; i < 100 && !done; i++) { done = (await healthP7(s.sUrl, 1000))?.pendingValidation === 0; if (!done) await wait(250); }
      check('p7 C: boot validation completes', done);
      // Trust establishes on the first post-validation save; .bak rotates on
      // the next (rotation always copies the PREVIOUS known-good generation).
      const id3 = `p7c-pub3-${stampP7}`, id4 = `p7c-pub4-${stampP7}`;
      const w3 = await pubAndLand(id3);
      const w4 = await pubAndLand(id4);
      const bak = existsSync(bakPath) ? JSON.parse(readFileSync(bakPath, 'utf8')) as Array<{ def: { id: string } }> : [];
      check('p7 C: after validation completes, .bak rotates from validated state',
        w3.ok && w4.ok && existsSync(bakPath) && bak.some((e) => e.def.id === id1) && bak.some((e) => e.def.id === id2) && bak.some((e) => e.def.id === id3), `bak=${bak.length}`);
    } finally {
      for (const sock of socks) { try { sock.disconnect(); } catch { /* gone */ } }
      await killP7(s);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // D) Redeploy-kill (deploy.sh nohup stop): identity-verified kill of the
  //    REAL server, orphan sweep for the pre-Phase-4 migration, and never a
  //    reused unrelated pid. Exercises stop_nohup_predecessor by sourcing
  //    deploy.sh (main() does not run when sourced).
  {
    const bashStop = (pidfile: string, dataDir: string): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
      // Clear positional args before sourcing: deploy.sh's top-level flag
      // parser would otherwise consume the caller's "$1"/"$2" and die.
      const b = spawn('bash', ['-c', 'pf="$1"; dd="$2"; set --; source scripts/deploy.sh; stop_nohup_predecessor "$pf" "$dd"', 'bash', pidfile, dataDir],
        { cwd: rootP7, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      b.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
      b.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
      const t = setTimeout(() => { try { b.kill('SIGKILL'); } catch { /* gone */ } resolve({ code: null, out }); }, 30000);
      b.once('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
    });

    // D1: server.pid preferred; a legacy pidfile pointing at an UNRELATED
    //     live process must not be killed (identity verification).
    {
      const dir = mkdtempSync(join(tmpdir(), 'apexslots-p7-deploy-'));
      const legacyDir = mkdtempSync(join(tmpdir(), 'apexslots-p7-legacy-'));
      const legacyPidfile = join(legacyDir, 'apexslots.pid');
      const sleep = spawn('sleep', ['60'], { stdio: 'ignore' });
      writeFileSync(legacyPidfile, `${sleep.pid}\n`);
      const s = spawnP7(dir);
      try {
        const h = await healthP7(s.sUrl);
        check('p7 D1: server up for redeploy test', !!h);
        const realPid = Number.parseInt(readFileSync(join(dir, 'server.pid'), 'utf8').trim(), 10);
        const res = await bashStop(legacyPidfile, dir);
        await wait(400);
        check('p7 D1: redeploy stops the REAL server via server.pid', !pidAliveP7(realPid), `code=${res.code} out=${res.out.slice(-200)}`);
        check('p7 D1: unrelated live pid in the legacy pidfile is NOT killed (identity check)', pidAliveP7(sleep.pid!));
      } finally {
        try { sleep.kill('SIGKILL'); } catch { /* gone */ }
        await killP7(s);
        rmSync(dir, { recursive: true, force: true });
        rmSync(legacyDir, { recursive: true, force: true });
      }
    }

    // D2: migration orphan — no server.pid (pre-Phase-4), the legacy pidfile
    //     records a WRAPPER whose SIGKILL orphaned the real server child.
    //     The data-dir-scoped sweep must find and stop the orphan.
    {
      const dir = mkdtempSync(join(tmpdir(), 'apexslots-p7-orphan-'));
      const legacyDir = mkdtempSync(join(tmpdir(), 'apexslots-p7-legacy-'));
      const legacyPidfile = join(legacyDir, 'apexslots.pid');
      const s = spawnP7(dir, {}, true); // stdio ignore: the orphan must not die via EPIPE
      try {
        const h = await healthP7(s.sUrl);
        check('p7 D2: server up for orphan test', !!h);
        const realPid = Number.parseInt(readFileSync(join(dir, 'server.pid'), 'utf8').trim(), 10);
        s.child.kill('SIGKILL'); // kill the WRAPPER only — the server child survives
        await wait(500);
        check('p7 D2: wrapper SIGKILL orphans the real server (still alive)', pidAliveP7(realPid));
        rmSync(join(dir, 'server.pid')); // pre-Phase-4: the server never wrote one
        writeFileSync(legacyPidfile, `${s.child.pid}\n`); // legacy records the (dead) wrapper
        const res = await bashStop(legacyPidfile, dir);
        await wait(400);
        check('p7 D2: orphan sweep stops the real server (no leftover writer)', !pidAliveP7(realPid), `code=${res.code} out=${res.out.slice(-200)}`);
        check('p7 D2: orphan shut down cleanly (lock released)', !existsSync(join(dir, 'server.lock')), readdirSync(dir).join(','));
      } finally {
        await killP7(s);
        rmSync(dir, { recursive: true, force: true });
        rmSync(legacyDir, { recursive: true, force: true });
      }
    }

    // D3: pid-reuse guard on the legacy fallback — no server.pid, the legacy
    //     pidfile's pid is alive but is NOT a server → warn, never kill.
    {
      const dir = mkdtempSync(join(tmpdir(), 'apexslots-p7-reuse-'));
      const legacyDir = mkdtempSync(join(tmpdir(), 'apexslots-p7-legacy-'));
      const legacyPidfile = join(legacyDir, 'apexslots.pid');
      const sleep = spawn('sleep', ['60'], { stdio: 'ignore' });
      writeFileSync(legacyPidfile, `${sleep.pid}\n`);
      try {
        const res = await bashStop(legacyPidfile, dir);
        check('p7 D3: reused unrelated pid is left alone with a warning', pidAliveP7(sleep.pid!) && /pid reuse/.test(res.out), `code=${res.code} out=${res.out.slice(-200)}`);
      } finally {
        try { sleep.kill('SIGKILL'); } catch { /* gone */ }
        rmSync(dir, { recursive: true, force: true });
        rmSync(legacyDir, { recursive: true, force: true });
      }
    }
  }
}

// ── Phase 8: reconnect robustness — revival completeness, discriminator
// completeness, half-open wording, deploy pid identity ──
// Dense reconnect sections run on ISOLATED throwaway servers with raised
// rejoin/join budgets (Phase 8E): the main test server's shared 30/min per-IP
// rejoin bucket made these timing-sensitive under load.
{
  const rootP8 = join(dirname(fileURLToPath(import.meta.url)), '..');
  const spawnP8 = async (extra: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'apexslots-p8-'));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const sUrl = `http://127.0.0.1:${port}`;
    const child = spawn(join(rootP8, 'node_modules', '.bin', 'tsx'), [join(rootP8, 'server', 'server.ts')],
      { cwd: rootP8, env: { ...process.env, PORT: String(port), APEX_DATA_DIR: dir, ADMIN_TOKEN: 'p8-admin-token',
        APEX_IP_REJOIN_PER_MIN: '1000', APEX_IP_JOIN_PER_MIN: '1000', ...extra }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(new URL('/health', sUrl))).ok; } catch { /* not up yet */ }
      if (!up) await wait(200);
    }
    return { dir, sUrl, child, up };
  };
  const connectP8 = (sUrl: string, ownerId: string | null): Promise<Socket> => new Promise((resolve, reject) => {
    const s = io(sUrl, { transports: ['websocket'], timeout: 6000, auth: ownerId ? { ownerId } : undefined });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
    setTimeout(() => reject(new Error('p8 connect timeout')), 8000);
  });
  const killP8 = async (child: ReturnType<typeof spawn>) => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await wait(700);
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
  };

  // A) Reconnect revival completeness: spectator rejoin into a RACING room
  //    emits race-start (the revival signal); a mid-race drop spanning
  //    rematch+start rejects the stale carId but a slot-only retry lands in
  //    the new race; room-rejoined/replays carry the CURRENT hostId and a
  //    newer finished generation is replayed in full.
  {
    const srv = await spawnP8();
    check('p8 server A (reconnect revival) starts', srv.up);
    const socks: Socket[] = [];
    try {
      if (srv.up) {
        const H = await connectP8(srv.sUrl, 'p8-host');
        const G = await connectP8(srv.sUrl, 'p8-guest');
        socks.push(H, G);
        H.emit('create-room', { name: 'P8Life', levels: [2, 2, 2, 2], laps: 1 });
        const fc = await once(H, 'room-created') as { code: string } | null;
        check('p8 A: lifecycle room created', !!fc?.code);
        const code = fc!.code;
        G.emit('join-room', { code, name: 'P8Guest', levels: [2, 2, 2, 2] });
        await once(G, 'room-joined');
        const aStartP = once(H, 'race-start', 6000);
        H.emit('start-race');
        const aStart = await aStartP as { carIds: string[] } | null;
        const carIdsA = aStart!.carIds;
        const gCarA = carIdsA[1];
        check('p8 A: race A started with two cars', carIdsA.length === 2 && !!gCarA, JSON.stringify(carIdsA));

        // A1: a spectator drops mid-race and rejoins the RACING room — it must
        // get race-start (mySlot -1, roomState 'racing') like the join path,
        // not just a snapshot stream a results-screen client cannot use.
        const S = await connectP8(srv.sUrl, 'p8-spec');
        socks.push(S);
        const sJoinP = once(S, 'race-start', 5000);
        S.emit('join-room', { code, name: 'P8Spec', levels: [0, 0, 0, 0] });
        const sJoin = await sJoinP as { mySlot: number } | null;
        check('p8 A1: spectator joined mid-race', sJoin?.mySlot === -1, JSON.stringify(sJoin));
        S.disconnect();
        await wait(400);
        const S2 = await connectP8(srv.sUrl, 'p8-spec');
        socks.push(S2);
        const sRejP = once(S2, 'room-rejoined', 5000);
        const sStartP = once(S2, 'race-start', 5000);
        let sSnaps = 0;
        S2.on('snapshot', () => { sSnaps++; });
        S2.emit('rejoin-room', { code, spectator: true });
        const [sRej, sStart] = await Promise.all([sRejP, sStartP]) as [{ spectating: boolean; mySlot: number } | null, { mySlot: number; roomState?: string } | null];
        await wait(500);
        check('p8 A1: spectator rejoin into RACING room emits race-start (mySlot -1, roomState racing) + snapshots',
          sRej?.spectating === true && sRej?.mySlot === -1 && sStart?.mySlot === -1 && sStart?.roomState === 'racing' && sSnaps > 0,
          JSON.stringify({ sRej, sStart, sSnaps }));
        check('p8 A1: spectator rejoin never kicks the driver', H.connected && G.connected);
        S2.disconnect();

        // A2 setup: the guest drops MID-RACE (its client never sees the finish).
        G.disconnect();
        await wait(400);
        console.log('  (p8 A: waiting ~35s for idle DNF finish of race A…)');
        const finA = await once(H, 'race-finished', 90_000);
        check('p8 A: race A finished while the guest was dropped', !!finA);

        // A1: spectator rejoin into a FINISHED room mirrors the join path
        // (race-start roomState 'finished' + the retained results replay).
        const S3 = await connectP8(srv.sUrl, 'p8-spec');
        socks.push(S3);
        const s3StartP = once(S3, 'race-start', 5000);
        const s3FinP = once(S3, 'race-finished', 5000);
        S3.emit('rejoin-room', { code, spectator: true });
        const [s3Start, s3Fin] = await Promise.all([s3StartP, s3FinP]) as [{ mySlot: number; roomState?: string } | null, { cars?: unknown[] } | null];
        check('p8 A1: spectator rejoin into FINISHED room mirrors join path (race-start finished + replay)',
          s3Start?.mySlot === -1 && s3Start?.roomState === 'finished' && Array.isArray(s3Fin?.cars) && s3Fin!.cars!.length === 2,
          JSON.stringify({ s3Start, cars: s3Fin?.cars?.length }));
        S3.disconnect();

        // Rematch + start race B while the guest is still away.
        const rAck = await new Promise<{ ok: boolean } | null>((res) => H.emit('rematch', res));
        check('p8 A: host rematch ok', rAck?.ok === true, JSON.stringify(rAck));
        const bStartP = once(H, 'race-start', 6000);
        H.emit('start-race');
        const bStart = await bStartP as { carIds: string[] } | null;
        const carIdsB = bStart!.carIds;
        check('p8 A: race B started with fresh carIds', carIdsB.length === 2 && carIdsB.every((id) => !carIdsA.includes(id)), JSON.stringify({ carIdsA, carIdsB }));

        // A1: a results-screen spectator (dropped before the rematch) revives —
        // its rejoin now carries the racing revival signal.
        const S4 = await connectP8(srv.sUrl, 'p8-spec');
        socks.push(S4);
        const s4StartP = once(S4, 'race-start', 5000);
        S4.emit('rejoin-room', { code, spectator: true });
        const s4Start = await s4StartP as { mySlot: number; roomState?: string } | null;
        check('p8 A1: post-rematch spectator rejoin gets the racing revival signal',
          s4Start?.mySlot === -1 && s4Start?.roomState === 'racing', JSON.stringify(s4Start));
        S4.disconnect();

        // A2: the guest reconnects sending its OLD carId (exactly what the
        // unfixed client does after a mid-race drop spanning rematch+start).
        // The server stays strict (multi-seat disambiguation intact)…
        const G2 = await connectP8(srv.sUrl, 'p8-guest');
        socks.push(G2);
        const staleErrP = once(G2, 'error-msg', 4000);
        const staleRejP = once(G2, 'room-rejoined', 1500);
        G2.emit('rejoin-room', { code, slot: 1, carId: gCarA });
        const [staleErr, staleRej] = await Promise.all([staleErrP, staleRejP]);
        check('p8 A2: stale-carId rejoin (prior race generation) rejected, no binding/ack',
          typeof staleErr === 'string' && /not yours to resume/.test(staleErr) && staleRej === null, JSON.stringify([staleErr, staleRej]));
        // …and the client's documented recovery — retry by slot (stable across
        // rematches) — lands in the NEW race with a fresh generation.
        const gRejP = once(G2, 'room-rejoined', 5000);
        const gStartP = once(G2, 'race-start', 5000);
        let gSnaps = 0;
        G2.on('snapshot', () => { gSnaps++; });
        G2.emit('rejoin-room', { code, slot: 1 });
        const [gRej, gStart] = await Promise.all([gRejP, gStartP]) as [{ mySlot: number; myCarId: string; spectating: boolean; hostId?: string } | null, { roomState?: string; carIds?: string[] } | null];
        await wait(500);
        check('p8 A2: slot-only retry lands in the NEW race (ack + race-start racing + fresh carIds + snapshots)',
          gRej?.mySlot === 1 && gRej?.spectating === false && gRej?.myCarId === carIdsB[1]
          && gStart?.roomState === 'racing' && Array.isArray(gStart?.carIds) && gStart!.carIds!.every((id) => !carIdsA.includes(id)) && gSnaps > 0,
          JSON.stringify({ gRej, roomState: gStart?.roomState, gSnaps }));
        check('p8 A3: room-rejoined carries the current hostId', gRej?.hostId === H.id, JSON.stringify({ hostId: gRej?.hostId, host: H.id }));
        G2.disconnect();
        await wait(300);

        // A3: let race B finish too; the guest (whose last known generation is
        // A) rejoins into a FINISHED room of a NEWER generation — it must get
        // race-start(finished) + the new authoritative replay, the signal the
        // client uses to refresh stale results.
        console.log('  (p8 A: waiting ~35s for idle DNF finish of race B…)');
        const finB = await once(H, 'race-finished', 90_000);
        check('p8 A: race B finished', !!finB);
        const G3 = await connectP8(srv.sUrl, 'p8-guest');
        socks.push(G3);
        const g3StartP = once(G3, 'race-start', 5000);
        const g3FinP = once(G3, 'race-finished', 5000);
        G3.emit('rejoin-room', { code, slot: 1 });
        const [g3Start, g3Fin] = await Promise.all([g3StartP, g3FinP]) as [{ roomState?: string; carIds?: string[] } | null, { cars?: Array<{ id: string }>; hostId?: string } | null];
        check('p8 A3: rejoin into a newer FINISHED race replays race-start(finished) + results of the new generation',
          g3Start?.roomState === 'finished' && Array.isArray(g3Start?.carIds) && g3Start!.carIds!.every((id) => !carIdsA.includes(id))
          && Array.isArray(g3Fin?.cars) && g3Fin!.cars!.length === 2 && g3Fin!.cars!.every((c) => carIdsB.includes(c.id)),
          JSON.stringify({ roomState: g3Start?.roomState, cars: g3Fin?.cars?.map((c) => c.id) }));

        // A3: host migration during a drop — the host leaves the finished room
        // (host-change to the seated guest), then the guest drops and rejoins:
        // room-rejoined must carry the CURRENT host, not the stale one.
        const hcP = once(G3, 'host-change', 4000);
        H.disconnect();
        const hc = await hcP as { hostId: string } | null;
        check('p8 A3: host migration in finished state broadcasts the new host', hc?.hostId === G3.id, JSON.stringify(hc));
        G3.disconnect();
        await wait(400);
        const G4 = await connectP8(srv.sUrl, 'p8-guest');
        socks.push(G4);
        const g4RejP = once(G4, 'room-rejoined', 5000);
        const g4FinP = once(G4, 'race-finished', 5000);
        G4.emit('rejoin-room', { code, slot: 1 });
        const [g4Rej, g4Fin] = await Promise.all([g4RejP, g4FinP]) as [{ hostId?: string } | null, { hostId?: string } | null];
        check('p8 A3: room-rejoined + replay reconcile hostId after a migration during the drop',
          g4Rej?.hostId === G4.id && g4Fin?.hostId === G4.id, JSON.stringify({ rej: g4Rej?.hostId, fin: g4Fin?.hostId, self: G4.id }));
      }
    } finally {
      for (const s of socks) { try { s.disconnect(); } catch { /* gone */ } }
      await killP8(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // B) Half-open-window wording: a rejoin whose targeted owned seat is still
  //    LIVE server-side (old socket not yet reaped, or another tab driving)
  //    reads "still connected elsewhere" (retryable), distinct from "not yours
  //    to resume" (no owned seat matches). The live seat is never kicked.
  {
    const srv = await spawnP8();
    check('p8 server B (half-open wording) starts', srv.up);
    const socks: Socket[] = [];
    try {
      if (srv.up) {
        const OWNER = 'p8b-shared';
        const driver = await connectP8(srv.sUrl, OWNER);
        socks.push(driver);
        let driverDropped = false;
        driver.on('disconnect', () => { driverDropped = true; });
        driver.emit('create-room', { name: 'P8B', levels: [2, 2, 2, 2], laps: 2 });
        const dc = await once(driver, 'room-created') as { code: string } | null;
        driver.emit('add-bots', 4);
        const dsP = once(driver, 'race-start', 6000);
        driver.emit('start-race');
        const ds = await dsP as { mySlot: number; myCarId: string } | null;
        check('p8 B: driver racing in slot 0', ds?.mySlot === 0 && !!ds?.myCarId, JSON.stringify(ds));
        const code = dc!.code;

        // Same owner, correct discriminator, but the seat is still LIVE:
        // "still connected elsewhere", no kick, no ack.
        const tab2 = await connectP8(srv.sUrl, OWNER);
        socks.push(tab2);
        const liveErrP = once(tab2, 'error-msg', 4000);
        const liveRejP = once(tab2, 'room-rejoined', 1200);
        tab2.emit('rejoin-room', { code, slot: 0, carId: ds!.myCarId });
        const [liveErr, liveRej] = await Promise.all([liveErrP, liveRejP]);
        check('p8 B: live-owned seat rejoin reads "still connected elsewhere" (not "not yours"), no kick/ack',
          typeof liveErr === 'string' && /still connected elsewhere/.test(liveErr) && !/not yours to resume/.test(liveErr)
          && liveRej === null && !driverDropped && driver.connected, JSON.stringify([liveErr, liveRej]));
        // No discriminator, same live seat: same retryable wording.
        const liveErr2P = once(tab2, 'error-msg', 4000);
        tab2.emit('rejoin-room', { code });
        const liveErr2 = await liveErr2P;
        check('p8 B: live-owned seat rejoin without discriminator also reads "still connected elsewhere"',
          typeof liveErr2 === 'string' && /still connected elsewhere/.test(liveErr2), String(liveErr2));
        tab2.disconnect();

        // Wrong owner (no owned seat at all): still "not yours"/"no disconnected
        // seat", NOT the live-elsewhere wording.
        const intruder = await connectP8(srv.sUrl, 'p8b-intruder');
        socks.push(intruder);
        const intErrP = once(intruder, 'error-msg', 4000);
        intruder.emit('rejoin-room', { code, slot: 0, carId: ds!.myCarId });
        const intErr = await intErrP;
        check('p8 B: wrong-owner rejoin is "not yours to resume", not the live-elsewhere wording',
          typeof intErr === 'string' && /not yours to resume/.test(intErr) && !/still connected elsewhere/.test(intErr), String(intErr));
        intruder.disconnect();

        // Once the driver drops, the seat is resumable and the retry succeeds.
        driver.disconnect();
        await wait(500);
        const back = await connectP8(srv.sUrl, OWNER);
        socks.push(back);
        const backRejP = once(back, 'room-rejoined', 5000);
        back.emit('rejoin-room', { code, slot: 0, carId: ds!.myCarId });
        const backRej = await backRejP as { mySlot: number; spectating: boolean } | null;
        check('p8 B: after the live socket is gone, the same rejoin resumes the seat',
          backRej?.mySlot === 0 && backRej?.spectating === false, JSON.stringify(backRej));
      }
    } finally {
      for (const s of socks) { try { s.disconnect(); } catch { /* gone */ } }
      await killP8(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // C) join-room resume applies the slot/carId discriminator (Phase 8C): a
  //    manual re-join resumes the INTENDED car, not the first owned seat; an
  //    unmatched/malformed discriminator is rejected visibly, never a silent
  //    spectate fallback. Plain joins still spectate.
  {
    const srv = await spawnP8();
    check('p8 server C (join-room discriminator) starts', srv.up);
    const socks: Socket[] = [];
    try {
      if (srv.up) {
        const OWNER = 'p8c-multiseat';
        const s0 = await connectP8(srv.sUrl, OWNER);
        socks.push(s0);
        s0.emit('create-room', { name: 'P8C', levels: [2, 2, 2, 2], laps: 2 });
        const mc = await once(s0, 'room-created') as { code: string } | null;
        const code = mc!.code;
        const s1 = await connectP8(srv.sUrl, OWNER);
        socks.push(s1);
        const s1jP = once(s1, 'room-joined', 4000);
        s1.emit('join-room', { code, name: 'P8Second', levels: [2, 2, 2, 2] });
        await s1jP;
        s0.emit('add-bots', 4);
        const msP = once(s0, 'race-start', 6000);
        s0.emit('start-race');
        const ms = await msP as { carIds: string[] } | null;
        const car0 = ms!.carIds[0], car1 = ms!.carIds[1];
        check('p8 C: multi-seat owner has two distinct cars', !!car0 && !!car1 && car0 !== car1, JSON.stringify(ms?.carIds));
        s0.disconnect(); s1.disconnect(); // BOTH seats become resumable
        await wait(500);

        // Mismatched discriminator: rejected, no binding, no spectate fallback.
        const wrong = await connectP8(srv.sUrl, OWNER);
        socks.push(wrong);
        const wrongErrP = once(wrong, 'error-msg', 4000);
        const wrongStartP = once(wrong, 'race-start', 1200);
        wrong.emit('join-room', { code, name: 'Wrong', levels: [0, 0, 0, 0], slot: 0, carId: car1 });
        const [wrongErr, wrongStart] = await Promise.all([wrongErrP, wrongStartP]);
        check('p8 C: unmatched join-room discriminator rejected (no seat, no spectate fallback)',
          typeof wrongErr === 'string' && /Join failed/.test(wrongErr) && /not yours to resume/.test(wrongErr) && wrongStart === null, JSON.stringify([wrongErr, wrongStart]));
        wrong.disconnect();

        // Malformed slot: rejected outright.
        const bad = await connectP8(srv.sUrl, OWNER);
        socks.push(bad);
        const badErrP = once(bad, 'error-msg', 4000);
        bad.emit('join-room', { code, name: 'Bad', levels: [0, 0, 0, 0], slot: 'zero' });
        const badErr = await badErrP;
        check('p8 C: malformed join-room slot rejected outright', typeof badErr === 'string' && /Invalid join request/.test(badErr), String(badErr));
        bad.disconnect();

        // Wrong owner with a discriminator: rejected.
        const intruder = await connectP8(srv.sUrl, 'p8c-intruder');
        socks.push(intruder);
        const intErrP = once(intruder, 'error-msg', 4000);
        intruder.emit('join-room', { code, name: 'Int', levels: [0, 0, 0, 0], slot: 1, carId: car1 });
        const intErr = await intErrP;
        check('p8 C: wrong-owner join-room discriminator rejected', typeof intErr === 'string' && /not yours to resume/.test(intErr), String(intErr));
        intruder.disconnect();

        // Correct discriminator: resumes the INTENDED seat (slot 1 / car1),
        // not the first owned seat (slot 0). This is the discriminating check.
        const back = await connectP8(srv.sUrl, OWNER);
        socks.push(back);
        const backStartP = once(back, 'race-start', 5000);
        back.emit('join-room', { code, name: 'Back', levels: [2, 2, 2, 2], slot: 1, carId: car1 });
        const backStart = await backStartP as { mySlot: number; myCarId: string } | null;
        check('p8 C: join-room discriminator resumes the INTENDED seat (slot 1 / car1), not the first',
          backStart?.mySlot === 1 && backStart?.myCarId === car1, JSON.stringify(backStart));
        back.disconnect();

        // Plain join (no discriminator) by a fresh owner still spectates.
        const spec = await connectP8(srv.sUrl, 'p8c-spec');
        socks.push(spec);
        const specStartP = once(spec, 'race-start', 5000);
        spec.emit('join-room', { code, name: 'Spec', levels: [0, 0, 0, 0] });
        const specStart = await specStartP as { mySlot: number } | null;
        check('p8 C: plain join-room without discriminator still spectates', specStart?.mySlot === -1, JSON.stringify(specStart));
      }
    } finally {
      for (const s of socks) { try { s.disconnect(); } catch { /* gone */ } }
      await killP8(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
    }
  }

  // D) deploy.sh pid identity (Phase 8D): apex_pid_kind requires a node/tsx
  //    executable prefix — a sleep/less/tail carrying the script path is NOT
  //    "server" and is never SIGTERMed (pidfile path AND orphan sweep).
  {
    const bashKind = (pid: number): Promise<string> => new Promise((resolve) => {
      const b = spawn('bash', ['-c', 'p="$1"; set --; source scripts/deploy.sh; apex_pid_kind "$p"', 'bash', String(pid)],
        { cwd: rootP8, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      b.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
      b.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
      const t = setTimeout(() => { try { b.kill('SIGKILL'); } catch { /* gone */ } resolve('TIMEOUT'); }, 20000);
      b.once('exit', () => { clearTimeout(t); resolve(out.trim()); });
    });
    const bashStop = (pidfile: string, dataDir: string): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
      const b = spawn('bash', ['-c', 'pf="$1"; dd="$2"; set --; source scripts/deploy.sh; stop_nohup_predecessor "$pf" "$dd"', 'bash', pidfile, dataDir],
        { cwd: rootP8, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      b.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
      b.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
      const t = setTimeout(() => { try { b.kill('SIGKILL'); } catch { /* gone */ } resolve({ code: null, out }); }, 30000);
      b.once('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const scriptPath = join(rootP8, 'server', 'server.ts');

    const srv = await spawnP8();
    check('p8 server D (pid identity) starts', srv.up);
    // A non-server process CARRYING the script path (tail -f), scoped to the
    // same data dir so the old substring sweep would have matched it.
    const carrier = spawn('tail', ['-f', '/dev/null', scriptPath],
      { cwd: rootP8, env: { ...process.env, APEX_DATA_DIR: srv.dir }, stdio: 'ignore' });
    const sleeper = spawn('sleep', ['60'], { cwd: rootP8, stdio: 'ignore' });
    const legacyDir = mkdtempSync(join(tmpdir(), 'apexslots-p8-legacy-'));
    const legacyPidfile = join(legacyDir, 'apexslots.pid');
    try {
      if (srv.up) {
        const realPid = Number.parseInt(readFileSync(join(srv.dir, 'server.pid'), 'utf8').trim(), 10);
        check('p8 D: apex_pid_kind classifies the REAL server as "server"', (await bashKind(realPid)) === 'server', `pid=${realPid}`);
        check('p8 D: a sleep (no script path) is NOT "server"', (await bashKind(sleeper.pid!)) === '', `pid=${sleeper.pid}`);
        check('p8 D: a tail CARRYING the script path is NOT "server" (executable prefix required)',
          (await bashKind(carrier.pid!)) === '', `pid=${carrier.pid}`);

        // Pidfile path: legacy pidfile points at the path-carrying tail (pid
        // reuse). It must be left alone; the real server stops via server.pid.
        writeFileSync(legacyPidfile, `${carrier.pid}\n`);
        const res = await bashStop(legacyPidfile, srv.dir);
        await wait(400);
        check('p8 D: redeploy stops the REAL server via server.pid', !pidAlive(realPid), `code=${res.code} out=${res.out.slice(-200)}`);
        check('p8 D: path-carrying non-server in the legacy pidfile is NOT killed', pidAlive(carrier.pid!), `pid=${carrier.pid}`);
      }
    } finally {
      try { carrier.kill('SIGKILL'); } catch { /* gone */ }
      try { sleeper.kill('SIGKILL'); } catch { /* gone */ }
      await killP8(srv.child);
      rmSync(srv.dir, { recursive: true, force: true });
      rmSync(legacyDir, { recursive: true, force: true });
    }

    // Orphan-sweep path: no server.pid (pre-Phase-4), legacy pidfile records a
    // DEAD wrapper. The sweep must stop the real orphan server but NOT the
    // path-carrying tail scoped to the same data dir.
    {
      const srv2 = await spawnP8();
      const carrier2 = spawn('tail', ['-f', '/dev/null', scriptPath],
        { cwd: rootP8, env: { ...process.env, APEX_DATA_DIR: srv2.dir }, stdio: 'ignore' });
      const legacyDir2 = mkdtempSync(join(tmpdir(), 'apexslots-p8-legacy2-'));
      const legacyPidfile2 = join(legacyDir2, 'apexslots.pid');
      try {
        if (srv2.up) {
          const realPid2 = Number.parseInt(readFileSync(join(srv2.dir, 'server.pid'), 'utf8').trim(), 10);
          srv2.child.kill('SIGKILL'); // kill the WRAPPER only — the server child survives
          await wait(500);
          check('p8 D: wrapper SIGKILL orphans the real server (still alive)', pidAlive(realPid2));
          rmSync(join(srv2.dir, 'server.pid')); // pre-Phase-4: no server.pid
          writeFileSync(legacyPidfile2, `${srv2.child.pid}\n`); // legacy records the dead wrapper
          const res2 = await bashStop(legacyPidfile2, srv2.dir);
          await wait(400);
          check('p8 D: orphan sweep stops the real server', !pidAlive(realPid2), `code=${res2.code} out=${res2.out.slice(-200)}`);
          check('p8 D: orphan sweep does NOT kill the path-carrying non-server', pidAlive(carrier2.pid!), `pid=${carrier2.pid}`);
        }
      } finally {
        try { carrier2.kill('SIGKILL'); } catch { /* gone */ }
        await killP8(srv2.child);
        rmSync(srv2.dir, { recursive: true, force: true });
        rmSync(legacyDir2, { recursive: true, force: true });
      }
    }
  }
}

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
