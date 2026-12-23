// ── Deterministic race simulation (shared by client prediction & server) ──
// Fixed-step, pure math, no rendering dependencies. The authoritative server
// steps this; the client steps a prediction copy for the local player and
// reconciles against server snapshots. Clients only ever send inputs
// (throttle 0..1, brake, lane-change request) — anti-cheat by construction.

import { TrackSpline, LANE_OFFSET, laneCurvatureFor } from './spline.js';
import { bodyById } from './bodies.js';

export interface CarStats {
  topSpeed: number;      // world units / s
  acceleration: number;  // world units / s² at full trigger
  grip: number;          // max lateral "g" units before deslotting
  laneChangeSpeed: number; // lanes per second
}



/**
 * Stat level 0..10 → derived stats, calibrated against physical piece
 * geometry (see spline per-lane curvature): at level 0 the steady-state
 * cornering speeds land at ~30% (C156 inside lane), ~48% (C151) and ~61%
 * (C153) of top speed, with banked curves at ~65–70%. Grip grows ~3.3× by
 * level 10 while top speed grows 1.6× (v² ×2.56) — grip outpaces the
 * squared demand increase, so upgraded cars genuinely carry more speed,
 * and the first couple of levels are already felt.
 */
export function statsForLevels(top: number, acc: number, grip: number, lane: number): CarStats {
  return {
    topSpeed: 30 + top * 1.8,           // 30 … 48
    acceleration: 22 + acc * 2.4,       // 22 … 46
    grip: 18 + grip * 4.2,              // 18 … 60
    laneChangeSpeed: 1.2 + lane * 0.25, // 1.2 … 3.7
  };
}

/** The one canonical stock car: exactly the level-0 loadout on the starter
 *  body. (Previously a separate 34/27/24/1.7 that beat level-1 cars.) */
export const STOCK_STATS: CarStats = statsForLevels(0, 0, 0, 0);

function clampLevel(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(10, Math.max(0, Math.trunc(v))) : 0;
}

/**
 * Authoritative loadout → stats: clamped upgrade levels plus body mods.
 * Used identically by the server (validation) and the client (prediction),
 * so client and server can never disagree about a car's stats again.
 */
export function statsForLoadout(levels: readonly unknown[], bodyId: unknown): CarStats {
  const base = statsForLevels(clampLevel(levels[0]), clampLevel(levels[1]), clampLevel(levels[2]), clampLevel(levels[3]));
  const mods = bodyById(typeof bodyId === 'string' ? bodyId : '').mods;
  return {
    topSpeed: Math.max(1, base.topSpeed + mods.top),
    acceleration: Math.max(1, base.acceleration + mods.acc),
    grip: Math.max(1, base.grip + mods.grip),
    laneChangeSpeed: base.laneChangeSpeed,
  };
}

// ── Friction-circle grip model ─────────────────────────────────────────────
export const BANK_ANGLE_RAD = Math.PI / 18; // 10° — catalog banked-curve banking
export const BANK_K = 5.2;                  // μ bonus coefficient: 1 + k·sin(10°) ≈ ×1.90

/** Physical banking support (plus a modest tension bonus when elastic flex
 *  has bent a banked curve tighter). 1.0 outside banked zones. */
export function bankGripFactor(banked: boolean, flexRad = 0): number {
  if (!banked) return 1;
  return (1 + BANK_K * Math.sin(BANK_ANGLE_RAD)) * (1 + 0.35 * Math.max(0, flexRad));
}

/** Friction circle: longitudinal demand u∈[0,0.85] shrinks lateral grip. */
export function frictionGripFactor(uLong: number): number {
  const u = Math.min(0.85, Math.max(0, uLong));
  return Math.sqrt(1 - u * u);
}

export const DESLOT_ENERGY_THRESHOLD = 3.0; // (u/s²·s) of excess lateral impulse before deslotting
export const DESLOT_ENERGY_RECOVERY = 6;    // energy bled per second while back under the limit

export interface CarInput {
  throttle: number; // 0..1 analog trigger
  brake: number;    // 0..1
  laneChange: boolean; // edge-triggered request this step
}

export const IDLE_INPUT: CarInput = { throttle: 0, brake: 0, laneChange: false };

