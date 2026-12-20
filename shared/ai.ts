// ── AI opponents (spec Phase 2) ────────────────────────────────────────────
// Simple racing-line drivers: they look ahead along the spline, brake for
// curvature they cannot hold at their grip limit (with a personal safety
// margin), and change lanes inside lane-changer zones to overtake.

import { RaceSim, CarState, CarInput, WEATHER_GRIP, bankGripFactor, CAR_LENGTH, COLLISION_LATERAL, PIT_SPEED_LIMIT } from './sim.js';
import { LANE_OFFSET } from './spline.js';

export class AiDriver {
  private laneCooldown = 0;
  private aggression: number; // corner-speed factor vs. the car's own grip limit
  private gripMargin: number; // fraction of the car's grip the driver plans to use
  private brakeDecel: number; // assumed comfortable decel in the lookahead model
  private clock = 0;
  private overdriveUntil = -1;
  private rngState: number;
  private pitLap: number; // lap on which to make the one compliant pit pass (seeded)

  constructor(skill = 0.9, seed = 0x9e3779b9) {
    // Wider, beatable spread: cautious drivers use ~79% of their grip and
    // brake early; the best use ~88% and brake later. Humans can use 100%.
    this.aggression = 0.68 + skill * 0.2;
    this.gripMargin = 0.8 + skill * 0.08;
    this.brakeDecel = 10 + skill * 4;
    // Seeded RNG (mulberry32): AI behaviour is reproducible for a given
    // seed instead of depending on Math.random — callers pass a per-car
    // seed so drivers don't overdrive in lockstep.
    this.rngState = seed >>> 0 || 1;
    // Scheduled pit lap, varied by seed: mostly lap 1, sometimes lap 2 —
    // and always by the final lap (see needsPit in drive()).
    this.pitLap = this.nextRandom() < 0.6 ? 0 : 1;
  }

