# Apex Slots — Phased Implementation Plan

> **How to use this file:** start a new coding session per phase. Tell the
> agent: *"Read `IMPLEMENTATION_PLAN.md`, implement **Phase N only**, run its
> acceptance checks, and update the Status table."* Do not implement later
> phases in the same session. Tick the phase off in the Status table when its
> acceptance criteria pass.

## Status

| Phase | Title | Priority | Size | Depends on | Done |
|---|---|---|---|---|---|
| 0 | Freeze baselines & audio snapshot | P0 | S | — | ☑ |
| 1 | Car collision + anti-grief phasing + Clean Racing Bonus | P1 | L | 0 | ☑ |
| 2 | Analog controller (gamepad) + countdown tones | P2 | S | 0 (parallel with 1) | ☑ |
| 3 | Additional cameras | P2 | S–M | 0 (parallel with 1) | ☑ |
| 4 | Grand Prix championship + pit-lane enforcement | P1 | L | 1 | ☑ |
| 5 | Audio refinement pass | P3 | M | 0, 1, 2 | ☑ |
| 6 | Track accessories (parked cars, tyre stacks) | P3 | M | 4 (pit anchors; rest parallel-safe) | ☑ |
| 7 | Track Hub submission backend (moderation/ratings/admin) | P3 | L | 0 only | ☑ |

Execution order is by priority/dependency, not the order features were
requested. Phases 2 and 3 touch only client input/rendering files and may run
in parallel with Phase 1. Phase 7 is independent and may be pulled earlier
if desired.

## Global rules (apply to every phase)

- `shared/` is the deterministic fixed-step core shared by client prediction
  and the authoritative server. No `Math.random`, no DOM/Three.js imports,
  no wall-clock in `shared/` — seeded RNG only (see `shared/ai.ts`).
- Clients send **inputs only**; the server validates/clamps every payload
  (`server/server.ts` `safe()` wrappers). Never trust client-claimed speeds,
  positions, credits, or ratings.
- Any new field on a car in snapshots must be added in **all three** places:
  `RaceSim.snapshot()`, `RaceSim.applySnapshotCar()`, and the local-player
  branch of `onSnapshot` in `src/game/GameCanvas.tsx` (it copies fields
  manually — easy to miss).
- Verify with: `npm run typecheck`, `npm run test:sim`, `npm run build`.
  Server changes additionally: `npm run server` + `npm run test:server`
  (and `tsx scripts/socktest.ts` for race-flow changes).
- Keep changes minimal per phase; do not refactor unrelated code.

## Codebase map (for a fresh session — read before starting)

| Area | Key files |
|---|---|
| Simulation core | `shared/sim.ts` — `RaceSim.step()`, `CarState`, `SimEvent`, `snapshot()` |
| Track model/spline | `shared/trackModel.ts` — catalog, `officialTracks()`, `walkSequence()`, `validateTrack()`; `shared/spline.ts` — `TrackSpline`, zones, `fullValidation()` |
| AI | `shared/ai.ts` — `AiDriver.drive()` (curvature lookahead, pit compliance, overtaking) |
| Rendering/input/HUD bridge | `src/game/GameCanvas.tsx` — input read, cameras, online sync, HUD emit; `src/game/types.ts` — `CameraMode`, `HudState`, `RaceResultRow` |
| Audio | `src/game/audio.ts` — fully procedural, no sample assets |
| Track scenery | `src/game/trackMesh.ts` — `buildTrackScene()` (stands, parked cars, trees) |
| UI/meta | `src/App.tsx` — race setup, `handleRaceEnd()` rewards; `src/store/save.ts` — `SaveData`, strict `loadSave()`; `src/screens/RaceScreen.tsx` — HUD/results; `src/screens/TrackHub.tsx`; `src/screens/Editor.tsx` |
| Server | `server/server.ts` — rooms, authoritative sim loop, published-track registry (JSON in `server-data/published-tracks.json`) |
| Tests | `scripts/simtest.ts` (headless sim/validation, has a `check()` harness), `scripts/sectest.ts`, `scripts/socktest.ts` |

## Current state (audited — do not re-implement what exists)

