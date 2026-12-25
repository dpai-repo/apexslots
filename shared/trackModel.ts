// ── Track model v2: catalog piece sequence ────────────────────────────────
// Tracks are built the way real plastic slot-track sets are built: a chain
// of catalog pieces snapped end-to-end. Straights come in full / half /
// quarter lengths; bends are specified by radius (1 = tightest … 4 = widest)
// and angle (22.5° / 45° / 90°). Specials model the classic set pieces:
// hairpins, banked curves, side-swipe straights, lane-change straights and
// curves, pit-lane straights, and elevation ramps. All names here are plain
// functional descriptors — no brand or part-number references.

export type Radius = 1 | 2 | 3 | 4;
export type TurnDir = 'L' | 'R';

export interface SeqPiece {
  id: string;
  kind: string;      // catalog key (see CATALOG)
  dir: TurnDir;      // bend direction for curve pieces
}

export interface TrackDefinition {
  id: string;
  name: string;
  author: string;
  version: 2;
  pieces: SeqPiece[]; // ordered head-to-tail; the loop must close
  createdAt: number;
  difficulty?: 'Beginner' | 'Easy' | 'Medium' | 'Technical' | 'Expert';
  blurb?: string;
  startHeadingDeg?: number; // 8-way compass heading of the first piece (0=E, 45=SE, 90=S, …)
}

export const STRAIGHT_LEN = 16;              // "standard straight" world units
// Radii sit on the 0.5 straight-length grid (corner displacements 13/27/41/55),
// so hand-built orthogonal loops can close *exactly* instead of accumulating
// 0.2-per-corner residuals.
export const RADII: Record<Radius, number> = { 1: 6.27, 2: 13.44, 3: 20.53, 4: 27.5 }; // centreline radii, guide-exact (13.7 / 29.4 / 44.9 cm at 35cm=16u)
export const LEVEL_HEIGHT = 4.2;
const DEG = Math.PI / 180;

export type PieceGroup = 'Straights' | 'Curves' | 'Specials';

export interface CatalogEntry {
  key: string;
  label: string;        // plain descriptor, e.g. "Standard Curve" (no brand names)
  descriptor: string;   // e.g. "Radius 2 · 45°"
  ref?: string;         // catalog part number shown in tooltips, e.g. "C151"
  group: PieceGroup;
  kind: 'straight' | 'curve';
  length?: number;      // straights (also lane/pit/ramp/side-swipe)
  radius?: Radius;      // curves
  radiusUnits?: number; // exact centreline radius override (e.g. banked piece)
  angle?: number;       // curves, degrees
  zone?: 'lane' | 'pit' | 'banked' | 'bridge' | null;
  elevation?: -1 | 0 | 1;
  sway?: boolean;       // S-bend chicane wiggle
  swayAmp?: number;     // lateral amplitude of the wiggle (world units)
  bulge?: boolean;      // skid chicane: single lateral hump instead of an S
}

// The editor palette mirrors the reference guide's page-3 piece list exactly
// (generic descriptors; 3-digit catalog numbers shown in tooltips only).
export const CATALOG: CatalogEntry[] = [
  // Straights — full / half / quarter / short, plus the starting straight
  { key: 'straight', label: 'Straight', descriptor: 'Full-length straight · 35 cm', ref: 'C160', group: 'Straights', kind: 'straight', length: STRAIGHT_LEN },
  { key: 'starting-straight', label: 'Starting Straight', descriptor: 'Start/finish straight — sets the start line', ref: 'C168', group: 'Straights', kind: 'straight', length: STRAIGHT_LEN },
  { key: 'straight-half', label: 'Half Straight', descriptor: 'Half-length straight · 17.5 cm', ref: 'C159', group: 'Straights', kind: 'straight', length: STRAIGHT_LEN / 2 },
  { key: 'straight-quarter', label: 'Quarter Straight', descriptor: 'Fine adjustment · 8.7 cm', ref: 'C158', group: 'Straights', kind: 'straight', length: STRAIGHT_LEN / 4 },
  { key: 'straight-short', label: 'Short Straight', descriptor: 'Shortest straight · 7.8 cm', ref: 'C157', group: 'Straights', kind: 'straight', length: 3.5 },

  // Curves — inner / standard / outer radii and their half pieces, double inner, banked
  { key: 'curve-r1-45', label: 'Inner Curve', descriptor: 'Radius 1 · 45° — tightest bend', ref: 'C152', group: 'Curves', kind: 'curve', radius: 1, angle: 45 },
  { key: 'curve-r2-45', label: 'Standard Curve', descriptor: 'Radius 2 · 45°', ref: 'C151', group: 'Curves', kind: 'curve', radius: 2, angle: 45 },
  { key: 'curve-r2-22', label: 'Half Standard Curve', descriptor: 'Radius 2 · 22.5°', ref: 'C154', group: 'Curves', kind: 'curve', radius: 2, angle: 22.5 },
  { key: 'curve-r3-22', label: 'Outer Curve', descriptor: 'Radius 3 · 22.5° — gentle sweeper', ref: 'C153', group: 'Curves', kind: 'curve', radius: 3, angle: 22.5 },
  { key: 'double-inner', label: 'Double Inner Curve', descriptor: 'Radius 1 · 90° — double-width inner bend', ref: 'C156', group: 'Curves', kind: 'curve', radius: 1, angle: 90 },
  { key: 'banked', label: 'Banked Curve', descriptor: '60° · 10° banking — extra grip', ref: 'C187', group: 'Curves', kind: 'curve', radius: 2, radiusUnits: 12.8, angle: 60, zone: 'banked' },

  // Specials — the changeover track. (Chicanes are built from standard
  // curve/straight assemblies, as in the guide's plans — no dedicated pieces.)
  { key: 'changeover', label: 'Changeover Track', descriptor: 'Lane-change crossover straight · 35 cm', ref: 'C182', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN, zone: 'lane' },
  { key: 'pit-straight', label: 'Pit Lane Straight', descriptor: 'Half-length pit piece — slow zone for the GP pit rule', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN / 2, zone: 'pit' },
];

/** Pre-guide pieces kept so older saved/uploaded tracks still load and race identically. */
export const LEGACY_CATALOG: CatalogEntry[] = [
  { key: 'pit-straight', label: 'Pit Lane Straight', descriptor: 'Half-length pit piece — slow zone', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN / 2, zone: 'pit' },
  { key: 'curve-r4-22', label: 'Widest Curve', descriptor: 'Radius 4 · 22.5°', group: 'Curves', kind: 'curve', radius: 4, angle: 22.5 },
  { key: 'curve-r1-22', label: 'Inner Curve · 22½°', descriptor: 'Radius 1 · 22.5°', group: 'Curves', kind: 'curve', radius: 1, angle: 22.5 },
  { key: 'curve-r2-90', label: 'Standard Curve · 90°', descriptor: 'Radius 2 · 90°', group: 'Curves', kind: 'curve', radius: 2, angle: 90 },
  { key: 'hairpin', label: 'Hairpin Curve', descriptor: 'Radius 1 · 90°', group: 'Curves', kind: 'curve', radius: 1, angle: 90 },
  { key: 'banked-r2', label: 'Banked Curve · 45°', descriptor: 'Radius 2 · 45° · 10° banking', group: 'Curves', kind: 'curve', radius: 2, angle: 45, zone: 'banked' },
  { key: 'banked-r3', label: 'Banked Curve · Outer', descriptor: 'Radius 3 · 45° · 10° banking', group: 'Curves', kind: 'curve', radius: 3, angle: 45, zone: 'banked' },
  { key: 'lane-straight', label: 'Lane-Change Straight', descriptor: 'Overtaking crossover (long)', ref: 'C182', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN * 1.5, zone: 'lane' },
  { key: 'side-swipe', label: 'Straight Chicane', descriptor: 'S-bend chicane piece', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN, sway: true, swayAmp: 1.35 },
  { key: 'chicane-short', label: 'Short Chicane', descriptor: 'Compact S-bend chicane piece', group: 'Specials', kind: 'straight', length: 10, sway: true, swayAmp: 0.75 },
  { key: 'skid-chicane', label: 'Skid Chicane', descriptor: 'Offset kink chicane piece', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN, bulge: true, swayAmp: 2.0 },
  { key: 'chicane-curved', label: 'Curved Chicane', descriptor: 'Radius 2 · 45° bend with a wiggle', group: 'Specials', kind: 'curve', radius: 2, angle: 45, swayAmp: 1.1 },
  { key: 'lane-curve', label: 'Lane-Change Curve', descriptor: 'Radius 2 · 90° bend with crossover', group: 'Specials', kind: 'curve', radius: 2, angle: 90, zone: 'lane' },
  { key: 'crossover', label: 'Elevated Crossover', descriptor: 'Bridge deck straight', group: 'Specials', kind: 'straight', length: 12, zone: 'bridge' },
  { key: 'ramp-up', label: 'Ramp Straight · Up', descriptor: 'Climb one elevation level', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN, elevation: 1 },
  { key: 'ramp-down', label: 'Ramp Straight · Down', descriptor: 'Descend one elevation level', group: 'Specials', kind: 'straight', length: STRAIGHT_LEN, elevation: -1 },
];

export const catalogByKey = (key: string): CatalogEntry =>
  CATALOG.find((c) => c.key === key) ?? LEGACY_CATALOG.find((c) => c.key === key) ?? CATALOG[0];
export const isKnownKind = (key: string): boolean =>
  CATALOG.some((c) => c.key === key) || LEGACY_CATALOG.some((c) => c.key === key);
export const isCurve = (p: SeqPiece) => catalogByKey(p.kind).kind === 'curve';

// ── Sequence walk: head-to-tail geometry ──────────────────────────────────
// Start at origin heading east (+x, screen coords with y growing southward).
// Right turns rotate the heading clockwise on screen.

