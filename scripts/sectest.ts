// Adversarial socket tests: malformed payloads must be rejected and the
// server must stay alive. Run against a running server:
//   npm run server &  npm run test:server
import { io, type Socket } from 'socket.io-client';

const url = process.env.APEX_SERVER ?? 'http://localhost:3001';
let failures = 0;
const check = (n: string, c: boolean, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!c) failures++; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function healthy(): Promise<boolean> {
  try { const r = await fetch(new URL('/health', url)); return r.ok; } catch { return false; }
}
function connect(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(url, { transports: ['websocket'], timeout: 6000 });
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

a.disconnect();
b.disconnect();
console.log(failures === 0 ? '\nSECURITY TEST PASSED' : `\n${failures} FAILED`);
process.exit(failures ? 1 : 0);