- Cameras: `broadcast → chase → driver → leader` via `C`
  (`CAMERA_ORDER` in `GameCanvas.tsx`); `driver` is a cockpit view hiding the
  player car. Default at race start is **broadcast**, not chase.
- Inputs are already analog `0..1` end to end (`CarInput.throttle/brake`),
  with keyboard (binary), touch ramp (`RaceScreen.tsx`), and server-side
  clamping + 150 ms input lease. There is **no gamepad support**.
- Countdown beeps exist (`audio.beep(false/true)`, driven in `GameCanvas`
  countdown block) but are two fixed tones.
- Grand Prix today = single 5-lap race on the menu-selected track with
  weather choice (`App.tsx` GP card). There is no championship/points/purse.
- Pit pieces exist (`pit-straight`, `zone:'pit'` in catalog) and a pit rule
  exists in `shared/sim.ts` (limit 9 u/s, +5 s penalties at lap crossing),
  **but no official track contains a pit piece**, so the rule is inert on
  officials. Server ties `pitRule` to weather (`server.ts` `startRace`) —
  a known inconsistency to fix in Phase 4.
- Cars do not collide (documented simplification). Lane changing is the only
  reason to change lane; same-lane overtaking ghosts through.
- Credits are local (`localStorage` save). Position rewards:
  `[300,180,120,80,50,30]` + best-lap/record bonuses in `App.handleRaceEnd`.
- Hub backend MVP exists: publish/delete/list with per-install owner token
  (hashed server-side, never broadcast), `sanitizeTrack` + `fullValidation`,
  play counts, 500-track cap, publish rate limit. Ratings in `TrackHub.tsx`
  are **client-faked** (hash of track id). No moderation/status/admin.
- Parked cars (`trackMesh.ts` paddock block) only test distance to track
  centreline samples — they can clip spectator stands, which are placed
  independently earlier in the same function.

## Key decisions (defaults assumed — change before the relevant phase, not mid-phase)

1. **Reverse camera** = mounted ahead of the car looking back at it/traffic behind.
2. **Phasing pass-through does not break the Clean Racing Bonus** (only real
   contact counts); anti-grief phasing is a safety mechanic, not a crash.
3. **Clean Racing Bonus (+5)** requires finishing (not DNF/spectator) with
   zero collisions. Deslots are penalised separately and do not affect it.
4. **Pit enforcement is once-per-race**, not per-lap (see Phase 4 rationale).
5. **GP purse replaces** per-race position rewards during championship rounds
   (no double-dip); clean bonus + best-lap/record bonuses still pay per race.
6. **“Track management backend”** = submission lifecycle with moderation
   queue + real ratings + admin controls (Phase 7), not just CRUD.

---

## Phase 0 — Freeze baselines & audio snapshot (P0, S)

**Goal:** a known-good starting point and a revertible audio v1.

**Steps:**
1. Record baseline: `npm run typecheck && npm run test:sim && npm run build`.
2. Extract current audio parameters from `src/game/audio.ts` (motor osc
   freqs/gains/filter, skid gain/band, room-tone gain/filter, click/crash/
   beep settings) into a versioned preset constant, e.g.
   `src/game/audioPresets.ts` exporting `AUDIO_PRESETS = { v1: {...} }` and
   `ACTIVE_AUDIO_PRESET = 'v1'`. Refactor `audio.ts` to read its constants
   from the active preset **without changing behaviour**.
3. Note the baseline results at the end of this phase's section in this file
   (or a short `NOTES` line in the PR/commit).

**Acceptance:** typecheck/sim/build pass as baseline; switching the active
preset back to v1 reproduces current audio exactly.

**Baseline (recorded 2026-12-18, before the refactor and re-verified after):**
`npm run typecheck` pass, `npm run test:sim` — ALL CHECKS PASSED,
`npm run build` pass. Audio constants extracted verbatim to
`src/game/audioPresets.ts` (`v1`, `ACTIVE_AUDIO_PRESET = 'v1'`);
`src/game/audio.ts` reads them with no behaviour change.

---

## Phase 1 — Car collision + anti-grief phasing + Clean Racing Bonus (P1, L)

**Goal:** cars physically affect each other; imminent high-speed rear-end
crashes phase out instead of griefing; collision-free finish pays ◆5.