export type SimEvent =
  | { type: 'deslot'; carId: string }
  | { type: 'reset'; carId: string }
  | { type: 'lanechange-blocked'; carId: string }
  | { type: 'lap'; carId: string; lap: number; lapTime: number }
  | { type: 'finish'; carId: string; position: number }
  | { type: 'dnf'; carId: string }
  | { type: 'collision'; carId: string; otherId: string }
  | { type: 'phasing'; carId: string; otherId: string };

export interface CarState {
  id: string;
  name: string;
  color: string;
  stats: CarStats;
  isAI: boolean;
  // race state
  s: number;            // distance along spline (unwrapped; laps derived from it)
  speed: number;
  lane: 0 | 1;          // current target lane
  laneT: number;        // 0..1 progress of an in-flight lane change
  fromLane: 0 | 1;
  lateral: number;      // current lateral offset (world units)
  throttle: number;     // smoothed trigger actually applied
  deslothed: boolean;
  deslotTimer: number;  // counts up while off track; auto-reset at 3s
  gripRatio: number;    // lateral demand / grip limit, for HUD + AI warnings
  slipAngle: number;    // body yaw vs slot tangent (rad); + = drifting right (nose-in)
  drift: number;        // normalised slide intensity 0..1 (|slipAngle| / MAX_SLIP)
  deslotEnergy: number; // accumulated excess-lateral impulse; deslots at DESLOT_ENERGY_THRESHOLD
  lap: number;          // completed laps
  lapStart: number;     // race time at current lap start
  lastLapTime: number | null;
  bestLapTime: number | null;
  finished: boolean;
  dnf: boolean; // did-not-finish (server timeout): out of the race, frozen like finished
  finishTime: number | null;
  finishPosition: number | null;
  deslotCount: number;
  collisionCount: number; // real contacts (phasing pass-throughs never count)
  phaseTimer: number;     // >0: intangible anti-grief phasing (seconds left)
  contactCooldowns: Record<string, number>; // per-other-car seconds until a new touch counts again
  penaltyTime: number;  // accumulated penalties (seconds) added to total time
  pitIllegalTime: number; // seconds above the pit limit during the current pass
  pitPassTime: number;    // seconds spent in the pit zone during the current pass
  pitZoneIn: boolean;     // was inside a pit zone at the previous step (pass edges)
  pitZoneLength: number;  // length of the pit zone the current pass is in
  pitDone: boolean;       // completed one compliant pass — obligation satisfied
  pitPenalized: boolean;  // the single end-of-race pit penalty has been assessed
}

export interface RaceConfig {
  laps: number;
  weather: 'dry' | 'wet' | 'storm';
  pitRule: boolean; // Grand Prix only: one compliant pit pass per race (see pit logic)
}

export const WEATHER_GRIP: Record<RaceConfig['weather'], number> = { dry: 1, wet: 0.78, storm: 0.62 };
// Pit rule (GP only, once per race): the pit piece lies ON the racing spline,
// so a per-lap slow mandate would be a forced chicane every lap. Instead one
// compliant pass — through the zone at/under the limit, allowing a short
// braking grace at entry — satisfies the obligation for the whole race. A
// pass counts as speeding only if above the limit for more than the grace, or
// if the car blasts through so fast it never truly slows (dwell check: pass
// time must be at least PIT_DWELL_FRACTION of the time a limit-paced traversal
// of the zone takes — a flat-out 8u blast otherwise lasts under the grace).
// Failing every pass (or never slowing) costs a single +5 s, assessed once at
// the finish (or DNF), never per lap.
export const PIT_SPEED_LIMIT = 14; // world units/s inside the pit zone
export const PIT_SPEED_GRACE = 0.5; // s above the limit tolerated within one pass (entry braking)
export const PIT_PENALTY_TIME = 5; // s, assessed once at finish/DNF if no compliant pass
export const PIT_DWELL_FRACTION = 0.85; // min pass time vs a limit-paced traversal
export const DESLOT_AUTO_RESET = 3; // seconds (spec §2.1)
export const MAX_SLIP = 0.55; // rad (~31°) — full opposite-lock drift