export interface ControlPoint {
  x: number; y: number; z: number; // world coords (y up) — z is the plan-view "south"
  lane: boolean;
  pit: boolean;
  banked: boolean;
  flex: number; // elastic-flex angle adjustment (rad) applied to this piece's bend; + = bent tighter
  pieceId: string;
}

const rotCW = (x: number, y: number, aRad: number) => {
  const c = Math.cos(aRad), s = Math.sin(aRad);
  return [x * c - y * s, x * s + y * c] as const;
};

export const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
export function startHeadingRad(def: TrackDefinition): number {
  return ((((def.startHeadingDeg ?? 0) % 360) + 360) % 360) * DEG;
}

// ── Elastic closure ────────────────────────────────────────────────────────
// Real plastic track flexes: the guide's banked-curve plans (e.g. Plans 7/2
// and 13/2) are "bent more sharply than the official 180°" to make the loop
// fit. walkSequence therefore solves for small per-piece angle adjustments
// that bring the end pose home — banked curves flex most (they are built to),
// gentle outer curves flex a little, tight inner curves barely at all.
// Bounded (banked ±15°, others ±5–8°) and only attempted on full-size laps
// whose nominal gap is within 32 units and heading within 22.5°.

function flexProfile(entry: CatalogEntry): { weight: number; bound: number } {
  if (entry.zone === 'banked') return { weight: 0.25, bound: 15 * DEG };
  if (entry.radius === 1) return { weight: 2.6, bound: 5 * DEG };
  if (entry.radius === 3 || entry.radius === 4) return { weight: 0.7, bound: 8 * DEG };
  return { weight: 1, bound: 7.5 * DEG };
}

interface Pose { x: number; y: number; heading: number; length: number }

function simulatePose(def: TrackDefinition, adj: number[]): Pose {
  let x = 0, y = 0, length = 0;
  let heading = startHeadingRad(def);
  def.pieces.forEach((piece, i) => {
    const entry = catalogByKey(piece.kind);
    if (entry.kind === 'straight') {
      const len = entry.length ?? STRAIGHT_LEN;
      x += Math.cos(heading) * len;
      y += Math.sin(heading) * len;
      length += len;
    } else {
      const R = entry.radiusUnits ?? RADII[entry.radius ?? 2];
      const ang = (entry.angle ?? 45) * DEG + (adj[i] ?? 0);
      const sgn = piece.dir === 'R' ? 1 : -1;
      const cx = x + (-Math.sin(heading) * sgn) * R;
      const cy = y + (Math.cos(heading) * sgn) * R;
      const [erx, ery] = rotCW(x - cx, y - cy, sgn * ang);
      x = cx + erx; y = cy + ery;
      heading += sgn * ang;
      length += R * Math.abs(ang);
    }
  });
  return { x, y, heading, length };
}

/** Solve a 3×3 linear system by Gauss-Jordan; null when singular (pivot ~0). */
export function solve3(A: number[][], b: number[]): number[] | null {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    const d0 = M[col][col];
    for (let j = col; j < 4; j++) M[col][j] /= d0;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let j = col; j < 4; j++) M[r][j] -= f * M[col][j];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

export function solveElasticFlex(def: TrackDefinition): { adj: number[]; applied: boolean; nominalError: number } {
  const zeros = def.pieces.map(() => 0);
  const h0 = startHeadingRad(def);
  const p0 = simulatePose(def, zeros);
  const nominalError = Math.hypot(p0.x, p0.y);
  const headErr0 = wrapPi(p0.heading - h0);
  if (nominalError <= CLOSURE_TOLERANCE && Math.abs(headErr0) <= 1.5 * DEG) {
    return { adj: zeros, applied: false, nominalError };
  }
  if (p0.length < MIN_LAP_LENGTH || nominalError > 32 || Math.abs(headErr0) > 22.5 * DEG) {
    return { adj: zeros, applied: false, nominalError };
  }
  const curves = def.pieces
    .map((p, i) => ({ p, i, entry: catalogByKey(p.kind) }))
    .filter((c) => c.entry.kind === 'curve');
  if (curves.length < 4) return { adj: zeros, applied: false, nominalError };

  const HEAD_SCALE = 140; // heading error (rad) weighted like ~140u of lever arm
  const adj = [...zeros];
  const profiles = curves.map((c) => flexProfile(c.entry));
  const eps = 0.0015;
  for (let iter = 0; iter < 7; iter++) {
    const pose = simulatePose(def, adj);
    const err = Math.hypot(pose.x, pose.y);
    const herr = wrapPi(pose.heading - h0);
    if (err <= 0.8 && Math.abs(herr) <= 0.5 * DEG) break;
    const target = [-pose.x, -pose.y, -herr * HEAD_SCALE];
    // Numeric Jacobian of the end pose wrt each curve's angle adjustment.
    const J: number[][] = curves.map((c) => {
      const probe = [...adj];
      probe[c.i] += eps;
      const p1 = simulatePose(def, probe);
      return [(p1.x - pose.x) / eps, (p1.y - pose.y) / eps, wrapPi(p1.heading - pose.heading) / eps * HEAD_SCALE];
    });
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) {
        let s = 0;
        for (let k = 0; k < curves.length; k++) s += J[k][a] * (1 / profiles[k].weight) * J[k][b];
        A[a][b] = s;
      }
      A[a][a] += Math.abs(A[a][a]) * 1e-6 + 1e-9;
    }
    const lam = solve3(A, target);
    if (!lam) break; // singular Jacobian — stop flexing, end-pose check below decides
    curves.forEach((c, k) => {
      let step = (1 / profiles[k].weight) * (J[k][0] * lam[0] + J[k][1] * lam[1] + J[k][2] * lam[2]);
      step = Math.max(-5 * DEG, Math.min(5 * DEG, step));
      adj[c.i] = Math.max(-profiles[k].bound, Math.min(profiles[k].bound, adj[c.i] + step));
    });
  }
  const end = simulatePose(def, adj);
  const ok = Math.hypot(end.x, end.y) <= CLOSURE_TOLERANCE && Math.abs(wrapPi(end.heading - h0)) <= 1.5 * DEG;
  return ok ? { adj, applied: adj.some((a) => a !== 0), nominalError } : { adj: zeros, applied: false, nominalError };
}

export interface PieceSpan {
  piece: SeqPiece;
  startIndex: number; // index into points[]
  endIndex: number;   // inclusive index of last point of this piece
  startS: number;     // approx distance along centreline at piece start
}

export interface SequenceWalk {
  points: ControlPoint[];
  spans: PieceSpan[];
  endX: number; endY: number;         // plan-view end position (should be 0,0)
  endHeadingDeg: number;               // should be ≡ 0 (mod 360)
  closureError: number;                // distance from start point
  headingErrorDeg: number;             // smallest angle back to start heading
  minLevel: number;
  maxLevel: number;
  startLevel: number;                  // 0 by construction
  jointBlendFrom: number;              // first point index shifted by joint smoothing (-1 = none applied)
  elasticFlexDeg: number;              // max |curve flex| applied by elastic closure (0 = none)
  elasticApplied: boolean;             // true when banked/gentle curves were flexed to close the loop
  nominalClosureError: number;         // closure gap before elastic flex
}

