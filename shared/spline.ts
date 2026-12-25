// ── Spline-based slot-car physics foundation (spec §2.1, §5.1) ────────────
// The centreline is a closed Catmull-Rom spline through the editor pieces'
// sample points, resampled uniformly by arc length. Cars live on this spline:
// their state is (distance along spline, lane offset, speed) — no rigid-body
// physics, exactly as the spec prescribes. Curvature κ(s) drives deslotting.

import {
  TrackDefinition, walkSequence, rotateToStartingStraight, validateTrack, ValidationResult, MIN_LAP_LENGTH, isKnownKind,
} from './trackModel.js';
export const BANK_PIVOT = 4.25; // banking pivots on the inside curb edge (matches trackMesh CURB_HALF)

export const BANK_ANGLE_RAD = Math.PI / 18; // 10° — catalog banked-curve banking
export const BANK_K = 5.2;                  // μ bonus coefficient: 1 + k·sin(10°) ≈ ×1.90

/** Physical banking support (plus a modest tension bonus when elastic flex
 *  has bent a banked curve tighter). 1.0 outside banked zones. */
export function bankGripFactor(banked: boolean, flexRad = 0): number {
  if (!banked) return 1;
  return (1 + BANK_K * Math.sin(BANK_ANGLE_RAD)) * (1 + 0.35 * Math.max(0, flexRad));
}

/**
 * The one per-lane curvature formula, shared by the sim, AI and physics
 * validation: κ_lane = κ / max(0.1, 1 − κ·d). The denominator floor is
 * finite and sign-preserving (never zero/negative, never Infinity — an
 * inside lane tighter than κ·d ≥ 1 is physically impossible, but grip/HUD
 * consumers must stay finite). On shipped tracks |κ·d| ≤ ~0.30, so the
 * floor never binds and this equals the uncapped formula there.
 */
export function laneCurvatureFor(k: number, lateral: number): number {
  return k / Math.max(0.1, 1 - k * lateral);
}

/** Signed shortest gap along a loop of length L: delta wrapped to
 *  (-L/2, L/2]; positive = ahead. The one signed-gap wrap shared by the
 *  sim's contact resolution and the AI's traffic checks. */
export function signedLapGap(delta: number, L: number): number {
  let w = ((delta % L) + L) % L;
  if (w > L / 2) w -= L;
  return w;
}

export interface Sample {
  x: number; y: number; z: number;
  tx: number; ty: number; tz: number; // unit tangent
  px: number; py: number; pz: number; // unit perpendicular (left of travel)
  curvature: number;                    // 1/world-unit, smoothed, >= 0
  signedCurvature: number;              // + right-hand bends, − left-hand (smoothed)
  bankAngle: number;                    // cosmetic banking tilt (rad), + banks into a right bend
  laneField: boolean;                   // inside a lane-changer piece
  pit: boolean;
  banked: boolean;                      // inside a banked curve (extra grip)
  flex: number;                         // elastic-flex bend adjustment (rad); + = bent tighter
}

export interface Interval { start: number; end: number; }

/** Is wrapped spline position x inside zone z? (start > end = the zone wraps
 *  past s = 0.) The one membership test for all spline zones. */
function zoneContains(x: number, z: Interval): boolean {
  return z.start <= z.end ? (x >= z.start && x <= z.end) : (x >= z.start || x <= z.end);
}

/** Length of zone z along a loop of length L (wrap-aware). */
function zoneLength(z: Interval, L: number): number {
  return z.end >= z.start ? z.end - z.start : L - z.start + z.end;
}

export class TrackSpline {
  readonly samples: Sample[] = [];
  readonly spacing: number;
  readonly length: number;
  readonly laneZones: Interval[] = [];
  readonly pitZones: Interval[] = [];
  readonly bankedZones: Interval[] = [];
  readonly def: TrackDefinition;