// ── Car-to-car contact (spline space) ───────────────────────────────────────
// Footprint ~4.0u long × ~1.8u wide (src/game/buildCar.ts): centres overlap
// longitudinally below CAR_LENGTH, laterally below COLLISION_LATERAL.
export const CAR_LENGTH = 4.0;
export const CAR_WIDTH = 1.8;
export const COLLISION_LATERAL = 1.6; // |Δlateral| under this = bodies overlap
export const COLLISION_COOLDOWN = 1.0; // s per pair: one touch counts once
export const PHASING_DURATION = 0.9; // s intangible on an imminent high-speed hit
export const PHASING_CLOSING_SPEED = 14; // u/s closing speed that triggers phasing
export const PHASING_TTC = 0.45; // s time-to-contact that triggers phasing

let carCounter = 0;

export class RaceSim {
  readonly spline: TrackSpline;
  readonly cars: CarState[] = [];
  readonly config: RaceConfig;
  time = 0;
  started = false;
  finished = false;
  events: SimEvent[] = [];
  private finishCounter = 0;

  constructor(spline: TrackSpline, config: RaceConfig) {
    this.spline = spline;
    this.config = config;
  }

  addCar(name: string, color: string, stats: CarStats, isAI: boolean, gridIndex: number): CarState {
    const L = this.spline.length;
    // Grid slots stagger behind the start/finish line (s = 0 at the tail of
    // the Starting Straight), alternating lanes at the original comfortable
    // 5u spacing: front row 6u behind the gantry, ON the C168 straight.
    // Back rows of a full grid may spill past the straight's other end.
    const back = 6 + gridIndex * 5;
    const s = (((-back) % L) + L) % L;
    const car: CarState = {
      id: `car-${++carCounter}`, name, color, stats, isAI,
      s, speed: 0, lane: (gridIndex % 2) as 0 | 1, laneT: 1, fromLane: (gridIndex % 2) as 0 | 1,
      lateral: (gridIndex % 2 === 0 ? -LANE_OFFSET : LANE_OFFSET),
      throttle: 0, deslothed: false, deslotTimer: 0, gripRatio: 0, slipAngle: 0, drift: 0, deslotEnergy: 0,
      lap: -1, lapStart: 0, lastLapTime: null, bestLapTime: null,
      finished: false, dnf: false, finishTime: null, finishPosition: null,
      deslotCount: 0, collisionCount: 0, phaseTimer: 0, contactCooldowns: {},
      penaltyTime: 0, pitIllegalTime: 0, pitPassTime: 0, pitZoneIn: false, pitZoneLength: 0,
      pitDone: false, pitPenalized: false,
    };
    this.cars.push(car);
    return car;
  }

  start() { this.started = true; this.time = 0; for (const c of this.cars) c.lapStart = 0; }

  totalProgress(car: CarState): number {
    // Unwrapped progress for standings/gaps: laps completed * L + sMod.
    // Before the first crossing lap=-1 with sMod near L (grid behind the
    // line) this gives small negative values (-ε) that continue seamlessly
    // to +ε just after crossing — no lap-sized jump for the first crosser.
    const L = this.spline.length;
    const sMod = ((car.s % L) + L) % L;
    return car.lap * L + sMod;
  }

  standings(): CarState[] {
    return [...this.cars].sort((a, b) => {
      if (a.finished && b.finished) return (a.finishTime ?? 0) - (b.finishTime ?? 0);
      if (a.finished) return -1;
      if (b.finished) return 1;
      if (a.dnf && b.dnf) return this.totalProgress(b) - this.totalProgress(a);
      if (a.dnf) return 1;
      if (b.dnf) return -1;
      return this.totalProgress(b) - this.totalProgress(a);
    });
  }

  /** Mark a car did-not-finish (server AFK/no-progress timeout). Its record
   *  freezes exactly like a finisher's; the race can now complete. */
  markDnf(car: CarState) {
    if (car.finished || car.dnf) return;
    this.assessPitPenalty(car);
    car.dnf = true;
    this.events.push({ type: 'dnf', carId: car.id });
    if (this.cars.every((c) => c.finished || c.dnf)) this.finished = true;
  }

  positionOf(car: CarState): number {
    return this.standings().indexOf(car) + 1;
  }

  /** Pit enforcement applies only under the GP pit rule on a track that has pit zones. */
  private pitEnforced(): boolean {
    return this.config.pitRule && this.spline.pitZones.length > 0;
  }