export function walkSequence(def: TrackDefinition): SequenceWalk {
  const points: ControlPoint[] = [];
  const spans: PieceSpan[] = [];
  const flex = solveElasticFlex(def);
  let px = 0, py = 0;       // plan position
  let heading = startHeadingRad(def); // radians, screen-clockwise positive
  let level = 0;
  let minLevel = 0, maxLevel = 0;
  let dist = 0;

  const push = (x: number, y: number, lv: number, entry: CatalogEntry, id: string, flexRad = 0) => {
    points.push({
      x, z: y, y: lv * LEVEL_HEIGHT,
      lane: entry.zone === 'lane', pit: entry.zone === 'pit', banked: entry.zone === 'banked',
      flex: flexRad,
      pieceId: id,
    });
  };

  def.pieces.forEach((piece, pi) => {
    const entry = catalogByKey(piece.kind);
    const startIndex = points.length === 0 ? 0 : points.length - 1;
    const startS = dist;

    if (entry.kind === 'straight') {
      const len = entry.length ?? STRAIGHT_LEN;
      const steps = Math.max(2, Math.round(len / 2));
      const elev = entry.elevation ?? 0;
      const lateralSign = piece.dir === 'L' ? -1 : 1;
      for (let i = points.length === 0 ? 0 : 1; i <= steps; i++) {
        const t = i / steps;
        let lx = px + Math.cos(heading) * len * t;
        let ly = py + Math.sin(heading) * len * t;
        if (entry.bulge) {
          // Skid chicane: single lateral hump with smooth joints.
          const sway = Math.pow(Math.sin(t * Math.PI), 2) * (entry.swayAmp ?? 2.0) * lateralSign;
          lx += -Math.sin(heading) * sway;
          ly += Math.cos(heading) * sway;
        } else if (entry.sway) {
          // Chicane: lateral S with a smooth envelope (zero tangent wiggle at
          // both joints, so the editor polyline and the spline agree).
          const sway = Math.sin(t * Math.PI * 2) * Math.sin(t * Math.PI) * (entry.swayAmp ?? 1.35) * 1.45 * lateralSign;
          lx += -Math.sin(heading) * sway;
          ly += Math.cos(heading) * sway;
        }
        push(lx, ly, level + elev * t, entry, piece.id);
      }
      px += Math.cos(heading) * len;
      py += Math.sin(heading) * len;
      level += elev;
      minLevel = Math.min(minLevel, level);
      maxLevel = Math.max(maxLevel, level);
      dist += len;
    } else {
      const R = entry.radiusUnits ?? RADII[entry.radius ?? 2];
      const ang = (entry.angle ?? 45) * DEG + (flex.adj[pi] ?? 0); // elastic flex
      const sgn = piece.dir === 'R' ? 1 : -1;
      const h = [Math.cos(heading), Math.sin(heading)] as const;
      const rightPerp = [-h[1] * sgn, h[0] * sgn] as const; // toward turn centre when sgn applied below
      const cx = px + rightPerp[0] * R;
      const cy = py + rightPerp[1] * R;
      const steps = Math.max(3, Math.round((entry.angle ?? 45) / 5));
      let rvx = px - cx, rvy = py - cy;
      for (let i = points.length === 0 ? 0 : 1; i <= steps; i++) {
        const [rx, ry] = rotCW(rvx, rvy, sgn * ang * (i / steps));
        // Curved chicane: radial wiggle with a smooth envelope, vanishing at both
        // ends. The envelope sin(2πt)·sin(πt) is antisymmetric about the midpoint,
        // so it is scaled by sgn (the bend sign): reverseTrack flips dir for curves,
        // which flips sgn, which cancels the envelope's t→1−t sign flip — letting the
        // reversed walk retrace the same centreline. Without sgn the wiggle mirrors.
        const t = i / steps;
        const off = entry.swayAmp ? sgn * Math.sin(t * Math.PI * 2) * Math.sin(t * Math.PI) * entry.swayAmp * 1.45 : 0;
        const rl = Math.hypot(rx, ry) || 1;
        const rr = R + off;
        push(cx + (rx / rl) * rr, cy + (ry / rl) * rr, level, entry, piece.id, flex.adj[pi] ?? 0);
      }
      const [erx, ery] = rotCW(rvx, rvy, sgn * ang);
      px = cx + erx; py = cy + ery;
      heading += sgn * ang;
      dist += R * ang;
    }

    spans.push({ piece, startIndex, endIndex: points.length - 1, startS });
    void pi;
  });

  const headingErrorDeg = wrapPi(heading - startHeadingRad(def)) / DEG;

  // Auto-bridge: where the centreline crosses itself at (nearly) the same
  // level, smoothly raise the later strand by one level over the crossing —
  // no ramp pieces required. Plan geometry (x,z) is untouched.
  applyAutoBridges(points);

  // Smooth the closing joint: distribute any residual closure gap over the
  // last ~28 units of approach instead of leaving the spline a sideways
  // jog/kink at the start line (cars would jolt right/left there).
  // Only once the layout is at least minimum lap length (and the gap is
  // small): while a chain is still being built below that, leave the tail
  // exactly where the pieces put it — no phantom bends mid-edit. The editor
  // renders the smoothed tail as a ghost projection.
  let jointBlendFrom = -1;
  if (points.length >= 8 && dist >= MIN_LAP_LENGTH) {
    const firstP = points[0];
    const lastP = points[points.length - 1];
    const gx = firstP.x - lastP.x, gy = firstP.y - lastP.y, gz = firstP.z - lastP.z;
    const gapLen = Math.hypot(gx, gy, gz);
    // Below 0.5u residual the wrap is already smooth — no projection needed
    // (and the editor must not ghost-overlay a properly closed loop).
    if (gapLen > 0.5 && gapLen <= 12) {
      const cumJ: number[] = [0];
      for (let i = 1; i < points.length; i++) {
        cumJ.push(cumJ[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
      }
      const totalJ = cumJ[cumJ.length - 1];
      const W = 28;
      // After spline rotation the Starting Straight is the LAST piece: shift
      // it rigidly (full weight) so it stays dead straight under the gantry,
      // and absorb the ramp in the approach before it. Bending the straight
      // itself left a visible jog at the start/finish line.
      const lastSpan = spans[spans.length - 1];
      const rigidFrom = lastSpan && lastSpan.piece.kind === 'starting-straight' ? lastSpan.startIndex : -1;
      for (let i = points.length - 1; i >= 0; i--) {
        let wgt: number;
        if (rigidFrom >= 0 && i >= rigidFrom) {
          wgt = 1;
        } else {
          const d = rigidFrom >= 0 ? cumJ[rigidFrom] - cumJ[i] : totalJ - cumJ[i];
          if (d >= W) break;
          const t = 1 - d / W;
          wgt = t * t * (3 - 2 * t);
        }
        points[i].x += gx * wgt;
        points[i].y += gy * wgt;
        points[i].z += gz * wgt;
        jointBlendFrom = i;
      }
    }
  }
  let levelMin = Infinity, levelMax = -Infinity;
  for (const p of points) {
    const lv = p.y / LEVEL_HEIGHT;
    levelMin = Math.min(levelMin, lv);
    levelMax = Math.max(levelMax, lv);
  }
  if (points.length > 0) { minLevel = Math.min(minLevel, levelMin); maxLevel = Math.max(maxLevel, levelMax); }

  return {
    points, spans,
    endX: px, endY: py,
    endHeadingDeg: (heading / DEG),
    closureError: Math.hypot(px, py),
    headingErrorDeg,
    minLevel, maxLevel,
    startLevel: 0,
    jointBlendFrom,
    elasticFlexDeg: flex.adj.reduce((m, a) => Math.max(m, Math.abs(a)), 0) / DEG,
    elasticApplied: flex.applied,
    nominalClosureError: flex.nominalError,
  };
}

/**
 * Rotate the piece list so the lap begins just AFTER the start/finish
 * straight: spline s=0 (the start/finish line at the gantry, where laps
 * are counted) sits at the tail (downstream end) of the Starting
 * Straight (C168), so the grid forms behind the line ON that straight.
 * Falls back to the tail of the first full-length straight.
 */
export function rotateToStartingStraight(def: TrackDefinition): TrackDefinition {
  let idx = def.pieces.findIndex((p) => p.kind === 'starting-straight');
  if (idx < 0) {
    idx = def.pieces.findIndex((p) => {
      const e = catalogByKey(p.kind);
      return e.kind === 'straight' && (e.length ?? 0) >= STRAIGHT_LEN;
    });
  }
  if (idx < 0) return def;
  const start = (idx + 1) % def.pieces.length;
  if (start === 0) return def; // start straight already ends at the loop origin
  return { ...def, pieces: [...def.pieces.slice(start), ...def.pieces.slice(0, start)] };
}

function applyAutoBridges(points: ControlPoint[]): void {
  const n = points.length;
  if (n < 12) return;
  const cum: number[] = [0];
  for (let i = 1; i < n; i++) {
    cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
  }
  const closed = Math.hypot(points[n - 1].x - points[0].x, points[n - 1].z - points[0].z) < 3;
  const totalArc = cum[n - 1] + Math.hypot(points[n - 1].x - points[0].x, points[n - 1].z - points[0].z);
  // Strands within 30u of arc length of each other are the same neighbourhood
  // (the closing joint) — never auto-bridge those, or every start line floats.
  const circDist = (a: number, b: number) => {
    const d = Math.abs(a - b);
    return Math.min(d, totalArc - d);
  };
  interface Raw { sB: number; x: number; z: number }
  const raws: Raw[] = [];
  const segHit = (a: ControlPoint, b: ControlPoint, c: ControlPoint, d: ControlPoint) => {
    const rX = b.x - a.x, rZ = b.z - a.z;
    const sX = d.x - c.x, sZ = d.z - c.z;
    const denom = rX * sZ - rZ * sX;
    if (Math.abs(denom) < 1e-9) return null;
    const t = ((c.x - a.x) * sZ - (c.z - a.z) * sX) / denom;
    const u = ((c.x - a.x) * rZ - (c.z - a.z) * rX) / denom;
    if (t < 0 || t > 1 || u < 0 || u > 1) return null;
    return { t, u };
  };
  for (let i = 0; i < n - 1; i++) {
    const a = points[i], b = points[i + 1];
    for (let j = i + 2; j < n - 1; j++) {
      if (closed && i === 0 && j === n - 2) continue; // the closing joint itself
      if (circDist(cum[i], cum[j]) < 30) continue; // same neighbourhood as the joint
      const hit = segHit(a, b, points[j], points[j + 1]);
      if (!hit) continue;
      const levelA = (a.y + (b.y - a.y) * hit.t) / LEVEL_HEIGHT;
      const c = points[j], d = points[j + 1];
      const levelB = (c.y + (d.y - c.y) * hit.u) / LEVEL_HEIGHT;
      if (Math.abs(levelA - levelB) >= 0.5) continue; // already a bridge
      raws.push({
        sB: cum[j] + hit.u * (cum[j + 1] - cum[j]),
        x: a.x + (b.x - a.x) * hit.t,
        z: a.z + (b.z - a.z) * hit.t,
      });
    }
  }
  // Collinear / endpoint-touch overlaps evade segment intersection tests:
  // catch them by proximity (later-strand points within 2.5u of an earlier
  // strand at the same level get bridged too).
  for (let j = 12; j < n; j++) {
    const pj = points[j];
    for (let i = 0; i < j - 12; i++) {
      if (circDist(cum[i], cum[j]) < 30) continue; // closing-joint neighbourhood
      const pi = points[i];
      if (Math.abs(pi.y - pj.y) >= LEVEL_HEIGHT * 0.5) continue;
      const dx = pi.x - pj.x, dz = pi.z - pj.z;
      if (dx * dx + dz * dz < 6.25) { raws.push({ sB: cum[j], x: pj.x, z: pj.z }); break; }
    }
  }
  if (raws.length === 0) return;
  // Cluster triggers by location; per cluster elevate only the LATEST strand
  // (otherwise both strands at a crossing would rise together and still clash).
  raws.sort((p, q) => q.sB - p.sB);
  const selected: Raw[] = [];
  for (const raw of raws) {
    if (!selected.some((s) => Math.hypot(s.x - raw.x, s.z - raw.z) < 8)) selected.push(raw);
  }
  raws.length = 0;
  raws.push(...selected);
  for (let k = 0; k < n; k++) {
    let bump = 0;
    for (const raw of raws) {
      // Circular distance along the loop so bridges near the start joint
      // elevate continuously through it instead of cliff-edging.
      const linear = Math.abs(cum[k] - raw.sB);
      const dist = Math.min(linear, totalArc - linear);
      if (dist >= 20) continue;
      const t = dist <= 5 ? 1 : (20 - dist) / 15;
      const prof = t >= 1 ? 1 : t * t * (3 - 2 * t);
      if (prof > bump) bump = prof;
    }
    if (bump > 0) points[k].y += bump * LEVEL_HEIGHT;
  }
}

/** Approximate centreline polyline length from sampled points (for validation display). */
export function polylineLength(points: ControlPoint[]): number {
  let L = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    L += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  }
  return L;
}

export interface Crossing {
  x: number; z: number;
  levelA: number; levelB: number;   // elevation levels of the two strands at the crossing
  clearance: number;                 // |levelA − levelB| in levels
  bridged: boolean;                  // clearance ≥ 0.5 level — one strand passes safely over the other
  indexA: number;                    // centreline point index on strand A (for editor markers)
  indexB: number;
}

/**
 * All centreline crossings with the elevation of each strand — bridges
 * allowed, clashes flagged. `step` subsamples the polyline: validation
 * passes 1 (every segment); the editor display keeps the default 2 for
 * latency. Crossings exactly at a shared vertex (t/u = 0 or 1) count and
 * are deduped by location, so a vertex crossing reported by up to four
 * segment pairs appears once.
 *
 * For long polylines a uniform-grid broadphase on segment bounding boxes
 * prunes the O(n²) pair scan to nearby candidates only (disjoint boxes cannot
 * intersect); results and their order are identical to the full scan.
 */
export function findCrossings(points: ControlPoint[], step = 2): Crossing[] {
  const out: Crossing[] = [];
  if (points.length < 8) return out;
  const idxs: number[] = [];
  for (let i = 0; i < points.length; i += step) idxs.push(i);
  const n = idxs.length;
  const intersect = (a: ControlPoint, b: ControlPoint, c: ControlPoint, d: ControlPoint) => {
    const rX = b.x - a.x, rZ = b.z - a.z;
    const sX = d.x - c.x, sZ = d.z - c.z;
    const denom = rX * sZ - rZ * sX;
    if (Math.abs(denom) < 1e-9) return null;
    const t = ((c.x - a.x) * sZ - (c.z - a.z) * sX) / denom;
    const u = ((c.x - a.x) * rZ - (c.z - a.z) * rX) / denom;
    if (t < 0 || t > 1 || u < 0 || u > 1) return null;
    return {
      x: a.x + rX * t, z: a.z + rZ * t, t, u,
      levelA: (a.y + (b.y - a.y) * t) / LEVEL_HEIGHT,
      levelB: (c.y + (d.y - c.y) * u) / LEVEL_HEIGHT,
    };
  };
  // Test one candidate segment pair and record a crossing. Identical semantics
  // to the original full scan: skip the closing joint, skip cyclically-adjacent
  // vertex touches, dedupe by location.
  const tryPair = (i: number, j: number) => {
    if (i === 0 && j === n - 1) return; // the closing joint itself
    const ia = idxs[i], ib = idxs[(i + 1) % n];
    const ja = idxs[j], jb = idxs[(j + 1) % n];
    const hit = intersect(points[ia], points[ib], points[ja], points[jb]);
    if (!hit) return;
    // Both-endpoint touch at cyclically adjacent sampled vertices is the
    // loop meeting itself at the closing point, not a crossing.
    const endA = hit.t <= 1e-9 ? i : hit.t >= 1 - 1e-9 ? (i + 1) % n : -1;
    const endB = hit.u <= 1e-9 ? j : hit.u >= 1 - 1e-9 ? (j + 1) % n : -1;
    if (endA >= 0 && endB >= 0) {
      const dd = Math.abs(endA - endB);
      if (Math.min(dd, n - dd) <= 1) return;
    }
    if (out.some((c) => Math.hypot(c.x - hit.x, c.z - hit.z) <= 1e-6)) return; // vertex dedupe
    const clearance = Math.abs(hit.levelA - hit.levelB);
    out.push({
      x: hit.x, z: hit.z, levelA: hit.levelA, levelB: hit.levelB,
      clearance, bridged: clearance >= 0.5, indexA: ia, indexB: ja,
    });
  };

  // Small polylines: the full O(n²) scan is cheaper than building a grid.
  if (n < 96) {
    for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) tryPair(i, j);
    return out;
  }

  // Broadphase: bucket each segment's plan-view bounding box into a uniform
  // grid and only test pairs whose boxes share a cell. Disjoint boxes cannot
  // intersect, so this skips the vast majority of the n² pairs on long tracks
  // (the step-1 validation gate on a 200-piece circuit) without changing which
  // crossings are found. Candidates are sorted so output order matches the full
  // scan exactly. Display crossings keep step=2; this only makes them cheaper.
  const minX = new Float64Array(n), maxX = new Float64Array(n);
  const minZ = new Float64Array(n), maxZ = new Float64Array(n);
  let gMinX = Infinity, gMaxX = -Infinity, gMinZ = Infinity, gMaxZ = -Infinity, sumLen = 0;
  for (let i = 0; i < n; i++) {
    const a = points[idxs[i]], b = points[idxs[(i + 1) % n]];
    minX[i] = Math.min(a.x, b.x); maxX[i] = Math.max(a.x, b.x);
    minZ[i] = Math.min(a.z, b.z); maxZ[i] = Math.max(a.z, b.z);
    gMinX = Math.min(gMinX, minX[i]); gMaxX = Math.max(gMaxX, maxX[i]);
    gMinZ = Math.min(gMinZ, minZ[i]); gMaxZ = Math.max(gMaxZ, maxZ[i]);
    sumLen += Math.hypot(b.x - a.x, b.z - a.z);
  }
  const cell = Math.max(2, (sumLen / n) * 4);
  const cols = Math.max(1, Math.ceil((gMaxX - gMinX) / cell));
  const rows = Math.max(1, Math.ceil((gMaxZ - gMinZ) / cell));
  const colOf = (x: number) => Math.min(cols - 1, Math.max(0, Math.floor((x - gMinX) / cell)));
  const rowOf = (z: number) => Math.min(rows - 1, Math.max(0, Math.floor((z - gMinZ) / cell)));
  const c0 = new Int32Array(n), c1 = new Int32Array(n), r0 = new Int32Array(n), r1 = new Int32Array(n);
  const grid = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    c0[i] = colOf(minX[i]); c1[i] = colOf(maxX[i]);
    r0[i] = rowOf(minZ[i]); r1[i] = rowOf(maxZ[i]);
    for (let r = r0[i]; r <= r1[i]; r++) for (let c = c0[i]; c <= c1[i]; c++) {
      const key = r * cols + c;
      const bucket = grid.get(key);
      if (bucket) bucket.push(i); else grid.set(key, [i]);
    }
  }
  const cand: number[] = [];
  for (let i = 0; i < n; i++) {
    cand.length = 0;
    for (let r = r0[i]; r <= r1[i]; r++) for (let c = c0[i]; c <= c1[i]; c++) {
      const bucket = grid.get(r * cols + c);
      if (!bucket) continue;
      for (const j of bucket) if (j >= i + 2) cand.push(j);
    }
    cand.sort((a, b) => a - b);
    let prev = -1;
    for (const j of cand) {
      if (j === prev) continue;
      prev = j;
      if (maxX[i] < minX[j] || maxX[j] < minX[i] || maxZ[i] < minZ[j] || maxZ[j] < minZ[i]) continue;
      tryPair(i, j);
    }
  }
  return out;
}