  constructor(def: TrackDefinition, step = 0.75) {
    // Assert known piece kinds at the physics boundary: an unknown kind must
    // never silently become a straight here (catalogByKey's tolerant fallback
    // stays for render/editor display paths only).
    for (const p of def?.pieces ?? []) {
      if (!p || typeof p.kind !== 'string' || !isKnownKind(p.kind)) {
        throw new Error(`Cannot build spline: unknown piece kind “${String(p?.kind)}”.`);
      }
    }
    this.def = def;
    // The start/finish line sits at the Starting Straight when one is placed.
    const cps = walkSequence(rotateToStartingStraight(def)).points;
    if (cps.length < 8) throw new Error('Cannot build spline: not enough pieces.');

    // Closed Catmull-Rom through control points, sampled finely, then
    // resampled uniformly so 's' advances at constant world speed.
    const fine: Array<{ x: number; y: number; z: number; lane: boolean; pit: boolean; banked: boolean; flex: number }> = [];
    const n = cps.length;
    const sub = 6;
    for (let i = 0; i < n; i++) {
      const p0 = cps[(i - 1 + n) % n], p1 = cps[i], p2 = cps[(i + 1) % n], p3 = cps[(i + 2) % n];
      for (let j = 0; j < sub; j++) {
        const t = j / sub, t2 = t * t, t3 = t2 * t;
        const cr = (a: number, b: number, c: number, d: number) =>
          0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
        // Clamp elevation to the segment's endpoint range: Catmull-Rom
        // overshoot otherwise sags visibly into flat elevated straights
        // (and humps above ramps). Joints stay where the pieces put them.
        const yLo = Math.min(p1.y, p2.y), yHi = Math.max(p1.y, p2.y);
        const yv = Math.min(yHi, Math.max(yLo, cr(p0.y, p1.y, p2.y, p3.y)));
        fine.push({
          x: cr(p0.x, p1.x, p2.x, p3.x),
          y: yv,
          z: cr(p0.z, p1.z, p2.z, p3.z),
          lane: p1.lane, pit: p1.pit, banked: p1.banked, flex: p1.flex,
        });
      }
    }
    // Arc-length table
    const cum: number[] = [0];
    let total = 0;
    for (let i = 1; i <= fine.length; i++) {
      const a = fine[i - 1], b = fine[i % fine.length];
      total += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      cum.push(total);
    }
    this.length = total;
    const count = Math.max(16, Math.round(total / step));
    // Actual resample spacing: total/count, not the nominal step. Using
    // `step` here made sampleAt() wrap mid-interpolation at the seam
    // whenever round(total/step) rounded down (up to ~0.32u jump).
    this.spacing = total / count;

    const raw: Array<{ x: number; y: number; z: number; lane: boolean; pit: boolean; banked: boolean; flex: number }> = [];
    let seg = 0;
    for (let i = 0; i < count; i++) {
      const d = (i / count) * total;
      while (seg < cum.length - 2 && cum[seg + 1] < d) seg++;
      const a = fine[seg % fine.length], b = fine[(seg + 1) % fine.length];
      const segLen = Math.max(1e-6, cum[seg + 1] - cum[seg]);
      const t = (d - cum[seg]) / segLen;
      raw.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, lane: a.lane, pit: a.pit, banked: a.banked, flex: a.flex });
    }

    // Tangents, perpendiculars, curvature (finite differences + smoothing)
    const m = raw.length;
    const tangents: Array<[number, number, number]> = [];
    for (let i = 0; i < m; i++) {
      const prev = raw[(i - 2 + m) % m], next = raw[(i + 2) % m];
      let tx = next.x - prev.x, ty = next.y - prev.y, tz = next.z - prev.z;
      const l = Math.hypot(tx, ty, tz) || 1;
      tangents.push([tx / l, ty / l, tz / l]);
    }
    const curvRaw: number[] = new Array(m).fill(0);
    const signedRaw: number[] = new Array(m).fill(0);
    for (let i = 0; i < m; i++) {
      // Lateral curvature from plan-view tangents only — bridge ramps and
      // hills change pitch, not lateral demand, so they must not deslot cars.
      const hp = (t: [number, number, number]): [number, number] => {
        const l = Math.hypot(t[0], t[2]) || 1;
        return [t[0] / l, t[2] / l];
      };
      // Short baseline (≈4u, car-wheelbase scale) so curvature ramps up
      // quickly at piece joints — e.g. straight into a C156 — instead of
      // being smeared across half a piece.
      const tPrev = hp(tangents[(i - 2 + m) % m]), tNext = hp(tangents[(i + 2) % m]);
      const ds = 4 * this.spacing;
      curvRaw[i] = Math.hypot(tNext[0] - tPrev[0], tNext[1] - tPrev[1]) / ds;
      // Signed: heading-angle change in plan view (+ = right-hand bend).
      const a0 = Math.atan2(tPrev[1], tPrev[0]);
      const a1 = Math.atan2(tNext[1], tNext[0]);
      let dh = a1 - a0;
      while (dh > Math.PI) dh -= Math.PI * 2;
      while (dh < -Math.PI) dh += Math.PI * 2;
      signedRaw[i] = dh / ds;
    }
    // Moving-average smoothing (two passes) — slot track joints are smooth.
    const smooth = (arr: number[], w: number) => {
      const out = new Array(arr.length);
      for (let i = 0; i < arr.length; i++) {
        let s = 0, c = 0;
        for (let k = -w; k <= w; k++) { s += arr[(i + k + arr.length) % arr.length]; c++; }
        out[i] = s / c;
      }
      return out;
    };
    // Physics curvature: light smoothing only (±~3u) so piece transitions
    // stay sharp. Banking (cosmetic) keeps the wide window below.
    const curvature = smooth(smooth(curvRaw, 2), 2);
    const signedCurvature = smooth(smooth(signedRaw, 2), 2);
    // Banking is computed from the TOTAL curve: signed curvature smoothed
    // over a wide window (two passes ≈ ±13u) so the tilt builds through a
    // whole corner instead of stepping at every piece joint.
    const wideSigned = smooth(smooth(signedRaw, 9), 9);
    const BANK_GAIN = 1.35;            // rad of bank per (1/world-unit) curvature
    const BANK_MAX = 0.185;            // ≈10.6° — matches the catalog banked piece
    const bankAngle = wideSigned.map((k) => Math.max(-BANK_MAX, Math.min(BANK_MAX, k * BANK_GAIN)));

    for (let i = 0; i < m; i++) {
      const [tx, ty, tz] = tangents[i];
      // right-of-travel perpendicular (horizontal plane dominant): + offset
      // along it heads toward the inside of a right-hand bend.
      let px = -tz, py = 0, pz = tx;
      const pl = Math.hypot(px, pz) || 1;
      px /= pl; pz /= pl; py = 0;
      this.samples.push({
        x: raw[i].x, y: raw[i].y, z: raw[i].z,
        tx, ty, tz, px, py, pz,
        curvature: curvature[i], signedCurvature: signedCurvature[i], bankAngle: bankAngle[i],
        laneField: raw[i].lane, pit: raw[i].pit, banked: raw[i].banked, flex: raw[i].flex,
      });
    }
    this.laneZones = this.zonesOf('laneField');
    this.pitZones = this.zonesOf('pit');
    this.bankedZones = this.zonesOf('banked');
  }

  private zonesOf(field: 'laneField' | 'pit' | 'banked'): Interval[] {
    const zones: Interval[] = [];
    const m = this.samples.length;
    let runStart = -1;
    for (let i = 0; i <= m; i++) {
      const on = i < m && this.samples[i][field];
      if (on && runStart < 0) runStart = i;
      if (!on && runStart >= 0) {
        const endIdx = i % m;
        zones.push({ start: runStart * this.spacing, end: endIdx * this.spacing });
        runStart = -1;
      }
    }
    // A zone wrapping past index 0 is represented as start>end; callers use inZone().
    return zones;
  }

  inLaneZone(s: number): boolean { return this.inAny(s, this.laneZones); }
  inPitZone(s: number): boolean { return this.inAny(s, this.pitZones); }

  inAny(s: number, zones: Interval[]): boolean {
    const L = this.length;
    const x = ((s % L) + L) % L;
    for (const z of zones) {
      if (zoneContains(x, z)) return true;
    }
    return false;
  }

  /** Length of the zone in `zones` containing s (wrap-aware), 0 if outside. */
  zoneLengthAt(s: number, zones: Interval[]): number {
    const L = this.length;
    const x = ((s % L) + L) % L;
    for (const z of zones) {
      if (zoneContains(x, z)) return zoneLength(z, L);
    }
    return 0;
  }

  sampleAt(s: number): Sample {
    const L = this.length;
    const x = ((s % L) + L) % L;
    const f = x / this.spacing;
    const i0 = Math.floor(f) % this.samples.length;
    const i1 = (i0 + 1) % this.samples.length;
    const t = f - Math.floor(f);
    const a = this.samples[i0], b = this.samples[i1];
    const lerp = (u: number, v: number) => u + (v - u) * t;
    // curvature: take max of the pair so joints never hide a tight bend
    return {
      x: lerp(a.x, b.x), y: lerp(a.y, b.y), z: lerp(a.z, b.z),
      tx: lerp(a.tx, b.tx), ty: lerp(a.ty, b.ty), tz: lerp(a.tz, b.tz),
      px: lerp(a.px, b.px), py: lerp(a.py, b.py), pz: lerp(a.pz, b.pz),
      curvature: Math.max(a.curvature, b.curvature),
      signedCurvature: lerp(a.signedCurvature, b.signedCurvature),
      bankAngle: lerp(a.bankAngle, b.bankAngle),
      laneField: a.laneField, pit: a.pit, banked: a.banked || b.banked,
      flex: lerp(a.flex, b.flex),
    };
  }

  curvatureAt(s: number): number { return this.sampleAt(s).curvature; }

  /**
   * Signed curvature at a car's lane offset: κ_lane = κ / (1 − κ·d), where
   * d is the signed lateral offset (+ toward the inside of a right-hand
   * bend). The inside lane therefore sees larger |κ| than the centreline,
   * the outside lane smaller — as on a real slot track.
   */
  laneCurvatureAt(s: number, lateral: number): number {
    return laneCurvatureFor(this.sampleAt(s).signedCurvature, lateral);
  }

  /** World position for a car at distance s with lateral lane offset. */
  positionAt(s: number, lateral: number): { x: number; y: number; z: number; heading: number } {
    const smp = this.sampleAt(s);
    // Banking pivots on the INSIDE edge of the road: the inside edge stays
    // at centreline height (never dipping into the table on ground-level
    // corners) and the outside edge rises. +lateral is toward the inside
    // of a right-hand bend.
    const pivot = Math.sign(smp.bankAngle) * BANK_PIVOT;
    return {
      x: smp.x + smp.px * lateral,
      y: smp.y - (lateral - pivot) * Math.tan(smp.bankAngle),
      z: smp.z + smp.pz * lateral,
      heading: Math.atan2(smp.tx, smp.tz),
    };
  }

}

