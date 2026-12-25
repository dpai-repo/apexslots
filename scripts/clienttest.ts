// Phase 8E: client reconnect decision logic, test-locked WITHOUT a browser.
// The pure helpers (src/game/reconnect.ts) carry the Phase-6 C/E and Phase-8
// A/B/C client decisions; static wiring assertions confirm the components
// actually delegate to them. Reverting a fix — inlining the old logic or
// dropping the helper call — fails these checks. (A full browser harness is
// out of scope; this is the documented extract-and-test approach.)
//   npm run test:client
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRejoinPayload, buildLobbyRejoinPayload, joinRoomSlot,
  rejoinRetryDelayMs, REJOIN_BACKOFF_MS, carIdsChanged, shouldReviveOnRaceStart,
  hostIdFromPayload, gameplaySocketAuth,
} from '../src/game/reconnect.js';

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name} ${extra}`);
  if (!cond) failures++;
};
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p: string) => readFileSync(join(root, p), 'utf8');

// ── buildRejoinPayload (Phase 6C wiring + Phase 8A stale-carId recovery) ──
{
  const base = { roomCode: 'ABC123', spectator: false, playerIndex: 2, serverCarIds: ['c0', 'c1', 'c2'], serverFinished: false };
  const live = buildRejoinPayload(base);
  check('rejoin: live driver sends slot AND carId (multi-seat discriminator)',
    live.slot === 2 && live.carId === 'c2' && live.spectator === false && live.code === 'ABC123', JSON.stringify(live));
  const spec = buildRejoinPayload({ ...base, spectator: true });
  check('rejoin: spectator sends spectator:true, no slot/carId', spec.spectator === true && spec.slot === undefined && spec.carId === undefined, JSON.stringify(spec));
  const fin = buildRejoinPayload({ ...base, serverFinished: true });
  check('rejoin: after finish, slot only (carId may be stale)', fin.slot === 2 && fin.carId === undefined, JSON.stringify(fin));
  const rej = buildRejoinPayload({ ...base, carIdRejected: true });
  check('rejoin: a rejected carId is dropped — slot only, never resent (Phase 8A)', rej.slot === 2 && rej.carId === undefined, JSON.stringify(rej));
  const noIds = buildRejoinPayload({ ...base, serverCarIds: null });
  check('rejoin: no serverCarIds → slot only', noIds.slot === 2 && noIds.carId === undefined, JSON.stringify(noIds));
  const nullCar = buildRejoinPayload({ ...base, serverCarIds: ['c0', 'c1', null] });
  check('rejoin: null carId at our slot → slot only', nullCar.slot === 2 && nullCar.carId === undefined, JSON.stringify(nullCar));
}

// ── buildLobbyRejoinPayload (Phase 6B spectator guard + 6C slot) ──
{
  const seated = buildLobbyRejoinPayload('ABC123', false, 1);
  check('lobby rejoin: seated tab sends its slot', seated.slot === 1 && seated.spectator === false, JSON.stringify(seated));
  const watching = buildLobbyRejoinPayload('ABC123', true, null);
  check('lobby rejoin: spectating tab flags spectator:true, no slot (never kicks driver)',
    watching.spectator === true && watching.slot === undefined, JSON.stringify(watching));
  const noSlot = buildLobbyRejoinPayload('ABC123', false, null);
  check('lobby rejoin: no slot mirror → no slot', noSlot.slot === undefined && noSlot.spectator === false, JSON.stringify(noSlot));
}

// ── joinRoomSlot (Phase 8C manual re-join discriminator) ──
{
  check('join: re-joining the SAME seated room carries the slot', joinRoomSlot('ABC123', 'ABC123', false, 3) === 3);
  check('join: a different room carries no slot', joinRoomSlot('XYZ789', 'ABC123', false, 3) === undefined);
  check('join: spectating carries no slot', joinRoomSlot('ABC123', 'ABC123', true, 3) === undefined);
  check('join: no slot mirror carries no slot', joinRoomSlot('ABC123', 'ABC123', false, null) === undefined);
}

// ── rejoinRetryDelayMs (Phase 8B bounded backoff) ──
{
  check('backoff: schedule is bounded and increasing',
    REJOIN_BACKOFF_MS.length > 0 && REJOIN_BACKOFF_MS.every((d, i) => d > 0 && (i === 0 || d > REJOIN_BACKOFF_MS[i - 1])), JSON.stringify(REJOIN_BACKOFF_MS));
  check('backoff: first attempt uses the first delay', rejoinRetryDelayMs(0) === REJOIN_BACKOFF_MS[0]);
  check('backoff: exhausted attempt → null (falls back to manual Retry)', rejoinRetryDelayMs(REJOIN_BACKOFF_MS.length) === null);
  check('backoff: negative / non-integer attempt → null', rejoinRetryDelayMs(-1) === null && rejoinRetryDelayMs(1.5) === null);
  check('backoff: total auto-retries stay under the per-socket 10/min rejoin budget', REJOIN_BACKOFF_MS.length + 1 < 10, `attempts=${REJOIN_BACKOFF_MS.length + 1}`);
}

// ── carIdsChanged / shouldReviveOnRaceStart (Phase 6D + Phase 8A revival) ──
{
  check('generation: identical carIds → unchanged', carIdsChanged(['a', 'b'], ['a', 'b']) === false);
  check('generation: different carIds → changed', carIdsChanged(['a', 'b'], ['a', 'c']) === true);
  check('generation: different length → changed', carIdsChanged(['a'], ['a', 'b']) === true);
  check('generation: empty/null → unchanged (no signal)', carIdsChanged([], ['a']) === false && carIdsChanged(null, ['a']) === false && carIdsChanged(['a'], null) === false);

  const cur = ['a', 'b'];
  check('revive: racing + on results → revive (Phase 6D post-rematch)',
    shouldReviveOnRaceStart({ roomState: 'racing', payloadCarIds: cur, currentCarIds: cur, onResults: true }) === true);
  check('revive: racing + same generation + mid-race → NO revive (normal rejoin must not remount)',
    shouldReviveOnRaceStart({ roomState: 'racing', payloadCarIds: cur, currentCarIds: cur, onResults: false }) === false);
  check('revive: racing + NEW generation + mid-race → revive (Phase 8A drop spanning rematch+start)',
    shouldReviveOnRaceStart({ roomState: 'racing', payloadCarIds: ['x', 'y'], currentCarIds: cur, onResults: false }) === true);
  check('revive: finished + NEW generation → revive (refresh stale results)',
    shouldReviveOnRaceStart({ roomState: 'finished', payloadCarIds: ['x', 'y'], currentCarIds: cur, onResults: true }) === true);
  check('revive: finished + same generation → NO revive (normal results replay)',
    shouldReviveOnRaceStart({ roomState: 'finished', payloadCarIds: cur, currentCarIds: cur, onResults: true }) === false);
  check('revive: no roomState (older server) → NO revive',
    shouldReviveOnRaceStart({ roomState: undefined, payloadCarIds: ['x'], currentCarIds: cur, onResults: true }) === false);
}

// ── hostIdFromPayload (Phase 8A reconciliation) ──
{
  check('hostId: extracts a string hostId', hostIdFromPayload({ hostId: 'sock-1' }) === 'sock-1');
  check('hostId: missing / non-string / empty / non-object → null',
    hostIdFromPayload({}) === null && hostIdFromPayload({ hostId: 5 }) === null && hostIdFromPayload({ hostId: '' }) === null
    && hostIdFromPayload(null) === null && hostIdFromPayload('x') === null);
}

// ── gameplaySocketAuth (Phase 6E: no adminToken on gameplay sockets) ──
{
  const auth = gameplaySocketAuth('owner-token-123');
  check('gameplay auth: carries ONLY ownerId', JSON.stringify(Object.keys(auth)) === '["ownerId"]' && auth.ownerId === 'owner-token-123', JSON.stringify(auth));
  check('gameplay auth: never carries adminToken', !('adminToken' in auth));
}

// ── Static wiring: the components must delegate to the pure helpers ──
// (Reverting a component to inline pre-fix logic removes these calls → FAIL.)
{
  const gc = src('src/game/GameCanvas.tsx');
  const lobby = src('src/screens/Lobby.tsx');
  const race = src('src/screens/RaceScreen.tsx');
  check('wiring: GameCanvas builds its rejoin payload via buildRejoinPayload', /buildRejoinPayload\(/.test(gc));
  check('wiring: GameCanvas uses bounded backoff via rejoinRetryDelayMs', /rejoinRetryDelayMs\(/.test(gc));
  check('wiring: GameCanvas reconciles hostId via hostIdFromPayload', /hostIdFromPayload\(/.test(gc));
  check('wiring: Lobby reconnect uses buildLobbyRejoinPayload', /buildLobbyRejoinPayload\(/.test(lobby));
  check('wiring: Lobby manual join uses joinRoomSlot', /joinRoomSlot\(/.test(lobby));
  check('wiring: Lobby gameplay auth uses gameplaySocketAuth (no inline adminToken)', /gameplaySocketAuth\(/.test(lobby));
  check('wiring: Lobby gameplay handshake sends no adminToken property', !/adminToken\s*:/.test(lobby));
  check('wiring: RaceScreen revival uses shouldReviveOnRaceStart', /shouldReviveOnRaceStart\(/.test(race));
  check('wiring: RaceScreen reconciles hostId via hostIdFromPayload', /hostIdFromPayload\(/.test(race));
}

console.log(failures === 0 ? '\nALL CLIENT CHECKS PASSED' : `\n${failures} CLIENT CHECK(S) FAILED`);
process.exit(failures ? 1 : 0);