// ── Validation (spec §4.2, adapted to the piece-sequence model) ────────────

export interface ValidationResult {
  ok: boolean;
  issues: string[];
  warnings: string[];
  lapLength: number;
  curveCount: number;
  laneChangerCount: number;
  closureError: number;
  headingErrorDeg: number;
  selfIntersects: boolean;      // true when strands clash at the same level (bridged crossings are OK)
  bridgedCrossings: number;
  clashCrossings: number;
  pieceCount: number;
  elasticFlexDeg: number; // >0 when curve flex closed the loop
}

export const MIN_LAP_LENGTH = 240; // guide's smallest simple plans are ~5.9 m ≈ 270u at our scale
export const CLOSURE_TOLERANCE = 2.0; // world units — pieces must meet cleanly (spline bridges the remainder invisibly)

const DIFFICULTY_VALUES = new Set(['Beginner', 'Easy', 'Medium', 'Technical', 'Expert']);

/**
 * Strict runtime shape check for track definitions arriving from untrusted
 * places (share links, imports, drafts, localStorage saves). Returns a
 * normalised definition built only from validated fields, or null if the
 * shape is malformed (null pieces, unknown kinds, wrong types, oversized
 * strings...). Mirrors the server's sanitizeTrack; piece count allows
 * in-progress editor tracks (0..200) — full_validation decides playability.
 */
export function validateTrackShape(raw: unknown): TrackDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  if (d.version !== 2 || !Array.isArray(d.pieces) || d.pieces.length > 200) return null;
  const str = (v: unknown, max: number): string | null | undefined => {
    if (v === undefined) return undefined;
    return typeof v === 'string' && v.length <= max ? v : null;
  };
  const id = str(d.id, 128), name = str(d.name, 128), author = str(d.author, 128), blurb = str(d.blurb, 500);
  if (id === null || name === null || author === null || blurb === null) return null;
  if (d.difficulty !== undefined && (typeof d.difficulty !== 'string' || !DIFFICULTY_VALUES.has(d.difficulty))) return null;
  if (d.createdAt !== undefined && (typeof d.createdAt !== 'number' || !Number.isFinite(d.createdAt))) return null;
  if (d.startHeadingDeg !== undefined && (typeof d.startHeadingDeg !== 'number' || !Number.isFinite(d.startHeadingDeg))) return null;
  const pieces: SeqPiece[] = [];
  for (let i = 0; i < d.pieces.length; i++) {
    const p = d.pieces[i] as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    if (typeof p.kind !== 'string' || !isKnownKind(p.kind)) return null;
    if (p.dir !== undefined && p.dir !== 'L' && p.dir !== 'R') return null;
    if (p.id !== undefined && (typeof p.id !== 'string' || p.id.length > 64)) return null;
    pieces.push({ id: typeof p.id === 'string' && p.id ? p.id : `p${i}`, kind: p.kind, dir: p.dir === 'L' ? 'L' : 'R' });
  }
  return {
    id: id ?? '', name: name || 'Untitled Circuit', author: author || '', version: 2, pieces,
    createdAt: typeof d.createdAt === 'number' ? d.createdAt : 0,
    ...(typeof d.difficulty === 'string' ? { difficulty: d.difficulty as TrackDefinition['difficulty'] } : {}),
    ...(blurb ? { blurb } : {}),
    ...(typeof d.startHeadingDeg === 'number' ? { startHeadingDeg: d.startHeadingDeg } : {}),
  };
}