  /** Length of the pit zone containing spline position s (wrap-aware), 0 if outside. */
  private pitZoneLengthAt(s: number): number {
    const L = this.spline.length;
    const x = ((s % L) + L) % L;
    for (const z of this.spline.pitZones) {
      const len = z.end >= z.start ? z.end - z.start : L - z.start + z.end;
      const inside = z.start <= z.end ? (x >= z.start && x <= z.end) : (x >= z.start || x <= z.end);
      if (inside) return len;
    }
    return 0;
  }

  /** Is the pass currently accumulated in the car's counters a compliant one? */
  private pitPassCompliant(car: CarState): boolean {
    if (car.pitIllegalTime > PIT_SPEED_GRACE) return false;
    const dwellNeeded = (car.pitZoneLength / PIT_SPEED_LIMIT) * PIT_DWELL_FRACTION;
    return car.pitPassTime >= dwellNeeded;
  }

  /**
   * Assess the once-per-race pit penalty (single +5 s) at finish/DNF: a car
   * whose current in-zone pass is already compliant-so-far completes its
   * obligation instead. No-op when the rule is off, already satisfied, or
   * already assessed.
   */
  private assessPitPenalty(car: CarState) {
    if (!this.pitEnforced() || car.pitDone || car.pitPenalized) return;
    if (car.pitZoneIn && this.pitPassCompliant(car)) { car.pitDone = true; return; }
    car.pitPenalized = true;
    car.penaltyTime += PIT_PENALTY_TIME;
  }

  /**
   * Reset a deslotted car back onto its slot. Manual resets (player presses
   * R / tap RESET, or the server's reset-request) cost +3 s — resetting
   * instantly must never beat waiting out the auto-reset. Cars that wait
   * for the 3 s auto-reset are reset free (`penalize = false`).
   */
  resetCar(car: CarState, penalize = true) {
    if (!car.deslothed) return;
    car.deslothed = false;
    car.deslotTimer = 0;
    car.slipAngle = 0;
    car.drift = 0;
    car.deslotEnergy = 0;
    car.speed = 0;
    car.throttle = 0;
    car.phaseTimer = 0;
    car.contactCooldowns = {};
    // A deslot abandons any pit pass in progress (pitDone, once earned, stands).
    car.pitIllegalTime = 0; car.pitPassTime = 0; car.pitZoneIn = false; car.pitZoneLength = 0;
    if (penalize) car.penaltyTime += 3;
    // Respawn snapped to the centre of its lane at the nearest spline point
    // slightly behind where it left the road — but never back across the
    // start/finish line (that would grant a bogus lap). car.s is unwrapped,
    // so the relevant boundary is floor(s / L) * L.
    const L = this.spline.length;
    let ns = car.s - 4;
    const boundary = Math.floor(car.s / L) * L;
    // Never gain ground from a reset: if 4u behind would cross the line,
    // respawn exactly where the car left the road instead of ahead of it.
    if (car.lap >= 0 && ns < boundary) ns = car.s;
    car.s = ns;
    car.laneT = 1;
    car.fromLane = car.lane;
    car.lateral = car.lane === 0 ? -LANE_OFFSET : LANE_OFFSET;
    this.events.push({ type: 'reset', carId: car.id });
  }