**Files:** `shared/sim.ts`, `shared/ai.ts`, `src/game/GameCanvas.tsx`,
`src/game/types.ts`, `src/screens/RaceScreen.tsx`, `src/App.tsx`,
`scripts/simtest.ts`.

**Design:**

- Detection in **spline space** (avoid false bridge-crossing hits):
  wrapped longitudinal gap from unwrapped `car.s`, lateral overlap
  `|Δlateral| < ~1.6u`. Car footprint: ~4.0u long × ~1.8u wide
  (from `src/game/buildCar.ts`). Exclude deslotted/finished/DNF cars.
- Low-speed contact: clamp trailing speed toward leader's, small momentum
  transfer to the leader, scrub/separate on side-swipes during lane changes;
  per-pair cooldown (~1 s) so one touch counts once. Never teleport `s`
  (speed is integrated), never exceed `topSpeed * 1.05`.
- Anti-grief phasing: when closing speed > ~14 u/s and time-to-collision
  < ~0.45 s, the trailing car becomes intangible ~0.9 s (until safely past
  or timer expires with a safe gap). While phased: no contact resolution,
  no collision count. Only the trailing/attacker car phases.
- New `CarState` fields (e.g. `collisionCount`, `phaseTimer`, contact
  cooldowns), new `SimEvent`s (`collision`, `phasing`), snapshot fields
  (see Global rules — all three copy sites).
- AI (`AiDriver.drive`): follow a leader — cap target speed using braking
  distance to the car ahead (same lookahead pattern as corners), lift off
  rather than relying on phasing; don’t initiate a lane change into an
  occupied target lane.
- Presentation: phased player car rendered translucent/flickering
  (materials are per-car in `buildCarMesh`); `HudState.phasing` → “Phasing…”
  chip in `RaceScreen` zone chips; contact thump via audio (new method or
  reuse `crash()` at lower intensity — final sound design is Phase 5).
- Results: `RaceResultRow.collisions`; results table shows Hits separate
  from Deslots; `App.handleRaceEnd` adds **+5 credits** for a finished,
  zero-collision player (not spectator/DNF). Online rows come from server
  snapshots via `GameCanvas.finish()` — thread the field through there too.

**Acceptance (add to `scripts/simtest.ts`):**
- Same-lane rear-end at low closing speed: speeds exchange/clamp, count = 1.
- High closing-speed approach: attacker phases, no count, no speed teleport.
- No collision for: adjacent-lane pass, bridge crossing (far in `s`),
  deslotted/finished car.
- 6-AI races still finish every official track; no stuck trains within the
  existing step budget; counts stay bounded.
- `npm run typecheck && npm run test:sim && npm run build`; manual browser
  check offline + online (phasing HUD, no snapshot desync).

**Out of scope:** rigid-body/spin-out physics; head-on collisions (impossible
— all cars run the same direction).

---

## Phase 2 — Analog controller + countdown tones (P2, S)

**Goal:** real analog throttle/brake from a gamepad; distinct 3-2-1-GO tones.

**Files:** `src/game/GameCanvas.tsx` (input read), `src/game/types.ts`,
`src/game/audio.ts`, `src/screens/RaceScreen.tsx` (hint text/chip).

**Steps:**

- Gamepad poll inside `readInput()`: `navigator.getGamepads()`, first
  non-null pad. Standard mapping: RT button 7 → throttle (analog `value`),
  LT button 6 → brake, A/Cross (0) → lane edge, B/Circle (1) → reset edge,
  X/Square (2) → camera cycle (coordinate with Phase 3 if landed first).
  Deadzone ~0.1 with rescale `(v-dz)/(1-dz)` clamped 0..1.
- Edge detection for buttons (store previous pressed state in the
  `GameCanvas` closure) and feed edges into the existing
  `pendingLane`/`laneForNet` queues — do not invent a second delivery path.
- Merge with keyboard/touch via `Math.max()` (existing pattern). No
  `shared/` or server changes — inputs are already floats.
- `HudState.gamepadConnected` (polled in the throttled HUD block) → small
  🎮 chip in `RaceScreen`. Update controls hint text.
- Audio: add `countBeep(step: 3|2|1|0)` — three short identical tones then a
  longer/higher GO tone. Keep `beep()` working (lap notification uses it) or
  alias it. Drive from the existing countdown block in `GameCanvas`.