export function validateTrack(def: TrackDefinition): ValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  const base = {
    lapLength: 0, curveCount: 0, laneChangerCount: 0,
    closureError: 0, headingErrorDeg: 0, selfIntersects: false,
    bridgedCrossings: 0, clashCrossings: 0, pieceCount: Array.isArray(def?.pieces) ? def.pieces.length : 0, elasticFlexDeg: 0,
  };
  if (!Array.isArray(def?.pieces) || def.pieces.length === 0) {
    return { ok: false, issues: ['No pieces placed yet — add track pieces from the catalog.'], warnings, ...base };
  }
  for (const p of def.pieces) {
    if (!p || typeof p !== 'object' || typeof p.kind !== 'string' || !isKnownKind(p.kind)) {
      issues.push(`Unknown piece kind “${String((p as SeqPiece | null)?.kind)}”.`);
    }
  }
  if (issues.length) return { ok: false, issues, warnings, ...base };

  const walk = walkSequence(def);
  const lapLength = polylineLength(walk.points);
  const curveCount = def.pieces.filter((p) => isCurve(p)).length;
  const laneChangerCount = def.pieces.filter((p) => catalogByKey(p.kind).zone === 'lane').length;
  const crossings = findCrossings(walk.points, 1); // validation gate: every segment, no subsampling
  const clashes = crossings.filter((c) => !c.bridged);
  const bridged = crossings.filter((c) => c.bridged);
  const selfIntersects = clashes.length > 0;

  // 1) Loop closure — end meets start, heading matches.
  if (walk.headingErrorDeg > 1.5 || walk.headingErrorDeg < -1.5) {
    issues.push(`Heading does not close: the loop ends ${Math.abs(walk.headingErrorDeg).toFixed(1)}° off the start direction. Add or swap curve pieces to make a full 360°.`);
  }
  if (walk.closureError > CLOSURE_TOLERANCE) {
    issues.push(`Loop does not close: a gap of ${walk.closureError.toFixed(1)} units remains between the last and first piece. Adjust straight lengths (quarter pieces help) until the gap is < ${CLOSURE_TOLERANCE}. (Banked and gentle curves flex a little on a real set, but only up to ~32 units on a full-size lap.)`);
  }
  if (walk.elasticApplied) {
    warnings.push(`Elastic closure: the plastic flexes — banked/gentle curves are bent up to ${walk.elasticFlexDeg.toFixed(1)}° from nominal to close a ${walk.nominalClosureError.toFixed(1)}-unit nominal gap, just like the guide's banked plans.`);
  }
  if (selfIntersects) {
    issues.push('The track crosses itself at the same level. Carry one strand over the other instead: ramp up before the crossing (Elevated Crossover deck pieces help), then ramp down after.');
  }
  if (bridged.some((c) => c.clearance < 1)) {
    warnings.push('A bridge crossover has tight clearance (< 1 level). Raise the upper strand another ramp for safety.');
  }

  // Elevation must stay within 0..2 levels and return to the table.
  if (walk.minLevel < 0) issues.push('A ramp-down piece drops below the table (level 0).');
  if (walk.maxLevel > 2) issues.push('Track rises above the maximum of 3 elevation levels.');
  if (def.pieces.some((p) => catalogByKey(p.kind).elevation)) {
    let net = 0;
    for (const p of def.pieces) net += catalogByKey(p.kind).elevation ?? 0;
    if (net !== 0) issues.push('Elevation does not return to the starting level — ramp down what you ramped up.');
  }

  // Abrupt closure: the loop meets its own start at a sharp angle or with a
  // sideways offset (the spline jolts there even when the gap is in tolerance).
  if (walk.points.length > 3) {
    const pts = walk.points;
    const last = pts[pts.length - 1], prev = pts[pts.length - 2];
    const first = pts[0], second = pts[1];
    const ax = last.x - prev.x, az = last.z - prev.z;
    const bx = second.x - first.x, bz = second.z - first.z;
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    if (la > 1e-6 && lb > 1e-6) {
      const cos = Math.max(-1, Math.min(1, (ax * bx + az * bz) / (la * lb)));
      const jointAngle = Math.acos(cos) * 180 / Math.PI;
      // Lateral component of the closure gap (from the integrated end pose,
      // unaffected by joint smoothing) relative to the start direction.
      const gx = -walk.endX, gz = -walk.endY;
      const lateral = Math.abs(gx * (bz / lb) - gz * (bx / lb));
      if (jointAngle > 25 || lateral > 0.6) {
        warnings.push(`Abrupt closure at start/finish (${jointAngle.toFixed(0)}° kink, ${lateral.toFixed(1)}u sideways offset) — adjust the final pieces or use Finish Circuit.`);
      }
    }
  }

  // 2) Lane connectivity is structural in a sequence; warn if no overtaking exists.
  if (laneChangerCount === 0) warnings.push('No lane-change piece: cars can never overtake. Add a lane-change straight or curve.');

  // 3) Minimum length.
  if (lapLength < MIN_LAP_LENGTH) {
    issues.push(`Lap is too short (${Math.round(lapLength)} units, minimum ${MIN_LAP_LENGTH}). Build a bigger circuit.`);
  }

  return {
    ok: issues.length === 0, issues, warnings,
    lapLength, curveCount, laneChangerCount,
    closureError: walk.closureError, headingErrorDeg: walk.headingErrorDeg,
    selfIntersects, bridgedCrossings: bridged.length, clashCrossings: clashes.length,
    pieceCount: def.pieces.length, elasticFlexDeg: walk.elasticFlexDeg,
  };
}

// ── Helpers for building tracks from catalog keys ─────────────────────────

let seqCounter = 0;
export function piece(kind: string, dir: TurnDir = 'R'): SeqPiece {
  return { id: `p${++seqCounter}-${kind}`, kind, dir };
}
/** e.g. seq('straight', 'curve-r2-45:R', 'curve-r2-45:R', …) — suffix :L/:R sets bend direction. */
export function seq(...items: Array<string | [string, TurnDir]>): SeqPiece[] {
  return items.map((it) => {
    if (Array.isArray(it)) return piece(it[0], it[1]);
    const m = it.match(/^(.+):([LR])$/);
    return m ? piece(m[1], m[2] as TurnDir) : piece(it);
  });
}

export function makeTrack(name: string, author: string, pieces: SeqPiece[], id?: string): TrackDefinition {
  return {
    id: id ?? `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`,
    name, author, version: 2, pieces, createdAt: Date.now(),
  };
}

/** Reverse the direction of travel: start/finish runs the circuit the other way. */
export function reverseTrack(def: TrackDefinition): TrackDefinition {
  const pieces = [...def.pieces].reverse().map((p) => {
    const entry = catalogByKey(p.kind);
    let kind = p.kind;
    if (kind === 'ramp-up') kind = 'ramp-down';
    else if (kind === 'ramp-down') kind = 'ramp-up';
    // Curves and the single-hump bulge must flip bend direction to retrace the
    // same centreline when run backwards. The S-bend sway pieces (side-swipe /
    // chicane-short) must NOT: their lateral envelope sin(2πt)·sin(πt) is
    // antisymmetric about the piece midpoint, so reversing the heading already
    // mirrors the lateral axis and the envelope supplies the second sign flip —
    // together they retrace. Flipping dir as well would mirror the S instead of
    // retracing it (the pre-Phase-5 behaviour, which the retrace test excluded).
    const dir: TurnDir = (isCurve(p) || entry.bulge)
      ? (p.dir === 'L' ? 'R' : 'L')
      : p.dir;
    return { ...p, kind, dir };
  });
  // Running the loop backwards starts from the old finish heading, reversed.
  const startHeadingDeg = (((def.startHeadingDeg ?? 0) + 180) % 360 + 360) % 360;
  return { ...def, pieces, startHeadingDeg };
}

const many = (kind: string, n: number, dir: TurnDir = 'R'): SeqPiece[] =>
  Array.from({ length: n }, () => piece(kind, dir));
export { many as repeatPieces };

/** Double-back layout that crosses itself once on a bridge (ramps up/down around the crossing). */
export function doubleBackPieces(): SeqPiece[] {
  return [
    piece('lane-straight'), ...many('straight', 2), piece('straight-half'),   // top 64, heading east
    ...many('curve-r2-90', 2),                                                 // U-turn → west
    ...many('straight', 9), piece('straight-half'), piece('straight-short'),  // middle 155.5, heading west
    ...many('curve-r2-90', 2, 'L'),                                            // U-turn → east
    ...many('straight', 3), piece('ramp-up'),                                  // bottom 64, climbing onto the bridge
    ...many('curve-r2-45', 2, 'L'),                                            // corner → north (elevated)
    piece('crossover'), piece('ramp-down'),                                    // bridge deck over the middle straight, then descend
    ...many('curve-r2-45', 2),                                                 // corner → east, closes at the start
  ];
}

// ── Default layouts rebuilt from guide plan archetypes ────────────────────
// Stadium (long sweepers), folded slinky with a bridge return, dented
// paperclip, centre-bridge figure-eight, and a big featured crossover GP.

