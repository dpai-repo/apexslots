import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { Socket } from 'socket.io-client';
import { TrackDefinition } from '../../shared/trackModel.js';
import { TrackSpline } from '../../shared/spline.js';
import { RaceSim, AiDriver } from '../../shared/index.js';
import { buildTrackScene } from './trackMesh.js';
import { buildCarMesh, CarVisual } from './buildCar.js';
import { audio } from './audio.js';
import { GhostLap } from '../store/save.js';
import { CameraMode, ExternalInput, HudState, RaceMode, RaceResults, RacerSetup, Weather } from './types.js';
import { CAMERA_ORDER, CHASE_CAMERA_INDEX, nextCameraIndex } from './camera.js';
import { applyGamepadDeadzone } from './gamepad.js';
import { buildRejoinPayload, hostIdFromPayload, rejoinRetryDelayMs } from './reconnect.js';

interface Props {
  track: TrackDefinition;
  mode: RaceMode;
  laps: number;
  weather: Weather;
  pitRule: boolean;
  racers: RacerSetup[];
  playerIndex: number;
  ghost: GhostLap | null;
  socket: Socket | null;
  serverCarIds: string[] | null;
  roomCode?: string | null; // online room code, for rejoin-room after a drop
  spectator?: boolean;
  externalInput: React.MutableRefObject<ExternalInput>;
  pausedRef: React.MutableRefObject<boolean>;
  onClearHeldInput?: () => void; // release touch/mouse holds (RaceScreen heldRef) whenever latched input is cleared
  cameraSignal: number;
  rejoinSignal?: number; // bump to retry a failed rejoin (Phase 2)
  finishSignal?: number; // bump to end a time-trial session on demand
  muted: boolean;
  onHud: (h: HudState) => void;
  onFinish: (r: RaceResults) => void;
  onGhostLap: (g: GhostLap) => void;
}