**Acceptance:** typecheck/build; manual: pad triggers sweep the HUD pedal
bars partially; buttons don’t repeat while held; keyboard/touch unaffected;
countdown tones fire once per number.

---

## Phase 3 — Additional cameras (P2, S–M)

**Goal:** side-of-table driver cam with speed zoom, cinematic cam, reverse
look, and one-press return to chase.

**Files:** `src/game/types.ts` (`CameraMode`), `src/game/GameCanvas.tsx`
(camera block, key handler, HUD emit), `src/screens/RaceScreen.tsx` (label,
hint), `src/App.tsx` (controls panel text), `README.md` (controls table —
update in the same phase).

**Steps:**

- Extend `CameraMode` with `'table' | 'cinematic' | 'reverse'`; extend
  `CAMERA_ORDER` (keep `C` cycling). Spectator default focus should be the
  leader for the new modes (existing focus logic: `leader` mode follows
  standings[0]).
- **`table`:** position = car + perpendicular × side distance, on the
  outside relative to track centroid (precompute centroid once from
  `spline.samples`). Distance is speed-proportional:
  `dist = lerp(9u @ rest → 22u @ top speed)` using
  `speed / stats.topSpeed`. Low height, look slightly ahead of the car.
- **`cinematic`:** slow orbit around the focus car (angle advances with dt),
  radius speed-scaled, low stiffness, mild FOV widen at speed. Reuse the
  existing `camPos`/`camLook` lerp smoothing — set stiffness per mode.
- **`reverse`:** positioned ahead of the car on its tangent, looking back
  at the car so trailing traffic/incidents are visible.
- **Hotkey:** `V` (or Home — pick one, document it) sets camera index
  directly to chase. Default camera at race start becomes chase
  (change initial `camIdxRef`).
- Keep grip-shake behaviour consistent (`camMode !== 'driver'` guards).

**Acceptance:** typecheck/build; manual matrix: every mode × driving/
spectating, zoom visibly scales with speed in `table`, `V` returns to chase
from any mode, HUD button label matches the active mode.

---

## Phase 4 — Grand Prix championship + pit-lane enforcement (P1, L)

**Goal:** a 7-round championship over all official tracks (easiest→hardest)
with points table and purse; enforced GP-only pit rule that doesn’t wreck
race flow; every official track has a pit-lane section.

**Files:** `shared/trackModel.ts` (`officialTracks()`, piece builders),
`shared/sim.ts` (pit constants/logic), `shared/ai.ts` (pit compliance),
`shared/championship.ts` (new), `src/store/save.ts`, `src/App.tsx`,
`src/screens/GrandPrix.tsx` (new), `src/screens/RaceScreen.tsx` (pit status
chip), `server/server.ts` (pitRule flag + optional online GP later),
`scripts/simtest.ts`.

**Step 1 — Pit sections on officials (do first, it can invalidate geometry):**

- Add a helper (e.g. `withPitLane(pieces)`) used only by `officialTracks()`;
  do **not** change the shared piece-builder functions
  (`doubledOvalPieces()` etc.) — templates/starter track reuse them.
- Preferred: zero-geometry swap — replace a `straight-half` (8u) with
  `pit-straight` (8u) near the start straight. Fallback: `straight` (16u) →
  `pit-straight` + `straight-half`, then re-check closure/elastic flex.
- Audit each track with a quick script (walk output) to choose swap points.
- Assert in `simtest`: every official has `spline.pitZones.length ≥ 1`,
  passes `fullValidation`, and 6-AI GP-config races finish.

**Step 2 — Gentler pit rule (`shared/sim.ts`):**

Rationale: the pit piece lies **on the racing spline** — cars cannot avoid
it, so the current per-lap <9 u/s mandate is a forced slow chicane every lap.
New model (constants at top of pit logic for tuning):
- `PIT_SPEED_LIMIT` raised (~14 u/s), with braking grace: a pass counts as
  speeding only if above the limit for > ~0.5 s (not 0.25 s).
- **One compliant pass per race satisfies the rule** (`pitDone` on
  `CarState`); completing it removes the obligation. Speeding on every
  attempt / never completing → single +5 s (assessed at finish or when
  mathematically unavoidable — pick one, document it). Remove/adjust the
  `topSpeed = min(topSpeed, LIMIT+2)` in-zone clamp so entry isn’t a wall.