  step(dt: number, inputs: Map<string, CarInput>) {
    if (!this.started || this.finished) return;
    this.time += dt;
    const L = this.spline.length;
    const gripWeather = WEATHER_GRIP[this.config.weather];

    // Decay phasing / contact-cooldown timers (all cars, before anyone moves).
    for (const car of this.cars) {
      if (car.phaseTimer > 0) car.phaseTimer = Math.max(0, car.phaseTimer - dt);
      for (const otherId of Object.keys(car.contactCooldowns)) {
        const left = car.contactCooldowns[otherId] - dt;
        if (left <= 0) delete car.contactCooldowns[otherId];
        else car.contactCooldowns[otherId] = left;
      }
    }

    for (const car of this.cars) {
      const input = inputs.get(car.id) ?? IDLE_INPUT;
      const st = car.stats;

      // ── Finished / DNF: record state is frozen ──
      // The car only coasts to a stop for display: no lap, best-lap, deslot
      // or penalty bookkeeping may change after the finish is stamped.
      if (car.finished || car.dnf) {
        car.throttle = Math.max(0, car.throttle - 14 * dt);
        car.speed = Math.max(0, car.speed - 12 * dt);
        car.s += car.speed * dt;
        car.slipAngle *= Math.exp(-4 * dt);
        car.drift = Math.min(1, Math.abs(car.slipAngle) / MAX_SLIP);
        continue;
      }

      // ── Deslotted: tumbling off-track, waiting for reset ──
      if (car.deslothed) {
        car.deslotTimer += dt;
        car.speed = Math.max(0, car.speed - 40 * dt);
        car.slipAngle *= Math.exp(-4 * dt);
        car.drift = Math.min(1, Math.abs(car.slipAngle) / MAX_SLIP);
        if (car.deslotTimer >= DESLOT_AUTO_RESET) this.resetCar(car, false); // waiting it out is free
        continue;
      }

      // ── Throttle smoothing: the trigger has travel (analog feel) ──
      const target = input.throttle;
      const rate = target > car.throttle ? 6 : 14; // pull-in fast, release faster
      car.throttle += Math.sign(target - car.throttle) * Math.min(Math.abs(target - car.throttle), rate * dt);

      // ── Longitudinal ──
      const inPit = this.spline.inPitZone(car.s);
      const topSpeed = st.topSpeed; // no in-zone speed clamp: entry must not be a wall
      const engine = st.acceleration * car.throttle * Math.max(0, 1 - car.speed / Math.max(1, topSpeed));
      const brakeForce = 34 * input.brake;
      const drag = 0.18 * car.speed + 0.004 * car.speed * car.speed;
      // Slip-angle speed bleed: past 80% grip ratio the slide scrubs speed
      // ∝ (ratio−0.8)² (previous step's ratio) — controlled drifts shed
      // pace naturally, without any braking.
      const overRatio = Math.max(0, car.gripRatio - 0.8);
      const scrub = Math.min(0.5, 1.4 * overRatio * overRatio) * car.speed;
      car.speed += (engine - brakeForce - drag - scrub) * dt;
      car.speed = Math.max(0, Math.min(car.speed, topSpeed * 1.05));

      // Pit rule (once per race): track the current pass through the zone.
      // Exiting with ≤ grace seconds above the limit (and a genuine slow
      // dwell) completes the obligation permanently; once done, later passes
      // are unrestricted. Entry/exit are zone-membership edges.
      if (this.pitEnforced() && !car.pitDone) {
        if (inPit && !car.pitZoneIn) {
          car.pitIllegalTime = 0;
          car.pitPassTime = 0;
          car.pitZoneLength = this.pitZoneLengthAt(car.s) || 8;
        }
        if (inPit) {
          car.pitPassTime += dt;
          if (car.speed > PIT_SPEED_LIMIT) car.pitIllegalTime += dt;
        } else if (car.pitZoneIn) {
          if (this.pitPassCompliant(car)) car.pitDone = true;
          car.pitIllegalTime = 0; car.pitPassTime = 0; car.pitZoneLength = 0;
        }
      }
      car.pitZoneIn = inPit;

      // ── Lane change (only inside lane-changer pieces, spec §2.1) ──
      if (input.laneChange && car.laneT >= 1) {
        if (this.spline.inLaneZone(car.s)) {
          car.fromLane = car.lane;
          car.lane = (car.lane === 0 ? 1 : 0) as 0 | 1;
          car.laneT = 0;
        } else {
          this.events.push({ type: 'lanechange-blocked', carId: car.id });
        }
      }
      if (car.laneT < 1) {
        car.laneT = Math.min(1, car.laneT + dt * st.laneChangeSpeed);
        const e = car.laneT * car.laneT * (3 - 2 * car.laneT); // smoothstep
        const from = car.fromLane === 0 ? -LANE_OFFSET : LANE_OFFSET;
        const to = car.lane === 0 ? -LANE_OFFSET : LANE_OFFSET;
        car.lateral = from + (to - from) * e;
      } else {
        car.lateral = car.lane === 0 ? -LANE_OFFSET : LANE_OFFSET;
      }

      // ── Advance along spline + lap bookkeeping ──
      // Unwrapped s: a start-line crossing is floor(s/L) increasing this
      // step. No speed gate — even a crawl over the line counts (a car can
      // be nudged across at walking pace after a deslot/reset nearby).
      const prevLapBand = Math.floor(car.s / L);
      car.s += car.speed * dt;
      const crossedLine = Math.floor(car.s / L) > prevLapBand;

      // ── Cornering grip / friction circle / slip / deslot energy ──
      const smp = this.spline.sampleAt(car.s);
      // Per-lane curvature at the car's actual lateral offset (inside lane
      // sees larger |κ| than outside, as on a real track).
      const kappaLaneSigned = laneCurvatureFor(smp.signedCurvature, car.lateral);
      const aLat = car.speed * car.speed * Math.abs(kappaLaneSigned);
      const bankFactor = bankGripFactor(smp.banked, smp.flex);
      const limitBase = st.grip * gripWeather * (inPit ? 0.9 : 1) * bankFactor;
      // Friction circle: braking and hard throttle both spend longitudinal
      // tyre force, shrinking lateral grip available mid-corner. Braking
      // BEFORE turn-in is clean (no lateral demand yet); panic-braking
      // inside a slide now actively destabilises the car, while lifting
      // off (u_long → 0) preserves full lateral grip as drag/scrub bleed
      // speed — the physical save mechanic.
      const uLong = Math.min(0.85, Math.max(engine, brakeForce) / Math.max(1, limitBase));
      const muAvail = limitBase * frictionGripFactor(uLong);

      // Slip angle: past ~80% utilisation the tail steps out. The body yaws
      // nose-in (sign of the bend); powered slides grow faster.
      const demandSigned = car.speed * car.speed * kappaLaneSigned;
      const util = muAvail > 0 ? demandSigned / muAvail : 0;
      let slipTarget = 0;
      if (car.speed > 7 && Math.abs(kappaLaneSigned) > 1e-4) {
        const over = Math.max(0, Math.abs(util) - 0.8);
        slipTarget = Math.sign(util) * Math.min(1, over / 0.35) * MAX_SLIP;
        if (car.throttle > 0.6) slipTarget *= 1.15; // power-on rotation
        slipTarget = Math.max(-MAX_SLIP, Math.min(MAX_SLIP, slipTarget));
      }
      const slipRate = Math.abs(slipTarget) > Math.abs(car.slipAngle) ? 3.2 : 6.5;
      car.slipAngle += (slipTarget - car.slipAngle) * (1 - Math.exp(-slipRate * dt));
      car.drift = Math.min(1, Math.abs(car.slipAngle) / MAX_SLIP);
      // Surgical low-speed guide-pin assist (balance-test finding: beginners
      // get trapped marginally over the limit crawling through linked R1
      // hairpins, where inside-lane demand at 9 u/s already exceeds grip).
      // Below 11 u/s the pin carries a growing share of the lateral load:
      // effective grip rises up to +50% toward standstill. At-speed physics
      // (≥11 u/s) and the Phase-3 cornering ratios are untouched.
      const lowSpeed = Math.min(1, Math.max(0, (11 - car.speed) / 11));
      const aMax = muAvail * (1 - 0.12 * car.drift) * (1 + 0.5 * lowSpeed);
      car.gripRatio = aMax > 0 ? aLat / aMax : 0;

      // Deslot energy: excess lateral impulse accumulates while over the
      // limit and bleeds off once back under it. A slight over-entry is a
      // recoverable drift (lift off, scrub bleeds speed, energy unwinds);
      // a full-throttle hairpin entry spikes the excess and deslots fast.
      // Threshold grows at low speed (same pin-assist logic), and recovery
      // doubles while lifting off so energy carried between linked corners
      // unwinds during the lift.
      const energyThreshold = DESLOT_ENERGY_THRESHOLD * (1 + lowSpeed);
      if (aLat > aMax && car.speed > 4) {
        car.deslotEnergy += (aLat - aMax) * dt;
        if (car.deslotEnergy >= energyThreshold) {
          car.deslothed = true;
          car.deslotTimer = 0;
          car.phaseTimer = 0;
          car.deslotCount++;
          car.deslotEnergy = 0;
          this.events.push({ type: 'deslot', carId: car.id });
          continue;
        }
      } else {
        const recovery = DESLOT_ENERGY_RECOVERY * (car.throttle < 0.1 ? 2 : 1);
        car.deslotEnergy = Math.max(0, car.deslotEnergy - recovery * dt);
      }

      // ── Start-line crossing ──
      if (crossedLine) {
        if (car.lap < 0) {
          car.lap = 0; car.lapStart = this.time;
        } else {
          const lapTime = this.time - car.lapStart;
          car.lastLapTime = lapTime;
          if (car.bestLapTime === null || lapTime < car.bestLapTime) car.bestLapTime = lapTime;
          car.lap++;
          car.lapStart = this.time;
          this.events.push({ type: 'lap', carId: car.id, lap: car.lap, lapTime });
          if (car.lap >= this.config.laps && !car.finished) {
            // Single pit penalty (if never completed a compliant pass),
            // assessed here — before finishTime is stamped — and never again.
            this.assessPitPenalty(car);
            car.finished = true;
            car.finishTime = this.time + car.penaltyTime;
            car.finishPosition = ++this.finishCounter;
            this.events.push({ type: 'finish', carId: car.id, position: car.finishPosition });
          }
        }
      }
    }

    this.resolveContacts();

    if (this.cars.every((c) => c.finished || c.dnf)) this.finished = true;
  }