// Spec §4.2 step 4: physics check — can a ghost car get around at all?
// Uses the same model as RaceSim: per-lane curvature (inside lane tighter
// than centreline) and the banking grip bonus. Weather/friction-circle and
// the low-speed pin assist are ignored (conservative). A curve is
// "impossible" only if the cornering speed it allows falls below 6 u/s.
export function physicsCheck(spline: TrackSpline, stockGrip: number): { ok: boolean; tightestRadius: number; minCornerSpeed: number } {
  let kappaMax = 0;
  let minCornerSpeed = Infinity;
  spline.samples.forEach((s, i) => {
    const x = i * spline.spacing;
    const k = Math.max(
      Math.abs(spline.laneCurvatureAt(x, LANE_OFFSET)),
      Math.abs(spline.laneCurvatureAt(x, -LANE_OFFSET)),
    );
    kappaMax = Math.max(kappaMax, k);
    if (k > 1e-6) {
      const allowed = Math.sqrt((stockGrip * bankGripFactor(s.banked, s.flex)) / k);
      if (allowed < minCornerSpeed) minCornerSpeed = allowed;
    }
  });
  const radius = kappaMax > 1e-6 ? 1 / kappaMax : Infinity;
  return { ok: minCornerSpeed >= 6, tightestRadius: radius, minCornerSpeed };
}