/**
 * A chicane assembled from standard pieces (as in the guide's plans):
 * curve out, short straight, curve back — twice mirrored, net lateral zero.
 * Advances ~27.1 units along the heading (R2-22 curves) or ~23.3 (R1-45).
 */
function chicaneAssembly(first: TurnDir, curve = 'curve-r2-22'): SeqPiece[] {
  const opp: TurnDir = first === 'R' ? 'L' : 'R';
  return [
    piece(curve, first), piece('straight-short'),
    piece(curve, opp), piece(curve, opp),
    piece('straight-short'), piece(curve, first),
  ];
}

function doubledOvalPieces(): SeqPiece[] {
  return [
    piece('starting-straight'), piece('straight'), piece('straight'), piece('straight-half'), piece('straight-half'), // top 64
    ...many('curve-r3-22', 8),                                                              // east sweeper 180°
    ...many('straight', 11), piece('straight-short'),                                      // middle 179.5 west
    ...many('curve-r1-45', 4, 'L'),                                                         // west inner U-turn → east
    ...chicaneAssembly('R'), piece('changeover'), piece('straight'), piece('straight'), piece('straight-half'), piece('straight-quarter'), // bottom east with assembled chicane
    ...many('curve-r2-45', 2, 'L'),                                                         // corner → north (auto-bridges over the middle straight)
    piece('straight'), piece('straight-half'), piece('straight-short'),                    // north leg 27.5
    ...many('curve-r2-45', 2),                                                              // corner → east, closes
  ];
}

function plan1Pieces(): SeqPiece[] {
  // Faithful reproduction of the guide's Plan 1/3 shape (from a hand-built
  // attempt in the editor, corrected to true 35 cm changeover lengths).
  const c = () => piece('curve-r2-45');
  return [
    piece('starting-straight'), piece('straight'), piece('straight'),
    c(), c(),
    piece('straight-half'),
    c(), c(),
    piece('straight-half'),
    piece('straight'), piece('straight'), piece('straight'),
    c(), c(), c(), c(),
    piece('changeover'),
    piece('straight'),
    piece('straight-half'),
    c(), c(),
    piece('crossover'), // legacy deck piece at the crossing (auto-bridge lifts this strand)
    c(), c(),
    piece('straight'), piece('straight'), piece('straight'), piece('straight'),
    piece('straight-half'),
    c(), c(),
    piece('straight-half'), piece('straight-quarter'), piece('straight-half'),
    c(), c(),
    piece('changeover'),
    piece('lane-straight'), // legacy 24-unit changeover: balances the pair to the guide's geometry
  ];
}

export function hairpinFallsPieces(): SeqPiece[] {
  return [
    piece('changeover'), ...many('straight', 3), piece('straight-half'), piece('straight-half'), // top 80
    ...many('banked', 3),                                                                   // banked sweeper 180° → west
    ...many('straight', 10), piece('straight-half'), piece('straight-short'),              // middle 171.5 west
    ...many('curve-r1-45', 4, 'L'),                                                         // tight inner hairpin → east
    ...chicaneAssembly('R'), piece('straight'), piece('straight-half'), piece('straight-half'), piece('straight-quarter'), // bottom east with assembled chicane
    ...many('curve-r2-45', 2, 'L'),                                                         // corner → north (auto-bridges over the middle straight)
    piece('straight-half'), piece('straight-quarter'),                                     // north leg 12
    ...many('curve-r2-45', 2),                                                              // corner → east, closes
  ];
}

function plan14Pieces(): SeqPiece[] {
  // Guide Plan 14/3 shape: long oval with a loop-the-loop circle on the bottom straight.
  return [
    piece('starting-straight'), ...many('straight', 3), piece('straight-half'), piece('straight-half'), // top 80
    ...many('curve-r3-22', 8),                    // east sweeper U → west
    ...many('straight', 10), piece('straight-half'), piece('straight-short'), // middle 171.5 west
    ...many('curve-r3-22', 8, 'L'),               // west sweeper U → east
    piece('straight'), ...many('curve-r2-45', 8), piece('straight'), piece('straight-half'), piece('straight-half'), piece('straight'), // bottom with loop-the-loop
    ...many('curve-r2-45', 2, 'L'),               // corner → north (auto-bridges middle)
    ...many('straight', 3), piece('straight-half'), // north 56
    ...many('curve-r2-45', 2),                    // corner → east, closes
  ];
}

function plan8Pieces(): SeqPiece[] {
  // Guide Plan 8/3 shape: dented paperclip with a banked kink on the top
  // straight and an assembled chicane through the dent.
  return [
    piece('starting-straight'), piece('straight'), piece('banked'), piece('straight-quarter'), piece('banked', 'L'), piece('straight'), piece('straight'), piece('straight'), piece('straight-half'), // top with banked kink
    ...many('curve-r2-45', 2),                    // TR corner → south
    piece('straight'), piece('straight-half'), piece('straight-half'), // right 40
    ...many('curve-r2-45', 2),                    // BR corner → west
    piece('straight'), piece('straight-quarter'), piece('straight-quarter'), // bottom1 24
    ...many('curve-r2-45', 2),                    // dent-in corner → north
    piece('straight'),                            // dent up 16
    ...many('curve-r1-45', 2, 'L'),               // dent-top corner → west
    ...chicaneAssembly('L'),                      // dent-top west with assembled chicane
    ...many('curve-r1-45', 2, 'L'),               // dent-out corner → south
    piece('straight-half'),                       // dent down 8
    ...many('curve-r2-45', 2),                    // resume corner → west
    piece('straight'), piece('straight-half'), piece('straight-short'), // bottom2 27.5
    ...many('curve-r2-45', 2),                    // BL corner → north
    piece('straight'), piece('straight-half'), piece('straight-half'), // left 32
    ...many('curve-r3-22', 4),                    // TL sweeper corner → east, closes
  ];
}

function lamikayaPieces(): SeqPiece[] {
  // Corrected reproduction of the Kyalami layout (guide Plan 35/3), from a
  // hand-built attempt in the editor: one missing Quarter Straight restored
  // (piece 22) and one Outer Curve corrected to Half Standard (piece 38+).
  const L: TurnDir = 'L';
  return [
    piece('starting-straight'), piece('straight'), piece('straight'), piece('curve-r2-45', L), piece('curve-r2-22', L),
    piece('straight'), piece('straight-half'), piece('curve-r2-45', L), piece('straight-quarter'), piece('curve-r2-45', L),
    piece('curve-r2-45', L), piece('straight'), piece('straight'), piece('straight'), piece('curve-r2-45'),
    piece('curve-r2-45'), piece('straight'), piece('curve-r3-22', L), piece('double-inner', L), piece('straight-half'),
    piece('straight'), piece('straight-quarter'), piece('curve-r3-22', L), piece('curve-r3-22'), piece('curve-r3-22'),
    piece('curve-r3-22'), piece('straight-half'), piece('changeover'), piece('straight'), piece('curve-r2-45', L),
    piece('double-inner', L), piece('curve-r2-45', L), piece('straight'), piece('changeover'), piece('straight'),
    piece('curve-r3-22', L), piece('curve-r3-22', L), piece('curve-r2-22', L), piece('straight-short'), piece('curve-r2-45'),
    piece('curve-r2-45'), piece('curve-r2-45'), piece('straight-half'), piece('curve-r3-22', L), piece('curve-r3-22', L),
    piece('curve-r3-22', L),
  ];
}

/** User-built layouts (filed as .apex-track.json), embedded piece-for-piece.
 *  Banks GP's nominal 19.2u gap is closed by elastic flex (see walkSequence). */
export function banksGpPieces(): SeqPiece[] {
  return [
    piece('starting-straight'), piece('straight'), piece('curve-r3-22'), piece('double-inner'), piece('curve-r1-45'), piece('curve-r3-22'),
    piece('curve-r3-22'), piece('straight-half'), piece('straight-short'), piece('curve-r3-22', 'L'), piece('straight-short'), piece('straight'),
    piece('straight'), piece('banked', 'L'), piece('banked', 'L'), piece('banked', 'L'), piece('straight'), piece('straight'),
    piece('straight'), piece('straight'), piece('banked'), piece('banked'), piece('banked'), piece('straight'),
    piece('straight'), piece('changeover'), piece('straight'), piece('straight-half'), piece('straight-half'), piece('curve-r3-22'),
    piece('curve-r3-22'), piece('curve-r3-22'), piece('curve-r3-22'), piece('straight-quarter'), piece('curve-r3-22'), piece('curve-r3-22'),
    piece('curve-r3-22'), piece('curve-r3-22'), piece('straight'), piece('changeover'),
  ];
}

export function ramGpPieces(): SeqPiece[] {
  return [
    piece('starting-straight'), piece('curve-r2-45', 'L'), piece('curve-r2-45', 'L'), piece('straight-half'), piece('straight'), piece('banked', 'L'),
    piece('banked', 'L'), piece('banked', 'L'), piece('straight'), piece('straight-quarter'), piece('curve-r2-45'), piece('curve-r2-45'),
    piece('curve-r2-45'), piece('curve-r2-45'), piece('changeover'), piece('straight-quarter'), piece('banked', 'L'), piece('banked', 'L'),
    piece('banked', 'L'), piece('straight'), piece('straight-half'), piece('curve-r2-45', 'L'), piece('curve-r2-45', 'L'), piece('straight'),
    piece('changeover'), piece('straight-short'),
  ];
}

export function chicaneForestPieces(): SeqPiece[] {
  return [
    piece('curve-r2-22'), piece('banked', 'L'), piece('curve-r1-45'), piece('curve-r2-22', 'L'), piece('curve-r2-22'), piece('curve-r2-22'),
    piece('banked'), piece('straight-half'), piece('straight'), piece('curve-r2-45'), piece('curve-r2-45'), piece('curve-r2-45', 'L'),
    piece('curve-r2-45', 'L'), piece('curve-r2-45', 'L'), piece('curve-r2-45', 'L'), piece('straight'), piece('straight-half'), piece('curve-r2-45', 'L'),
    piece('curve-r2-45', 'L'), piece('starting-straight'), piece('curve-r3-22', 'L'), piece('curve-r3-22', 'L'), piece('curve-r3-22', 'L'), piece('curve-r3-22', 'L'),
    piece('straight'), piece('straight'), piece('straight'), piece('banked'), piece('banked'), piece('banked'),
  ];
}