  private nextRandom(): number {
    this.rngState = (this.rngState + 0x6d2b79f5) >>> 0;
    let t = this.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  drive(sim: RaceSim, car: CarState, dt: number): CarInput {
    this.laneCooldown -= dt;
    this.clock += dt;
    const spline = sim.spline;
    // Occasional human moments: a brief overdrive (carrying too much speed)
    // that can tip the car over its limit on a tight bend.
    if (this.clock > this.overdriveUntil && this.nextRandom() < dt * 0.035) {
      this.overdriveUntil = this.clock + 1.1;
    }
    const overdrive = this.clock < this.overdriveUntil ? 1.14 : 1;
    const baseGrip = car.stats.grip * WEATHER_GRIP[sim.config.weather] * this.gripMargin * overdrive;

    // Feasible speed through the upcoming corner complex: scan ahead and
    // require we can slow for the tightest point within braking distance.
    // Lookahead window grows with speed.
    const lookAhead = 14 + car.speed * 1.35;
    // Pit obligation (GP only): slow for the zone only on the scheduled lap
    // (or the final lap if it hasn't been served yet) and only until one
    // compliant pass is banked — other laps run flat through the zone.
    const effLap = Math.max(0, car.lap);
    const needsPit = sim.config.pitRule && !car.pitDone && spline.pitZones.length > 0
      && (effLap >= this.pitLap || effLap >= sim.config.laps - 1);
    let targetSpeed = car.stats.topSpeed;
    const steps = 26;
    for (let i = 0; i <= steps; i++) {
      const ahead = (i / steps) * lookAhead;
      // Pit rule: brake *before* the zone, not inside it — treat the pit
      // limit like a corner speed at the zone entry (1 u/s margin under the
      // limit so trigger smoothing never bills illegal seconds).
      if (needsPit && spline.inPitZone(car.s + ahead)) {
        const pitTarget = PIT_SPEED_LIMIT - 1;
        const pitAllowed = Math.sqrt(pitTarget * pitTarget + 2 * this.brakeDecel * Math.max(0, ahead - 2));
        if (pitAllowed < targetSpeed) targetSpeed = pitAllowed;
      }
      // Per-lane curvature at my lane offset (inside lane is tighter), with
      // the physical banking bonus on banked pieces ahead.
      const smp = spline.sampleAt(car.s + ahead);
      const kappa = Math.abs(spline.laneCurvatureAt(car.s + ahead, car.lateral));
      if (kappa < 1e-4) continue;
      const aheadLimit = baseGrip * bankGripFactor(smp.banked, smp.flex);
      const cornerSpeed = Math.sqrt(aheadLimit / kappa) * this.aggression;
      // Speed we may carry at this point and still brake down to cornerSpeed
      // by the time we reach it (comfortable decel by driver skill).
      const allowedHere = Math.sqrt(cornerSpeed * cornerSpeed + 2 * this.brakeDecel * Math.max(0, ahead - 2));
      if (allowedHere < targetSpeed) targetSpeed = allowedHere;
    }

    // Follow a leader: cap speed with the same braking-distance pattern as
    // corners — inside the desired following gap, never faster than the car
    // ahead. Lift off rather than rely on anti-grief phasing to survive.
    if (car.phaseTimer <= 0 && !car.deslothed) {
      const L = spline.length;
      for (const other of sim.cars) {
        if (other === car || other.deslothed || other.finished || other.dnf || other.phaseTimer > 0) continue;
        if (Math.abs(other.lateral - car.lateral) >= COLLISION_LATERAL) continue;
        let gap = (((other.s - car.s) % L) + L) % L;
        if (gap > L / 2) gap -= L; // signed gap, ahead positive
        if (gap <= 0 || gap > lookAhead + CAR_LENGTH) continue;
        const bumperGap = gap - CAR_LENGTH;
        const allowed = bumperGap <= 2
          ? other.speed
          : Math.sqrt(other.speed * other.speed + 2 * this.brakeDecel * (bumperGap - 2));
        if (allowed < targetSpeed) targetSpeed = allowed;
      }
    }

    let throttle = 0;
    let brake = 0;
    if (car.speed < targetSpeed - 0.4) throttle = Math.min(1, (targetSpeed - car.speed) / 6 + 0.35);
    else if (car.speed > targetSpeed + 1.2) brake = Math.min(1, (car.speed - targetSpeed) / 8);

    // Recovery: mid-corner, lift off and coast — braking inside a slide
    // shrinks the friction circle and snaps the car out. Only ease power
    // partially for smaller slips.
    if (car.gripRatio > 0.85) { throttle = 0; brake = 0; }
    else if (Math.abs(car.slipAngle) > 0.38) throttle = Math.min(throttle, 0.3);

    // Pit rule compliance for Grand Prix AI (only while a compliant pass is due).
    if (needsPit && spline.inPitZone(car.s) && car.speed > PIT_SPEED_LIMIT - 0.5) { throttle = 0; brake = 0.8; }

    // Overtaking: slower car ahead in my lane within reach, currently
    // INSIDE a lane zone (the sim only accepts changes there — requesting
    // early just earns a blocked event and burns the cooldown past the
    // whole zone), and the target lane is actually clear.
    let laneChange = false;
    if (this.laneCooldown <= 0 && car.laneT >= 1 && !car.deslothed && spline.inLaneZone(car.s)) {
      const L = spline.length;
      const targetLane = car.lane === 0 ? 1 : 0;
      let blockedHere = false;
      let targetBlocked = false;
      const targetLateral = targetLane === 0 ? -LANE_OFFSET : LANE_OFFSET;
      for (const other of sim.cars) {
        if (other === car || other.deslothed || other.finished || other.dnf || other.phaseTimer > 0) continue;
        let gap = (((other.s - car.s) % L) + L) % L;
        if (gap > L / 2) gap -= L; // signed gap, ahead positive
        // Slower traffic in my corridor ahead is what prompts the move.
        if (gap > 2 && gap < 16 && other.speed < car.speed + 3
          && Math.abs(other.lateral - car.lateral) < COLLISION_LATERAL) blockedHere = true;
        // Never change into an occupied target lane — including traffic
        // alongside or closing from behind in that lane (lateral, not just
        // lane id, so a car mid-change into it also blocks the move).
        if (Math.abs(other.lateral - targetLateral) < COLLISION_LATERAL
          && gap > -(CAR_LENGTH + 8) && gap < 16) targetBlocked = true;
      }
      if (blockedHere && !targetBlocked) {
        laneChange = true;
        this.laneCooldown = 1.6;
      }
    }
    return { throttle, brake, laneChange };
  }
}