  /**
   * Car-to-car contact in spline space: wrapped longitudinal gap from the
   * unwrapped `s` values (so a bridge crossing far apart in `s` never hits)
   * and lateral overlap. Deslotted/finished/DNF cars are excluded. Rear-end
   * contact clamps the trailer to the leader (small momentum transfer on
   * the counted touch); side-swipes during a lane change scrub both cars.
   * An imminent high-speed rear-end instead phases the trailing car out
   * (anti-grief): it passes through intangible, with no count and no
   * speed teleport — `s` is only ever integrated, never snapped.
   */
  private resolveContacts() {
    const L = this.spline.length;
    const wrap = (d: number) => {
      let w = ((d % L) + L) % L;
      if (w > L / 2) w -= L;
      return w;
    };
    for (let i = 0; i < this.cars.length; i++) {
      for (let j = i + 1; j < this.cars.length; j++) {
        const a = this.cars[i], b = this.cars[j];
        if (a.deslothed || b.deslothed || a.finished || b.finished || a.dnf || b.dnf) continue;
        const signed = wrap(b.s - a.s); // >0: b ahead of a
        const gap = Math.abs(signed);
        const lat = Math.abs(a.lateral - b.lateral);
        if (lat >= COLLISION_LATERAL) continue;
        const trailer = signed >= 0 ? a : b;
        const leader = signed >= 0 ? b : a;

        // A phased car is intangible: no resolution, no count. It turns
        // solid again once safely past, clear laterally, or no longer
        // closing imminently with a safe gap ahead of it.
        const phasedCar = trailer.phaseTimer > 0 ? trailer : leader.phaseTimer > 0 ? leader : null;
        if (phasedCar) {
          const other = phasedCar === trailer ? leader : trailer;
          const rel = wrap(other.s - phasedCar.s); // >0: other ahead of the phased car
          const closingNow = phasedCar.speed - other.speed;
          const safeAhead = rel > CAR_LENGTH
            && (closingNow <= PHASING_CLOSING_SPEED || (rel - CAR_LENGTH) / closingNow >= PHASING_TTC);
          if (rel < -CAR_LENGTH || safeAhead) phasedCar.phaseTimer = 0;
          continue;
        }

        const closing = trailer.speed - leader.speed;

        // Anti-grief phasing: only the trailing/attacker car phases, and
        // only on a genuinely imminent high-speed hit.
        if (closing > PHASING_CLOSING_SPEED) {
          const ttc = (gap - CAR_LENGTH) / closing; // negative when already overlapping
          if (ttc < PHASING_TTC) {
            trailer.phaseTimer = PHASING_DURATION;
            this.events.push({ type: 'phasing', carId: trailer.id, otherId: leader.id });
            continue;
          }
        }
        if (gap >= CAR_LENGTH) continue; // no overlap yet

        const sideSwipe = lat >= 0.9 || trailer.laneT < 1 || leader.laneT < 1;
        const cooldown = Math.max(
          trailer.contactCooldowns[leader.id] ?? 0,
          leader.contactCooldowns[trailer.id] ?? 0,
        );
        if (cooldown <= 0) {
          trailer.collisionCount++;
          leader.collisionCount++;
          trailer.contactCooldowns[leader.id] = COLLISION_COOLDOWN;
          leader.contactCooldowns[trailer.id] = COLLISION_COOLDOWN;
          this.events.push({ type: 'collision', carId: trailer.id, otherId: leader.id });
          if (sideSwipe) {
            trailer.speed *= 0.85;
            leader.speed *= 0.85;
          } else if (closing > 0) {
            // Small momentum transfer to the leader, scrubbed off the trailer.
            leader.speed = Math.min(leader.stats.topSpeed * 1.05, leader.speed + closing * 0.25);
            trailer.speed -= closing * 0.5;
          }
        } else {
          // Still overlapping: refresh the cooldown so one continuous touch
          // counts once — it must separate before a new touch can count.
          trailer.contactCooldowns[leader.id] = COLLISION_COOLDOWN;
          leader.contactCooldowns[trailer.id] = COLLISION_COOLDOWN;
        }
        // Every overlapping step (counted or cooling down): never let the
        // trailer drive through the leader at low speed.
        if (!sideSwipe && trailer.speed > leader.speed + 0.5) {
          trailer.speed = leader.speed + 0.5;
        }
      }
    }
  }