- AI: schedule the compliant pass (e.g. on a fixed early lap, varied by seed
  in `AiDriver`), brake *before* the zone (existing lookahead at
  `ai.ts` pit branch — retune numbers to the new limit).
- Enforcement only when `pitRule` is set, which means **GP only**: replace
  the GP menu wiring (`pitRule: true` already passed for GP) and fix
  `server.ts` (`room.weather !== 'dry'` → explicit host-set room flag,
  validated like weather/laps). Quick Race/Time Trial/Custom stay unenforced.

**Step 3 — Championship:**

- New `shared/championship.ts`: `GP_ROUNDS` derived from `officialTracks()`
  order (Doubled Oval → Ram GP → Plan 1 → Lamikaya GP → Banks GP →
  Lollipop Loop → Paperclip Chicane), laps per round (suggest 3), weather
  progression preset, `POINTS = [10,8,6,4,2,1]`, `PURSE = [500,250,125]`.
- Fixed entrant roster created at championship start (player + 5 AI with
  stable names/colours/bodies/levels) and reused every round — today
  `makeRacers()` re-randomises per race.
- Persist in `SaveData` (e.g. `championship: { roster, roundIndex, points,
  roundResults, pursePaid }`) with strict per-field sanitising in
  `loadSave()` following the existing pattern; corrupted state falls back
  to “no championship”.
- New `GrandPrix.tsx` screen: rounds list with completion, points table,
  next-round button, champion view. `App.tsx` GP card launches it instead of
  a single race. Per-round results apply **exactly once** (guard against
  `RaceScreen` restart/rematch paths re-firing `onRaceEnd`); purse paid
  once at championship end based on player’s final position (decision 5).
- Tie-break: wins, then best laps. DNFs score 0.
- HUD: pit chip text reflects once-per-race status (“Pit required” /
  “Pit done ✓”).

**Acceptance:** `test:sim` pit scenarios (compliant once = clean; never
pits = one +5 s; AI lap-time delta vs no-pit-rule small, measure and log);
all officials validate + have pit zones; typecheck/build; manual full
championship run (refresh mid-championship → state survives; corrupt-save
→ no crash); online quick race in wet weather has **no** pit enforcement.

**Out of scope (v2):** online/multiplayer championship (server rooms are
single-race; local credits make offline the source of truth for now).

**Completed 2026-12-19:** every official gained a pit zone via `withPitLane()`
(zero-geometry first-`straight-half` → `pit-straight` swap in race order,
fallback split of a full straight; builders/templates untouched). Pit rule:
limit 14 u/s, one compliant pass per race (`pitDone`), ≤0.5 s entry grace plus
a dwell check (pass time ≥ 85% of a limit-paced traversal, so a flat-out blast
through the 8u zone cannot pass on grace alone), in-zone speed clamp removed,
single +5 s assessed once at finish/DNF. AI schedule their pass on lap 1 or 2
(seeded) and always by the final lap, braking to 13 before the zone; measured
AI cost on Doubled Oval ≈0.67 s over 3 laps vs no pit rule. Championship in
`shared/championship.ts` (7 rounds × 3 laps, weather progression, points
10/8/6/4/2/1 with DNF=0, wins→fastest-laps tie-breaks, purse 500/250/125 at
the end replacing per-race rewards per decision 5), persisted in `SaveData`
via strict `sanitizeChampionship()` + points recomputed on load; round
results apply exactly once (round-index guard in both App and the domain).
Server rooms carry a host-set validated `pitRule` flag (default false — wet
online races are unenforced). Verified: `test:sim` (officials' pit zones,
GP-config 6-AI finishes with all `pitDone`, pit scenarios, championship
units, corrupt-save), `typecheck`, `build`, `test:server`, `socktest`.

---

## Phase 5 — Audio refinement pass (P3, M)

**Goal:** more accurate slot-car ambience/motor, with v1 as instant revert.

**Files:** `src/game/audio.ts`, `src/game/audioPresets.ts` (Phase 0),
`src/game/GameCanvas.tsx` (only if call-sites need new levels, e.g. contact
intensity from Phase 1).

