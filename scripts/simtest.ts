// Headless checks: official tracks validate, AI can complete laps,
// full-throttle driving deslots, lane zones gate lane changes.
import { officialTracks, starterTrack, templateTracks, makeTrack, piece, planFinish, validateTrack, validateTrackShape, walkSequence, withPitLane, reverseTrack, findCrossings, catalogByKey, isKnownKind, solve3, CATALOG, LEGACY_CATALOG, LEVEL_HEIGHT, MIN_LAP_LENGTH, doubleBackPieces, type ControlPoint, type TrackDefinition } from '../shared/trackModel.js';
import { decodeShare, encodeShare, glyphGeom } from '../src/screens/Editor.js';
import * as trackModelModule from '../shared/trackModel.js';
import { TrackSpline, fullValidation, laneCurvatureFor, LANE_OFFSET } from '../shared/spline.js';
import { RaceSim, STOCK_STATS, statsForLevels, statsForLoadout, PIT_SPEED_LIMIT, PIT_PENALTY_TIME, WEATHER_GRIP } from '../shared/sim.js';
import { cleanRacingBonus, CLEAN_RACING_BONUS } from '../src/game/rewards.js';
import { CAMERA_ORDER, CHASE_CAMERA_INDEX, nextCameraIndex } from '../src/game/camera.js';
import { applyGamepadDeadzone, GAMEPAD_DEADZONE } from '../src/game/gamepad.js';
import { AUDIO_PRESETS, ACTIVE_AUDIO_PRESET } from '../src/game/audioPresets.js';
import type { RaceResultRow } from '../src/game/types.js';
import { GP_ROUNDS, GP_PURSE, createChampionship, applyRoundResult, championshipStandings, sanitizeChampionship, pointsForPosition, purseForPosition, playerChampionshipPosition, PLAYER_ENTRANT_ID } from '../shared/championship.js';
import { loadSave, persistSave, defaultSave, pruneStep, adoptPersistResult, mintOwnerId, SAVE_FAILURE_TOAST, MAX_DRIVER_NAME } from '../src/store/save.js';
import { AiDriver } from '../shared/ai.js';

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name} ${extra}`);
  if (!cond) failures++;
};

const tracks = [...officialTracks(), starterTrack()];
for (const t of tracks) {
  const v = fullValidation(t);
  check(`validate ${t.name}`, v.ok, v.ok ? `len=${Math.round(v.lapLength)} tightest=${v.tightestRadius.toFixed(1)}` : v.issues.join('; '));
}
for (const t of templateTracks()) {
  const v = fullValidation(t);
  check(`validate template ${t.name}`, v.ok, v.ok ? '' : v.issues.join('; '));
}

// Phase 4 Step 1: every official carries a pit section (zero-geometry swap),
// while templates/starter reuse the untouched builders and stay pit-free.
for (const t of officialTracks()) {
  const spline = new TrackSpline(t);
  check(`official has pit zone: ${t.name}`, spline.pitZones.length >= 1 && t.pieces.some((p) => p.kind === 'pit-straight'),
    JSON.stringify(spline.pitZones.map((z) => [Math.round(z.start), Math.round(z.end)])));
}
check('templates/starter unchanged (no pit piece)', ![...templateTracks(), starterTrack()].some((t) => t.pieces.some((p) => p.kind === 'pit-straight')));
{
  const swapped = withPitLane([piece('starting-straight'), piece('straight'), piece('straight-half'), piece('curve-r2-45')]);
  check('withPitLane swaps first half-straight after the start straight', swapped[2].kind === 'pit-straight' && swapped.length === 4);
  const split = withPitLane([piece('starting-straight'), piece('straight'), piece('curve-r2-45')]);
  check('withPitLane fallback splits a full straight (same total length)', split.length === 4 && split[1].kind === 'pit-straight' && split[2].kind === 'straight-half');
}

// Elastic closure: Banks GP's nominal 19.2u gap is flexed shut (banked-most).
{
  const banks = officialTracks().find((t) => t.id === 'official-banks-gp')!;
  const w = walkSequence(banks);
  check('elastic closure flexes Banks GP shut', w.elasticApplied && w.elasticFlexDeg > 3 && w.elasticFlexDeg <= 15 && w.closureError <= 2,
    `nominal=${w.nominalClosureError.toFixed(1)} residual=${w.closureError.toFixed(2)} flex=${w.elasticFlexDeg.toFixed(1)}°`);
}

// Start heading: rotating the whole layout 90° keeps it valid & same length.
{
  const base = officialTracks()[0];
  const rotated = { ...base, startHeadingDeg: 90 };
  const w = walkSequence(rotated);
  const v = validateTrack(rotated);
  check('startHeading 90° validates', v.ok && Math.abs(w.headingErrorDeg) < 1.5, `headingErr=${w.headingErrorDeg.toFixed(2)} gap=${w.closureError.toFixed(2)}`);
  const s0 = new TrackSpline(base).length;
  const s1 = new TrackSpline(rotated).length;
  check('startHeading preserves lap length', Math.abs(s1 - s0) < 15, `${s0.toFixed(0)} vs ${s1.toFixed(0)}`);
}

// Starting grid: slots form behind the line (s=0 at the C168 tail) at the
// original 5u spacing — front rows on the starting straight, never wrapped
// onto the corner before it. Back rows of a full grid may spill past it.
for (const t of officialTracks()) {
  const spline = new TrackSpline(t);
  const sim = new RaceSim(spline, { laps: 1, weather: 'dry', pitRule: false });
  const L = spline.length;
  let ok = true;
  for (let i = 0; i < 6; i++) {
    const car = sim.addCar(`G${i}`, '#888', STOCK_STATS, true, i);
    const behind = L - (((car.s % L) + L) % L);
    if (behind < 1 || behind > 31.5 || car.lap !== -1) ok = false;
    if (i < 3 && (behind > 16.5 || spline.curvatureAt(car.s) > 0.045)) ok = false; // front rows on C168
  }
  check(`grid sits on starting straight: ${t.name}`, ok);
}

// Banking: signed curvature exists both ways; bank angle is smooth & bounded.
{
  const spline = new TrackSpline(officialTracks()[0]);
  let maxK = 0, minK = 0, maxBank = 0, maxStep = 0;
  let prevBank = spline.samples[0].bankAngle;
  for (const s of spline.samples) {
    maxK = Math.max(maxK, s.signedCurvature);
    minK = Math.min(minK, s.signedCurvature);
    maxBank = Math.max(maxBank, Math.abs(s.bankAngle));
    maxStep = Math.max(maxStep, Math.abs(s.bankAngle - prevBank));
    prevBank = s.bankAngle;
  }
  check('signed curvature both signs', maxK > 0.04 && minK < -0.04, `+${maxK.toFixed(3)}/${minK.toFixed(3)}`);
  check('banking present, bounded, smooth (no joint steps)', maxBank > 0.06 && maxBank <= 0.19 && maxStep < 0.02,
    `maxBank=${(maxBank * 57.3).toFixed(1)}° maxStep=${(maxStep * 57.3).toFixed(2)}°`);
}

for (const t of officialTracks()) {
  const spline = new TrackSpline(t);
  const sim = new RaceSim(spline, { laps: 2, weather: 'dry', pitRule: false });
  const drivers = new Map<string, AiDriver>();
  for (let i = 0; i < 6; i++) {
    const car = sim.addCar(`AI${i}`, '#888', statsForLevels(2, 2, 2, 2), true, i);
    drivers.set(car.id, new AiDriver(0.85));
  }
  sim.start();
  const dt = 1 / 60;
  let steps = 0;
  while (!sim.finished && steps < 60 * 300) {
    const inputs = new Map([...drivers.entries()].map(([id, d]) => {
      const car = sim.cars.find((c) => c.id === id)!;
      return [id, d.drive(sim, car, dt)];
    }));
    sim.step(dt, inputs);
    steps++;
  }
  const finished = sim.cars.every((c) => c.finished);
  check(`AI finishes 2 laps: ${t.name}`, finished, `time=${sim.time.toFixed(1)}s deslots=${sim.cars.map((c) => c.deslotCount).join(',')}`);
  check(`AI never requests a blocked lane change: ${t.name}`, sim.events.filter((e) => e.type === 'lanechange-blocked').length === 0,
    `blocked=${sim.events.filter((e) => e.type === 'lanechange-blocked').length}`);
  check(`AI no stuck cars: ${t.name}`, !sim.cars.some((c) => c.speed < 0.1 && !c.finished && !c.deslothed), '');
  check(`AI collision counts bounded: ${t.name}`, sim.cars.every((c) => c.collisionCount <= 20),
    `collisions=${sim.cars.map((c) => c.collisionCount).join(',')}`);
}

// Phase 4 GP config: 6-AI races under the pit rule finish on every official,
// every AI banks its one compliant pass (pitDone) and pays no pit penalty.
for (const t of officialTracks()) {
  const spline = new TrackSpline(t);
  const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: true });
  const drivers = new Map<string, AiDriver>();
  for (let i = 0; i < 6; i++) {
    const car = sim.addCar(`AI${i}`, '#888', statsForLevels(2, 2, 2, 2), true, i);
    drivers.set(car.id, new AiDriver(0.85, 12345 + i * 9973));
  }
  sim.start();
  const dt = 1 / 60;
  let steps = 0;
  while (!sim.finished && steps < 60 * 300) {
    const inputs = new Map([...drivers.entries()].map(([id, d]) => {
      const car = sim.cars.find((c) => c.id === id)!;
      return [id, d.drive(sim, car, dt)];
    }));
    sim.step(dt, inputs);
    steps++;
  }
  check(`GP-config AI finishes 3 laps: ${t.name}`, sim.cars.every((c) => c.finished), `time=${sim.time.toFixed(1)}s`);
  check(`GP-config: every AI pitDone, no pit penalty: ${t.name}`,
    sim.cars.every((c) => c.pitDone && !c.pitPenalized && c.penaltyTime === 0),
    sim.cars.map((c) => `${c.pitDone ? 'done' : 'MISS'} pen=${c.penaltyTime}`).join(' '));
}

// Full throttle everywhere should deslot in the first tight corner.
{
  const spline = new TrackSpline(officialTracks()[0]);
  const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
  const car = sim.addCar('Maniac', '#f00', STOCK_STATS, false, 0);
  sim.start();
  let deslothed = false;
  let maxDrift = 0;
  for (let i = 0; i < 60 * 30; i++) {
    sim.step(1 / 60, new Map([[car.id, { throttle: 1, brake: 0, laneChange: false }]]));
    maxDrift = Math.max(maxDrift, car.drift);
    if (car.deslothed) { deslothed = true; break; }
  }
  check('full-throttle deslots', deslothed, `speed=${car.speed.toFixed(1)} gripRatio=${car.gripRatio.toFixed(2)}`);
  check('slip angle develops before deslot', maxDrift > 0.2, `maxDrift=${maxDrift.toFixed(2)}`);
}

// Beginner-friendliness + upgrade scaling (playtest tuning): a low-skill
// driver on a stock car completes laps without binning it, and upgrade
// levels buy clearly felt pace (grip/top-speed deltas per level).
{
  const spline = new TrackSpline(officialTracks()[0]);
  const sim = new RaceSim(spline, { laps: 2, weather: 'dry', pitRule: false });
  const car = sim.addCar('Newbie', '#0f0', statsForLevels(0, 0, 0, 0), false, 0);
  const drv = new AiDriver(0.35);
  sim.start();
  let steps = 0;
  while (!sim.finished && steps < 60 * 300) {
    sim.step(1 / 60, new Map([[car.id, drv.drive(sim, car, 1 / 60)]]));
    steps++;
  }
  check('beginner proxy completes 2 laps cleanly', car.finished && car.deslotCount <= 1, `deslots=${car.deslotCount} t=${sim.time.toFixed(1)}`);
  const s0 = statsForLevels(0, 0, 0, 0), s2 = statsForLevels(2, 2, 2, 2), s10 = statsForLevels(10, 10, 10, 10);
  check('upgrades buy felt pace', s10.grip - s0.grip >= 17 && s10.topSpeed >= 47 && s2.grip > s0.grip + 3,
    `grip ${s0.grip}->${s2.grip}->${s10.grip}, top ${s0.topSpeed}->${s10.topSpeed}`);
}

// Physics plan Phase 4: per-lane curvature sign, panic-brake deslot on a
// C156 entry, and clean Level 1 / Level 10 laps (brake-before-corner +
// lift-off recovery) on the three named circuits.
{
  const spline = new TrackSpline(officialTracks()[0]);
  let rightS = -1, leftS = -1;
  spline.samples.forEach((s, i) => {
    if (rightS < 0 && s.signedCurvature > 0.06) rightS = i * spline.spacing;
    if (leftS < 0 && s.signedCurvature < -0.06) leftS = i * spline.spacing;
  });
  const laneOk = rightS >= 0 && leftS >= 0
    && spline.laneCurvatureAt(rightS, 1.9) > spline.curvatureAt(rightS)
    && spline.laneCurvatureAt(rightS, -1.9) < spline.curvatureAt(rightS)
    && Math.abs(spline.laneCurvatureAt(leftS, -1.9)) > Math.abs(spline.laneCurvatureAt(leftS, 1.9));
  check('per-lane curvature: inside lane tighter both directions', laneOk,
    `R@ ${rightS.toFixed(0)}: in=${spline.laneCurvatureAt(rightS, 1.9).toFixed(3)} c=${spline.curvatureAt(rightS).toFixed(3)} out=${spline.laneCurvatureAt(rightS, -1.9).toFixed(3)}`);

  // Panic brake AFTER C156 entry: friction circle shrinks grip -> deslot.
  const banks = officialTracks().find((t) => t.id === 'official-banks-gp')!;
  const bSpline = new TrackSpline(banks);
  const bSim = new RaceSim(bSpline, { laps: 3, weather: 'dry', pitRule: false });
  // Explicit test car (~old stock grip 24): the canonical STOCK car now has
  // grip 18 and scrubs so much speed before the corner that panic-braking
  // stops it in time instead of deslotting — either way the friction-circle
  // mechanic is what this check isolates, at a grip where entry is flat-out.
  const bCar = bSim.addCar('Panic', '#f00', statsForLevels(2, 2, 2, 2), false, 0);
  bSim.start();
  let panicked = false, panicDeslothed = false;
  for (let i = 0; i < 60 * 20 && !panicDeslothed; i++) {
    if (!panicked && bSpline.curvatureAt(bCar.s) > 0.09) panicked = true; // C156 entry reached flat-out
    bSim.step(1 / 60, new Map([[bCar.id, panicked ? { throttle: 0, brake: 1, laneChange: false } : { throttle: 1, brake: 0, laneChange: false }]]));
    if (bCar.deslothed) panicDeslothed = true;
  }
  check('panic brake after C156 entry deslots (friction circle)', panicked && panicDeslothed,
    `panicked=${panicked} speed=${bCar.speed.toFixed(1)} grip=${bCar.gripRatio.toFixed(2)}`);

  // Clean laps at Level 1 and Level 10 on Doubled Oval / Banks GP / Paperclip.
  for (const trackId of ['official-doubled-oval', 'official-banks-gp', 'official-paperclip-chicane']) {
    const t = officialTracks().find((x) => x.id === trackId)!;
    for (const lvl of [1, 10]) {
      const sim = new RaceSim(new TrackSpline(t), { laps: 2, weather: 'dry', pitRule: false });
      const car = sim.addCar(`L${lvl}`, '#888', statsForLevels(lvl, lvl, lvl, lvl), true, 0);
      const drv = new AiDriver(0.65);
      sim.start();
      let steps = 0;
      while (!sim.finished && steps < 60 * 400) {
        sim.step(1 / 60, new Map([[car.id, drv.drive(sim, car, 1 / 60)]]));
        steps++;
      }
      check(`clean laps ${t.name} level ${lvl}`, car.finished && car.deslotCount <= 1, `deslots=${car.deslotCount} t=${sim.time.toFixed(1)}`);
    }
  }
}

// Surgical low-speed package (balance-test lock-in): guide-pin assist below
// 11 u/s keeps a crawling starter car under the limit inside a C156, and
// lifting off doubles deslot-energy recovery between linked corners.
{
  const banks = officialTracks().find((t) => t.id === 'official-banks-gp')!;
  const spline = new TrackSpline(banks);
  let crawlS = -1, bestK = 0;
  spline.samples.forEach((s, i) => {
    if (s.curvature > 0.14) {
      const k = Math.abs(spline.laneCurvatureAt(i * spline.spacing, 1.9));
      if (k > bestK) { bestK = k; crawlS = i * spline.spacing; }
    }
  });
  const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
  const car = sim.addCar('Crawler', '#f00', statsForLevels(0, 0, 0, 0), false, 0);
  car.s = crawlS; car.lap = 0; car.lane = 1; car.fromLane = 1; car.lateral = 1.9; car.speed = 9;
  sim.start();
  sim.step(1 / 60, new Map([[car.id, { throttle: 0, brake: 0, laneChange: false }]]));
  check('low-speed pin assist: crawl in C156 inside lane under limit', car.gripRatio < 1 && !car.deslothed,
    `kLane=${bestK.toFixed(3)} gripRatio=${car.gripRatio.toFixed(2)}`);

  const mkRecoverSim = (throttle: number) => {
    const s2 = new RaceSim(new TrackSpline(officialTracks()[0]), { laps: 3, weather: 'dry', pitRule: false });
    const c = s2.addCar('Rec', '#0f0', statsForLevels(0, 0, 0, 0), false, 0);
    c.s = 30; c.lap = 0; c.speed = 10; c.deslotEnergy = 2;
    s2.start();
    for (let i = 0; i < 6; i++) s2.step(1 / 60, new Map([[c.id, { throttle, brake: 0, laneChange: false }]]));
    return c.deslotEnergy;
  };
  const lifted = mkRecoverSim(0), powered = mkRecoverSim(0.5);
  check('lift-off doubles deslot-energy recovery', lifted <= 0.85 && powered >= 1.3, `lifted=${lifted.toFixed(2)} powered=${powered.toFixed(2)}`);
}

// totalProgress continuity at the first crossing: the leader's progress
// must pass smoothly through 0, not jump by a whole lap (gap HUD bug).
{
  const spline = new TrackSpline(officialTracks()[0]);
  const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
  const car = sim.addCar('Prog', '#888', STOCK_STATS, false, 0);
  const L = spline.length;
  car.s = L - 1; car.lap = -1;
  const before = sim.totalProgress(car);
  car.s = L + 1; car.lap = 0;
  const after = sim.totalProgress(car);
  check('totalProgress continuous across first line crossing', Math.abs((after - before) - 2) < 0.01 && before < 0 && after > 0,
    `before=${before.toFixed(2)} after=${after.toFixed(2)}`);
  check('catalog palette includes a pit piece', CATALOG.some((c) => c.zone === 'pit'));
}

// Finished cars are frozen: after the finish is stamped, lap/best-lap/
// deslot/penalty state must never move again — and a DNF car lets the
// race complete instead of blocking it forever.
{
  const spline = new TrackSpline(officialTracks()[0]);
  const sim = new RaceSim(spline, { laps: 1, weather: 'dry', pitRule: false });
  const fast = sim.addCar('Fast', '#f00', statsForLevels(10, 10, 10, 10), true, 0);
  const slow = sim.addCar('Slow', '#00f', STOCK_STATS, false, 1);
  const drv = new AiDriver(0.9);
  sim.start();
  const dt = 1 / 60;
  let frozen: { lap: number; best: number | null; finish: number | null; deslots: number; pen: number } | null = null;
  let immutable = true;
  for (let i = 0; i < 60 * 90; i++) {
    sim.step(dt, new Map([[fast.id, drv.drive(sim, fast, dt)], [slow.id, { throttle: 0, brake: 0, laneChange: false }]]));
    if (fast.finished && !frozen) {
      frozen = { lap: fast.lap, best: fast.bestLapTime, finish: fast.finishTime, deslots: fast.deslotCount, pen: fast.penaltyTime };
    } else if (frozen) {
      if (fast.lap !== frozen.lap || fast.bestLapTime !== frozen.best || fast.finishTime !== frozen.finish || fast.deslotCount !== frozen.deslots || fast.penaltyTime !== frozen.pen) immutable = false;
    }
    if (frozen && sim.time > (frozen.finish ?? 0) + 8) break;
  }
  check('finished car state immutable after finish', !!frozen && immutable && fast.speed === 0,
    frozen ? `lap=${fast.lap} best=${fast.bestLapTime?.toFixed(2)} speed=${fast.speed.toFixed(1)}` : 'never finished');
  check('idle car blocks race until DNF', !sim.finished && !slow.finished && !slow.dnf);
  sim.markDnf(slow);
  check('markDnf completes the race', slow.dnf && sim.finished && sim.standings()[0] === fast && sim.standings()[1] === slow);
}

// Reset penalties: manual reset (R) costs +3 s; waiting for the 3 s
// auto-reset is free — so barreling in and tapping R is never the fast line.
{
  const spline = new TrackSpline(officialTracks()[0]);
  const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
  const car = sim.addCar('Resetter', '#f00', STOCK_STATS, false, 0);
  sim.start();
  car.deslothed = true;
  sim.resetCar(car); // manual (default penalized)
  check('manual reset penalized +3s', car.penaltyTime === 3 && !car.deslothed, `penalty=${car.penaltyTime}`);
  car.deslothed = true;
  car.deslotTimer = 2.99;
  sim.step(1 / 60, new Map([[car.id, { throttle: 0, brake: 0, laneChange: false }]]));
  check('auto-reset after timer is free', !car.deslothed && car.penaltyTime === 3, `penalty=${car.penaltyTime}`);

  // Reset just after the line must never GAIN ground forward across it.
  const L = spline.length;
  car.s = L + 1; car.lap = 0; car.deslothed = true;
  sim.resetCar(car);
  check('reset after the line never teleports forward', car.s === L + 1, `s=${car.s.toFixed(1)} L=${L.toFixed(1)}`);
}

// Lane change outside a zone is blocked, inside works (event scan by zone membership).
{
  const spline = new TrackSpline(officialTracks()[0]);
  check('track has lane zones', spline.laneZones.length > 0, JSON.stringify(spline.laneZones.map((z) => [Math.round(z.start), Math.round(z.end)])));
  const midZone = spline.laneZones[0];
  const mid = (midZone.start + 5) % spline.length;
  check('inLaneZone mid-zone', spline.inLaneZone(mid));
  const outside = (midZone.end + 30) % spline.length;
  check('inLaneZone outside', !spline.inLaneZone(outside));
}

// Phase 4 pit rule (once per race): one compliant pass = clean; speeding on
// every attempt = a single +5s at the finish; brief entry overshoot within
// the braking grace still counts, a flat-out blast does not.
{
  const pitTrack = makeTrack('Pit Test', 'test', [
    piece('straight'), piece('straight'), piece('straight'),
    piece('curve-r2-45'), piece('curve-r2-45'),
    piece('straight'), piece('straight'),
    piece('curve-r2-45'), piece('curve-r2-45'),
    piece('pit-straight'), piece('straight'), piece('straight'), piece('straight-half'),
    piece('curve-r2-45'), piece('curve-r2-45'),
    piece('straight'), piece('straight'),
    piece('curve-r2-45'), piece('curve-r2-45'),
  ]);
  const spline = new TrackSpline(pitTrack);
  check('pit test track has pit zone', spline.pitZones.length > 0, JSON.stringify(spline.pitZones.map((z) => [Math.round(z.start), Math.round(z.end)])));
  const zone = spline.pitZones[0];

  // Full races (lone cars, so traffic can't accidentally slow the speeder
  // into a compliant pass): compliant AI vs a car that floors it at the zone
  // approach and through the zone on every lap.
  const runPitRace = (carName: string, seed: number, speedZone: boolean) => {
    const rSim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: true });
    const car = rSim.addCar(carName, '#0f0', statsForLevels(2, 2, 2, 2), true, 0);
    const drv = new AiDriver(0.85, seed);
    rSim.start();
    const L = spline.length;
    let n = 0;
    while (!rSim.finished && n < 60 * 300) {
      let inp = drv.drive(rSim, car, 1 / 60);
      if (speedZone) {
        const toZone = (((zone.start - car.s) % L) + L) % L;
        if (toZone < 25 || spline.inPitZone(car.s)) inp = { throttle: 1, brake: 0, laneChange: false };
      }
      rSim.step(1 / 60, new Map([[car.id, inp]]));
      n++;
    }
    return { rSim, car };
  };
  const { rSim: goodSim, car: good } = runPitRace('Compliant', 4242, false);
  const { car: bad } = runPitRace('Speeder', 777, true);
  check('compliant once = clean (pitDone, no penalty)', goodSim.finished && good.pitDone && good.penaltyTime === 0 && !good.pitPenalized,
    `penalty=${good.penaltyTime} illegal=${good.pitIllegalTime.toFixed(2)}`);
  check('speeding every attempt = single +5s at finish', !bad.pitDone && bad.pitPenalized && bad.penaltyTime === PIT_PENALTY_TIME,
    `penalty=${bad.penaltyTime} pitDone=${bad.pitDone} finished=${bad.finished}`);
  const goodSnap = goodSim.snapshot().find((c) => c.id === good.id)!;
  check('snapshot carries pitDone', goodSnap.pitDone === true);
  const copySim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: true });
  const copyCar = copySim.addCar('Copy', '#0f0', statsForLevels(2, 2, 2, 2), false, 0);
  copySim.applySnapshotCar(copyCar.id, { ...goodSnap, id: copyCar.id });
  check('applySnapshotCar copies pitDone', copyCar.pitDone === true);

  // Micro-passes: place a lone car just before the zone and drive one pass.
  const microPass = (startSpeed: number, startBack: number, drive: (speed: number) => { throttle: number; brake: number }) => {
    const mSim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: true });
    const car = mSim.addCar('Micro', '#f00', statsForLevels(5, 5, 5, 5), false, 0);
    car.s = zone.start - startBack;
    car.lap = 0;
    car.speed = startSpeed;
    mSim.start();
    let exited = false;
    for (let i = 0; i < 60 * 10 && !exited; i++) {
      const inp = drive(car.speed);
      mSim.step(1 / 60, new Map([[car.id, { ...inp, laneChange: false }]]));
      if (car.s > zone.end + 6 && !car.pitZoneIn) exited = true;
    }
    return { car, exited };
  };
  // Entry overshoot braked away inside the grace, then a genuine slow pass.
  const grace = microPass(17, 3, (speed) => speed > 15
    ? { throttle: 0, brake: 1 }
    : speed < 12 ? { throttle: 0.6, brake: 0 } : { throttle: 0, brake: 0 });
  check('braking-grace entry still counts compliant', grace.exited && grace.car.pitDone,
    `speeds ok, pitDone=${grace.car.pitDone} illegal=${grace.car.pitIllegalTime.toFixed(2)}`);
  // Flat-out blast through the 8u zone: under the grace in time, but no dwell.
  const blast = microPass(28, 10, () => ({ throttle: 1, brake: 0 }));
  check('flat-out blast does not count as a compliant pass', blast.exited && !blast.car.pitDone,
    `pitDone=${blast.car.pitDone} illegal=${blast.car.pitIllegalTime.toFixed(2)}`);

  // AI lap-time cost of the pit rule over 3 laps (same car/seed, rule on vs off).
  const timedRun = (pitRule: boolean) => {
    const tSim = new RaceSim(new TrackSpline(officialTracks()[0]), { laps: 3, weather: 'dry', pitRule });
    const car = tSim.addCar('Timer', '#888', statsForLevels(2, 2, 2, 2), true, 0);
    const drv = new AiDriver(0.85, 999);
    tSim.start();
    let n = 0;
    while (!tSim.finished && n < 60 * 300) {
      tSim.step(1 / 60, new Map([[car.id, drv.drive(tSim, car, 1 / 60)]]));
      n++;
    }
    return car;
  };
  const noRule = timedRun(false);
  const withRule = timedRun(true);
  const delta = (withRule.finishTime ?? 0) - (noRule.finishTime ?? 0);
  check('AI lap-time delta vs no-pit-rule is small', withRule.pitDone && delta > -2 && delta < 6,
    `delta=${delta.toFixed(2)}s over 3 laps (with=${withRule.finishTime?.toFixed(1)} without=${noRule.finishTime?.toFixed(1)})`);
}

// Finish Circuit planner: cut tails on two officials must re-close validly
// (with any crossings auto-bridged, never clashing).
{
  for (const t of officialTracks()) {
    const cut = { ...t, pieces: t.pieces.slice(0, -6) };
    const plan = planFinish(cut);
    const done = plan ? { ...cut, pieces: [...cut.pieces, ...plan] } : null;
    const v = done ? validateTrack(done) : null;
    check(`planFinish closes ${t.name}`, !!plan && !!v?.ok && v.clashCrossings === 0,
      plan ? `+${plan.length} gap=${v!.closureError.toFixed(2)} bridged=${v!.bridgedCrossings}` : 'no plan');
  }
}

// Elevated plateau straights must not sag (Catmull-Rom undershoot regression):
// a ramp-up, flat elevated run, ramp-down rectangle keeps level height (±0.08)
// along its straight elevated samples.
{
  const plateau = makeTrack('Plateau Test', 'test', [
    piece('straight'), piece('straight'), piece('ramp-up'),
    piece('curve-r2-45'), piece('curve-r2-45'),
    piece('straight'), piece('straight'),
    piece('curve-r2-45'), piece('curve-r2-45'),
    piece('ramp-down'), piece('straight'), piece('straight'), piece('straight'),
    piece('curve-r2-45'), piece('curve-r2-45'),
    piece('straight'), piece('straight'),
    piece('curve-r2-45'), piece('curve-r2-45'),
  ]);
  const spline = new TrackSpline(plateau);
  let minElevated = Infinity, maxElevated = -Infinity, nElevated = 0;
  for (const s of spline.samples) {
    if (s.y > LEVEL_HEIGHT * 0.97 && s.curvature < 0.005) {
      minElevated = Math.min(minElevated, s.y);
      maxElevated = Math.max(maxElevated, s.y);
      nElevated++;
    }
  }
  check('elevated straights have no spline sag', nElevated > 20 && minElevated >= LEVEL_HEIGHT - 0.08 && maxElevated <= LEVEL_HEIGHT + 0.08,
    `n=${nElevated} range=[${minElevated.toFixed(2)}, ${maxElevated.toFixed(2)}] level=${LEVEL_HEIGHT}`);
}

// Spline seam: sampleAt(L-eps) must sit next to sampleAt(0) (spacing is
// total/count, not the nominal step that made Ram GP jump 0.32u).
for (const t of [...officialTracks(), ...templateTracks()]) {
  const spline = new TrackSpline(t);
  const a = spline.sampleAt(spline.length - 1e-6), b = spline.sampleAt(0);
  const seam = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  check(`spline seam continuous: ${t.name}`, seam < 0.05 && Math.abs(spline.spacing - spline.length / spline.samples.length) < 1e-9,
    `seam=${seam.toFixed(3)}u spacing=${spline.spacing.toFixed(3)}`);
}

// Canonical stats: STOCK is exactly level-0, a single upgrade never makes
// the car slower, body mods apply once, and absurd levels clamp to 10.
{
  const eq = (a: ReturnType<typeof statsForLevels>, b: ReturnType<typeof statsForLevels>) =>
    a.topSpeed === b.topSpeed && a.acceleration === b.acceleration && a.grip === b.grip && a.laneChangeSpeed === b.laneChangeSpeed;
  check('STOCK_STATS equals statsForLevels(0,0,0,0)', eq(STOCK_STATS, statsForLevels(0, 0, 0, 0)));
  check('statsForLoadout level-0/starter equals STOCK', eq(statsForLoadout([0, 0, 0, 0], 'studio-gt'), STOCK_STATS));
  let monotonic = true;
  for (let f = 0; f < 4; f++) {
    const lv = [0, 0, 0, 0]; lv[f] = 1;
    const s = statsForLoadout(lv, 'studio-gt');
    if (s.topSpeed < STOCK_STATS.topSpeed || s.acceleration < STOCK_STATS.acceleration || s.grip < STOCK_STATS.grip || s.laneChangeSpeed < STOCK_STATS.laneChangeSpeed) monotonic = false;
    if (s.topSpeed === STOCK_STATS.topSpeed && s.acceleration === STOCK_STATS.acceleration && s.grip === STOCK_STATS.grip && s.laneChangeSpeed === STOCK_STATS.laneChangeSpeed) monotonic = false;
  }
  check('single level-1 upgrade never slower than stock', monotonic);
  const gc = statsForLoadout([0, 0, 0, 0], 'groupc');
  check('body mods apply (Group C +1 top/+2 grip)', gc.topSpeed === STOCK_STATS.topSpeed + 1 && gc.grip === STOCK_STATS.grip + 2);
  check('unknown body falls back to starter mods', eq(statsForLoadout([0, 0, 0, 0], 'nope'), STOCK_STATS));
  const clamped = statsForLoadout([1000, 1000, 1000, 1000], 'studio-gt');
  check('absurd levels clamp to 10', eq(clamped, statsForLevels(10, 10, 10, 10)), JSON.stringify(clamped));
}

// Validation physics matches the sim: Banks GP's predicted minimum corner
// speed comes from per-lane curvature at level-0 grip (18), not centreline
// curvature at grip 26 (old check said 12.8 u/s; inside lane allows ~8.9).
{
  const banks = officialTracks().find((t) => t.id === 'official-banks-gp')!;
  const spline = new TrackSpline(banks);
  let maxLane = 0;
  spline.samples.forEach((s, i) => {
    maxLane = Math.max(maxLane,
      Math.abs(spline.laneCurvatureAt(i * spline.spacing, 1.9)),
      Math.abs(spline.laneCurvatureAt(i * spline.spacing, -1.9)));
  });
  const expected = Math.sqrt(18 / maxLane);
  const v = fullValidation(banks);
  check('validation: Banks GP min corner from per-lane curvature @ grip 18',
    v.ok && Math.abs(v.tightestRadius - 1 / maxLane) < 0.3 && Math.abs(v.minCornerSpeed - expected) < 0.35,
    `radius=${v.tightestRadius.toFixed(1)} minCorner=${v.minCornerSpeed.toFixed(2)} expected~${expected.toFixed(2)}`);
}

// Strict shape validator for untrusted track data (editor import/share/draft):
// valid tracks normalise, malformed ones (null pieces, unknown kinds, wrong
// types, oversized strings) are rejected outright instead of crashing walks.
{
  const good = validateTrackShape(starterTrack());
  check('validateTrackShape accepts a real track', !!good && good.pieces.length === starterTrack().pieces.length);
  const cases: Array<[string, unknown]> = [
    ['null pieces', { ...starterTrack(), pieces: [null, null] }],
    ['unknown kind', { ...starterTrack(), pieces: [{ id: 'a', kind: 'nope', dir: 'R' }] }],
    ['piece not object', { ...starterTrack(), pieces: ['straight'] }],
    ['bad dir', { ...starterTrack(), pieces: [{ id: 'a', kind: 'straight', dir: 'X' }] }],
    ['oversized name', { ...starterTrack(), name: 'x'.repeat(5000) }],
    ['non-array pieces', { ...starterTrack(), pieces: 'nope' }],
    ['array top-level', [1, 2, 3]],
    ['null top-level', null],
  ];
  for (const [label, bad] of cases) check(`validateTrackShape rejects ${label}`, validateTrackShape(bad) === null);
  const stripped = validateTrackShape({ ...starterTrack(), evil: 'field', pieces: starterTrack().pieces.map((p) => ({ ...p, extra: 1 })) });
  check('validateTrackShape strips unknown fields', !!stripped && !('evil' in stripped) && !('extra' in stripped.pieces[0]));
}

// Malformed track defs must fail validation, never throw (server crash regression).
{
  const bad = { ...officialTracks()[0], pieces: [null, null, null] } as unknown as ReturnType<typeof officialTracks>[number];
  let threw = false, ok = true;
  try { ok = fullValidation(bad).ok; } catch { threw = true; }
  check('fullValidation survives null pieces', !threw && !ok);
  const bad2 = { ...officialTracks()[0], pieces: 'nope' } as unknown as ReturnType<typeof officialTracks>[number];
  threw = false; ok = true;
  try { ok = fullValidation(bad2).ok; } catch { threw = true; }
  check('fullValidation survives non-array pieces', !threw && !ok);
}

// Empty / single-piece tracks must not crash the walk (Clear canvas regression).
{
  try {
    const w = walkSequence(makeTrack('Empty', 'test', []));
    const v = validateTrack(makeTrack('Empty', 'test', []));
    check('empty track walks safely', w.points.length === 0 && w.closureError === 0 && !v.ok, v.issues.join('; '));
    const one = walkSequence(makeTrack('One', 'test', [piece('straight')]));
    check('single-piece walk ok', one.points.length >= 2 && one.endX === 16, `endX=${one.endX}`);
  } catch (e) {
    check('empty track walks safely', false, String(e));
  }
}

// Save loading: corrupted/tampered localStorage must degrade per-field to
// safe defaults, never produce shapes that crash screens (ownedBodies etc).
{
  let stored: string | null = null;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => stored,
    setItem: (_k: string, v: string) => { stored = v; },
  };
  const load = (obj: unknown) => { stored = JSON.stringify(obj); return loadSave(); };

  const s1 = load({ ownedBodies: 'studio-gt', upgrades: { top: 999, grip: -3, acc: 'fast' }, credits: -50, wins: 99, races: 2, selectedBody: 'not-real', color: 'red' });
  check('loadSave: non-array ownedBodies reset, starter present', Array.isArray(s1.ownedBodies) && s1.ownedBodies.includes('studio-gt'));
  check('loadSave: upgrades clamped to 0..10', s1.upgrades.top === 10 && s1.upgrades.grip === 0 && s1.upgrades.acc === 0);
  check('loadSave: credits floored at 0, wins<=races, body/color sanitised', s1.credits === 0 && s1.wins === 2 && s1.selectedBody === 'studio-gt' && s1.color === '#e3402e');

  const s2 = load({
    customTracks: [starterTrack(), { version: 2, pieces: [null] }, 'junk'],
    bestLaps: { good: { trackId: 'good', lapTime: 12.5, samples: [{ t: 0, s: 1, lateral: 0 }, { bad: 1 }] }, bad: { lapTime: 'x' } },
    communityPlays: { a: 3, b: 'x', c: -1 },
  });
  check('loadSave: malformed customTracks filtered via shape validator', s2.customTracks.length === 1);
  check('loadSave: bestLaps sanitised (bad entries/samples dropped)', !!s2.bestLaps.good && s2.bestLaps.good.samples.length === 1 && !s2.bestLaps.bad);
  check('loadSave: communityPlays keeps only positive finite counts', s2.communityPlays.a === 3 && !('b' in s2.communityPlays) && !('c' in s2.communityPlays));

  stored = '{not json';
  const s3 = loadSave();
  check('loadSave: unparseable storage falls back to defaults', s3.credits === 250 && s3.customTracks.length === 0);
}

// Phase 1 — car collision + anti-grief phasing: low-speed rear-end clamps
// and counts once, high-speed imminent hits phase, and no contact is
// registered for adjacent-lane passes, far-apart-in-s (bridge) geometry,
// or deslotted/finished cars. Scenarios run coasting on a straight of the
// Doubled Oval so speeds at setup are the speeds under test.
{
  const spline = new TrackSpline(officialTracks()[0]);
  let straightS = 0;
  outer: for (let i = 0; i < spline.samples.length; i++) {
    for (let d = 0; d < 45; d += 3) {
      if (spline.laneCurvatureAt(i * spline.spacing + d, 1.9) > 0.01) continue outer;
    }
    straightS = i * spline.spacing;
    break;
  }
  const mkPair = () => {
    const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
    const lead = sim.addCar('Lead', '#00f', statsForLevels(5, 5, 5, 5), false, 0);
    const trail = sim.addCar('Trail', '#f00', statsForLevels(5, 5, 5, 5), false, 1);
    for (const c of [lead, trail]) { c.lap = 0; c.lane = 1; c.fromLane = 1; c.lateral = 1.9; c.laneT = 1; }
    lead.s = straightS + 13;
    trail.s = lead.s - 3;
    sim.start();
    return { sim, lead, trail };
  };
  const idle = new Map<string, { throttle: number; brake: number; laneChange: boolean }>();

  // Low closing-speed rear-end.
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 10; trail.speed = 12;
    sim.step(1 / 60, idle);
    const snap = sim.snapshot().find((c) => c.id === lead.id)!;
    check('low-speed rear-end: momentum transfer + clamp, counted once',
      lead.collisionCount === 1 && trail.collisionCount === 1
      && lead.speed > 10.3 && trail.speed <= lead.speed + 1 && trail.speed < 11.5,
      `lead=${lead.speed.toFixed(2)} trail=${trail.speed.toFixed(2)}`);
    check('snapshot carries collisionCount/phaseTimer', snap.collisionCount === 1 && snap.phaseTimer === 0);
    const other = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
    const oc = other.addCar('Copy', '#0f0', STOCK_STATS, false, 0);
    other.applySnapshotCar(oc.id, { ...snap, id: oc.id });
    check('applySnapshotCar copies collisionCount', oc.collisionCount === 1);
    for (let i = 0; i < 60; i++) sim.step(1 / 60, idle);
    check('one continuous touch counts once (cooldown)', lead.collisionCount === 1 && trail.collisionCount === 1,
      `lead=${lead.collisionCount} trail=${trail.collisionCount}`);
  }

  // High closing-speed approach: attacker phases, no count, no teleport.
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 18; trail.speed = 38; trail.s = lead.s - 10;
    for (let i = 0; i < 10; i++) sim.step(1 / 60, idle);
    const evs = sim.drainEvents();
    check('high closing speed: trailer phases, no collision count',
      trail.phaseTimer > 0 && trail.collisionCount === 0 && lead.collisionCount === 0
      && evs.some((e) => e.type === 'phasing' && e.carId === trail.id)
      && !evs.some((e) => e.type === 'collision'),
      `phase=${trail.phaseTimer.toFixed(2)} trailSpeed=${trail.speed.toFixed(1)}`);
    check('phasing does not clamp/teleport trailing speed', trail.speed > 30 && trail.speed < 38,
      `trailSpeed=${trail.speed.toFixed(1)} (was 38)`);
  }

  // Side-swipe while changing lane into the leader's lane: both scrub.
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 12; trail.speed = 14;
    trail.fromLane = 0; trail.lane = 1; trail.laneT = 0.8; trail.lateral = 1.5;
    sim.step(1 / 60, idle);
    check('lane-change side-swipe scrubs both cars and counts',
      lead.collisionCount === 1 && trail.collisionCount === 1 && lead.speed < 11 && trail.speed < 13.5,
      `lead=${lead.speed.toFixed(2)} trail=${trail.speed.toFixed(2)}`);
  }

  // Adjacent-lane pass at speed: laterally clear, never a collision.
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 15; trail.speed = 25;
    trail.lane = 0; trail.fromLane = 0; trail.lateral = -1.9; trail.s = lead.s - 6;
    for (let i = 0; i < 60; i++) sim.step(1 / 60, idle);
    check('adjacent-lane pass: no collision', lead.collisionCount === 0 && trail.collisionCount === 0,
      `gap=${(lead.s - trail.s).toFixed(1)}`);
  }

  // Bridge crossing: far apart in s (80u) — spline-space detection ignores
  // Euclidean proximity, so no phantom hit.
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 15; trail.speed = 15; lead.s = trail.s + 80;
    for (let i = 0; i < 10; i++) sim.step(1 / 60, idle);
    check('far apart in s (bridge crossing): no collision', lead.collisionCount === 0 && trail.collisionCount === 0);
  }

  // Deslotted and finished cars are excluded from contact.
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 10; lead.deslothed = true; trail.speed = 12;
    for (let i = 0; i < 5; i++) sim.step(1 / 60, idle);
    check('deslotted leader: no collision, trailer unclamped',
      lead.collisionCount === 0 && trail.collisionCount === 0 && trail.speed > 11,
      `trail=${trail.speed.toFixed(2)}`);
  }
  {
    const { sim, lead, trail } = mkPair();
    lead.speed = 10; lead.finished = true; trail.speed = 12;
    for (let i = 0; i < 5; i++) sim.step(1 / 60, idle);
    check('finished leader: no collision, trailer unclamped',
      lead.collisionCount === 0 && trail.collisionCount === 0 && trail.speed > 11,
      `trail=${trail.speed.toFixed(2)}`);
  }
}

// Phase 4 championship: rounds derived from officials, seeded fixed roster,
// exactly-once application, points/DNF scoring, purse at the end, tie-breaks,
// and strict sanitising (corrupt persisted state -> no championship).
{
  const officials = officialTracks();
  check('GP rounds = officials in order, 3 laps each, weather preset',
    GP_ROUNDS.length === officials.length
    && GP_ROUNDS.every((r, i) => r.trackId === officials[i].id && r.laps === 3 && ['dry', 'wet', 'storm'].includes(r.weather)),
    GP_ROUNDS.map((r) => `${r.trackName}:${r.weather}`).join(' '));

  const playerInput = { name: 'Tester', color: '#e3402e', body: 'studio-gt', levels: [1, 2, 3, 4] as [number, number, number, number] };
  const champA = createChampionship(playerInput, 42);
  const champB = createChampionship(playerInput, 42);
  check('createChampionship deterministic for a seed', JSON.stringify(champA.roster) === JSON.stringify(champB.roster));
  check('roster: player + 5 distinct AI (names unique, none = player)',
    champA.roster.length === 6
    && champA.roster.some((e) => e.id === PLAYER_ENTRANT_ID)
    && new Set(champA.roster.map((e) => e.name)).size === 6
    && champA.roster.filter((e) => e.id !== PLAYER_ENTRANT_ID).every((e) => e.levels.every((l) => l >= 0 && l <= 3)),
    champA.roster.map((e) => e.name).join(', '));

  check('points: P1=10 … P6=1, DNF/unfinished = 0',
    pointsForPosition(1, true, false) === 10 && pointsForPosition(6, true, false) === 1
    && pointsForPosition(2, true, true) === 0 && pointsForPosition(3, false, false) === 0);

  // Round 1: roster order finishes P1..P6; applying again must be a no-op.
  const rowsFor = (order: string[], bestLapBase = 30) => order.map((entrantId, i) => ({
    entrantId, position: i + 1, finished: true, dnf: false, bestLap: bestLapBase - i,
  }));
  const order1 = champA.roster.map((e) => e.id);
  const r1 = applyRoundResult(champA, 0, rowsFor(order1));
  const champ1 = r1.state;
  check('round applies: points + roundIndex advance',
    r1.applied && champ1.roundIndex === 1 && champ1.points[order1[0]] === 10 && champ1.points[order1[5]] === 1 && r1.purseAwarded === 0);
  const r1again = applyRoundResult(champ1, 0, rowsFor(order1));
  check('round applies exactly once (re-fire is a no-op)', !r1again.applied && r1again.state === champ1 && r1again.purseAwarded === 0);

  // Run the remaining rounds with the player always P2 and a fixed winner.
  let state = champ1;
  const winnerId = order1.find((id) => id !== PLAYER_ENTRANT_ID)!;
  for (let round = 1; round < GP_ROUNDS.length; round++) {
    const rest = state.roster.map((e) => e.id).filter((id) => id !== winnerId && id !== PLAYER_ENTRANT_ID);
    const order = [winnerId, PLAYER_ENTRANT_ID, ...rest];
    const res = applyRoundResult(state, round, rowsFor(order));
    if (!res.applied) break;
    if (round < GP_ROUNDS.length - 1) {
      check(`purse not paid before the end (round ${round + 1})`, res.purseAwarded === 0 && !res.state.pursePaid);
    } else {
      const expectedPurse = purseForPosition(playerChampionshipPosition(res.state));
      check('purse paid once at championship end by final position',
        res.purseAwarded === expectedPurse && res.state.pursePaid && expectedPurse === GP_PURSE[1],
        `purse=${res.purseAwarded} playerPts=${res.state.points[PLAYER_ENTRANT_ID]}`);
      const again = applyRoundResult(res.state, round, rowsFor(order));
      check('no double purse after completion', !again.applied && again.purseAwarded === 0 && again.state === res.state);
    }
    state = res.state;
  }
  check('championship complete after 7 rounds, player scored 8×6=48 (+round1)', state.roundIndex === 7 && state.points[PLAYER_ENTRANT_ID] >= 48,
    `playerPts=${state.points[PLAYER_ENTRANT_ID]}`);

  // Tie-break: equal points — more wins ranks ahead (X: P1+P5=12, Y: P3+P3=12).
  {
    let tie = createChampionship(playerInput, 7);
    const ids = tie.roster.map((e) => e.id);
    const [x, y, ...rest] = ids;
    const round = (first: string, second: string, third: string, fourth: string, fifth: string, sixth: string) =>
      applyRoundResult(tie, tie.roundIndex, rowsFor([first, second, third, fourth, fifth, sixth])).state;
    tie = round(x, rest[0], y, rest[1], rest[2], rest[3]); // X P1, Y P3
    const before = tie;
    tie = round(rest[0], rest[1], y, rest[2], x, rest[3]); // Y P3, X P5
    const standings = championshipStandings(tie);
    const pos = (id: string) => standings.find((s) => s.entrantId === id)!.position;
    check('tie-break: wins ahead of equal points', before.points[x] === 10 && tie.points[x] === 12 && tie.points[y] === 12 && pos(x) < pos(y),
      `X=P${pos(x)} Y=P${pos(y)}`);
  }

  // DNF at P1 must not count as a win (tie-break), and malformed row fields
  // must reject the round instead of being coerced into the standings.
  {
    const dnfChamp = createChampionship(playerInput, 11);
    const dnfIds = dnfChamp.roster.map((e) => e.id);
    const dnfRows = dnfIds.map((entrantId, i) => ({
      entrantId, position: i + 1, finished: i !== 0, dnf: i === 0, bestLap: i === 0 ? null : 30 - i,
    }));
    const dnfRes = applyRoundResult(dnfChamp, 0, dnfRows);
    check('DNF P1 scores 0 and is not a win',
      dnfRes.applied && dnfRes.state.points[dnfIds[0]] === 0
      && championshipStandings(dnfRes.state).find((r) => r.entrantId === dnfIds[0])?.wins === 0);

    const base = rowsFor(order1);
    const variants: Array<{ label: string; rows: unknown }> = [
      { label: 'finished as string', rows: base.map((r, i) => (i === 0 ? { ...r, finished: 'yes' } : r)) },
      { label: 'dnf as number', rows: base.map((r, i) => (i === 0 ? { ...r, dnf: 0 } : r)) },
      { label: 'bestLap NaN', rows: base.map((r, i) => (i === 0 ? { ...r, bestLap: Number.NaN } : r)) },
      { label: 'bestLap negative', rows: base.map((r, i) => (i === 0 ? { ...r, bestLap: -1 } : r)) },
      { label: 'bestLap as string', rows: base.map((r, i) => (i === 0 ? { ...r, bestLap: '30' } : r)) },
      { label: 'bestLap undefined', rows: base.map((r, i) => (i === 0 ? { ...r, bestLap: undefined } : r)) },
    ];
    for (const v of variants) {
      const res = applyRoundResult(champA, 0, v.rows as never);
      check(`applyRoundResult rejects ${v.label}`, !res.applied && res.state === champA);
    }
  }

  const missingLevels = createChampionship(
    { name: 'Tester', color: '#e3402e', body: 'studio-gt', levels: undefined as unknown as number[] }, 3);
  check('createChampionship defaults missing player levels to 0',
    missingLevels.roster.find((e) => e.id === PLAYER_ENTRANT_ID)?.levels.join(',') === '0,0,0,0');

  // Sanitising: a valid persisted state round-trips (points recomputed); junk -> null.
  const roundTripped = sanitizeChampionship(JSON.parse(JSON.stringify(champ1)));
  check('sanitizeChampionship round-trips a valid state',
    !!roundTripped && roundTripped.roundIndex === 1 && roundTripped.points[order1[0]] === 10);
  check('sanitizeChampionship rejects corrupt states',
    sanitizeChampionship({ roster: champ1.roster.slice(0, 2), roundResults: [] }) === null
    && sanitizeChampionship('junk') === null
    && sanitizeChampionship({ ...champ1, roundResults: [{ roundIndex: 0, trackId: GP_ROUNDS[0].trackId, standings: [] }] }) === null);

  // loadSave: championship survives storage; corruption degrades to null only.
  let stored: string | null = null;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => stored,
    setItem: (_k: string, v: string) => { stored = v; },
  };
  stored = JSON.stringify({ championship: JSON.parse(JSON.stringify(champ1)), credits: 777 });
  const loadedGood = loadSave();
  check('loadSave keeps a valid championship', loadedGood.championship?.roundIndex === 1 && loadedGood.credits === 777);
  stored = JSON.stringify({ championship: { roster: [{ id: 'player' }], roundResults: 'nope' }, credits: 555 });
  const loadedBad = loadSave();
  check('loadSave: corrupt championship -> null, other fields intact', loadedBad.championship === null && loadedBad.credits === 555);
  stored = JSON.stringify({ name: 'ABCDEFGHIJKLMNOPQRSTUV', credits: 1 });
  check('loadSave truncates driver name to 16 chars', loadSave().name === 'ABCDEFGHIJKLMNOP');
}

// Session 2 save resilience (contract upgraded in Phase 3): persistSave
// reports success/failure AND exactly what reached storage, pruning ghosts
// then custom tracks over quota without mutating the caller; loadSave mints
// an ownerId candidate on every identity-less path and retains it in memory
// until the first successful persist.
{
  const ghost = (id: string, pad: number, updated?: number) => ({
    trackId: id, lapTime: 10,
    samples: Array.from({ length: pad }, (_, i) => ({ t: i, s: i, lateral: 0 })),
    ...(updated !== undefined ? { updated } : {}),
  });
  let stored2: string | null = null;
  let quota = Number.POSITIVE_INFINITY;
  let blocked = false;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => stored2,
    setItem: (_k: string, v: string) => {
      if (blocked || v.length > quota) throw new Error('QuotaExceededError');
      stored2 = v;
    },
  };

  const base = defaultSave();
  const okRes = persistSave(base);
  check('persistSave reports ok, same save ref when unpruned, empty reports',
    okRes.ok && okRes.save === base && okRes.prunedGhosts.length === 0 && okRes.prunedTracks.length === 0 && typeof stored2 === 'string');

  const save = { ...defaultSave(), bestLaps: { old1: ghost('old1', 2000), old2: ghost('old2', 2000), new1: ghost('new1', 10) } };
  const before = JSON.stringify(save);
  quota = Math.floor(before.length * 0.4);
  const res = persistSave(save);
  const prunedGhosts = JSON.parse(stored2 ?? '{}').bestLaps as Record<string, unknown>;
  check('persistSave prunes ghosts over quota, reports drops, caller unmutated',
    res.ok && res.prunedGhosts.includes('old1') && res.prunedGhosts.includes('old2')
    && !('old1' in prunedGhosts) && !('old2' in prunedGhosts) && 'new1' in prunedGhosts
    && JSON.stringify(save) === before,
    `stored=${Object.keys(prunedGhosts).join(',')} pruned=${res.prunedGhosts.join(',')}`);
  check('persistSave result save equals storage exactly (adoption-safe)', JSON.stringify(res.save) === stored2);

  const ct = (id: string) => ({ ...starterTrack(), id });
  const save2 = { ...defaultSave(), bestLaps: { g1: ghost('g1', 500) }, customTracks: [ct('ct1'), ct('ct2'), ct('ct3'), ct('ct4')] };
  quota = JSON.stringify({ ...save2, bestLaps: {}, customTracks: save2.customTracks.slice(0, 2) }).length;
  const res2 = persistSave(save2);
  const prunedTracks = JSON.parse(stored2 ?? '{}').customTracks as Array<{ id: string }>;
  check('persistSave prunes ghosts then oldest custom tracks, reports both',
    res2.ok && res2.prunedGhosts.join(',') === 'g1'
    && res2.prunedTracks.includes('ct3') && res2.prunedTracks.includes('ct4')
    && prunedTracks.map((t) => t.id).join(',') === 'ct1,ct2' && save2.customTracks.length === 4,
    `stored=${prunedTracks.map((t) => t.id).join(',')} prunedTracks=${res2.prunedTracks.join(',')}`);
  check('persistSave track-prune result equals storage exactly', JSON.stringify(res2.save) === stored2);

  blocked = true;
  const blockedRes = persistSave(save2);
  check('persistSave reports failure when storage blocked (after pruning)', !blockedRes.ok && blockedRes.prunedGhosts.length > 0);
  blocked = false;
  quota = Number.POSITIVE_INFINITY;

  stored2 = JSON.stringify({ ...defaultSave(), ownerId: '', credits: 42 });
  const minted = loadSave();
  check('loadSave mints ownerId via a successful persist (randomUUID)',
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(minted.ownerId)
    && (JSON.parse(stored2).ownerId === minted.ownerId),
    `ownerId=${minted.ownerId}`);
  stored2 = JSON.stringify({ ...defaultSave(), ownerId: 'owner-legacy123' });
  check('loadSave keeps a legacy ownerId untouched', loadSave().ownerId === 'owner-legacy123');
  blocked = true;
  stored2 = JSON.stringify({ ...defaultSave(), ownerId: '', credits: 43 });
  const kept = loadSave();
  check('loadSave retains in-memory ownerId candidate when persist fails (Phase 3)',
    /^[A-Za-z0-9-]{8,128}$/.test(kept.ownerId) && kept.credits === 43 && JSON.parse(stored2).ownerId === '',
    `ownerId=${kept.ownerId}`);
  blocked = false;
}

// Phase 3 — pruning recency + adoption policy, ownerId candidate paths
// (fresh install / getItem-throws / retained-until-persist), mint sources,
// ghost recency stamps, and the unified driver-name limit.
{
  let stored: string | null = null;
  let quota = Number.POSITIVE_INFINITY;
  let getThrows = false;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => { if (getThrows) throw new Error('SecurityError'); return stored; },
    setItem: (_k: string, v: string) => {
      if (v.length > quota) throw new Error('QuotaExceededError');
      stored = v;
    },
  };
  const ghost = (id: string, pad: number, updated?: number) => ({
    trackId: id, lapTime: 10,
    samples: Array.from({ length: pad }, (_, i) => ({ t: i, s: i, lateral: 0 })),
    ...(updated !== undefined ? { updated } : {}),
  });
  const ct = (id: string) => ({ ...starterTrack(), id });

  // ── pruneStep: recency, not insertion order; missing stamp = oldest ──
  const save = { ...defaultSave(), bestLaps: {
    insertedFirst: ghost('insertedFirst', 10, 5000), // newest, but inserted first
    noStamp: ghost('noStamp', 10),                   // legacy ghost: oldest
    middle: ghost('middle', 10, 1000),
    oldestStamped: ghost('oldestStamped', 10, 500),
  } };
  const step1 = pruneStep(save)!;
  check('pruneStep drops missing-timestamp ghost first (missing = oldest)', step1.prunedGhosts.join(',') === 'noStamp');
  const step2 = pruneStep(step1.save)!;
  check('pruneStep then drops least-recent ghost, not insertion order', step2.prunedGhosts.join(',') === 'oldestStamped');
  const step3 = pruneStep(step2.save)!;
  const step4 = pruneStep(step3.save)!;
  check('pruneStep recency order continues to the newest ghost',
    step3.prunedGhosts.join(',') === 'middle' && step4.prunedGhosts.join(',') === 'insertedFirst'
    && Object.keys(step4.save.bestLaps).length === 0);
  check('pruneStep never mutates its input', Object.keys(save.bestLaps).length === 4);
  const trackSave = { ...defaultSave(), customTracks: [ct('a'), ct('b'), ct('c'), ct('d')] };
  const tstep = pruneStep(trackSave)!;
  check('pruneStep drops oldest (tail) custom track once ghosts are gone',
    tstep.prunedTracks.join(',') === 'd' && tstep.save.customTracks.length === 3 && tstep.prunedGhosts.length === 0);
  check('pruneStep returns null when nothing is left to prune', pruneStep(defaultSave()) === null);

  // ── persistSave end-to-end recency under quota ──
  const rSave = { ...defaultSave(), bestLaps: {
    a: ghost('a', 400, 100), b: ghost('b', 400, 400), c: ghost('c', 400, 200), d: ghost('d', 400, 300),
  } };
  quota = JSON.stringify({ ...rSave, bestLaps: { b: rSave.bestLaps.b, d: rSave.bestLaps.d } }).length;
  const rRes = persistSave(rSave);
  check('persistSave prunes by recency end-to-end; result == storage (UI-adoptable)',
    rRes.ok && [...rRes.prunedGhosts].sort().join(',') === 'a,c' && JSON.stringify(rRes.save) === stored
    && Object.keys(JSON.parse(stored ?? '{}').bestLaps).sort().join(',') === 'b,d',
    `pruned=${rRes.prunedGhosts.join(',')}`);
  quota = Number.POSITIVE_INFINITY;

  // ── adoptPersistResult: the pure UI adoption policy ──
  const next = { ...defaultSave(), credits: 999, bestLaps: { g: ghost('g', 10) }, customTracks: [ct('t1')] };
  const clean = adoptPersistResult(next, { ok: true, save: next, prunedGhosts: [], prunedTracks: [] });
  check('adopt: clean success keeps the save, no toast', clean.save === next && clean.toast === null);
  const gPruned = { ...next, bestLaps: {} };
  const gAdopt = adoptPersistResult(next, { ok: true, save: gPruned, prunedGhosts: ['g'], prunedTracks: [] });
  check('adopt: ghost pruning adopted + toasted as regenerable',
    gAdopt.save === gPruned && !!gAdopt.toast && /ghost/.test(gAdopt.toast) && !/custom track/.test(gAdopt.toast));
  const tPruned = { ...next, customTracks: [] };
  const tAdopt = adoptPersistResult(next, { ok: true, save: tPruned, prunedGhosts: ['g'], prunedTracks: ['t1'] });
  check('adopt: custom-track loss adopted + distinctly toasted (not regenerable)',
    tAdopt.save === tPruned && !!tAdopt.toast && /custom track/.test(tAdopt.toast) && /NOT regenerable/.test(tAdopt.toast));
  const fail = adoptPersistResult(next, { ok: false, save: tPruned, prunedGhosts: ['g'], prunedTracks: ['t1'] });
  check('adopt: failure keeps the in-memory save + failure toast', fail.save === next && fail.toast === SAVE_FAILURE_TOAST);

  // ── ownerId candidate paths ──
  stored = null; // fresh install
  const fresh = loadSave();
  check('loadSave mints ownerId on fresh install and persists it',
    /^[A-Za-z0-9-]{8,128}$/.test(fresh.ownerId) && !!stored && JSON.parse(stored).ownerId === fresh.ownerId,
    `ownerId=${fresh.ownerId}`);
  getThrows = true; // storage read blocked
  const blockedLoad = loadSave();
  check('loadSave mints a working ownerId when getItem throws',
    /^[A-Za-z0-9-]{8,128}$/.test(blockedLoad.ownerId) && blockedLoad.credits === 250);
  getThrows = false;
  stored = JSON.stringify({ ...defaultSave(), ownerId: '', credits: 7 });
  quota = 0; // nothing fits: the mint persist must fail
  const retained = loadSave();
  check('loadSave retains candidate in memory when persist fails, storage untouched',
    /^[A-Za-z0-9-]{8,128}$/.test(retained.ownerId) && retained.credits === 7 && JSON.parse(stored).ownerId === '');
  quota = Number.POSITIVE_INFINITY;
  const persisted = persistSave(retained);
  check('retained candidate is fixed by the first successful persist',
    persisted.ok && JSON.parse(stored ?? '{}').ownerId === retained.ownerId);

  // ── mintOwnerId sources: randomUUID / getRandomValues / ephemeral ──
  const id1 = mintOwnerId();
  const id2 = mintOwnerId();
  check('mintOwnerId fits the ownerId regex and is unique per call',
    /^[A-Za-z0-9-]{8,128}$/.test(id1) && /^[A-Za-z0-9-]{8,128}$/.test(id2) && id1 !== id2);
  const realCrypto = globalThis.crypto;
  try {
    // Insecure context: no randomUUID, but getRandomValues exists.
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: (a: Uint8Array) => { a.fill(0xab); return a; } } });
    const hexId = mintOwnerId();
    check('mintOwnerId uses getRandomValues hex when randomUUID is unavailable',
      hexId === 'ab'.repeat(16) && /^[A-Za-z0-9-]{8,128}$/.test(hexId), hexId);
    // No crypto at all: ephemeral candidate, still regex-valid.
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    const ephemeral = mintOwnerId();
    check('mintOwnerId falls back to an ephemeral candidate without crypto',
      /^owner-/.test(ephemeral) && /^[A-Za-z0-9-]{8,128}$/.test(ephemeral), ephemeral);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: realCrypto });
  }

  // ── ghost recency stamp survives load; invalid stamps dropped ──
  stored = JSON.stringify({ ...defaultSave(), ownerId: 'owner-legacy123', bestLaps: {
    stamped: { trackId: 'stamped', lapTime: 12, samples: [{ t: 0, s: 0, lateral: 0 }], updated: 12345 },
    junkStamp: { trackId: 'junkStamp', lapTime: 12, samples: [], updated: 'nope' },
  } });
  const loaded = loadSave();
  check('loadSave keeps a valid ghost updated stamp, drops invalid ones',
    loaded.bestLaps.stamped.updated === 12345 && loaded.bestLaps.junkStamp.updated === undefined);

  // ── unified driver-name limit (shared home, re-exported by save.ts) ──
  const longName = 'A'.repeat(40);
  const champ = createChampionship({ name: longName, color: '#e3402e', body: 'studio-gt', levels: [0, 0, 0, 0] }, 5);
  check('createChampionship slices the player name to MAX_DRIVER_NAME',
    champ.roster.find((e) => e.id === PLAYER_ENTRANT_ID)!.name.length === MAX_DRIVER_NAME);
  const sanitized = sanitizeChampionship({ ...champ, roster: champ.roster.map((e) => (e.id === PLAYER_ENTRANT_ID ? { ...e, name: longName } : e)) });
  check('sanitizeChampionship slices roster names to MAX_DRIVER_NAME',
    !!sanitized && sanitized.roster.every((e) => e.name.length <= MAX_DRIVER_NAME));
}

// Session 3 — shared-core fidelity: snapshot scalars, crawl-speed lap
// crossing, finite curvature cap, TrackSpline kind assert, step-1 crossings
// with vertex dedupe, reverseTrack properties, dead-code removal.
{
  // ── Snapshot round-trip of the restored scalars ──
  {
    const spline = new TrackSpline(officialTracks()[0]);
    const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: true });
    const car = sim.addCar('Snap', '#f00', STOCK_STATS, false, 0);
    car.lane = 1; car.fromLane = 0; car.laneT = 0.4; car.lateral = -0.3;
    car.deslothed = true; car.deslotTimer = 1.7;
    car.pitZoneIn = true; car.pitZoneLength = 8; car.pitIllegalTime = 0.33;
    car.pitPassTime = 0.42; car.pitPenalized = true; car.pitDone = false;
    car.contactCooldowns = { other: 0.8 };
    const snap = sim.snapshot().find((c) => c.id === car.id)!;
    const carried = (k: string) => (snap as unknown as Record<string, unknown>)[k];
    check('snapshot carries restored scalars (fromLane/deslotTimer/pit pass state)',
      snap.fromLane === 0 && snap.deslotTimer === 1.7 && snap.pitZoneIn === true
      && snap.pitZoneLength === 8 && snap.pitIllegalTime === 0.33 && snap.pitPassTime === 0.42 && snap.pitPenalized === true,
      `fromLane=${snap.fromLane} deslotTimer=${snap.deslotTimer} pitIn=${snap.pitZoneIn} pitLen=${snap.pitZoneLength} illegal=${snap.pitIllegalTime} pass=${snap.pitPassTime} penalized=${snap.pitPenalized}`);
    check('snapshot does not serialise stats/isAI/contactCooldowns/wrongWay',
      !('stats' in snap) && !('isAI' in snap) && !('contactCooldowns' in snap) && !('wrongWay' in snap));
    check('CarState wrongWay removed (dead field)', !('wrongWay' in car));

    const copySim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: true });
    const copy = copySim.addCar('Copy', '#0f0', STOCK_STATS, false, 1);
    copy.lane = 1; copy.fromLane = 1; copy.laneT = 1; copy.deslotTimer = 0;
    copy.pitZoneIn = false; copy.pitZoneLength = 99; copy.pitIllegalTime = 9;
    copy.pitPassTime = 9; copy.pitPenalized = false;
    copy.contactCooldowns = { someone: 0.9 };
    copySim.applySnapshotCar(copy.id, { ...snap, id: copy.id });
    const restored = copy as unknown as Record<string, unknown>;
    check('applySnapshotCar restores scalars and clears contactCooldowns',
      restored['fromLane'] === 0 && restored['deslotTimer'] === 1.7 && restored['pitZoneIn'] === true
      && restored['pitZoneLength'] === 8 && restored['pitIllegalTime'] === 0.33 && restored['pitPassTime'] === 0.42
      && restored['pitPenalized'] === true && Object.keys(restored['contactCooldowns'] as object).length === 0,
      `fromLane=${copy.fromLane} timer=${copy.deslotTimer} cooldowns=${JSON.stringify(copy.contactCooldowns)}`);

    // Legacy snapshot shape (new fields absent) must apply with sane defaults.
    const legacy = { ...snap } as unknown as Record<string, unknown>;
    for (const k of ['fromLane', 'deslotTimer', 'pitZoneIn', 'pitZoneLength', 'pitIllegalTime', 'pitPassTime', 'pitPenalized']) delete legacy[k];
    copy.pitPenalized = true; copy.deslotTimer = 2.5; copy.contactCooldowns = { x: 1 };
    copySim.applySnapshotCar(copy.id, legacy as never);
    const legacyOut = copy as unknown as Record<string, unknown>;
    check('applySnapshotCar tolerates legacy snapshot (defaults + cooldowns cleared)',
      legacyOut['pitPenalized'] === false && legacyOut['deslotTimer'] === 0 && legacyOut['pitZoneIn'] === false
      && Object.keys(legacyOut['contactCooldowns'] as object).length === 0,
      `penalized=${copy.pitPenalized} timer=${copy.deslotTimer}`);
    void carried;
  }

  // ── Lap crossing at crawl speed (no speed gate, unwrapped-s floor) ──
  {
    const spline = new TrackSpline(officialTracks()[0]);
    const L = spline.length;
    const crawl = (lap: number) => {
      const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
      const car = sim.addCar('Crawl', '#f00', STOCK_STATS, false, 0);
      car.s = L - 0.002; car.lap = lap; car.lapStart = 0; car.speed = 0.4;
      sim.start();
      sim.step(1 / 60, new Map([[car.id, { throttle: 0, brake: 0, laneChange: false }]]));
      return car;
    };
    const first = crawl(-1);
    check('lap crossing at crawl speed: first crossing -1 -> 0', first.lap === 0, `lap=${first.lap} s=${first.s.toFixed(3)}`);
    const done = crawl(0);
    check('lap crossing at crawl speed: completed lap counts + lap time stamped',
      done.lap === 1 && done.lastLapTime !== null && done.lastLapTime > 0,
      `lap=${done.lap} lastLap=${done.lastLapTime}`);
  }

  // ── Curvature: finite sign-preserving cap; synthetic k=0.5 ──
  {
    const spline = new TrackSpline(officialTracks()[0]);
    spline.samples[0].signedCurvature = 0.5;
    const inside = spline.laneCurvatureAt(0, 1.9);
    spline.samples[0].signedCurvature = -0.5;
    const insideNeg = spline.laneCurvatureAt(0, -1.9);
    const outside = (spline.samples[0].signedCurvature = 0.5, spline.laneCurvatureAt(0, -1.9));
    check('synthetic k=0.5: inside lane capped finite at k/0.1 = 5 (not Infinity, not 0.35-floor)',
      Number.isFinite(inside) && Math.abs(inside - 5) < 1e-9, `inside=${inside}`);
    check('synthetic k=-0.5: cap is sign-preserving (-5)',
      Number.isFinite(insideNeg) && Math.abs(insideNeg + 5) < 1e-9, `insideNeg=${insideNeg}`);
    check('synthetic k=0.5: outside lane uncapped k/(1+0.95)',
      Math.abs(outside - 0.5 / 1.95) < 1e-9, `outside=${outside}`);
    check('laneCurvatureFor shared helper: finite sign-preserving cap (k=±0.5 -> ±5, zero, moderate uncapped)',
      Math.abs(laneCurvatureFor(0.5, 1.9) - 5) < 1e-9 && Number.isFinite(laneCurvatureFor(0.5, 1.9))
      && Math.abs(laneCurvatureFor(-0.5, -1.9) + 5) < 1e-9
      && laneCurvatureFor(0, 1.9) === 0
      && Math.abs(laneCurvatureFor(0.16, 1.9) - 0.16 / (1 - 0.16 * 1.9)) < 1e-12,
      `cap+=${laneCurvatureFor(0.5, 1.9)} cap-=${laneCurvatureFor(-0.5, -1.9)}`);

    // The sim must use the same capped value: a synthetic 0.5 bend at crawl
    // speed produces gripRatio from kappa=5, not the old 0.35-floor 1.43.
    const spline2 = new TrackSpline(officialTracks()[0]);
    let idx = -1;
    for (let i = 5; i < spline2.samples.length - 5; i++) {
      if (spline2.samples[i].curvature < 0.005) { idx = i; break; }
    }
    for (let i = idx - 3; i <= idx + 3; i++) spline2.samples[i].signedCurvature = 0.5;
    const sim = new RaceSim(spline2, { laps: 3, weather: 'dry', pitRule: false });
    const car = sim.addCar('Synth', '#f00', statsForLevels(0, 0, 0, 0), false, 0);
    car.s = idx * spline2.spacing - 6 / 60; car.lap = 0; car.speed = 6; car.lane = 1; car.fromLane = 1; car.lateral = 1.9;
    sim.start();
    sim.step(1 / 60, new Map([[car.id, { throttle: 0, brake: 0, laneChange: false }]]));
    check('sim grip uses shared finite cap (synthetic bend gripRatio > 6, not ~2.3)',
      car.gripRatio > 6 && Number.isFinite(car.gripRatio), `gripRatio=${car.gripRatio.toFixed(2)}`);

    // Shipped tracks: the cap must never bind (denominator floor 0.1 needs
    // |k·d| > 0.9; shipped max is ~0.30), so lane curvature == uncapped there.
    let maxKd = 0, maxDev = 0;
    for (const t of [...officialTracks(), ...templateTracks(), starterTrack()]) {
      const sp = new TrackSpline(t);
      sp.samples.forEach((smp, i) => {
        for (const d of [1.9, -1.9]) {
          maxKd = Math.max(maxKd, Math.abs(smp.signedCurvature * d));
          const uncapped = smp.signedCurvature / (1 - smp.signedCurvature * d);
          maxDev = Math.max(maxDev, Math.abs(sp.laneCurvatureAt(i * sp.spacing, d) - uncapped));
        }
      });
    }
    check('curvature cap never binds on shipped tracks (|k·d| <= 0.9, lane == uncapped)',
      maxKd <= 0.9 && maxDev < 1e-12, `maxKd=${maxKd.toFixed(3)} maxDev=${maxDev.toExponential(1)}`);
  }

  // ── TrackSpline asserts known kinds; catalogByKey stays tolerant ──
  {
    const base = starterTrack();
    const bad = { ...base, pieces: [...base.pieces.slice(0, 3), { id: 'bad', kind: 'nope-kind', dir: 'R' as const }, ...base.pieces.slice(3)] };
    let msg = '';
    try { new TrackSpline(bad); } catch (e) { msg = String(e); }
    check('TrackSpline constructor throws on unknown piece kind', /nope-kind/.test(msg), msg);
    check('catalogByKey stays tolerant for display (unknown -> Straight, no global throw)',
      catalogByKey('nope-kind').key === 'straight');
    check('legacy kinds remain known (assert does not reject shipped legacy pieces)',
      isKnownKind('skid-chicane') && isKnownKind('lane-straight') && catalogByKey('skid-chicane').bulge === true);
  }

  // ── findCrossings: vertex crossings deduped; step=1 finds what step=2 skips ──
  {
    const pt = (x: number, z: number): ControlPoint => ({ x, y: 0, z, lane: false, pit: false, banked: false, flex: 0, pieceId: '' });
    const near = (xs: Array<{ x: number; z: number }>, x: number, z: number, tol = 1e-6) =>
      xs.filter((c) => Math.hypot(c.x - x, c.z - z) <= tol).length;

    const vertexPts = [pt(0, 0), pt(10, 0), pt(20, -10), pt(20, -20), pt(10, -20), pt(10, 0), pt(10, 10), pt(0, 10)];
    const atVertex = findCrossings(vertexPts, 1);
    check('findCrossings(step=1): vertex crossing found exactly once (deduped)',
      near(atVertex, 10, 0) === 1 && atVertex.length === 1,
      `count=${atVertex.length} at=${JSON.stringify(atVertex.map((c) => [c.x, c.z]))}`);
    const defaultStep = findCrossings(vertexPts);
    check('findCrossings default stays step=2 for editor display',
      near(defaultStep, 10, -5, 1e-6) >= 1 && near(defaultStep, 10, 0) === 0,
      `at=${JSON.stringify(defaultStep.map((c) => [c.x.toFixed(1), c.z.toFixed(1)]))}`);

    const stepPts = [pt(0, -10), pt(0, 0), pt(10, 0), pt(20, -10), pt(5, -10), pt(5, 10), pt(15, 10), pt(0, 10)];
    const step1 = findCrossings(stepPts, 1);
    const step2 = findCrossings(stepPts, 2);
    check('findCrossings(step=1) finds crossing at (5,0) that step=2 chords skip',
      near(step1, 5, 0, 1e-6) >= 1 && near(step2, 5, 0, 1e-6) === 0,
      `step1=${step1.length} step2=${step2.length} step1at=${JSON.stringify(step1.filter((c) => Math.hypot(c.x - 5, c.z) < 2).map((c) => [c.x, c.z]))}`);

    // Broadphase path (n >= 96 sampled segments): on long polylines the grid
    // prunes the O(n²) scan but must return exactly the full scan's crossings,
    // in the same order. Lock it against an inline naive reference on a large
    // clean loop and a large self-crossing loop, at both step=1 and step=2.
    const naiveCrossings = (pts: ControlPoint[], step: number) => {
      const out: Array<{ x: number; z: number; indexA: number; indexB: number }> = [];
      if (pts.length < 8) return out;
      const idxs: number[] = []; for (let i = 0; i < pts.length; i += step) idxs.push(i);
      const n = idxs.length;
      for (let i = 0; i < n; i++) {
        const a = pts[idxs[i]], b = pts[idxs[(i + 1) % n]];
        for (let j = i + 2; j < n; j++) {
          if (i === 0 && j === n - 1) continue;
          const c = pts[idxs[j]], d = pts[idxs[(j + 1) % n]];
          const rX = b.x - a.x, rZ = b.z - a.z, sX = d.x - c.x, sZ = d.z - c.z;
          const den = rX * sZ - rZ * sX; if (Math.abs(den) < 1e-9) continue;
          const t = ((c.x - a.x) * sZ - (c.z - a.z) * sX) / den;
          const u = ((c.x - a.x) * rZ - (c.z - a.z) * rX) / den;
          if (t < 0 || t > 1 || u < 0 || u > 1) continue;
          const eA = t <= 1e-9 ? i : t >= 1 - 1e-9 ? (i + 1) % n : -1;
          const eB = u <= 1e-9 ? j : u >= 1 - 1e-9 ? (j + 1) % n : -1;
          if (eA >= 0 && eB >= 0) { const dd = Math.abs(eA - eB); if (Math.min(dd, n - dd) <= 1) continue; }
          const x = a.x + rX * t, z = a.z + rZ * t;
          if (out.some((o) => Math.hypot(o.x - x, o.z - z) <= 1e-6)) continue;
          out.push({ x, z, indexA: idxs[i], indexB: idxs[j] });
        }
      }
      return out;
    };
    const circlePts: ControlPoint[] = [];
    const eightPts: ControlPoint[] = [];
    const NBP = 240;
    for (let i = 0; i < NBP; i++) {
      const t = (i / NBP) * Math.PI * 2;
      circlePts.push(pt(Math.cos(t) * 120, Math.sin(t) * 120));
      eightPts.push(pt(Math.cos(t) * 120, Math.sin(t) * Math.cos(t) * 120)); // lemniscate: crosses at origin
    }
    let bpOk = true; let bpDetail = '';
    for (const [label, pts] of [['clean', circlePts], ['crossing', eightPts]] as const) {
      for (const step of [1, 2]) {
        const got = findCrossings(pts, step).map((c) => `${c.x.toFixed(6)},${c.z.toFixed(6)},${c.indexA},${c.indexB}`);
        const want = naiveCrossings(pts, step).map((c) => `${c.x.toFixed(6)},${c.z.toFixed(6)},${c.indexA},${c.indexB}`);
        if (JSON.stringify(got) !== JSON.stringify(want)) { bpOk = false; bpDetail = `${label} step=${step}: got ${got.length} want ${want.length}`; }
      }
    }
    check(`findCrossings broadphase (n>=96) identical to full scan on large clean/crossing loops (${NBP} pts)`,
      bpOk && findCrossings(circlePts, 1).length === 0 && findCrossings(eightPts, 1).length >= 1,
      bpDetail || `clean=${findCrossings(circlePts, 1).length} eight=${findCrossings(eightPts, 1).length}`);
  }

  // ── reverseTrack: per-kind dir flip + ramp swap; double-reverse identity;
  //    all-kinds retrace property (no exclusions) + closed-loop integration ──
  {
    const byKey = new Map<string, (typeof CATALOG)[number]>();
    for (const e of [...CATALOG, ...LEGACY_CATALOG]) if (!byKey.has(e.key)) byKey.set(e.key, e);
    let flipOk = true; let flipDetail = ''; let kindsTested = 0;
    for (const e of byKey.values()) {
      kindsTested++;
      const expectFlip = e.kind === 'curve' || !!e.bulge;
      const expectKind = e.key === 'ramp-up' ? 'ramp-down' : e.key === 'ramp-down' ? 'ramp-up' : e.key;
      for (const dir of ['L', 'R'] as const) {
        const rev = reverseTrack(makeTrack('One', 'test', [piece(e.key, dir)]));
        const got = rev.pieces[0];
        const expectDir = expectFlip ? (dir === 'L' ? 'R' : 'L') : dir;
        if (got.kind !== expectKind || got.dir !== expectDir) {
          flipOk = false; flipDetail = `${e.key}:${dir} -> ${got.kind}:${got.dir} (want ${expectKind}:${expectDir})`;
        }
      }
    }
    check(`reverseTrack flips dir iff curve||bulge (sway S-envelope retraces without a flip), swaps ramps (all ${kindsTested} catalog kinds)`, flipOk, flipDetail);

    const mixed = {
      ...makeTrack('Mixed', 'test', [
        piece('skid-chicane', 'R'), piece('side-swipe', 'L'), piece('curve-r2-45', 'L'),
        piece('ramp-up'), piece('straight'), piece('banked', 'R'), piece('chicane-curved', 'L'),
      ]),
      startHeadingDeg: 45,
    };
    const twice = reverseTrack(reverseTrack(mixed));
    check('reverseTrack double-reverse is identity (pieces + heading)',
      JSON.stringify(twice.pieces) === JSON.stringify(mixed.pieces) && twice.startHeadingDeg === 45,
      `heading=${twice.startHeadingDeg}`);
    const starter1 = starterTrack();
    const twiceStarter = reverseTrack(reverseTrack(starter1));
    check('reverseTrack double-reverse identity on starter track',
      JSON.stringify(twiceStarter.pieces) === JSON.stringify(starter1.pieces));

    // ── All-kinds retrace property (no exclusions) ──
    // For every catalog kind and both bend directions, walking the
    // reverseTrack-transformed piece from the forward piece's END pose must
    // reproduce the forward centreline point-for-point in reverse. This is the
    // player-facing contract of the editor's "⇄ Reverse" button: run the SAME
    // circuit the other way, not a mirror image. Single-piece walks skip
    // auto-bridge / joint-blend / elastic-flex, so this isolates piece geometry.
    // Sway S-bends retrace WITHOUT a dir flip (antisymmetric envelope); bulge
    // and curves retrace WITH the flip; the curved-chicane radial wiggle is
    // scaled by sgn so it retraces too. Ramps are tested as an up/down pair.
    const norm360 = (h: number) => ((h % 360) + 360) % 360;
    const pieceRetraceDev = (def: TrackDefinition): number => {
      const fwd = walkSequence(def);
      const revDef = reverseTrack(def);
      revDef.startHeadingDeg = norm360(fwd.endHeadingDeg + 180);
      const rev = walkSequence(revDef);
      const endLevel = fwd.points.length ? fwd.points[fwd.points.length - 1].y : 0;
      const revPts = rev.points.map((p) => ({ ...p, x: p.x + fwd.endX, z: p.z + fwd.endY, y: p.y + endLevel }));
      const back = [...fwd.points].reverse();
      if (revPts.length !== back.length) return Infinity;
      let m = 0;
      for (let i = 0; i < back.length; i++) m = Math.max(m, Math.hypot(revPts[i].x - back[i].x, revPts[i].y - back[i].y, revPts[i].z - back[i].z));
      return m;
    };
    let retraceOk = true; let retraceDetail = ''; let retraceKinds = 0;
    for (const e of byKey.values()) {
      if (e.key === 'ramp-up' || e.key === 'ramp-down') continue; // elevation handled as a pair below
      retraceKinds++;
      for (const dir of ['L', 'R'] as const) {
        const d = pieceRetraceDev(makeTrack('One', 'test', [piece(e.key, dir)]));
        if (!(d < 0.25)) { retraceOk = false; retraceDetail = `${e.key}:${dir} dev=${d.toFixed(3)}`; }
      }
    }
    const rampDev = pieceRetraceDev(makeTrack('Ramp', 'test', [piece('ramp-up'), piece('ramp-down')]));
    if (!(rampDev < 0.25)) { retraceOk = false; retraceDetail = `ramp pair dev=${rampDev.toFixed(3)}`; }
    check(`reverseTrack retraces the centreline for every catalog kind, no exclusions (${retraceKinds} kinds × L/R + ramp pair)`,
      retraceOk, retraceDetail);

    // Closed-loop integration: a rounded rectangle carrying a bulge chicane, a
    // straight S-bend sway (equal-length swap), a curved chicane (same 45°/r2
    // corner swap) and a ramp up/down pair — all exactly length/angle-preserving,
    // so the loop closes and the reversed walk must retrace the same centreline
    // through the full walkSequence pipeline (auto-bridge / joint-blend / flex).
    const rect = makeTrack('Rect', 'test', [
      piece('starting-straight'), piece('skid-chicane', 'R'), piece('side-swipe', 'L'), piece('straight'),
      piece('chicane-curved', 'R'), piece('curve-r2-45', 'R'),
      piece('straight'), piece('straight'),
      piece('curve-r2-45', 'R'), piece('curve-r2-45', 'R'),
      piece('straight'), piece('straight'), piece('straight'), piece('straight'),
      piece('curve-r2-45', 'R'), piece('curve-r2-45', 'R'),
      piece('ramp-up'), piece('ramp-down'),
      piece('curve-r2-45', 'R'), piece('curve-r2-45', 'R'),
    ]);
    const fwd = walkSequence(rect).points;
    const rev = walkSequence(reverseTrack(rect)).points;
    const segDist = (p: ControlPoint, a: ControlPoint, b: ControlPoint) => {
      const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
      const len2 = abx * abx + aby * aby + abz * abz || 1e-12;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / len2));
      return Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t), p.z - (a.z + abz * t));
    };
    const maxToPolyline = (pts: ControlPoint[], line: ControlPoint[]) => {
      let m = 0;
      for (const p of pts) {
        let best = Infinity;
        for (let i = 0; i < line.length; i++) best = Math.min(best, segDist(p, line[i], line[(i + 1) % line.length]));
        m = Math.max(m, best);
      }
      return m;
    };
    const dRevToFwd = maxToPolyline(rev, fwd);
    const dFwdToRev = maxToPolyline(fwd, rev);
    check('reverseTrack closed-loop walk retraces forward walk (bulge + sway + curved chicane + ramps, no exclusions)',
      Math.max(dRevToFwd, dFwdToRev) < 0.5, `rev->fwd=${dRevToFwd.toFixed(3)} fwd->rev=${dFwdToRev.toFixed(3)}`);
  }

  // ── Dead code: unused SequenceWalk.totalLength + detectSelfIntersection ──
  {
    const w = walkSequence(starterTrack());
    check('SequenceWalk.totalLength removed (unused, differed from polylineLength)',
      !('totalLength' in w));
    check('detectSelfIntersection deleted (dead; validation uses findCrossings)',
      typeof (trackModelModule as unknown as Record<string, unknown>)['detectSelfIntersection'] !== 'function');
    const singular = solve3([[1, 1, 1], [2, 2, 2], [3, 3, 3]], [1, 2, 3]);
    const A = [[2, 1, 0], [1, 3, 1], [0, 1, 2]];
    const sol = solve3(A, [1, 2, 3]);
    const residual = sol ? Math.max(...A.map((row, i) => Math.abs(row.reduce((s, v, j) => s + v * sol[j], 0) - [1, 2, 3][i]))) : Infinity;
    check('solve3 returns null on singular matrix; solves a regular system',
      singular === null && sol !== null && residual < 1e-9,
      `singular=${singular} residual=${residual}`);
  }
}

// Session 5 — editor share codec (TextEncoder/TextDecoder chunked
// base64url, byte-compatible with the legacy escape/unescape links) and
// glyphGeom invariants.
{
  const fixtureDef: TrackDefinition = {
    id: 'custom-fixture1',
    name: 'Café 🏁 GP',
    author: 'Zoë 🏎️',
    version: 2,
    pieces: [
      { id: 'p0', kind: 'starting-straight', dir: 'R' },
      { id: 'p1', kind: 'straight', dir: 'R' },
      { id: 'p2', kind: 'curve-r2-45', dir: 'R' },
    ],
    createdAt: 1700000000000,
  };
  // Frozen old-format link, minted with the legacy
  // btoa(unescape(encodeURIComponent(JSON))) base64url codec for exactly
  // the definition above (emoji + non-ASCII in name and author).
  const OLD_LINK = 'eyJpZCI6ImN1c3RvbS1maXh0dXJlMSIsIm5hbWUiOiJDYWbDqSDwn4-BIEdQIiwiYXV0aG9yIjoiWm_DqyDwn4-O77iPIiwidmVyc2lvbiI6MiwicGllY2VzIjpbeyJpZCI6InAwIiwia2luZCI6InN0YXJ0aW5nLXN0cmFpZ2h0IiwiZGlyIjoiUiJ9LHsiaWQiOiJwMSIsImtpbmQiOiJzdHJhaWdodCIsImRpciI6IlIifSx7ImlkIjoicDIiLCJraW5kIjoiY3VydmUtcjItNDUiLCJkaXIiOiJSIn1dLCJjcmVhdGVkQXQiOjE3MDAwMDAwMDAwMDB9';
  const normalized = validateTrackShape(fixtureDef)!;
  const fromOld = decodeShare(OLD_LINK);
  check('old-format share link decodes byte-identically (emoji/non-ASCII fixture)',
    JSON.stringify(fromOld) === JSON.stringify(normalized)
    && fromOld?.name === 'Café 🏁 GP' && fromOld?.author === 'Zoë 🏎️',
    `name=${fromOld?.name} author=${fromOld?.author}`);
  check('new encoder mints the identical link for the same definition (byte-compatible)',
    encodeShare(fixtureDef) === OLD_LINK,
    `new=${encodeShare(fixtureDef).slice(0, 48)}…`);
  check('new share link round-trips emoji/non-ASCII name+author',
    JSON.stringify(decodeShare(encodeShare(fixtureDef))) === JSON.stringify(normalized));
  const paddedOld = OLD_LINK + '='.repeat((4 - (OLD_LINK.length % 4)) % 4);
  check('padded variant of the old link decodes the same',
    JSON.stringify(decodeShare(paddedOld)) === JSON.stringify(normalized));

  // >8KiB of JSON (200 pieces + long blurb) exercises the encoder's chunk
  // loop; multibyte characters ride along in name/blurb.
  const bigDef: TrackDefinition = {
    ...fixtureDef,
    name: 'Big Café 🏁',
    blurb: 'é🏁'.repeat(120),
    pieces: Array.from({ length: 200 }, (_, i) => ({ id: `piece-${i}-${'x'.repeat(40)}`, kind: 'straight', dir: 'R' as const })),
  };
  check('large track share link round-trips across encoder chunks (>8KiB JSON)',
    JSON.stringify(bigDef).length > 8192
    && JSON.stringify(decodeShare(encodeShare(bigDef))) === JSON.stringify(validateTrackShape(bigDef)),
    `jsonBytes=${JSON.stringify(bigDef).length}`);
  check('decodeShare rejects garbage / empty input',
    decodeShare('!!!not-base64!!!') === null && decodeShare('') === null);

  // glyphGeom invariants over every catalog entry (incl. legacy pieces the
  // palette can be handed via catalogByKey) in both directions.
  const entries = new Map<string, (typeof CATALOG)[number]>();
  for (const e of [...CATALOG, ...LEGACY_CATALOG]) if (!entries.has(e.key)) entries.set(e.key, e);
  // Coordinate pairs from a glyph path; arc radii (A r,r …) are not coords.
  const pairsOf = (d: string): Array<readonly [number, number]> => {
    const cleaned = d.replace(/A-?[\d.]+,-?[\d.]+/g, 'A');
    return [...cleaned.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  };
  let glyphOk = true;
  let glyphDetail = '';
  for (const e of entries.values()) {
    for (const dir of ['L', 'R'] as const) {
      const g = glyphGeom(e, dir);
      const pairs = pairsOf(g.d);
      const finite = g.d.startsWith('M')
        && [...g.d.matchAll(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)].every((m) => Number.isFinite(Number(m[0])))
        && g.hatches.every((h) => [h.x1, h.y1, h.x2, h.y2].every(Number.isFinite));
      const inBox = pairs.length >= 2 && pairs.every(([x, y]) => x >= 0 && x <= 44 && y >= 0 && y <= 30)
        && g.hatches.every((h) => h.x1 >= 0 && h.x1 <= 44 && h.x2 >= 0 && h.x2 <= 44 && h.y1 >= 0 && h.y1 <= 30 && h.y2 >= 0 && h.y2 <= 30);
      const hatchCount = g.hatches.length === (e.zone === 'banked' ? 3 : 0);
      let extentOk = true;
      if (e.kind === 'curve' && pairs.length >= 2) {
        const xs = pairs.map((p) => p[0]), ys = pairs.map((p) => p[1]);
        extentOk = Math.max(...xs) - Math.min(...xs) <= 32.01 && Math.max(...ys) - Math.min(...ys) <= 20.01;
      }
      if (!(finite && inBox && hatchCount && extentOk)) {
        glyphOk = false;
        glyphDetail = `${e.key}:${dir} finite=${finite} inBox=${inBox} hatches=${g.hatches.length} extentOk=${extentOk} d=${g.d}`;
        break;
      }
    }
    if (!glyphOk) break;
    // L is the vertical mirror (about y=15) of R, hatches included.
    const gr = glyphGeom(e, 'R'), gl = glyphGeom(e, 'L');
    const pr = pairsOf(gr.d), pl = pairsOf(gl.d);
    const mirrored = pr.length === pl.length
      && pr.every(([x, y], i) => Math.abs(pl[i][0] - x) < 0.01 && Math.abs(pl[i][1] - (30 - y)) < 0.01)
      && gr.hatches.length === gl.hatches.length
      && gr.hatches.every((h, i) => Math.abs(gl.hatches[i].x1 - h.x1) < 1e-9
        && Math.abs(gl.hatches[i].y1 - (30 - h.y1)) < 1e-9
        && Math.abs(gl.hatches[i].x2 - h.x2) < 1e-9
        && Math.abs(gl.hatches[i].y2 - (30 - h.y2)) < 1e-9);
    if (!mirrored) { glyphOk = false; glyphDetail = `${e.key}: L/R not mirrored`; break; }
  }
  check(`glyphGeom invariants for all ${entries.size} catalog entries x L/R (finite, in 44x30 box, banked hatches, curve extent <=32x20, L/R mirror)`,
    glyphOk, glyphDetail);

  const straightWidth = (key: string): number => {
    const pairs = pairsOf(glyphGeom(catalogByKey(key), 'R').d);
    const xs = pairs.map((p) => p[0]);
    return Math.max(...xs) - Math.min(...xs);
  };
  check('glyphGeom straight widths ordered by length (full 38 > half 19 > quarter 13.3)',
    Math.abs(straightWidth('straight') - 38) < 0.01
    && Math.abs(straightWidth('straight-half') - 19) < 0.01
    && Math.abs(straightWidth('straight-quarter') - 13.3) < 0.01,
    `full=${straightWidth('straight')} half=${straightWidth('straight-half')} quarter=${straightWidth('straight-quarter')}`);
}

// ── Session 7 — coverage expansion ─────────────────────────────────────────
// Weather grip behaviour (every RaceSim above is dry), crafted-track editor
// negative constraints, lane-change blocking behaviour, and the extracted
// pure helpers (Clean Racing Bonus / camera cycle / gamepad deadzone /
// audio-preset invariants). Each check is mutation-verified in the session
// report: breaking the underlying behaviour turns it red.
{
  // ── Weather grip multipliers through RaceSim stepping ──
  // A synthetic constant-curvature bend (signedCurvature pinned on every
  // sample, the same seam as the Session-3 synthetic-k tests) lets identical
  // cars differ only by weather. Idle input (no throttle/brake) keeps the
  // friction-circle factor at 1, so first-step gripRatio scales exactly by
  // 1/WEATHER_GRIP; the sustained runs then prove the outcome (deslot)
  // behaviour, not just the arithmetic.
  const weatherRun = (weather: 'dry' | 'wet' | 'storm', speed: number, steps: number, pinSpeed: boolean) => {
    const spline = new TrackSpline(officialTracks()[0]);
    for (const s of spline.samples) s.signedCurvature = 0.12;
    const sim = new RaceSim(spline, { laps: 3, weather, pitRule: false });
    const car = sim.addCar('W', '#f00', STOCK_STATS, false, 0);
    car.s = 100; car.lap = 0; car.speed = speed; car.lane = 1; car.fromLane = 1; car.lateral = LANE_OFFSET; car.laneT = 1;
    sim.start();
    let firstRatio = 0, deslotStep = -1;
    for (let i = 0; i < steps; i++) {
      if (pinSpeed) car.speed = speed;
      sim.step(1 / 60, new Map([[car.id, { throttle: 0, brake: 0, laneChange: false }]]));
      if (i === 0) firstRatio = car.gripRatio;
      if (car.deslothed && deslotStep < 0) deslotStep = i;
    }
    return { firstRatio, deslotStep, gripRatio: car.gripRatio, deslothed: car.deslothed };
  };
  check('weather grip multipliers: dry=1, wet=0.78, storm=0.62',
    WEATHER_GRIP.dry === 1 && WEATHER_GRIP.wet === 0.78 && WEATHER_GRIP.storm === 0.62,
    JSON.stringify(WEATHER_GRIP));
  {
    const dry = weatherRun('dry', 9, 1, false);
    const wet = weatherRun('wet', 9, 1, false);
    const storm = weatherRun('storm', 9, 1, false);
    const rel = (a: number, b: number) => Math.abs(a - b) / b;
    check('weather grip behaviour: wet/storm gripRatio = dry x 1/0.78, 1/0.62 in the same bend',
      rel(wet.firstRatio / dry.firstRatio, 1 / 0.78) <= 0.02 && rel(storm.firstRatio / dry.firstRatio, 1 / 0.62) <= 0.02,
      `dry=${dry.firstRatio.toFixed(4)} wet=${wet.firstRatio.toFixed(4)} storm=${storm.firstRatio.toFixed(4)}`);
  }
  {
    // Pinned at 10 u/s in the same bend: dry stays under the limit forever,
    // wet accumulates deslot energy and goes off, storm goes off sooner.
    const dry = weatherRun('dry', 10, 240, true);
    const wet = weatherRun('wet', 10, 240, true);
    const storm = weatherRun('storm', 10, 240, true);
    check('weather grip behaviour: 10 u/s bend is safe dry, deslotes wet, deslotes sooner in storm',
      dry.deslotStep < 0 && dry.gripRatio < 1
      && wet.deslotStep >= 0 && wet.deslotStep < 240
      && storm.deslotStep >= 0 && storm.deslotStep < wet.deslotStep,
      `deslotSteps dry=${dry.deslotStep} wet=${wet.deslotStep} storm=${storm.deslotStep} dryGrip=${dry.gripRatio.toFixed(3)}`);
  }

  // ── Crafted-track editor negatives (validateTrack = the editor gate) ──
  {
    // Min lap length, isolated: a perfect 4x90° circle closes cleanly and
    // its ONLY issue is the too-short lap.
    const tiny = makeTrack('Tiny Circle', 'test', [
      piece('curve-r2-90', 'R'), piece('curve-r2-90', 'R'), piece('curve-r2-90', 'R'), piece('curve-r2-90', 'R'),
    ]);
    const tinyV = validateTrack(tiny);
    check('editor negative: closed lap under MIN_LAP_LENGTH rejected for length alone',
      !tinyV.ok && tinyV.lapLength < MIN_LAP_LENGTH && tinyV.closureError < 2 && Math.abs(tinyV.headingErrorDeg) < 1.5
      && tinyV.issues.length === 1 && /too short/.test(tinyV.issues[0]),
      `len=${tinyV.lapLength.toFixed(1)} issues=${JSON.stringify(tinyV.issues)}`);

    // Same-level self-crossing, isolated to the crossing issue (plus the
    // deliberate non-closure of the crafted chain): clash classification is
    // what validateTrack turns into the editor rejection message.
    const fig8 = makeTrack('Figure Eight', 'test', [
      piece('straight'), piece('curve-r1-45', 'R'), piece('straight'), piece('curve-r1-45', 'R'),
      piece('straight-half'), piece('curve-r1-45', 'R'), piece('straight'), piece('curve-r1-45', 'R'),
      piece('curve-r1-45', 'L'), piece('straight'), piece('curve-r1-45', 'L'),
      piece('straight-half'), piece('curve-r1-45', 'L'), piece('straight'), piece('curve-r1-45', 'L'),
      piece('straight'),
    ]);
    const fig8V = validateTrack(fig8);
    check('editor negative: same-level self-crossing rejected (clash, selfIntersects)',
      !fig8V.ok && fig8V.selfIntersects && fig8V.clashCrossings >= 1
      && fig8V.issues.some((i) => /crosses itself at the same level/.test(i)),
      `clash=${fig8V.clashCrossings} bridged=${fig8V.bridgedCrossings} issues=${JSON.stringify(fig8V.issues)}`);

    // Positive controls: a ramp-bridged crossing, and the same crossing with
    // ramps swapped for flat straights (auto-bridge lifts the later strand
    // in the walk), are both accepted — only unbridged clashes reject.
    const backOk = validateTrack(makeTrack('Double Back', 'test', doubleBackPieces()));
    check('editor control: bridge crossing (ramps) accepted, not a clash',
      backOk.ok && backOk.clashCrossings === 0 && backOk.bridgedCrossings >= 1,
      `bridged=${backOk.bridgedCrossings} issues=${JSON.stringify(backOk.issues)}`);
    const backFlat = validateTrack(makeTrack('Double Back Flat', 'test',
      doubleBackPieces().map((p) => (p.kind === 'ramp-up' || p.kind === 'ramp-down' ? piece('straight') : p))));
    check('editor control: flat same-plan crossing auto-bridges in the walk, accepted',
      backFlat.ok && backFlat.clashCrossings === 0 && backFlat.bridgedCrossings >= 1,
      `bridged=${backFlat.bridgedCrossings} issues=${JSON.stringify(backFlat.issues)}`);

    // The raw classification validateTrack consumes: same-level strands are
    // clashes (bridged=false); raising one strand a level makes it a bridge.
    const rawPt = (x: number, z: number, y = 0): ControlPoint => ({ x, y, z, lane: false, pit: false, banked: false, flex: 0, pieceId: '' });
    const loopA = [rawPt(0, 0), rawPt(16, 0), rawPt(24, 8), rawPt(24, 24), rawPt(16, 32), rawPt(8, 24), rawPt(8, 8)];
    const loopB = loopA.map((p) => rawPt(16 - p.x, 16 - p.z));
    const rawSame = findCrossings([...loopA, ...loopB.slice(1)], 1);
    const rawRaised = findCrossings([...loopA, ...loopB.slice(1).map((p) => rawPt(p.x, p.z, LEVEL_HEIGHT))], 1);
    check('findCrossings: same-level crossing is a clash, one-level-raised strand is bridged',
      rawSame.length >= 1 && rawSame.every((c) => !c.bridged && c.clearance < 0.5)
      && rawRaised.length >= 1 && rawRaised.every((c) => c.bridged && c.clearance >= 1),
      `same=${JSON.stringify(rawSame.map((c) => c.clearance.toFixed(2)))} raised=${JSON.stringify(rawRaised.map((c) => c.clearance.toFixed(2)))}`);

    // Ramp bounds + elevation return on the elevated-plateau rectangle
    // (ramp pieces are full straights in plan, so mutations change only
    // elevation, never closure/geometry).
    const plateauPieces = () => [
      piece('straight'), piece('straight'), piece('ramp-up'),
      piece('curve-r2-45'), piece('curve-r2-45'),
      piece('straight'), piece('straight'),
      piece('curve-r2-45'), piece('curve-r2-45'),
      piece('ramp-down'), piece('straight'), piece('straight'), piece('straight'),
      piece('curve-r2-45'), piece('curve-r2-45'),
      piece('straight'), piece('straight'),
      piece('curve-r2-45'), piece('curve-r2-45'),
    ];
    const plateauV = validateTrack(makeTrack('Plateau', 'test', plateauPieces()));
    check('editor control: elevated plateau (ramp up + return) validates', plateauV.ok, plateauV.issues.join('; '));
    const belowV = validateTrack(makeTrack('Below Table', 'test',
      plateauPieces().map((p) => (p.kind === 'ramp-up' ? piece('ramp-down') : p))));
    check('editor negative: ramp-down below level 0 rejected',
      !belowV.ok && belowV.issues.some((i) => /drops below the table/.test(i)),
      JSON.stringify(belowV.issues));
    const aboveV = validateTrack(makeTrack('Above Max', 'test',
      plateauPieces().map((p, i) => (i === 5 || i === 6 ? piece('ramp-up') : p))));
    check('editor negative: rising above max elevation (level 3) rejected',
      !aboveV.ok && aboveV.issues.some((i) => /maximum of 3 elevation levels/.test(i)),
      JSON.stringify(aboveV.issues));
    const noReturnV = validateTrack(makeTrack('No Return', 'test',
      plateauPieces().map((p) => (p.kind === 'ramp-down' ? piece('straight') : p))));
    check('editor negative: elevation not returning to start level rejected',
      !noReturnV.ok && noReturnV.issues.some((i) => /does not return to the starting level/.test(i))
      && !noReturnV.issues.some((i) => /below the table|maximum of 3/.test(i)),
      JSON.stringify(noReturnV.issues));
  }

  // ── Lane-change blocking behaviour in RaceSim (not just zone membership) ──
  {
    const spline = new TrackSpline(officialTracks()[0]);
    const zone = spline.laneZones[0];
    const mkLaneCar = (s: number) => {
      const sim = new RaceSim(spline, { laps: 3, weather: 'dry', pitRule: false });
      const car = sim.addCar('Lane', '#f00', STOCK_STATS, false, 0);
      car.s = s; car.lap = 0; car.speed = 8; car.lane = 0; car.fromLane = 0; car.laneT = 1; car.lateral = -LANE_OFFSET;
      sim.start();
      return { sim, car };
    };
    const outsideS = (zone.end + 30) % spline.length;
    const out = mkLaneCar(outsideS);
    out.sim.step(1 / 60, new Map([[out.car.id, { throttle: 0, brake: 0, laneChange: true }]]));
    const outEvents = out.sim.drainEvents();
    check('lane change outside a zone is blocked by the sim (lane held, blocked event)',
      !spline.inLaneZone(outsideS) && out.car.lane === 0 && out.car.laneT === 1
      && outEvents.some((e) => e.type === 'lanechange-blocked' && e.carId === out.car.id)
      && !out.car.deslothed,
      `s=${outsideS.toFixed(1)} lane=${out.car.lane} laneT=${out.car.laneT}`);

    const insideS = (zone.start + 5) % spline.length;
    const inn = mkLaneCar(insideS);
    inn.sim.step(1 / 60, new Map([[inn.car.id, { throttle: 0, brake: 0, laneChange: true }]]));
    const midLane = inn.car.lane;
    const midT = inn.car.laneT;
    for (let i = 0; i < 90; i++) inn.sim.step(1 / 60, new Map([[inn.car.id, { throttle: 0, brake: 0, laneChange: false }]]));
    check('lane change inside a zone is accepted and completes to the other lane',
      spline.inLaneZone(insideS) && midLane === 1 && midT < 1
      && inn.car.lane === 1 && inn.car.laneT === 1 && Math.abs(inn.car.lateral - LANE_OFFSET) < 1e-9
      && !inn.sim.events.some((e) => e.type === 'lanechange-blocked'),
      `s=${insideS.toFixed(1)} midT=${midT.toFixed(2)} lateral=${inn.car.lateral.toFixed(2)}`);
  }

  // ── Clean Racing Bonus payout condition (extracted helper) ──
  {
    const row = (patch: Partial<RaceResultRow>): RaceResultRow => ({
      name: 'P', color: '#f00', isPlayer: true, finished: true, dnf: false,
      finishTime: 60, bestLap: 30, deslots: 2, collisions: 0, penalty: 0, position: 1,
      ...patch,
    });
    check('clean racing bonus: finished, not DNF, zero collisions pays +5 (deslots ignored)',
      CLEAN_RACING_BONUS === 5 && cleanRacingBonus([row({})]) === 5);
    check('clean racing bonus: any real collision forfeits the payout',
      cleanRacingBonus([row({ collisions: 1 })]) === 0 && cleanRacingBonus([row({ collisions: 7 })]) === 0);
    check('clean racing bonus: DNF / unfinished / missing finished flag / no player row pay nothing',
      cleanRacingBonus([row({ dnf: true })]) === 0
      && cleanRacingBonus([row({ finished: false })]) === 0
      && cleanRacingBonus([row({ finished: undefined })]) === 0
      && cleanRacingBonus([row({ isPlayer: false })]) === 0
      && cleanRacingBonus([]) === 0);
    check('clean racing bonus: judged on the player row only (AI rows irrelevant)',
      cleanRacingBonus([row({ name: 'AI', isPlayer: false, collisions: 0 }), row({ collisions: 3 })]) === 0
      && cleanRacingBonus([row({ name: 'AI', isPlayer: false, collisions: 9 }), row({})]) === 5);
  }

  // ── Camera cycle + gamepad deadzone (extracted pure helpers) ──
  {
    const allModes = ['broadcast', 'chase', 'driver', 'leader', 'table', 'cinematic', 'reverse'];
    check('camera order covers every mode once, default index is chase',
      CAMERA_ORDER.length === 7 && new Set(CAMERA_ORDER).size === 7
      && allModes.every((m) => (CAMERA_ORDER as readonly string[]).includes(m))
      && CAMERA_ORDER[CHASE_CAMERA_INDEX] === 'chase',
      `order=${CAMERA_ORDER.join(',')} chaseIdx=${CHASE_CAMERA_INDEX}`);
    let idx = CHASE_CAMERA_INDEX;
    const visited: string[] = [];
    for (let i = 0; i < 7; i++) { idx = nextCameraIndex(idx); visited.push(CAMERA_ORDER[idx]); }
    check('camera cycle wraps last->first and visits every mode exactly once per lap',
      nextCameraIndex(CAMERA_ORDER.length - 1) === 0 && idx === CHASE_CAMERA_INDEX
      && new Set(visited).size === 7 && visited[6] === 'chase',
      `visited=${visited.join(',')}`);
    const dz = (v: number) => applyGamepadDeadzone(v);
    check('gamepad deadzone: below/at 0.1 -> 0, mid -> rescaled, 1 and over -> 1, negative -> 0',
      GAMEPAD_DEADZONE === 0.1
      && dz(0) === 0 && dz(0.09) === 0 && dz(0.1) === 0 && dz(-0.5) === 0
      && Math.abs(dz(0.55) - 0.5) < 1e-9 && Math.abs(dz(0.325) - 0.25) < 1e-9
      && dz(1) === 1 && dz(1.4) === 1,
      `dz(0.55)=${dz(0.55)} dz(0.325)=${dz(0.325)}`);
  }

  // ── Audio preset invariants (already a pure data module; locked here) ──
  {
    const allNumbersFinite = (v: unknown): boolean =>
      typeof v === 'number' ? Number.isFinite(v)
      : Array.isArray(v) ? v.every(allNumbersFinite)
      : v !== null && typeof v === 'object' ? Object.values(v).every(allNumbersFinite)
      : true;
    const active = AUDIO_PRESETS[ACTIVE_AUDIO_PRESET];
    check('audio presets: active preset exists, every numeric field in every preset is finite',
      !!active && Object.values(AUDIO_PRESETS).every(allNumbersFinite)
      && active.masterGain > 0 && active.masterGain <= 1
      && active.crash.length >= 1 && active.crash.every((c) => c.duration > 0 && c.frequency > 0 && c.gain > 0 && c.delayMs >= 0),
      `active=${ACTIVE_AUDIO_PRESET}`);
    const v1 = AUDIO_PRESETS['v1'];
    const v2 = AUDIO_PRESETS['v2'];
    check('audio presets: v1 carries no v2-only fields (legacy path), v2 defines them all',
      v1.motor.freqCurveExponent === undefined && v1.motor.whineRatio === undefined && v1.motor.gainMax === undefined
      && v1.motor.osc3Gain === undefined && v1.skid.freqDrift === undefined && v1.slotHum === undefined
      && v1.click.freqPerIntensity === undefined && v1.phasing === undefined
      && v2.motor.freqCurveExponent !== undefined && v2.motor.whineRatio !== undefined && v2.motor.gainMax !== undefined
      && v2.slotHum !== undefined && v2.phasing !== undefined && v2.click.freqPerIntensity !== undefined);
    check('audio presets: v2 motor peak gain respects its cap and stays below skid peak',
      !!v2.motor.gainMax
      && v2.motor.gainBase + v2.motor.gainThrottle + v2.motor.gainSpeed <= v2.motor.gainMax
      && v2.motor.gainBase + v2.motor.gainThrottle + v2.motor.gainSpeed < v2.skid.maxGain,
      `peak=${(v2.motor.gainBase + v2.motor.gainThrottle + v2.motor.gainSpeed).toFixed(3)} cap=${v2.motor.gainMax} skid=${v2.skid.maxGain}`);
  }
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures ? 1 : 0);