export function tarndanyaPieces(): SeqPiece[] {
  return [
    piece('starting-straight'), piece('straight'), piece('curve-r3-22', 'L'), piece('curve-r3-22'), piece('curve-r3-22', 'L'), piece('straight'),
    piece('straight'), piece('straight'), piece('straight'), piece('double-inner'), piece('straight-half'), piece('double-inner', 'L'),
    piece('straight-half'), piece('double-inner'), piece('straight-quarter'), piece('changeover'), piece('curve-r2-22', 'L'), piece('curve-r2-22'),
    piece('straight-quarter'), piece('curve-r2-22'), piece('curve-r2-45'), piece('straight'), piece('straight'), piece('curve-r3-22'),
    piece('curve-r3-22'), piece('straight-half'), piece('straight'), piece('straight'), piece('straight'), piece('straight'),
    piece('straight'), piece('straight'), piece('double-inner'), piece('double-inner'), piece('curve-r2-45', 'L'), piece('straight-quarter'),
    piece('curve-r2-45', 'L'), piece('curve-r2-45', 'L'), piece('curve-r2-45', 'L'), piece('changeover'), piece('straight'), piece('curve-r3-22'),
    piece('straight-half'), piece('double-inner'), piece('curve-r1-45'), piece('curve-r2-22'), piece('straight'), piece('straight-short'),
  ];
}

/**
 * Give an official circuit a pit section without touching its geometry:
 * swap the first Half Straight (8u) in race order — just after the Starting
 * Straight — for the equal-length Pit Lane Straight (8u), so closure, lap
 * length and every race line stay identical. Fallback: split the first full
 * Straight (16u) into Pit Lane Straight + Half Straight (also zero-length
 * change). Used only by officialTracks(); the shared piece builders (and
 * therefore templates/starter tracks) are untouched.
 */
export function withPitLane(pieces: SeqPiece[]): SeqPiece[] {
  const startIdx = pieces.findIndex((p) => p.kind === 'starting-straight');
  const raceOrder = pieces
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      const rank = (i: number) => (startIdx < 0 ? i : (((i - startIdx - 1) % pieces.length) + pieces.length) % pieces.length);
      return rank(a.i) - rank(b.i);
    });
  const half = raceOrder.find(({ p }) => p.kind === 'straight-half');
  if (half) {
    return pieces.map((p, i) => (i === half.i ? { ...p, kind: 'pit-straight' } : p));
  }
  const full = raceOrder.find(({ p }) => p.kind === 'straight');
  if (!full) return [...pieces];
  const out: SeqPiece[] = [];
  pieces.forEach((p, i) => {
    if (i === full.i) out.push({ ...p, kind: 'pit-straight' }, { ...p, id: `${p.id}-half`, kind: 'straight-half' });
    else out.push(p);
  });
  return out;
}

/**
 * Official circuits as a progression: doubled oval → Ram GP → Plan 1 →
 * Lamikaya (Kyalami) → Banks GP → Lollipop Loop → Plan 8 paperclip.
 */
export function officialTracks(): TrackDefinition[] {
  const doubled = makeTrack('Doubled Oval', 'Apex Studios', withPitLane(doubledOvalPieces()), 'official-doubled-oval');
  doubled.difficulty = 'Beginner';
  doubled.blurb = 'Folded oval with gentle sweepers — a bridge on the way home.';

  const ram = makeTrack('Ram GP', 'd0gZpAw', withPitLane(ramGpPieces()), 'official-ram-gp');
  ram.difficulty = 'Easy';
  ram.blurb = 'Compact club racer — banked sweepers and a lane-change straight.';

  const plan1 = makeTrack('Plan 1', 'Apex Studios', withPitLane(plan1Pieces()), 'official-plan-1');
  plan1.difficulty = 'Easy';
  plan1.blurb = 'The guide’s opening layout, faithfully rebuilt piece for piece.';

  const lamikaya = makeTrack('Lamikaya GP', 'Rookie', withPitLane(lamikayaPieces()), 'official-lamikaya-gp');
  lamikaya.difficulty = 'Medium';
  lamikaya.blurb = 'The Kyalami layout piece for piece — sweepers, hairpins and a hill climb.';

  const banks = makeTrack('Banks GP', 'd0gZpAw', withPitLane(banksGpPieces()), 'official-banks-gp');
  banks.difficulty = 'Technical';
  banks.blurb = 'Six banked curves flex to close the loop — smooth hands, fast laps.';

  const lollipop = makeTrack('Lollipop Loop', 'Apex Studios', withPitLane(plan14Pieces()), 'official-lollipop-loop');
  lollipop.difficulty = 'Technical';
  lollipop.blurb = 'Long oval with a loop-the-loop circle and a bridge return.';

  const plan8 = makeTrack('Paperclip Chicane', 'Apex Studios', withPitLane(plan8Pieces()), 'official-paperclip-chicane');
  plan8.difficulty = 'Expert';
  plan8.blurb = 'Dented paperclip: banked kink up top, assembled chicane in the dent.';

  return [doubled, ram, plan1, lamikaya, banks, lollipop, plan8];
}

/** Simple starter layouts (guide-style beginner shapes), one click in the editor. */
export function templateTracks(): TrackDefinition[] {
  return [
    makeTrack('Doubled Oval', 'Template', doubledOvalPieces(), 'template-doubled-oval'),
    makeTrack('Ram GP', 'Template', ramGpPieces(), 'template-ram-gp'),
    makeTrack('Lamikaya GP', 'Template', lamikayaPieces(), 'template-lamikaya-gp'),
    makeTrack('Banks GP', 'Template', banksGpPieces(), 'template-banks-gp'),
    makeTrack('Paperclip Chicane', 'Template', plan8Pieces(), 'template-paperclip-chicane'),
    makeTrack('Plan 1', 'Template', plan1Pieces(), 'template-plan-1'),
    makeTrack('Lollipop Loop', 'Template', plan14Pieces(), 'template-lollipop-loop'),
    makeTrack('Chicane Forest', 'Template', chicaneForestPieces(), 'template-chicane-forest'),
    makeTrack('Tarndanya GP', 'Template', tarndanyaPieces(), 'template-tarndanya-gp'),
  ];
}
/** A playable starter layout dropped into the editor for first-time builders (the doubled-oval shape). */
export function starterTrack(): TrackDefinition {
  return makeTrack('My First Circuit', 'You', doubledOvalPieces());
}

// ── "Finish circuit": beam-search a closing sequence back to the start ────
// Finds a short run of catalog pieces that drives from the current end pose
// back to the origin heading east, without crossing the existing track.
// Returns [] if already closed, or null if no clean closure was found.

interface PlanNode {
  x: number; y: number; heading: number; level: number;
  pieces: SeqPiece[]; pts: Array<{ x: number; z: number; y: number }>;
  addedLen: number; lastKey: string; lastDir: TurnDir; score: number;
  crossPenalty: number; // accumulated cost of same-level crossings (auto-bridge will lift them, but prefer clean routes)
}

const FINISH_ACTIONS: string[] = [
  'straight', 'straight-half', 'straight-quarter', 'straight-short', 'starting-straight',
  'curve-r1-45', 'curve-r2-45', 'curve-r2-22', 'curve-r3-22', 'double-inner', 'banked',
];
const FINISH_COINS: Array<{ key: string; units: number }> = [
  { key: 'straight', units: 32 }, { key: 'straight-half', units: 16 },
  { key: 'straight-quarter', units: 8 }, { key: 'straight-short', units: 7 },
];

const norm360 = (h: number) => ((h % 360) + 360) % 360;
const angDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

function simulatePiece(entry: CatalogEntry, dir: TurnDir, st: { x: number; y: number; heading: number; level: number }) {
  const pts: Array<{ x: number; z: number; y: number }> = [];
  let { x, y, heading, level } = st;
  if (entry.kind === 'straight') {
    const len = entry.length ?? STRAIGHT_LEN;
    const steps = Math.max(2, Math.round(len / 3));
    const hRad = heading * DEG;
    const elev = entry.elevation ?? 0;
    for (let i = 1; i <= steps; i++) {
      pts.push({ x: x + Math.cos(hRad) * len * (i / steps), z: y + Math.sin(hRad) * len * (i / steps), y: (level + elev * (i / steps)) * LEVEL_HEIGHT });
    }
    x += Math.cos(hRad) * len;
    y += Math.sin(hRad) * len;
    level += entry.elevation ?? 0;
    return { pts, x, y, heading, level, len };
  }
  const R = entry.radiusUnits ?? RADII[entry.radius ?? 2];
  const ang = entry.angle ?? 45;
  const sgn = dir === 'R' ? 1 : -1;
  const hRad = heading * DEG;
  const hx = Math.cos(hRad), hy = Math.sin(hRad);
  const cx = x + -hy * sgn * R;
  const cy = y + hx * sgn * R;
  const steps = Math.max(3, Math.round(ang / 5));
  const rvx = x - cx, rvy = y - cy;
  for (let i = 1; i <= steps; i++) {
    const [rx, ry] = rotCW(rvx, rvy, sgn * ang * DEG * (i / steps));
    pts.push({ x: cx + rx, z: cy + ry, y: level * LEVEL_HEIGHT });
  }
  const [erx, ery] = rotCW(rvx, rvy, sgn * ang * DEG);
  x = cx + erx; y = cy + ery;
  heading = norm360(heading + sgn * ang);
  return { pts, x, y, heading, level, len: R * ang * DEG };
}

