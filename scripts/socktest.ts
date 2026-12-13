// Smoke test: two socket clients create/join a room, bots fill, race runs
// to completion on the authoritative server, snapshots carry moving cars.
import { io } from 'socket.io-client';

const url = process.env.APEX_SERVER ?? 'http://localhost:3001';
let failures = 0;
const check = (n: string, c: boolean, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!c) failures++; };

const a = io(url, { transports: ['websocket'] });
const b = io(url, { transports: ['websocket'] });
let code = '';
let snapshots = 0;
let maxSpeed = 0;
let finished = false;

a.on('connect', () => a.emit('create-room', { name: 'Host', levels: [0, 0, 0, 0], trackId: 'official-doubled-oval', laps: 1, weather: 'dry' }));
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
a.on('race-finished', (cars: unknown[]) => { finished = true; console.log('finished with', (cars as []).length, 'cars'); });
a.on('error-msg', (m: string) => console.log('server msg:', m));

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

const deadline = Date.now() + 180000;
const poll = setInterval(() => {
  if (finished || Date.now() > deadline) {
    clearInterval(poll); clearInterval(inputTimer);
    check('room created', code.length === 6, code);
    check('snapshots flowing', snapshots > 50, `${snapshots}`);
    check('cars reached speed', maxSpeed > 8, `max=${maxSpeed.toFixed(1)}`);
    check('race finished', finished);
    a.disconnect(); b.disconnect();
    console.log(failures === 0 ? '\nSOCKET TEST PASSED' : `\n${failures} FAILED`);
    process.exit(failures ? 1 : 0);
  }
}, 500);