  drainEvents(): SimEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  // ── Serialisation for the network (small, input-trusted DTOs) ──
  snapshot() {
    return this.cars.map((c) => ({
      id: c.id, name: c.name, color: c.color,
      s: ((c.s % this.spline.length) + this.spline.length) % this.spline.length,
      speed: c.speed, lateral: c.lateral, lane: c.lane, laneT: c.laneT,
      deslothed: c.deslothed, lap: c.lap, finished: c.finished, dnf: c.dnf,
      finishTime: c.finishTime, finishPosition: c.finishPosition, penaltyTime: c.penaltyTime,
      bestLapTime: c.bestLapTime, lastLapTime: c.lastLapTime, deslotCount: c.deslotCount,
      collisionCount: c.collisionCount, phaseTimer: c.phaseTimer, pitDone: c.pitDone,
      gripRatio: c.gripRatio, throttle: c.throttle,
      slipAngle: c.slipAngle, drift: c.drift, deslotEnergy: c.deslotEnergy,
      fromLane: c.fromLane, deslotTimer: c.deslotTimer,
      pitZoneIn: c.pitZoneIn, pitZoneLength: c.pitZoneLength,
      pitIllegalTime: c.pitIllegalTime, pitPassTime: c.pitPassTime, pitPenalized: c.pitPenalized,
    }));
  }