**Steps:**

- Add a `v2` preset; tune against v1 in-browser A/B. Targets:
  - Motor: harmonic stack (saw + square sub already present — add ring/pwm
    character), exponential freq curve over speed ratio, whine bandpass
    tracking RPM, gain staging so full-throttle isn’t louder than skids.
  - Guide-pin/joint clicks: rate tied to distance (currently every 16u in
    `GameCanvas`), intensity by speed; add faint slot hum scaled by throttle.
  - Skid: bandpass freq follows slip angle, not just gain.
  - Room tone: keep gated to races (existing design decision — don’t regress
    to always-on hiss).
  - Sounds added by earlier phases: collision thump (short, lowpass burst —
    distinct from deslot crash), phasing shimmer (brief filtered sweep).
- Keep the public interface identical (`ensure`, `startEngine`, `stopEngine`,
  `updateMotor`, `updateSkid`, `clickClack`, `crash`, `beep`/`countBeep`, `ui`).

**Acceptance:** typecheck/build; A/B v1↔v2 by flipping one constant; no
constant hiss at menu; pause still silences motor/skid.

**Completed 2026-12-20:** `v2` is the active preset in `audioPresets.ts`
(`v1` untouched except the Phase 1 thump constants moved in verbatim; all
other v2 fields are optional, so flipping `ACTIVE_AUDIO_PRESET` alone
restores the exact v1 paths — no osc3/hum/phasing, linear freq curve).
Motor: exponential freq curve (`pow(speedRatio, 1.4)`, 45 + 380·curve +
55·throttle), detuned square osc3 at 2.02× the fundamental for ring/PWM
beating on top of the saw + square sub, whine bandpass tracking RPM
(`freq × 7`), gain staged to a 0.058 peak (cap 0.06) under the skid peak
0.065. Guide-pin clicks stay distance-tied (16u, remainder preserved so
spacing is exact) with intensity by speed and, in v2, pitch rising with
intensity; a faint 100 Hz slot hum (lowpassed, gain 0.01 × throttle) is
created only with the engine. Tyre skid bandpass now rises with drift
(1000 → 2400 Hz, proportional to slip angle) as well as gain. Room tone
unchanged in kind — still gated to races only, darker/quieter in v2.
Phase 1 sounds finished: thump is preset-driven (v2: 0.11 s / 140 Hz
lowpass, well below the deslot crash bursts) with intensity scaled by
player speed at the `GameCanvas` call site, and phasing gets a brief
900 → 2600 Hz shimmer sweep (`audio.phasing()`, additive — every
existing public method is unchanged). Verified: `typecheck`, `test:sim`,
`build` on v2; A/B flip to v1 and back (typecheck/build + a stubbed
`AudioContext` harness in both modes: node counts, freq/gain targets,
skid tracking, hum/osc3 lifecycle, pause-path silence, ctx suspend on
stop); dev-server smoke 200. Listening A/B in a browser remains a manual
follow-up (flip the one constant).

---

## Phase 6 — Track accessories (P3, M)

**Goal:** no clipped props; parked cars in sensible groups (pit lane first);
tyre stacks at corners.

**Files:** `src/game/trackMesh.ts` only.

**Steps:**

- Introduce a placement registry inside `buildTrackScene`: placed items as
  oriented boxes (centre, yaw, half-extents). Helper
  `footprintClear(x, z, yaw, hw, hd, margin)` testing the item’s corners/
  edges against track samples **and** registered boxes (2D SAT or
  corner+edge sampling). Spectator boxes (13.6×5.6) register their
  footprints when placed — parked cars then test against them.
  Replace the current centre-distance checks (spectator `< 9`, parked `< 6.2`)
  with the helper; keep the table-bounds checks.
- Parked-car groups: anchors in priority order — pit-zone mid (from
  `spline.pitZones`, exists after Phase 4; before Phase 4, simply skip —
  code must not crash when empty), start-straight infield pockets found by
  scanning samples with `footprintClear`. Group = 2–3 cars, parallel rows,
  deterministic offsets seeded by track-id hash (no `Math.random` for layout).