/** Straight-piece combo (16/8/4/3.5) that lands closest to covering `target` units. */
function coinCombo(target: number): SeqPiece[] | null {
  const targetUnits = Math.round(target * 2);
  const maxUnits = targetUnits + 4;
  if (maxUnits < 0) return null;
  const parent = new Map<number, { prev: number; key: string }>();
  parent.set(0, { prev: -1, key: '' });
  for (let u = 0; u <= maxUnits; u++) {
    if (!parent.has(u)) continue;
    for (const coin of FINISH_COINS) {
      const nu = u + coin.units;
      if (nu <= maxUnits && !parent.has(nu)) parent.set(nu, { prev: u, key: coin.key });
    }
  }
  let best: number | null = null;
  let bestErr = Infinity;
  for (const u of parent.keys()) {
    const err = Math.abs(u - targetUnits) / 2;
    if (err < bestErr) { bestErr = err; best = u; }
  }
  if (best === null) return null;
  const out: SeqPiece[] = [];
  let cur = best;
  while (cur > 0) {
    const rel = parent.get(cur)!;
    out.unshift(piece(rel.key));
    cur = rel.prev;
  }
  return out;
}

export function planFinish(def: TrackDefinition): SeqPiece[] | null {
  if (def.pieces.length < 2) return null;
  const walk = walkSequence(def);
  let netLevel = 0;
  for (const p of def.pieces) netLevel += catalogByKey(p.kind).elevation ?? 0;

  // Work in the canonical frame where the start heading is east (0°): rotate
  // the end pose by −startHeading. Piece sequences are frame-independent.
  const targetHeadingDeg = norm360(def.startHeadingDeg ?? 0);
  const startHeading = norm360(walk.endHeadingDeg - targetHeadingDeg);
  if (walk.closureError <= CLOSURE_TOLERANCE && angDiff(startHeading, 0) < 0.01 && netLevel === 0) return [];
  const [canonX, canonY] = rotCW(walk.endX, walk.endY, -targetHeadingDeg * DEG);

  // Spatial hash of the existing centreline for collision checks.
  const cell = 6;
  const grid = new Map<string, Array<{ x: number; z: number; y: number }>>();
  const gkey = (x: number, z: number) => `${Math.floor(x / cell)}:${Math.floor(z / cell)}`;
  for (const p of walk.points) {
    const [qx, qz] = rotCW(p.x, p.z, -targetHeadingDeg * DEG); // canonical frame
    const k = gkey(qx, qz);
    const arr = grid.get(k);
    if (arr) arr.push({ x: qx, z: qz, y: p.y }); else grid.set(k, [{ x: qx, z: qz, y: p.y }]);
  }
  const hitsBase = (pt: { x: number; z: number; y: number }): boolean => {
    if (pt.x * pt.x + pt.z * pt.z < 400) return false; // final-approach corridor near the start line
    const gx = Math.floor(pt.x / cell), gz = Math.floor(pt.z / cell);
    for (let ix = gx - 1; ix <= gx + 1; ix++) {
      for (let iz = gz - 1; iz <= gz + 1; iz++) {
        const arr = grid.get(`${ix}:${iz}`);
        if (!arr) continue;
        for (const q of arr) {
          // Same-level proximity is a clash; different elevation is a bridge.
          if (Math.abs(q.y - pt.y) >= LEVEL_HEIGHT * 0.5) continue;
          const dx = q.x - pt.x, dz = q.z - pt.z;
          if (dx * dx + dz * dz < 21.2) return true;
        }
      }
    }
    return false;
  };

  const tryFinish = (node: PlanNode): SeqPiece[] | null => {
    if (node.level !== 0) return null;
    if (angDiff(node.heading, 0) > 0.01) return null;
    // Landed on the origin (the natural rectangle closure). The walk's
    // joint smoothing spreads any residual gap over the approach, so
    // landings up to ~1.8u drive smoothly.
    if (Math.hypot(node.x, node.y) <= 1.8) return [...node.pieces];
    if (Math.abs(node.y) > 1.1 || node.x > -1 || node.x < -340) return null;
    const coins = coinCombo(-node.x);
    if (!coins) return null;
    const sumLen = coins.reduce((s, c) => s + (catalogByKey(c.kind).length ?? 0), 0);
    if (Math.hypot(node.x + sumLen, node.y) > 1.8) return null;
    return [...node.pieces, ...coins];
  };

  const scoreOf = (n: { x: number; y: number; heading: number; level: number; addedLen: number; pieces: SeqPiece[]; crossPenalty: number }): number => {
    const dist = Math.hypot(n.x, n.y);
    const bearing = norm360(Math.atan2(-n.y, -n.x) * 180 / Math.PI);
    // Near home, either facing home or facing east is fine — cap the penalty
    // so gateway poses (e.g. heading west at the hairpin) aren't pruned.
    const headPen = dist > 28
      ? angDiff(n.heading, bearing) * 0.16
      : Math.min(18, Math.min(angDiff(n.heading, 0), angDiff(n.heading, bearing)) * 0.25);
    return dist + n.addedLen * 0.22 + headPen + n.level * 30 + n.pieces.length * 0.5 + n.crossPenalty;
  };

  const start: PlanNode = {
    x: canonX, y: canonY, heading: startHeading, level: netLevel,
    pieces: [], pts: [], addedLen: 0, lastKey: '', lastDir: 'R', score: 0, crossPenalty: 0,
  };
  start.score = scoreOf(start);
  const direct = tryFinish(start);
  if (direct) return direct;

  const dist0 = Math.hypot(start.x, start.y);
  const maxDepth = Math.max(16, Math.min(26, Math.round(14 + dist0 / 35)));
  const BEAM = 400;
  let beam: PlanNode[] = [start];
  let expansions = 0;

  interface MacroAction { keys: string[]; dir: TurnDir; entry: CatalogEntry }
  const actionsFor = (level: number): MacroAction[] => {
    const out: MacroAction[] = [];
    for (const key of FINISH_ACTIONS) {
      const entry = catalogByKey(key);
      if (entry.kind === 'curve') {
        out.push({ keys: [key], dir: 'R', entry }, { keys: [key], dir: 'L', entry });
        // Double bends (the classic 90° corner) as one macro step.
        if (entry.angle === 45) {
          out.push({ keys: [key, key], dir: 'R', entry }, { keys: [key, key], dir: 'L', entry });
        }
      } else out.push({ keys: [key], dir: 'R', entry });
    }
    void level; // elevation is handled by auto-bridges; the planner stays plan-view at level 0
    return out;
  };

  for (let depth = 0; depth < maxDepth; depth++) {
    const candidates: PlanNode[] = [];
    for (const node of beam) {
      for (const action of actionsFor(node.level)) {
        const { entry, dir } = action;
        // Prune immediate undo: same bend reversed right after.
        if (entry.kind === 'curve' && node.lastKey === entry.key && node.lastDir !== dir) continue;
        // Simulate the piece (or double piece) as one expansion.
        let sim = simulatePiece(entry, dir, node);
        const firstLen = sim.len;
        let allPts = sim.pts;
        let addedPieces: SeqPiece[] = [piece(entry.key, dir)];
        if (action.keys.length === 2) {
          const sim2 = simulatePiece(entry, dir, sim);
          allPts = [...sim.pts, ...sim2.pts];
          addedPieces = [piece(entry.key, dir), piece(entry.key, dir)];
          sim = sim2;
        }
        // Crossings vs base track / own path are no longer pruned: the
        // auto-bridge pass will lift this strand over them. Count them and
        // penalize so clean routes still win.
        let crossHits = 0;
        for (let i = 1; i < allPts.length; i++) {
          if (hitsBase(allPts[i])) crossHits++;
        }
        for (let i = 1; i < allPts.length; i++) {
          const pt = allPts[i];
          if (pt.x * pt.x + pt.z * pt.z < 400) continue;
          const own = node.pts;
          for (let j = 0; j < own.length - 6; j++) {
            if (Math.abs(own[j].y - pt.y) >= LEVEL_HEIGHT * 0.5) continue;
            const dx = own[j].x - pt.x, dz = own[j].z - pt.z;
            if (dx * dx + dz * dz < 21.2) { crossHits++; break; }
          }
        }
        const child: PlanNode = {
          x: sim.x, y: sim.y, heading: sim.heading, level: sim.level,
          pieces: [...node.pieces, ...addedPieces],
          pts: [...node.pts, ...allPts],
          addedLen: node.addedLen + firstLen + (action.keys.length === 2 ? sim.len : 0),
          lastKey: entry.key, lastDir: dir, score: 0,
          crossPenalty: node.crossPenalty + crossHits * 42,
        };
        child.score = scoreOf(child);
        candidates.push(child);
        if (++expansions > 420000) return null;
      }
    }
    if (candidates.length === 0) return null;
    // Goal check on the whole generation, best scores first. (Bridge routes
    // carry crossing penalties and may not rank in the top few by score.)
    candidates.sort((a, b) => a.score - b.score);
    for (const cand of candidates) {
      const fin = tryFinish(cand);
      if (fin) return fin;
    }
    // Dedupe by quantized pose. Keep the best-scoring core of the beam plus
    // a strided sample of the remainder — gateway poses (e.g. driving the
    // long way around the outside) often score poorly mid-search.
    const seen = new Map<string, PlanNode>();
    for (const cand of candidates) {
      const k = `${Math.round(cand.x / 2)}:${Math.round(cand.y / 2)}:${Math.round(norm360(cand.heading) / 22.5)}:${cand.level}`;
      if (!seen.has(k)) seen.set(k, cand);
    }
    const deduped = [...seen.values()]; // candidates were score-sorted
    const core = deduped.slice(0, BEAM);
    const rest = deduped.slice(BEAM);
    if (rest.length > 0) {
      const stride = Math.max(1, Math.floor(rest.length / 160));
      for (let i = 0; i < rest.length; i += stride) core.push(rest[i]);
    }
    beam = core;
  }
  return null;
}