export default function GameCanvas(props: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const camIdxRef = useRef(CHASE_CAMERA_INDEX); // race-start default camera: chase
  const lastCamSignal = useRef(props.cameraSignal);
  const rejoinRetryRef = useRef<() => void>(() => {}); // set by the mount effect; retry a failed rejoin
  const lastRejoinSignal = useRef(props.rejoinSignal ?? 0);

  useEffect(() => {
    if (propsRef.current.cameraSignal !== lastCamSignal.current) {
      lastCamSignal.current = propsRef.current.cameraSignal;
      camIdxRef.current = nextCameraIndex(camIdxRef.current);
    }
  }, [props.cameraSignal]);

  useEffect(() => {
    const sig = propsRef.current.rejoinSignal ?? 0;
    if (sig !== lastRejoinSignal.current) {
      lastRejoinSignal.current = sig;
      rejoinRetryRef.current();
    }
  }, [props.rejoinSignal]);

  // Mount-immutable props: the []-deps mount effect below captures these
  // ONCE (via propsRef.current at mount) — track, mode, laps, weather,
  // pitRule, racers, playerIndex, ghost, socket, serverCarIds, roomCode,
  // spectator, externalInput, muted, initial finishSignal. Changing any of them
  // requires remounting this component (RaceScreen does so via raceKey on
  // restart); adding them here would recreate the renderer at HUD rate.
  // Read live through propsRef instead: pausedRef, cameraSignal (its own
  // effect above), onHud/onFinish/onGhostLap, onClearHeldInput.
  useEffect(() => {
    const p = propsRef.current;
    const mount = mountRef.current;
    if (!mount) return;

    audio.setMuted(p.muted);
    audio.ensure();

    // ── World ──
    // Guarded like RaceScreen's mini-map spline: a malformed track must
    // degrade to a message here, never throw out of the effect and
    // white-screen the app.
    let spline: TrackSpline;
    try {
      spline = new TrackSpline(p.track);
    } catch (err) {
      console.error('[game] track failed to load', err);
      const note = document.createElement('div');
      note.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;color:#f5e9d5;font:16px system-ui,sans-serif;text-align:center;padding:24px;';
      note.textContent = '⚠ This track could not be loaded. Quit to the menu and pick another circuit.';
      mount.appendChild(note);
      return () => { note.remove(); };
    }
    // Track centroid (XZ centre of the centreline samples) — the table cam
    // sits on the outside of the track relative to this point.
    const trackCentroid = { x: 0, z: 0 };
    for (const s of spline.samples) { trackCentroid.x += s.x; trackCentroid.z += s.z; }
    if (spline.samples.length > 0) {
      trackCentroid.x /= spline.samples.length;
      trackCentroid.z /= spline.samples.length;
    }
    const sim = new RaceSim(spline, { laps: p.laps, weather: p.weather, pitRule: p.pitRule });
    const cars = p.racers.map((r, i) => sim.addCar(r.name, r.color, r.stats, r.isAI, i));
    const playerCar = cars[p.playerIndex];
    const aiDrivers = new Map<string, AiDriver>();
    cars.forEach((c, i) => { if (p.racers[i].isAI || p.spectator) aiDrivers.set(c.id, new AiDriver(0.6 + ((i * 53) % 20) * 0.02, 12345 + i * 9973)); });

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.24;
    mount.appendChild(renderer.domElement);
    renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#201710');
    scene.fog = new THREE.FogExp2('#201710', 0.0027);

    const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 900);
    camera.position.set(40, 30, 40);

    // Warm tabletop lighting (spec §6.1) — a lit room, not a cave
    scene.add(new THREE.HemisphereLight('#ffdcb0', '#3a2412', 0.95));
    const key = new THREE.SpotLight('#ffd9a0', 1150, 420, Math.PI / 3.1, 0.45, 1.6);
    const midSample = spline.sampleAt(spline.length * 0.3);
    key.position.set(midSample.x - 20, 85, midSample.z - 26);
    key.target.position.set(midSample.x, 0, midSample.z);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0004;
    scene.add(key, key.target);
    const fill = new THREE.PointLight('#7fb2ff', 170, 260, 1.8);
    fill.position.set(midSample.x + 70, 38, midSample.z + 60);
    scene.add(fill);
    const lampLight = new THREE.PointLight('#ffbe78', 220, 180, 1.7);
    lampLight.position.set(spline.samples[0].x - 24, 18, spline.samples[0].z - 14);
    scene.add(lampLight);

    const trackScene = buildTrackScene(p.track, spline);
    scene.add(trackScene.group);

    // ── Cars ──
    const visuals: CarVisual[] = cars.map((c, i) => {
      const v = buildCarMesh(p.racers[i].body, c.color, i + 1);
      v.group.rotation.order = 'YXZ';
      scene.add(v.group);
      return v;
    });
    // Per-car materials (original opacity/transparency) so a phased car can
    // be rendered translucent/flickering and restored afterwards.
    const visualMaterials = visuals.map((v) => {
      const seen = new Map<THREE.Material, { opacity: number; transparent: boolean }>();
      v.group.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const m of mats) if (!seen.has(m)) seen.set(m, { opacity: m.opacity, transparent: m.transparent });
      });
      return [...seen.entries()].map(([mat, orig]) => ({ mat, ...orig }));
    });

    // Ghost (time-trial best lap replay — time trial ONLY, never in races)
    let ghostVisual: CarVisual | null = null;
    if (p.mode === 'timetrial' && p.ghost && p.ghost.samples.length > 2) {
      ghostVisual = buildCarMesh('studio-gt', '#35d5ff', 0, true);
      ghostVisual.group.visible = false;
      scene.add(ghostVisual.group);
    }

    // ── Per-car visual state for deslot tumbles ──
    interface Tumble { vel: THREE.Vector3; spin: THREE.Vector3; active: boolean; restY: number }
    const tumbles = new Map<string, Tumble>();
    const displayPos = cars.map((c) => {
      const pos = spline.positionAt(c.s, c.lateral);
      return new THREE.Vector3(pos.x, pos.y, pos.z);
    });

    // ── Input ──
    const keys = new Set<string>();
    let pendingLane = false;
    let pendingReset = false;
    const downHandler = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'Space'].includes(e.code)) e.preventDefault();
      if (e.repeat) return;
      keys.add(e.code);
      if (e.code === 'Space' || e.code === 'KeyA' || e.code === 'KeyD') pendingLane = true;
      if (e.code === 'KeyR') pendingReset = true;
      if (e.code === 'KeyC') camIdxRef.current = nextCameraIndex(camIdxRef.current);
      if (e.code === 'KeyV') camIdxRef.current = CHASE_CAMERA_INDEX; // one-press return to chase
    };
    const upHandler = (e: KeyboardEvent) => keys.delete(e.code);
    window.addEventListener('keydown', downHandler);
    window.addEventListener('keyup', upHandler);

    // Lane-change edges are QUEUED, not consumed per animation frame: a tap
    // landing on a frame with zero sim steps (120/144Hz) or before the 30Hz
    // network send comes due must survive until a consumer actually uses
    // it. Two delivery queues: laneForSim (next local step) and laneForNet
    // (next/immediate server send) — each clears only when consumed.
    let laneForSim = false;
    let laneForNet = false;
    const clearPendingQueues = () => {
      pendingLane = false;
      pendingReset = false;
      laneForSim = false;
      laneForNet = false;
      // Phase 3: external/touch lane/reset edges obey the same rule — a tap
      // queued before/during pause, blur or a drop must not fire stale later.
      const ext = p.externalInput.current;
      ext.laneChange = false;
      ext.reset = false;
    };
    // Focus loss (Alt-Tab, click away): the keyup for a held key never
    // arrives, so `keys` would latch throttle/brake on and any queued
    // lane/reset edge would fire stale on refocus. Clear both. Phase 3:
    // touch/external input and gamepad edges obey the SAME rules — analog
    // holds go neutral (the RaceScreen ramp would otherwise keep feeding
    // throttle), held touch buttons release via the pointer-cancel path,
    // and pad edges resync so a held button doesn't re-fire as a fresh press.
    const clearLatchedInput = () => {
      keys.clear();
      clearPendingQueues();
      const ext = p.externalInput.current;
      ext.throttle = 0;
      ext.brake = 0;
      resyncPadButtons();
      propsRef.current.onClearHeldInput?.();
    };
    const onBlur = () => clearLatchedInput();
    const onVisibilityChange = () => {
      if (document.hidden) clearLatchedInput();
      else resyncPadButtons(); // back from hidden: held pad buttons must not re-fire
    };
    // A pad button pressed while the window is unfocused must not edge-fire
    // on refocus either — resync to whatever is held right now.
    const onFocus = () => resyncPadButtons();
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    // Gamepad (standard mapping, first non-null pad): RT(7)→analog throttle,
    // LT(6)→analog brake, A/Cross(0)→lane edge, B/Circle(1)→reset edge,
    // X/Square(2)→camera cycle. Buttons are edge-detected against the
    // previous poll (kept in this closure) and fed into the same
    // pendingLane/pendingReset queues as the keyboard — no second path.
    let prevPadId: string | null = null;
    const prevPadButtons = [false, false, false]; // A, B, X pressed at last poll
    // Phase 3: resync edges to the pad's CURRENT state on blur/pause/resume.
    // A button held through the hidden/paused period counts as already
    // pressed, so it must not re-fire as a fresh press when polling resumes.
    const resyncPadButtons = () => {
      const pads = typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
        ? navigator.getGamepads()
        : [];
      let pad: Gamepad | null = null;
      for (const gp of pads) { if (gp) { pad = gp; break; } }
      if (!pad) { prevPadId = null; prevPadButtons.fill(false); return; }
      prevPadId = pad.id;
      prevPadButtons[0] = pad.buttons[0]?.pressed ?? false;
      prevPadButtons[1] = pad.buttons[1]?.pressed ?? false;
      prevPadButtons[2] = pad.buttons[2]?.pressed ?? false;
    };
    const pollGamepad = () => {
      const pads = typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
        ? navigator.getGamepads()
        : [];
      let pad: Gamepad | null = null;
      for (const gp of pads) { if (gp) { pad = gp; break; } }
      if (!pad) {
        prevPadId = null;
        prevPadButtons.fill(false);
        return { throttle: 0, brake: 0 };
      }
      if (pad.id !== prevPadId) { prevPadId = pad.id; prevPadButtons.fill(false); }
      const pressed = (i: number) => pad!.buttons[i]?.pressed ?? false;
      const [a, b, x] = [pressed(0), pressed(1), pressed(2)];
      if (a && !prevPadButtons[0]) pendingLane = true;
      if (b && !prevPadButtons[1]) pendingReset = true;
      if (x && !prevPadButtons[2]) camIdxRef.current = nextCameraIndex(camIdxRef.current);
      prevPadButtons[0] = a; prevPadButtons[1] = b; prevPadButtons[2] = x;
      return {
        throttle: applyGamepadDeadzone(pad.buttons[7]?.value ?? 0),
        brake: applyGamepadDeadzone(pad.buttons[6]?.value ?? 0),
      };
    };
    const readInput = () => {
      const ext = p.externalInput.current;
      const pad = pollGamepad();
      const throttle = Math.max(ext.throttle, keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0, pad.throttle);
      const brake = Math.max(ext.brake, keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0, pad.brake);
      if (pendingLane || ext.laneChange) { laneForSim = true; laneForNet = true; }
      pendingLane = false;
      ext.laneChange = false;
      const reset = pendingReset || ext.reset;
      pendingReset = false;
      ext.reset = false;
      return { throttle, brake, lane: laneForSim, reset };
    };

    // ── Online sync ──
    // Deslot UI (popup/message/sound) is driven ONLY by the server's flag for
    // our own slot — local prediction deslots must never surface it, or every
    // pack deslot in a corner pops it up on everyone else's screen too.
    let serverFinished = false;
    let serverDeslothed = false;
    let serverDeslotSince = 0;
    let serverStandings: string[] | null = null;
    let serverResults: { cars: Array<Record<string, unknown>>; hostId?: string } | null = null;
    // ── Connection state (Session 4) ──
    // A drop used to leave the client predicting alone forever while the
    // server AI-drove the car. Now: disconnect/connect_error surface a HUD
    // banner (via HudState.connectionState), local prediction FREEZES
    // while dropped (no silent solo driving), latched input is cleared,
    // and socket.io's auto-reconnect 'connect' triggers rejoin-room so
    // the server rebinds this seat to the new socket id and resumes the
    // snapshot stream (AI driver removed server-side). Local/offline
    // races (no socket) always report 'connected'.
    let connectionState: HudState['connectionState'] = !p.socket || p.socket.connected ? 'connected' : 'reconnecting';
    let everConnected = !!p.socket?.connected;
    // Rejoin acknowledgement (Phase 2): transport 'connect' alone must NOT
    // clear the banner or unfreeze the sim — a rejected rejoin would silently
    // resume solo prediction. We stay 'reconnecting' (frozen) until the server
    // confirms the seat with 'room-rejoined'. A rejection ('error-msg') or an
    // ack timeout leaves the banner up with a retry / back-to-lobby path.
    let awaitingRejoin = false;
    let rejoinFailed = false;
    let connectionError: string | null = null;
    let rejoinTimer: ReturnType<typeof setTimeout> | null = null;
    // Phase 8A: a rejected carId is from a prior race generation (the drop
    // spanned rematch+start). Drop it and retry by slot — slot is stable
    // across rematches, and resending the stale carId would loop forever.
    let carIdRejected = false;
    let lastRejoinHadCarId = false;
    // Phase 8B: bounded auto-retry/backoff before the manual Retry fallback.
    // The half-open window (server still holds our old socket live until its
    // ping timeout reaps it, ~20–45 s) resolves itself; retries span it.
    let autoRetries = 0;
    let autoRetryTimer: ReturnType<typeof setTimeout> | null = null;
    const clearAutoRetry = () => { if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; } };
    const REJOIN_ACK_TIMEOUT_MS = 8000;
    const clearRejoinTimer = () => { if (rejoinTimer) { clearTimeout(rejoinTimer); rejoinTimer = null; } };
    const sendRejoin = () => {
      if (!p.socket?.connected || !p.roomCode) return;
      clearAutoRetry();
      awaitingRejoin = true;
      rejoinFailed = false;
      connectionError = null;
      connectionState = 'reconnecting';
      // Phase 6/8: the pure payload builder sends the seat discriminator so a
      // multi-seat owner resumes the INTENDED car; carId is only attached
      // while the race is live and not already rejected as stale.
      const rejoinPayload = buildRejoinPayload({
        roomCode: p.roomCode, spectator: !!p.spectator, playerIndex: p.playerIndex,
        serverCarIds: p.serverCarIds, serverFinished, carIdRejected,
      });
      lastRejoinHadCarId = rejoinPayload.carId !== undefined;
      p.socket.emit('rejoin-room', rejoinPayload);
      clearRejoinTimer();
      rejoinTimer = setTimeout(() => {
        rejoinTimer = null;
        if (!awaitingRejoin) return;
        handleRejoinFailure('Rejoin timed out — the server did not confirm your seat.');
      }, REJOIN_ACK_TIMEOUT_MS);
    };
    // A rejoin rejection or ack timeout: recover by slot when the carId was
    // the problem, else auto-retry with backoff while budget remains, else
    // surface the failure (banner + manual Retry / back-to-lobby).
    const handleRejoinFailure = (m: string) => {
      clearRejoinTimer();
      awaitingRejoin = false;
      if (lastRejoinHadCarId && !carIdRejected) {
        carIdRejected = true; // never resend the stale carId (manual Retry too)
        sendRejoin();
        return;
      }
      // A vanished room never comes back — retrying is pointless; offer the
      // manual paths immediately. Otherwise bounded backoff (half-open window).
      const delay = p.socket?.connected && !/no room with that code/i.test(m) ? rejoinRetryDelayMs(autoRetries) : null;
      if (delay !== null) {
        autoRetries++;
        connectionError = m;
        clearAutoRetry();
        autoRetryTimer = setTimeout(() => {
          autoRetryTimer = null;
          if (p.socket?.connected && !awaitingRejoin) sendRejoin();
        }, delay);
        return;
      }
      rejoinFailed = true;
      connectionError = m;
      if (connectionState === 'connected') connectionState = 'reconnecting';
    };
    rejoinRetryRef.current = () => { if (p.socket?.connected) { autoRetries = 0; sendRejoin(); } };
    const onConnect = () => {
      everConnected = true;
      autoRetries = 0; // fresh retry budget per connection
      clearLatchedInput();
      if (p.roomCode) sendRejoin(); // stay frozen until room-rejoined acks
      else connectionState = 'connected';
    };
    const onRoomRejoined = (payload?: unknown) => {
      clearRejoinTimer();
      clearAutoRetry();
      awaitingRejoin = false;
      rejoinFailed = false;
      connectionError = null;
      autoRetries = 0;
      carIdRejected = false;
      connectionState = 'connected'; // acked: unfreeze the local sim
      // Phase 8A: reconcile the host from the ack — a host migration during
      // the drop made any retained results' hostId stale (RaceScreen also
      // reconciles its displayed results from this payload).
      const hid = hostIdFromPayload(payload);
      if (hid && serverResults) serverResults = { ...serverResults, hostId: hid };
    };
    const onDisconnect = () => {
      connectionState = everConnected ? 'reconnecting' : 'offline';
      clearLatchedInput();
      awaitingRejoin = false;
      clearRejoinTimer();
      clearAutoRetry();
    };
    const onConnectError = () => {
      connectionState = everConnected ? 'reconnecting' : 'offline';
      clearLatchedInput(); // Phase 2: a connect error must not latch keys
    };
    // Unfiltered connection-error surface (Phase 2): a rejoin rejection used
    // to be swallowed (RaceScreen only showed /rematch/ errors). While we are
    // awaiting the ack, ANY server error-msg is a rejoin failure — show it and
    // keep the banner up instead of resuming solo prediction.
    const onErrorMsg = (m: unknown) => {
      if (typeof m !== 'string') return;
      if (awaitingRejoin || /rejoin|no room with that code|seat/i.test(m)) {
        handleRejoinFailure(m);
      }
    };
    const onSnapshot = (payload: { cars: Array<Record<string, unknown>>; standings?: string[] }) => {
      if (!p.socket || !p.serverCarIds) return;
      if (Array.isArray(payload.standings)) serverStandings = payload.standings.map(String);
      const L = spline.length;
      for (const snap of payload.cars) {
        const idx = p.serverCarIds.indexOf(String(snap.id));
        if (idx < 0 || idx >= cars.length) continue;
        const car = cars[idx];
        if (idx === p.playerIndex && !p.spectator) {
          const sd = Boolean(snap.deslothed);
          if (sd && !serverDeslothed) {
            serverDeslotSince = performance.now();
            audio.crash();
            message = 'DESLOTTED! R resets now (+3s) — wait for the free auto-reset';
            messageUntil = performance.now() + 3500;
          }
          serverDeslothed = sd;
          // prediction reconciliation: signed wrap-aware distance error
          const target = Number(snap.s);
          const curMod = ((car.s % L) + L) % L;
          let diff = target - curMod;
          if (diff > L / 2) diff -= L;
          if (diff < -L / 2) diff += L;
          if (Math.abs(diff) > 4) { car.s += diff; car.speed = Number(snap.speed); }
          else { car.s += diff * 0.35; car.speed += (Number(snap.speed) - car.speed) * 0.4; }
          car.lap = Number(snap.lap);
          car.lateral = Number(snap.lateral);
          car.lane = snap.lane as 0 | 1;
          car.laneT = Number(snap.laneT);
          car.deslothed = Boolean(snap.deslothed);
          car.slipAngle = Number(snap.slipAngle ?? 0);
          car.drift = Number(snap.drift ?? 0);
          car.deslotEnergy = Number(snap.deslotEnergy ?? car.deslotEnergy);
          car.penaltyTime = Number(snap.penaltyTime);
          car.bestLapTime = (snap.bestLapTime as number | null) ?? car.bestLapTime;
          car.lastLapTime = (snap.lastLapTime as number | null) ?? car.lastLapTime;
          car.finished = Boolean(snap.finished);
          car.dnf = Boolean(snap.dnf);
          car.finishTime = (snap.finishTime as number | null) ?? null;
          car.finishPosition = (snap.finishPosition as number | null) ?? null;
          car.deslotCount = Number(snap.deslotCount ?? car.deslotCount);
          car.collisionCount = Number(snap.collisionCount ?? car.collisionCount);
          car.phaseTimer = Number(snap.phaseTimer ?? 0);
          car.pitDone = Boolean(snap.pitDone ?? car.pitDone);
          // Session-3 snapshot scalars (Phase 2): mirror applySnapshotCar so
          // the player car interpolates/steps identically after a reconnect —
          // mid-lane-change origin, deslot auto-reset countdown, in-flight pit
          // pass. Without these, fromLane snaps and pit timers diverge.
          car.fromLane = (snap.fromLane as 0 | 1) ?? car.lane;
          car.deslotTimer = Number(snap.deslotTimer ?? 0);
          car.pitZoneIn = Boolean(snap.pitZoneIn ?? false);
          car.pitZoneLength = Number(snap.pitZoneLength ?? 0);
          car.pitIllegalTime = Number(snap.pitIllegalTime ?? 0);
          car.pitPassTime = Number(snap.pitPassTime ?? 0);
          car.pitPenalized = Boolean(snap.pitPenalized ?? false);
        } else {
          sim.applySnapshotCar(car.id, snap as unknown as ReturnType<RaceSim['snapshot']>[number]);
        }
      }
    };
    const onRaceFinished = (payload: unknown) => {
      serverFinished = true;
      if (Array.isArray(payload)) {
        serverResults = { cars: payload as Array<Record<string, unknown>> };
      } else if (payload && typeof payload === 'object') {
        const pl = payload as { cars?: Array<Record<string, unknown>>; standings?: string[]; hostId?: string };
        if (Array.isArray(pl.cars)) serverResults = { cars: pl.cars, hostId: pl.hostId };
        if (Array.isArray(pl.standings)) serverStandings = pl.standings.map(String);
      }
    };
    if (p.socket) {
      p.socket.on('connect', onConnect);
      p.socket.on('disconnect', onDisconnect);
      p.socket.on('connect_error', onConnectError);
      p.socket.on('room-rejoined', onRoomRejoined);
      p.socket.on('error-msg', onErrorMsg);
      p.socket.on('snapshot', onSnapshot);
      p.socket.on('race-finished', onRaceFinished);
      // If we joined (spectating) a room that already finished, the replay
      // may have raced this mount — ask the server to re-send results.
      p.socket.emit('request-results');
    }

    // ── Countdown ──
    let raceMountTime = performance.now();
    let countdown = 3;
    let lastBeepInt = 4;
    let started = false;
    let finishedSent = false;
    let lastFinishSignal = p.finishSignal ?? 0;

    // ── Ghost recording ──
    let recording: Array<{ t: number; s: number; lateral: number }> = [];
    let bestSessionLap: number | null = null;
    let recordTimer = 0;

    const resize = () => {
      const w = mount.clientWidth || 1, h = mount.clientHeight || 1;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);

    const camPos = new THREE.Vector3(40, 30, 40);
    const camLook = new THREE.Vector3();
    let cineAngle = 0; // cinematic orbit angle, advanced per frame below
    let clickAcc = 0;
    let hudTimer = 0;
    let sendTimer = 0;
    let wasPaused = false;
    let prevLateral = playerCar.lateral;
    let message: string | null = null;
    let messageUntil = 0;

    let raf = 0;
    let lastT = performance.now();
    let acc = 0;
    const STEP = 1 / 60;

    const finish = () => {
      if (finishedSent) return;
      finishedSent = true;
      const online = p.mode === 'online' || !!p.socket;
      if (online && serverResults) {
        // Authoritative rows from the server's finish snapshot, in the
        // server's standings order — never the local prediction.
        const myId = p.serverCarIds?.[p.playerIndex];
        const byId = new Map(serverResults.cars.map((c) => [String(c.id), c]));
        const order = (serverStandings ?? []).filter((id) => byId.has(id));
        for (const c of serverResults.cars) if (!order.includes(String(c.id))) order.push(String(c.id));
        const rows = order.map((id, i) => {
          const c = byId.get(id)!;
          return {
            name: String(c.name ?? ''), color: String(c.color ?? ''),
            isPlayer: !p.spectator && id === myId,
            finishTime: (c.finishTime as number | null) ?? null, bestLap: (c.bestLapTime as number | null) ?? null,
            deslots: Number(c.deslotCount ?? 0), collisions: Number(c.collisionCount ?? 0),
            penalty: Math.round(Number(c.penaltyTime ?? 0) * 10) / 10,
            position: i + 1, finished: Boolean(c.finished), dnf: Boolean(c.dnf),
          };
        });
        const myRow = rows.find((r) => r.isPlayer);
        propsRef.current.onFinish({
          rows,
          playerPosition: p.spectator ? 0 : (myRow?.position ?? 0),
          playerBestLap: p.spectator ? null : (myRow?.bestLap ?? null),
          mode: p.mode,
          spectator: !!p.spectator,
          hostId: serverResults.hostId,
        });
        return;
      }
      const entrantByCarId = new Map(cars.map((c, i) => [c.id, p.racers[i].entrantId]));
      const rows = sim.standings().map((c, i) => ({
        name: c.name, color: c.color, isPlayer: c === playerCar && !p.spectator, entrantId: entrantByCarId.get(c.id),
        finishTime: c.finishTime, bestLap: c.bestLapTime,
        deslots: c.deslotCount, collisions: c.collisionCount, penalty: Math.round(c.penaltyTime * 10) / 10,
        position: i + 1, finished: c.finished, dnf: c.dnf,
      }));
      propsRef.current.onFinish({
        rows,
        playerPosition: p.spectator ? 0 : rows.findIndex((r) => r.isPlayer) + 1,
        playerBestLap: p.spectator ? null : playerCar.bestLapTime,
        mode: p.mode,
        spectator: !!p.spectator,
      });
    };

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const now = performance.now();
      let dt = Math.min(0.1, (now - lastT) / 1000);
      lastT = now;
      const paused = propsRef.current.pausedRef.current;
      // Online drop: freeze local prediction (the server AI-drives the car
      // meanwhile) instead of silently driving a divergent local race.
      const frozenOffline = !!p.socket && connectionState !== 'connected';

      // Countdown — frozen while offline (Phase 2): the clock pauses (mount
      // time slides forward by the frozen dt) and sim.start()/engine audio
      // never fire until the rejoin is acked and the sim unfreezes.
      if (!started) {
        if (frozenOffline) {
          raceMountTime += dt * 1000;
        } else {
          const remain = 3.2 - (now - raceMountTime) / 1000;
          countdown = Math.max(0, Math.ceil(remain));
          const beepNow = Math.ceil(remain);
          if (beepNow !== lastBeepInt && (beepNow === 3 || beepNow === 2 || beepNow === 1)) { audio.countBeep(beepNow); lastBeepInt = beepNow; }
          if (remain <= 0 && !paused) {
            started = true;
            sim.start();
            audio.countBeep(0);
            audio.startEngine();
            countdown = 0;
          }
        }
      }

      const inputNow = paused ? { throttle: 0, brake: 0, lane: false, reset: false } : readInput();

      // Manual reset (player)
      if (inputNow.reset && playerCar.deslothed && !paused && !frozenOffline && !p.spectator) {
        if (p.socket?.connected) p.socket.emit('reset-request');
        sim.resetCar(playerCar);
      }

      // While paused, drop queued edges every frame (entry included):
      // a lane/reset pressed before or during pause must not fire stale
      // on resume. Sends stay gated !paused as before (#7 refuted).
      if (paused) clearPendingQueues();
      // While dropped, queued lane/reset edges must not fire stale on reconnect.
      if (frozenOffline) clearPendingQueues();

      // Phase 3: pause entry clears ALL latched input (keyboard, touch holds,
      // queued edges, gamepad edges) — the same rules as blur. Resume resyncs
      // pad edges so a button held through the pause doesn't fire fresh.
      if (paused && !wasPaused) clearLatchedInput();
      if (!paused && wasPaused) resyncPadButtons();
      // On entering pause, tell the server once to go neutral (it also
      // lease-expires stale input after 150ms — this covers the clean case).
      if (paused && !wasPaused && p.socket?.connected && !p.spectator) {
        p.socket.emit('input', { throttle: 0, brake: 0, laneChange: false });
      }
      wasPaused = paused;

      // Online: stream inputs to the authoritative server. Lane edges go
      // out immediately (out-of-band from the 30Hz throttle stream) so a
      // tap can't be lost waiting for the periodic send.
      if (p.socket?.connected && !paused && !p.spectator) {
        if (laneForNet) {
          laneForNet = false;
          sendTimer = 0;
          p.socket.emit('input', { throttle: inputNow.throttle, brake: inputNow.brake, laneChange: true });
        } else {
          sendTimer += dt;
          if (sendTimer >= 1 / 30) {
            sendTimer = 0;
            p.socket.emit('input', { throttle: inputNow.throttle, brake: inputNow.brake, laneChange: false });
          }
        }
      }

      const onlineUi = !!p.socket && !p.spectator;

      // Fixed-step simulation
      if (started && !paused && !frozenOffline && !sim.finished) {
        acc += dt;
        let guard = 0;
        let simLane = laneForSim; // consumed by the first step that actually runs
        while (acc >= STEP && guard++ < 8) {
          const inputs = new Map<string, { throttle: number; brake: number; laneChange: boolean }>();
          cars.forEach((c, i) => {
            if (i === p.playerIndex && !p.spectator) inputs.set(c.id, { throttle: inputNow.throttle, brake: inputNow.brake, laneChange: simLane });
            else {
              const d = aiDrivers.get(c.id);
              inputs.set(c.id, d ? d.drive(sim, c, STEP) : { throttle: 0, brake: 0, laneChange: false });
            }
          });
          sim.step(STEP, inputs);
          if (simLane) { simLane = false; laneForSim = false; }
          acc -= STEP;
        }
        // events → audio + messages + ghost handling
        // Online, deslot/reset UI comes from server snapshots (above), never
        // from local prediction events.
        for (const ev of sim.drainEvents()) {
          if (!onlineUi && ev.type === 'deslot' && ev.carId === playerCar.id) {
            audio.crash();
            message = 'DESLOTTED! R resets now (+3s) — wait for the free auto-reset';
            messageUntil = now + 3500;
          } else if (!onlineUi && ev.type === 'lanechange-blocked' && ev.carId === playerCar.id) {
            message = 'No lane-change crossover here — find the yellow chevrons!';
            messageUntil = now + 2200;
          } else if (!onlineUi && ev.type === 'collision' && (ev.carId === playerCar.id || ev.otherId === playerCar.id)) {
            // Contact intensity scales with how fast the player was
            // travelling (events carry no intensity field).
            audio.thump(0.35 + 0.65 * Math.min(1, playerCar.speed / Math.max(1, playerCar.stats.topSpeed)));
          } else if (!onlineUi && ev.type === 'phasing' && ev.carId === playerCar.id) {
            audio.phasing();
          } else if (!onlineUi && ev.type === 'reset' && ev.carId === playerCar.id) {
            message = 'Back on the slot. Go!';
            messageUntil = now + 1600;
          } else if (ev.type === 'lap' && ev.carId === playerCar.id) {
            audio.beep(false);
            if (p.mode === 'timetrial' && (bestSessionLap === null || ev.lapTime < bestSessionLap)) {
              if (recording.length > 10) {
                bestSessionLap = ev.lapTime;
                propsRef.current.onGhostLap({ trackId: p.track.id, lapTime: ev.lapTime, samples: [...recording] });
              }
            }
            recording = [];
          }
        }

        // ghost recording (player lap) — time trial only
        recordTimer += dt;
        if (p.mode === 'timetrial' && playerCar.lap >= 0 && !playerCar.deslothed && recordTimer >= 0.08) {
          recordTimer = 0;
          const L = spline.length;
          recording.push({
            t: sim.time - playerCar.lapStart,
            s: ((playerCar.s % L) + L) % L,
            lateral: playerCar.lateral,
          });
        }
      }

      const fs = propsRef.current.finishSignal ?? 0;
      if (fs !== lastFinishSignal) {
        lastFinishSignal = fs;
        if (started && p.mode === 'timetrial') finish();
      }
      if (started) {
        // Online finishes are server-authoritative ONLY: the local sim
        // reaching its own finish must never trigger results.
        if ((p.mode === 'online' || p.socket) && serverFinished) finish();
        else if (!p.socket && sim.finished) finish();
      }

      // ── Sync meshes ──
      const gripShake = playerCar.gripRatio > 0.85 && !playerCar.deslothed ? 1 : 0;
      cars.forEach((car, i) => {
        const vis = visuals[i];
        const tumble = tumbles.get(car.id);
        if (car.deslothed) {
          if (!tumble || !tumble.active) {
            const pos = spline.positionAt(car.s, car.lateral);
            const here = spline.sampleAt(car.s);
            const ahead = spline.sampleAt(car.s + 3);
            let ox = ahead.tx - here.tx, oz = ahead.tz - here.tz;
            const ol = Math.hypot(ox, oz) || 1; ox /= ol; oz /= ol;
            const vel = new THREE.Vector3(
              here.tx * car.speed * 0.55 - ox * car.speed * 0.45,
              Math.max(5, car.speed * 0.28),
              here.tz * car.speed * 0.55 - oz * car.speed * 0.45,
            );
            tumbles.set(car.id, {
              vel, active: true, restY: 0.42,
              spin: new THREE.Vector3((Math.random() - 0.5) * 9, (Math.random() - 0.5) * 7, (Math.random() - 0.5) * 9),
            });
            displayPos[i].set(pos.x, pos.y + 0.1, pos.z);
            if (i === p.playerIndex && !p.socket) audio.crash(); // online: crash sound comes from the server flag
          }
        } else if (tumble?.active) {
          tumble.active = false;
        }

        const pos = spline.positionAt(car.s, car.lateral);
        const target = new THREE.Vector3(pos.x, pos.y, pos.z);
        const isTumbling = car.deslothed && tumbles.get(car.id)?.active;
        if (!isTumbling) {
          if (p.mode === 'online' && i !== p.playerIndex) {
            displayPos[i].lerp(target, 1 - Math.exp(-dt * 10));
          } else {
            displayPos[i].copy(target);
          }
          const smp = spline.sampleAt(car.s);
          vis.group.position.copy(displayPos[i]);
          if (gripShake && i === p.playerIndex) {
            vis.group.position.x += (Math.random() - 0.5) * 0.07;
            vis.group.position.z += (Math.random() - 0.5) * 0.07;
          }
          // Heading + drift yaw: a sliding car points nose-in vs the slot.
          vis.group.rotation.y = pos.heading - car.slipAngle * 0.9;
          vis.group.rotation.x = -Math.asin(THREE.MathUtils.clamp(smp.ty, -1, 1));
          const latVel = dt > 0 ? (car.lateral - prevLateral) / Math.max(dt, 1e-4) : 0;
          if (i === p.playerIndex) prevLateral = car.lateral;
          // Roll: lane-change lean + track banking + lean-out of a drift.
          vis.group.rotation.z = THREE.MathUtils.clamp(latVel * -0.045, -0.16, 0.16)
            + smp.bankAngle * 0.9 - car.slipAngle * 0.1
            + (gripShake && i === p.playerIndex ? (Math.random() - 0.5) * 0.05 : 0);
        } else {
          const tb = tumbles.get(car.id)!;
          tb.vel.y -= 32 * dt;
          displayPos[i].addScaledVector(tb.vel, dt);
          if (displayPos[i].y < tb.restY) {
            displayPos[i].y = tb.restY;
            tb.vel.y *= -0.32; tb.vel.x *= 0.6; tb.vel.z *= 0.6;
            tb.spin.multiplyScalar(0.55);
            if (Math.abs(tb.vel.y) < 1.2) { tb.vel.y = 0; tb.spin.multiplyScalar(0.8); }
          }
          vis.group.position.copy(displayPos[i]);
          vis.group.rotation.x += tb.spin.x * dt;
          vis.group.rotation.y += tb.spin.y * dt;
          vis.group.rotation.z += tb.spin.z * dt;
        }

        // wheels
        const spinRate = car.deslothed ? 2 : car.speed / 0.4;
        for (const w of vis.wheels) w.rotation.x += spinRate * dt;
        const aheadH = spline.sampleAt(car.s + 4);
        const curH = spline.sampleAt(car.s);
        let dyaw = Math.atan2(aheadH.tx, aheadH.tz) - Math.atan2(curH.tx, curH.tz);
        while (dyaw > Math.PI) dyaw -= Math.PI * 2;
        while (dyaw < -Math.PI) dyaw += Math.PI * 2;
        for (const a of vis.frontAxles) a.rotation.y = THREE.MathUtils.clamp(dyaw * 1.6, -0.45, 0.45);

        // Phased (anti-grief) cars render translucent and flickering.
        const phased = car.phaseTimer > 0;
        for (const rec of visualMaterials[i]) {
          if (phased) {
            rec.mat.transparent = true;
            rec.mat.depthWrite = false;
            rec.mat.opacity = rec.opacity * (0.35 + 0.3 * Math.abs(Math.sin(now * 0.02 + i * 1.7)));
          } else {
            rec.mat.opacity = rec.opacity;
            rec.mat.transparent = rec.transparent;
            rec.mat.depthWrite = true;
          }
        }
      });

      // ── Ghost playback ──
      if (ghostVisual && p.ghost) {
        const tLap = playerCar.lap >= 0 ? sim.time - playerCar.lapStart : 0;
        const tt = tLap % Math.max(0.001, p.ghost.lapTime);
        const samples = p.ghost.samples;
        let lo = 0, hi = samples.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (samples[mid].t <= tt) lo = mid + 1; else hi = mid; }
        const idx = Math.max(0, Math.min(samples.length - 1, lo));
        const smp = samples[idx];
        if (playerCar.lap >= 0 && started) {
          ghostVisual.group.visible = true;
          const pos = spline.positionAt(smp.s, smp.lateral);
          ghostVisual.group.position.set(pos.x, pos.y + 0.05, pos.z);
          ghostVisual.group.rotation.y = pos.heading;
          ghostVisual.group.rotation.x = 0;
          ghostVisual.group.rotation.z = spline.sampleAt(smp.s).bankAngle * 0.9;
        } else ghostVisual.group.visible = false;
      }

      // ── Camera ──
      const camMode = CAMERA_ORDER[camIdxRef.current];
      // Spectators have no car of their own, so the new modes follow the
      // leader for them (as `leader` mode always does); drivers follow theirs.
      const followLeader = camMode === 'leader'
        || (!!p.spectator && (camMode === 'table' || camMode === 'cinematic' || camMode === 'reverse'));
      const focusCar = followLeader ? sim.standings()[0] : playerCar;
      const fIdx = cars.indexOf(focusCar);
      const fPos = displayPos[fIdx] ?? displayPos[p.playerIndex];
      const fSmp = spline.sampleAt(focusCar.s);
      const tangent = new THREE.Vector3(fSmp.tx, fSmp.ty, fSmp.tz).normalize();
      const perp = new THREE.Vector3(fSmp.px, 0, fSmp.pz).normalize();
      const focusSpeedRatio = THREE.MathUtils.clamp(focusCar.speed / Math.max(1, focusCar.stats.topSpeed), 0, 1);
      let desired: THREE.Vector3, look: THREE.Vector3, stiffness: number;
      let targetFov = 55;
      if (camMode === 'driver') {
        desired = fPos.clone().addScaledVector(perp, -focusCar.lateral * 0.4).add(new THREE.Vector3(0, 1.9, 0)).addScaledVector(tangent, -1.5);
        look = fPos.clone().addScaledVector(tangent, 24).add(new THREE.Vector3(0, 1.2, 0));
        stiffness = 30;
        visuals[p.playerIndex].group.visible = camMode !== 'driver';
      } else {
        visuals[p.playerIndex].group.visible = true;
        if (camMode === 'table') {
          // Side-of-table: perpendicular from the car, on the outside of the
          // track relative to its centroid, pulling back with speed (9u→22u).
          const dist = 9 + (22 - 9) * focusSpeedRatio;
          const radialDot = perp.x * (fPos.x - trackCentroid.x) + perp.z * (fPos.z - trackCentroid.z);
          const sideSign = radialDot >= 0 ? 1 : -1;
          desired = fPos.clone().addScaledVector(perp, sideSign * dist).add(new THREE.Vector3(0, 2.8, 0));
          look = fPos.clone().addScaledVector(tangent, 6).add(new THREE.Vector3(0, 1, 0));
          stiffness = 3.8;
        } else if (camMode === 'cinematic') {
          // Slow orbit around the focus car; radius and FOV widen with speed.
          cineAngle += dt * 0.2;
          const radius = 12 + 7 * focusSpeedRatio;
          const height = 4.2 + 1.8 * focusSpeedRatio;
          desired = fPos.clone()
            .addScaledVector(tangent, Math.cos(cineAngle) * radius)
            .addScaledVector(perp, Math.sin(cineAngle) * radius)
            .add(new THREE.Vector3(0, height, 0));
          look = fPos.clone().addScaledVector(tangent, 2).add(new THREE.Vector3(0, 1, 0));
          stiffness = 1.8;
          targetFov = 55 + 10 * focusSpeedRatio;
        } else if (camMode === 'reverse') {
          // Mounted ahead of the car on its tangent, looking back at it so
          // trailing traffic and incidents behind are visible.
          desired = fPos.clone().addScaledVector(tangent, 10).add(new THREE.Vector3(0, 3.4, 0));
          look = fPos.clone().addScaledVector(tangent, -4).add(new THREE.Vector3(0, 1, 0));
          stiffness = 4.2;
        } else {
          const dist = camMode === 'chase' ? 10.5 : camMode === 'broadcast' ? 15.5 : 17;
          const height = camMode === 'chase' ? 4.2 : 8.6;
          const side = camMode === 'chase' ? 0 : 4.6;
          desired = fPos.clone().addScaledVector(tangent, -dist).addScaledVector(perp, side).add(new THREE.Vector3(0, height + fSmp.y * 0.35, 0));
          look = fPos.clone().addScaledVector(tangent, camMode === 'chase' ? 12 : 7.5).add(new THREE.Vector3(0, 1, 0));
          stiffness = camMode === 'chase' ? 5.5 : 2.6;
        }
      }
      if (gripShake && camMode !== 'driver') {
        desired.x += (Math.random() - 0.5) * 0.25;
        desired.y += (Math.random() - 0.5) * 0.18;
      }
      camPos.lerp(desired, 1 - Math.exp(-dt * stiffness));
      camLook.lerp(look, 1 - Math.exp(-dt * (stiffness + 4)));
      camera.position.copy(camPos);
      camera.lookAt(camLook);
      if (Math.abs(camera.fov - targetFov) > 0.01) {
        camera.fov = targetFov;
        camera.updateProjectionMatrix();
      }

      // ── Audio ── (silent while paused: no motor, no joint clicks)
      if (started && !finishedSent && !paused && !frozenOffline) {
        const ratio = playerCar.speed / Math.max(1, playerCar.stats.topSpeed);
        audio.updateMotor(Math.min(1, ratio), playerCar.throttle, true);
        audio.updateSkid(playerCar.speed > 8 ? playerCar.drift : 0);
        clickAcc += playerCar.speed * dt;
        // Distance-tied (one click-clack per 16u travelled, overshoot kept
        // so the spacing stays exact at any frame rate), intensity by speed.
        if (clickAcc > 16 && !playerCar.deslothed) { clickAcc -= 16; audio.clickClack(0.25 + ratio * 0.55); }
      } else {
        clickAcc = 0;
        audio.updateMotor(0, 0, false);
        audio.updateSkid(0);
      }

      // ── HUD (throttled) ──
      hudTimer += dt;
      if (hudTimer >= 0.08) {
        hudTimer = 0;
        const localStandings = sim.standings();
        const standings = (p.socket && serverStandings)
          ? (() => { const o = serverStandings.map((id) => cars.find((c) => c.id === id)).filter((c) => c !== undefined) as typeof cars; return o.length === cars.length ? o : localStandings; })()
          : localStandings;
        const leaderProg = sim.totalProgress(standings[0]);
        const L = spline.length;
        propsRef.current.onHud({
          speedKmh: Math.round(playerCar.speed * 12),
          speedRatio: Math.min(1, playerCar.speed / Math.max(1, playerCar.stats.topSpeed)),
          throttle: inputNow.throttle, brake: inputNow.brake,
          gripRatio: playerCar.gripRatio,
          slipAngle: playerCar.slipAngle, drift: playerCar.drift,
          inLaneZone: spline.inLaneZone(playerCar.s),
          inPitZone: spline.inPitZone(playerCar.s),
          pitDone: playerCar.pitDone,
          deslothed: onlineUi ? serverDeslothed : playerCar.deslothed,
          deslotTimer: onlineUi ? (serverDeslothed ? (performance.now() - serverDeslotSince) / 1000 : 0) : playerCar.deslotTimer,
          phasing: playerCar.phaseTimer > 0,
          lap: Math.min(p.laps, Math.max(1, playerCar.lap + 1)),
          laps: p.laps,
          position: standings.indexOf(playerCar) + 1,
          racerCount: cars.length,
          raceTime: sim.time,
          lapTime: playerCar.lap >= 0 ? sim.time - playerCar.lapStart : 0,
          bestLap: playerCar.bestLapTime, lastLap: playerCar.lastLapTime,
          countdown: started ? 0 : countdown,
          message: now < messageUntil ? message : null,
          weather: p.weather,
          penaltyTime: playerCar.penaltyTime,
          cameraMode: camMode,
          connectionState,
          connectionError,
          rejoinFailed,
          gamepadConnected: typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
            && navigator.getGamepads().some((g) => g !== null),
          standings: standings.map((c) => ({
            name: c.name, color: c.color, isPlayer: c === playerCar && !p.spectator,
            finished: c.finished,
            lapLabel: c.finished ? 'FIN' : c.dnf ? 'DNF' : `L${Math.min(p.laps, Math.max(1, c.lap + 1))}`,
            progress: (((c.s % L) + L) % L) / L,
            gapSeconds: c === standings[0] || c.finished ? null : Math.max(0, (leaderProg - sim.totalProgress(c)) / Math.max(6, c.speed)),
          })),
        });
      }

      renderer.render(scene, camera);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', downHandler);
      window.removeEventListener('keyup', upHandler);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (p.socket) {
        p.socket.off('connect', onConnect);
        p.socket.off('disconnect', onDisconnect);
        p.socket.off('connect_error', onConnectError);
        p.socket.off('room-rejoined', onRoomRejoined);
        p.socket.off('error-msg', onErrorMsg);
        p.socket.off('snapshot', onSnapshot);
        p.socket.off('race-finished', onRaceFinished);
      }
      clearRejoinTimer();
      clearAutoRetry();
      rejoinRetryRef.current = () => {};
      ro.disconnect();
      audio.stopEngine();
      // Material.dispose() does not dispose textures — collect maps
      // (shared ones once) or every restart leaks GPU textures.
      const textures = new Set<THREE.Texture>();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        const mats = Array.isArray(mat) ? mat : mat ? [mat] : [];
        for (const m of mats) {
          const map = (m as { map?: THREE.Texture | null }).map;
          if (map) textures.add(map);
          m.dispose();
        }
      });
      textures.forEach((t) => t.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div ref={mountRef} style={{ position: 'absolute', inset: 0 }} />;
}