- Tyre stacks: find local maxima of `|signedCurvature|` above a threshold,
  place on the **outside** of the bend at `ROAD_HALF + ~1.2`, only where
  `sample.y < ~0.5` (ground level, not on bridges), min arc spacing ~30u,
  cap ~8 per track. Model: 3 stacked tori/cylinders alternating red/white.

**Acceptance:** build; visual check on all 7 officials — no prop/track or
prop/prop intersection (including elevated sections); deterministic across
reloads.

**Completed 2026-12-20:** placement registry inside `buildTrackScene`
(oriented boxes + `footprintClear(x, z, yaw, hw, hd, margin)` testing
centreline samples at any height — desk props under elevated decks count
as blocked, which also covers spectator roofs taller than one level —
plus 2D SAT against registered boxes). Spectator stands register their
offset 13.6×5.6 footprint (base centre sits 1.2u away from the group
origin) and the old `<9` / `<6.2` centre-distance checks are gone;
gantry posts register too, and trees now footprint-test/register as well.
Parked cars are groups of 2–3 in parallel rows (size, third-car side and
colours from an FNV-1a hash of the track id): pit-zone mid first (skipped
cleanly when `pitZones` is empty), then a start-straight pocket found by
scanning straight ground-level samples outward from 8u before the line —
infield side first, increasing lateral offsets, whole-group clearance or
nothing. Every official gets at least one group (Banks GP's pit spot is
boxed in by neighbouring strands, so its start-straight group is the one
placed); 2–6 cars per track. Tyre stacks (3 tori, red/white/red) sit at
local maxima of `|signedCurvature|` above 0.04 (R3 peaks ≈0.049), outside
the bend, `sample.y < 0.5`, ≥30u apart, cap 8 — 5–8 per official. One
deviation: stack centres are at `CURB_HALF + radius + 0.5`
(≈ ROAD_HALF + 1.85) rather than ROAD_HALF + ~1.2, so the stack clears
the curb and the banked skirt instead of straddling it (the skirt at a
ground-level bend rises above tyre height). Verified: `typecheck`,
`test:sim`, `build`; an independent headless verifier extracted every
prop footprint from the built scene graph for all 7 officials and
re-checked prop/track (any height) and prop/prop overlap from scratch —
clean, and identical across double builds; top-down screenshots of all
7 officials plus iso/zoom views (temporary harness, removed) show no
clipping. Pre-existing exceptions left alone: support pillars under
their decks, the intentionally stacked books, and a fixed gantry post
on Plan 1 over a neighbouring strand's curb.

---

## Phase 7 — Track Hub submission backend (P3, L)

**Goal:** manageable submissions: moderation lifecycle, real ratings, admin.

**Files:** `server/server.ts`, `src/screens/TrackHub.tsx`,
`src/screens/Editor.tsx` (publish toast/status copy), `scripts/sectest.ts`,
`scripts/socktest.ts`, `README.md` (Hub section).

**Steps:**

- Extend `PublishedTrack`: `status: 'pending'|'approved'|'rejected'|'hidden'`,
  `submittedAt`, `updatedAt`, `version`, `ratingSum`, `ratingCount`,
  `reports`. `loadRegistry()` migrates legacy entries to `approved`.
  Ratings stored per owner-hash per track in a `Map`/record (memory is fine;
  persist inside the entry file as today’s JSON).
- Listings: `publishedListFor()` personalised as today — others see only
  `approved`; owners also see their own pending/rejected; admins see all.
  Keep never broadcasting token/hash. Consider not re-broadcasting the full
  registry on every publish if it hurts — only if needed; keep simple first.
- Events (all via existing `safe()` + validation patterns):
  - `publish-track` (keep name/behaviour; new tracks enter as `pending`
    unless from an admin; owner re-publish of own track updates + bumps
    version and returns to `pending` only if content changed materially —
    simplest correct choice: re-publish → `pending` again).
  - `rate-track {id, stars}`: integer 1..5 clamped, one vote per owner hash,
    anonymous (no ownerHash) rejected.
  - `moderate-track {id, action: approve|reject|hide|unhide}`: admin only —
    compare a token hash from `ADMIN_TOKEN` env against handshake auth
    (reuse `tokenHash`); unset env = no admins, everything else unaffected.
  - `report-track {id}`: increments `reports` (rate-limited like publish).