  applySnapshotCar(id: string, snap: ReturnType<RaceSim['snapshot']>[number]) {
    const car = this.cars.find((c) => c.id === id);
    if (!car) return;
    car.s = snap.s; car.speed = snap.speed; car.lateral = snap.lateral;
    car.lane = snap.lane; car.laneT = snap.laneT;
    car.deslothed = snap.deslothed; car.lap = snap.lap;
    car.finished = snap.finished; car.dnf = snap.dnf ?? false; car.finishTime = snap.finishTime;
    car.finishPosition = snap.finishPosition ?? null;
    car.penaltyTime = snap.penaltyTime; car.bestLapTime = snap.bestLapTime;
    car.lastLapTime = snap.lastLapTime ?? null;
    car.deslotCount = snap.deslotCount; car.gripRatio = snap.gripRatio;
    car.collisionCount = snap.collisionCount ?? 0;
    car.phaseTimer = snap.phaseTimer ?? 0;
    car.pitDone = snap.pitDone ?? false;
    car.slipAngle = snap.slipAngle ?? 0;
    car.drift = snap.drift ?? Math.min(1, Math.abs(car.slipAngle) / MAX_SLIP);
    car.deslotEnergy = snap.deslotEnergy ?? 0;
    // Session-3 snapshot fidelity: restore the scalar state a remote car
    // needs to interpolate/step identically (mid-lane-change origin, deslot
    // countdown, in-flight pit pass). stats/isAI are local/immutable and
    // contactCooldowns are deliberately not serialised — clearing them
    // avoids a stale local cooldown suppressing the first authoritative
    // touch after reconciliation.
    car.fromLane = snap.fromLane ?? car.lane;
    car.deslotTimer = snap.deslotTimer ?? 0;
    car.pitZoneIn = snap.pitZoneIn ?? false;
    car.pitZoneLength = snap.pitZoneLength ?? 0;
    car.pitIllegalTime = snap.pitIllegalTime ?? 0;
    car.pitPassTime = snap.pitPassTime ?? 0;
    car.pitPenalized = snap.pitPenalized ?? false;
    car.contactCooldowns = {};
  }
}
