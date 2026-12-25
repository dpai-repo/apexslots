// Phase-5 editor-latency benchmark: validateTrack / fullValidation on a
// 200-piece track. The editor memoises fullValidation per keystroke (Editor.tsx
// useMemo [def]); validation's findCrossings runs step=1 (every segment).
// Stated budget: < 50 ms per keystroke for validateTrack (NOT the 16 ms/frame
// bar — this runs once per edit, not per frame).
//
// Recorded on the 200-piece / 1591-point stadium below (median of 40 runs):
//   BEFORE broadphase: validateTrack 56.7 ms (OVER); findCrossings step=1 20.7 ms.
//   AFTER  broadphase: validateTrack 36.4 ms (WITHIN); findCrossings step=1 0.75 ms.
// The step-1 validation gate got a uniform-grid broadphase (trackModel.ts
// findCrossings); display crossings stay step=2. walkSequence's applyAutoBridges
// and fullValidation's spline/physics are separate, pre-existing costs.
import {
  piece, makeTrack, walkSequence, validateTrack, findCrossings, polylineLength,
  type SeqPiece,
} from '../shared/trackModel.js';
import { fullValidation } from '../shared/spline.js';

// A large closed stadium built from 200 pieces: long straight legs + curve
// corners, representative of a big user circuit (worst case for findCrossings).
function build200(): SeqPiece[] {
  const p: SeqPiece[] = [piece('starting-straight')];
  const leg = 47; // straights per leg
  for (let side = 0; side < 4; side++) {
    for (let i = 0; i < leg; i++) p.push(piece('straight'));
    p.push(piece('curve-r2-45', 'R'), piece('curve-r2-45', 'R'));
  }
  // 1 + 4*47 + 4*2 = 197; top up to exactly 200 with three quarter straights.
  p.push(piece('straight-quarter'), piece('straight-quarter'), piece('straight-quarter'));
  return p;
}

const pieces = build200();
const def = makeTrack('Bench200', 'bench', pieces);
console.log(`piece count = ${def.pieces.length}`);
const walk = walkSequence(def);
console.log(`centreline points = ${walk.points.length}  lapLength = ${polylineLength(walk.points).toFixed(1)}u`);

function bench(label: string, fn: () => unknown, iters = 40) {
  // warmup (JIT)
  for (let i = 0; i < 5; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const med = samples[Math.floor(iters / 2)];
  const p95 = samples[Math.floor(iters * 0.95)];
  const max = samples[iters - 1];
  console.log(`${label.padEnd(42)} median=${med.toFixed(2)}ms  p95=${p95.toFixed(2)}ms  max=${max.toFixed(2)}ms`);
  return med;
}

console.log('\n-- per-keystroke validation cost (200-piece track) --');
const vMed = bench('validateTrack (walk + step-1 crossings)', () => validateTrack(def));
bench('  walkSequence alone', () => walkSequence(def));
bench('  findCrossings step=1 (validation gate)', () => findCrossings(walk.points, 1));
bench('  findCrossings step=2 (editor display)', () => findCrossings(walk.points, 2));
const fMed = bench('fullValidation (editor memo, incl spline+physics)', () => fullValidation(def));

const BUDGET = 50;
console.log(`\nStated budget: ${BUDGET} ms per keystroke for validateTrack (the memoised validation gate).`);
console.log('Not the 16 ms/frame bar: validation runs once per edit (useMemo [def]), not per frame.');
console.log(`validateTrack median ${vMed.toFixed(2)} ms -> ${vMed < BUDGET ? 'WITHIN' : 'OVER'} budget`);
console.log(`fullValidation median ${fMed.toFixed(2)} ms (superset: also builds TrackSpline + physicsCheck; not the gate benchmarked)`);