/** Default check grip = canonical level-0 car (statsForLevels(0,0,0,0).grip). */
export function fullValidation(def: TrackDefinition, stockGrip = 18): ValidationResult & { tightestRadius: number; minCornerSpeed: number } {
  try {
    const base = validateTrack(def);
    if (!base.ok && base.lapLength === 0) return { ...base, tightestRadius: 0, minCornerSpeed: 0 };
    const spline = new TrackSpline(def);
    const phys = physicsCheck(spline, stockGrip);
    const issues = [...base.issues];
    const warnings = [...base.warnings];
    if (!phys.ok) issues.push(`Physics check failed: the tightest curve (radius ${phys.tightestRadius.toFixed(1)}) is impossibly tight even at low speed.`);
    else if (phys.minCornerSpeed < 11) warnings.push(`Very tight hairpin (radius ${phys.tightestRadius.toFixed(1)}) — only a high-grip car will hold it above walking pace.`);
    const tooShort = base.lapLength < MIN_LAP_LENGTH;
    return {
      ...base, ok: issues.length === 0, issues, warnings,
      tightestRadius: tooShort ? 0 : phys.tightestRadius,
      minCornerSpeed: tooShort ? 0 : phys.minCornerSpeed,
    };
  } catch (e) {
    const fallback: ValidationResult = {
      ok: false, issues: [String(e)], warnings: [], lapLength: 0, curveCount: 0, laneChangerCount: 0,
      closureError: 0, headingErrorDeg: 0, selfIntersects: false, bridgedCrossings: 0, clashCrossings: 0,
      pieceCount: Array.isArray(def?.pieces) ? def.pieces.length : 0, elasticFlexDeg: 0,
    };
    return { ...fallback, tightestRadius: 0, minCornerSpeed: 0 };
  }
}

export const LANE_OFFSET = 1.9; // world units from centreline to each lane groove