- Persistence: keep debounced JSON write; make it atomic-ish
  (write temp + rename) while you’re there.
- Client: `TrackHub.tsx` drops fake `ratingOf()` → server `ratingSum/count`
  (show “★ —” when count = 0); status chips for own pending/rejected/hidden;
  admin buttons when the personalised list flags `isAdmin`. Editor publish
  toast copy reflects pending state.
- Tests in `sectest.ts`: non-admin moderation rejected; pending track
  invisible to other clients but visible to owner; rating clamp + dedupe;
  anonymous publish/rate rejected (extend existing checks).

**Acceptance:** `test:server` + `socktest` pass; old `published-tracks.json`
loads unchanged in behaviour; typecheck/build; manual two-client check
(submit → other client doesn’t see it → admin approves → both see it).

**Out of scope:** accounts/passwords (owner-token model stays); server-side
search/pagination (revisit if registry grows).

**Completed 2026-12-20:** `PublishedTrack` gained `status`
(pending/approved/rejected/hidden), `submittedAt`/`updatedAt`, `version`,
`ratingSum`/`ratingCount`, per-voter `ratings` (owner-hash → stars, persisted
in the registry JSON, never broadcast) and `reports`; `loadRegistry()`
migrates legacy entries to `approved` v1 with zero ratings (sectest seeds a
legacy-format entry to prove it). New publishes enter `pending` (admin
publishes go straight to `approved`); owner re-publish bumps `version`,
resets `submittedAt` and returns to `pending`, preserving plays/ratings/
reports. `publishedListFor()` is personalised: others see only `approved`,
owners also see their own pending/rejected/hidden, admins (handshake token
hash equals `ADMIN_TOKEN` env hash; unset env = no admins) see all, flagged
per-entry with `isAdmin`. Events via `safe()`: `rate-track` (identity
required, integer stars clamped 1..5, one vote per owner hash — re-rating
adjusts in place, invisible tracks unrateable), `moderate-track`
(admin-only approve/reject/hide/unhide; unhide → `approved`),
`report-track` (increments `reports`, 10/min per socket like publish;
anonymous allowed per the plan's literal wording). Results come back as
`rate-result`/`moderate-result`/`report-result`, and `publish-result` now
carries `status`/`version`. Persistence writes temp + rename. Beyond the
listed steps, registry tracks addressed by id in `resolveTrack()` and the
quick-match pool are now approved-only (owner/admin excepted), so moderation
can't be bypassed by guessing an id. Client: `TrackHub.tsx` dropped the
fake `ratingOf()` for server `ratingSum/count` (★ — when unrated) with ★1–5
rate buttons, a Report button, status chips, owner Re-publish, and admin
Approve/Reject/Hide/Unhide buttons when `isAdmin`; Editor publish toast now
reflects pending vs approved. Tests: `sectest.ts` ownership checks updated
for pending visibility, plus a Phase 7 block that spawns an isolated server
(temp cwd registry, `ADMIN_TOKEN` set) covering non-admin moderation
rejected, pending invisibility, admin approve/reject/hide/unhide, rating
clamp+dedupe, anonymous rate rejection, report rate-limit, admin-publish
fast-track, re-publish version bump and legacy migration; `socktest.ts`
asserts owner-sees-pending/other-doesn't alongside the race. Verified:
`typecheck`, `test:sim`, `build`, `test:server`, `socktest`, dev-server
smoke (index 200, Hub module serves the new code). Deviations: sectest
spawns its own admin-enabled server rather than depending on how the main
test server was started; `report-track` does not require a client identity
(only publish/rate do); full list rebroadcast on every hub change kept
(simple-first, per plan).

---

## Phase dependencies at a glance

```
0 ──┬─► 1 (collision) ──► 4 (GP + pits) ──► 6 (accessories, pit-anchored)
    ├─► 2 (gamepad/countdown) ──► 5 (audio refine)
    ├─► 3 (cameras)
    └─► 7 (hub backend, independent)
```

## Session kickoff template

> Read `IMPLEMENTATION_PLAN.md` in this repo. Implement **Phase N** only.
> Respect the Global rules and the Decisions section. When done, run the
> phase’s acceptance checks, update the Status table, and summarise what
> changed, what was verified, and any deviations from the plan.
