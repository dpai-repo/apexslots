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
  spectator?: boolean;
  externalInput: React.MutableRefObject<ExternalInput>;
  pausedRef: React.MutableRefObject<boolean>;
  cameraSignal: number;
  finishSignal?: number; // bump to end a time-trial session on demand
  muted: boolean;
  onHud: (h: HudState) => void;
  onFinish: (r: RaceResults) => void;
  onGhostLap: (g: GhostLap) => void;
}

const CAMERA_ORDER: CameraMode[] = ['broadcast', 'chase', 'driver', 'leader'];

export default function GameCanvas(props: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const camIdxRef = useRef(0);
  const lastCamSignal = useRef(props.cameraSignal);

  useEffect(() => {
    if (propsRef.current.cameraSignal !== lastCamSignal.current) {
      lastCamSignal.current = propsRef.current.cameraSignal;
      camIdxRef.current = (camIdxRef.current + 1) % CAMERA_ORDER.length;
    }
  }, [props.cameraSignal]);

  useEffect(() => {
    const p = propsRef.current;
    const mount = mountRef.current;
    if (!mount) return;

    audio.setMuted(p.muted);
    audio.ensure();

    // ── World ──
    const spline = new TrackSpline(p.track);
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
      if (e.code === 'KeyC') camIdxRef.current = (camIdxRef.current + 1) % CAMERA_ORDER.length;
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
    const readInput = () => {
      const ext = p.externalInput.current;
      const throttle = Math.max(ext.throttle, keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0);
      const brake = Math.max(ext.brake, keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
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
      p.socket.on('snapshot', onSnapshot);
      p.socket.on('race-finished', onRaceFinished);
      // If we joined (spectating) a room that already finished, the replay
      // may have raced this mount — ask the server to re-send results.
      p.socket.emit('request-results');
    }

    // ── Countdown ──
    const raceMountTime = performance.now();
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
            deslots: Number(c.deslotCount ?? 0), penalty: Math.round(Number(c.penaltyTime ?? 0) * 10) / 10,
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
      const rows = sim.standings().map((c, i) => ({
        name: c.name, color: c.color, isPlayer: c === playerCar && !p.spectator,
        finishTime: c.finishTime, bestLap: c.bestLapTime,
        deslots: c.deslotCount, penalty: Math.round(c.penaltyTime * 10) / 10,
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

      // Countdown
      if (!started) {
        const remain = 3.2 - (now - raceMountTime) / 1000;
        countdown = Math.max(0, Math.ceil(remain));
        const beepNow = Math.ceil(remain);
        if (beepNow !== lastBeepInt && beepNow >= 1 && beepNow <= 3) { audio.beep(false); lastBeepInt = beepNow; }
        if (remain <= 0 && !paused) {
          started = true;
          sim.start();
          audio.beep(true);
          audio.startEngine();
          countdown = 0;
        }
      }

      const inputNow = paused ? { throttle: 0, brake: 0, lane: false, reset: false } : readInput();

      // Manual reset (player)
      if (inputNow.reset && playerCar.deslothed && !paused && !p.spectator) {
        if (p.socket) p.socket.emit('reset-request');
        sim.resetCar(playerCar);
      }

      // On entering pause, tell the server once to go neutral (it also
      // lease-expires stale input after 150ms — this covers the clean case).
      if (paused && !wasPaused && p.socket && !p.spectator) {
        p.socket.emit('input', { throttle: 0, brake: 0, laneChange: false });
      }
      wasPaused = paused;

      // Online: stream inputs to the authoritative server. Lane edges go
      // out immediately (out-of-band from the 30Hz throttle stream) so a
      // tap can't be lost waiting for the periodic send.
      if (p.socket && !paused && !p.spectator) {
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
      if (started && !paused && !sim.finished) {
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
      const focusCar = camMode === 'leader' ? sim.standings()[0] : playerCar;
      const fIdx = cars.indexOf(focusCar);
      const fPos = displayPos[fIdx] ?? displayPos[p.playerIndex];
      const fSmp = spline.sampleAt(focusCar.s);
      const tangent = new THREE.Vector3(fSmp.tx, fSmp.ty, fSmp.tz).normalize();
      const perp = new THREE.Vector3(fSmp.px, 0, fSmp.pz).normalize();
      let desired: THREE.Vector3, look: THREE.Vector3, stiffness: number;
      if (camMode === 'driver') {
        desired = fPos.clone().addScaledVector(perp, -focusCar.lateral * 0.4).add(new THREE.Vector3(0, 1.9, 0)).addScaledVector(tangent, -1.5);
        look = fPos.clone().addScaledVector(tangent, 24).add(new THREE.Vector3(0, 1.2, 0));
        stiffness = 30;
        visuals[p.playerIndex].group.visible = camMode !== 'driver';
      } else {
        visuals[p.playerIndex].group.visible = true;
        const dist = camMode === 'chase' ? 10.5 : camMode === 'broadcast' ? 15.5 : 17;
        const height = camMode === 'chase' ? 4.2 : 8.6;
        const side = camMode === 'chase' ? 0 : 4.6;
        desired = fPos.clone().addScaledVector(tangent, -dist).addScaledVector(perp, side).add(new THREE.Vector3(0, height + fSmp.y * 0.35, 0));
        look = fPos.clone().addScaledVector(tangent, camMode === 'chase' ? 12 : 7.5).add(new THREE.Vector3(0, 1, 0));
        stiffness = camMode === 'chase' ? 5.5 : 2.6;
      }
      if (gripShake && camMode !== 'driver') {
        desired.x += (Math.random() - 0.5) * 0.25;
        desired.y += (Math.random() - 0.5) * 0.18;
      }
      camPos.lerp(desired, 1 - Math.exp(-dt * stiffness));
      camLook.lerp(look, 1 - Math.exp(-dt * (stiffness + 4)));
      camera.position.copy(camPos);
      camera.lookAt(camLook);

      // ── Audio ── (silent while paused: no motor, no joint clicks)
      if (started && !finishedSent && !paused) {
        const ratio = playerCar.speed / Math.max(1, playerCar.stats.topSpeed);
        audio.updateMotor(Math.min(1, ratio), playerCar.throttle, true);
        audio.updateSkid(playerCar.speed > 8 ? playerCar.drift : 0);
        clickAcc += playerCar.speed * dt;
        if (clickAcc > 16 && !playerCar.deslothed) { clickAcc = 0; audio.clickClack(0.25 + ratio * 0.55); }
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
          deslothed: onlineUi ? serverDeslothed : playerCar.deslothed,
          deslotTimer: onlineUi ? (serverDeslothed ? (performance.now() - serverDeslotSince) / 1000 : 0) : playerCar.deslotTimer,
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
      if (p.socket) { p.socket.off('snapshot', onSnapshot); p.socket.off('race-finished', onRaceFinished); }
      ro.disconnect();
      audio.stopEngine();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else mat?.dispose();
      });
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div ref={mountRef} style={{ position: 'absolute', inset: 0 }} />;
}
