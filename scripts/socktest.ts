// Smoke test: (1) published-track registry — publish (now 'pending': owner
// sees it, other clients don't until admin approval — covered in sectest),
// owner-only delete; (2) two socket clients race a CUSTOM track definition on the
// authoritative server to completion, snapshots carry moving cars.
import { io } from 'socket.io-client';
import { officialTracks } from '../shared/trackModel.js';

const url = process.env.APEX_SERVER ?? 'http://localhost:3001';
let failures = 0;
const check = (n: string, c: boolean, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!c) failures++; };

const waitFor = (pred: () => boolean, ms = 8000): Promise<boolean> => new Promise((resolve) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    if (pred()) { clearInterval(iv); resolve(true); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); resolve(false); }
  }, 100);
});

const OWNER = 'sock-owner';
const pubDef = {
  ...structuredClone(officialTracks()[0]),
  id: `pub-socktest-${Date.now().toString(36)}`,
  name: 'Socket Test GP',
};

const a = io(url, { transports: ['websocket'], auth: { ownerId: OWNER } });
const b = io(url, { transports: ['websocket'] });
let code = '';
let snapshots = 0;
let maxSpeed = 0;
let finished = false;
let publishedList: Array<{ def: { id: string }; status?: string }> = [];
let publishedListB: Array<{ def: { id: string }; status?: string }> = [];
let publishResult: { ok: boolean; error?: string } | null = null;
let lastError = '';
let sawPublished = false;
let sawDeleted = false;

a.on('published-tracks', (list: typeof publishedList) => {
  publishedList = Array.isArray(list) ? list : [];
  if (publishedList.some((e) => e.def.id === pubDef.id)) sawPublished = true;
  else if (sawPublished) sawDeleted = true;
});
b.on('published-tracks', (list: typeof publishedListB) => { publishedListB = Array.isArray(list) ? list : []; });
a.on('publish-result', (r: { ok: boolean; error?: string }) => { publishResult = r; });
a.on('room-created', ({ code: c }: { code: string }) => {
  code = c;
  console.log('room code', code);
  b.emit('join-room', { code, name: 'Guest', levels: [0, 0, 0, 0] });
});
b.on('room-joined', () => { a.emit('add-bots', 4); a.emit('set-ready', true); });
a.on('lobby', (l: { seats: unknown[] }) => {
  if (l.seats.length >= 4) a.emit('start-race');
});
a.on('snapshot', (p: { cars: Array<{ speed: number }> }) => {
  snapshots++;
  for (const c of p.cars) maxSpeed = Math.max(maxSpeed, c.speed);
});
a.on('race-start', () => console.log('race started'));
a.on('race-finished', () => { finished = true; });
a.on('error-msg', (m: string) => { lastError = m; console.log('server msg:', m); });
b.on('error-msg', (m: string) => { lastError = m; console.log('server msg (b):', m); });

// Crude human pattern: fast on straights, lifting into corners (the test
// drivers have no grip feedback, so they drive a repeating lift cycle).
let tick = 0;
const inputTimer = setInterval(() => {
  tick++;
  const phase = (tick % 40) / 40;
  const throttle = phase < 0.55 ? 0.9 : 0.3;
  a.emit('input', { throttle, brake: phase >= 0.55 && phase < 0.7 ? 0.6 : 0, laneChange: false });
  b.emit('input', { throttle: throttle * 0.9, brake: 0, laneChange: false });
}, 100);

async function registryPhase() {
  const connected = await waitFor(() => a.connected, 10000);
  check('host connected', connected);
  if (!connected) return;
  a.emit('publish-track', { track: pubDef });
  check('publish accepted', await waitFor(() => publishResult?.ok === true), publishResult ? JSON.stringify(publishResult) : 'no result');
  check('registry broadcast lists own track as pending', await waitFor(() => sawPublished && publishedList.some((e) => e.def.id === pubDef.id && e.status === 'pending')));
  await new Promise((r) => setTimeout(r, 700));
  check('pending track not visible to other client', !publishedListB.some((e) => e.def.id === pubDef.id));
  b.emit('delete-track', { id: pubDef.id });
  await new Promise((r) => setTimeout(r, 700));
  check('non-owner delete rejected', /only delete your own/.test(lastError) && publishedList.some((e) => e.def.id === pubDef.id), lastError);
  // Race the published custom definition itself (server validates trackDef).
  a.emit('create-room', { name: 'Host', levels: [0, 0, 0, 0], trackDef: pubDef, laps: 1, weather: 'dry' });
}

void registryPhase();

const deadline = Date.now() + 240000;
const poll = setInterval(async () => {
  if (finished || Date.now() > deadline) {
    clearInterval(poll); clearInterval(inputTimer);
    check('room created', code.length === 6, code);
    check('snapshots flowing', snapshots > 50, `${snapshots}`);
    check('cars reached speed', maxSpeed > 8, `max=${maxSpeed.toFixed(1)}`);
    check('custom-track race finished', finished);
    if (finished) {
      a.emit('delete-track', { id: pubDef.id });
      check('owner delete removes track', await waitFor(() => sawDeleted, 5000));
    }
    a.disconnect(); b.disconnect();
    console.log(failures === 0 ? '\nSOCKET TEST PASSED' : `\n${failures} FAILED`);
    process.exit(failures ? 1 : 0);
  }
}, 500);
