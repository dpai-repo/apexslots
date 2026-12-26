# Analysis report — apexslots (Scalextric-style online multiplayer + track editor)

Scope: full codebase review of the physics sim core (`shared/`), the authoritative multiplayer server (`server/`), the client rendering/input layer (`src/game/`, `src/screens/`, `src/App.tsx`), tests (`scripts/`), CI (`.github/workflows/pages.yml`), and docs (`README.md`, `IMPLEMENTATION_PLAN.md`).

Legend: **H** = critical, **M** = medium, **L** = low.

---

## Baseline verification (before analysis)

| Check | Result |
|---|---|
| `npx tsc -b --noEmit` | pass, no errors |
| `npm run test:sim` | 196 PASS / 0 FAIL |
| `npm run test:server` (with server on :3001) | 66 PASS / 0 FAIL |
| `tsx scripts/socktest.ts` (with server) | pass |
| `npm audit --package-lock-only` | 0 vulnerabilities |
| `npm install` | ok (needed; node_modules was missing initially) |

## Findings (ranked by impact)

### Tier 1 — correctness of core systems (physics/online fidelity)

1. **Snapshot/restore is lossy (H).** `RaceSim.snapshot()` (`shared/sim.ts:626`) omits `deslotTimer`, `fromLane`, `pitZoneIn/pitZoneLength/pitIllegalTime/pitPassTime/pitPenalized`, `wrongWay`, `contactCooldowns`, `isAI`, `lapStart`, `stats`; `applySnapshotCar()` (`shared/sim.ts:640`) restores only a subset. Also `car.s = snap.s` installs the *wrapped* `s`, breaking `totalProgress()` and reset logic. Online play desyncs on deslot countdown, lane interpolation, GP pit bookkeeping and collision cooldowns.
2. **`laneCurvatureAt` denominator is wrong (H, duplicated in `sim.ts:439` and `spline.ts:228`).** `k / max(0.35, 1 - k*lateral)` inflates inside-lane curvature by up to ~2.9× whenever |k*lateral| ≥ 0.65 and never signals "inside lane impossible". Fix: `d = 1 - k*lateral; d > 0 ? k/d : Infinity`, shared helper used by sim.
3. **Lap counting can miss a lap (H).** `shared/sim.ts:501` misses the crossing if a single step wraps past the line; also `speed <= 0.5` never counts. Fix: detect on unwrapped `s` (`floor(prevS/L) !== floor(newS/L)`).
4. **Silent unknown-kind fallback (H, trackModel).** `catalogByKey` maps unknown kinds to `CATALOG[0]` ("Straight") and `isCurve` inherits the false; malformed defs built via `walkSequence`/`TrackSpline` silently become straights.
5. **CI runs no tests at all (H).** `.github/workflows/pages.yml` only does `npm ci && npm run build`; `test:sim`, `test:server`, `socktest` need a manually started server and aren't wired up.
6. **GP championship round result is silently dropped (H).** `src/App.tsx:203-207` maps result rows back to entrants by name; any mismatch (rename, server-name rows) discards the *entire* round (points, roundIndex advance, purse).
7. **Paused online clients keep refreshing the input lease (H).** `GameCanvas.tsx:413-421` emits neutral input every tick while paused, so the server's 150 ms lease never expires and the car keeps coasting — contradicting the "rolls to a stop" behavior.

### Tier 2 — architecture, memory, lifecycle

8. **StrictMode double-mount + empty effect deps in `GameCanvas` (H).** Dev diverges from prod; props captured at mount are ignored.
9. **GPU memory leak: textures never disposed (H).** Every race restart leaks track wood/asphalt/checker/banner textures, car number textures, ghost/parked car textures. Traverse scene materials and dispose `map`s on cleanup (and per-car textures in `buildCar.ts`).
10. **Stuck keys on window blur + pause semantics (H/M).** Blur doesn't clear the `keys` Set (throttle latches); keys survive pause.
11. **`AudioEngine.stopEngine()` races `startEngine()` (H).** Nulls nodes before the 250 ms stop timeout, never stops skid/room-tone nodes, so a resume within 250 ms double-plays skid/hum or mutes the new engine.
12. **Duplication across modules (M, pervasive).** `clampLevel` duplicated (sim.ts:41, championship.ts:88); zone-length/interval logic duplicated (sim.ts:260 vs spline.ts `inAny`); gap/wrap math duplicated (ai.ts ×2, sim.ts `wrap`); `bankGripFactor` circular import sim ⇄ spline; track-centroid computed in GameCanvas while trackMesh computes bounds; `positionOf` re-sorts per call.
13. **Camera has two cycle sources (M).** `C` advances `camIdxRef`, HUD button advances via `cameraSignal`; `V` jumps to chase but the next signal bump continues from chase.
14. **Per-frame garbage / perf (M).** `new Map` per sim step, `new THREE.Vector3` per car per frame, repeated `spline.sampleAt` per car, `sim.standings()` per frame for camera focus.
15. **Editor issues (M/L).** `doImport` crashes on `null`/primitive (`parsed.version` TypeError); publish's id rewrite isn't undoable; autosave `JSON.stringify`s the whole def on every keystroke; global keyboard effect re-subscribes on every `def`/undo/redo/piece change; deprecated `escape`/`unescape` in share codec; Editor glyph code is extremely dense (extract to testable helpers).
16. **Server input validation gaps (M).** `set-ready` accepts `"false"`/`1` (no boolean check); join-code length/format not validated client- or server-side (4–5 char codes always fail); `PORT` → NaN on bad env; countdown `setTimeout(3200)` untracked.
17. **Track model edge bugs (M).** `applyAutoBridges` off-by (`j-12` bound skips pairs); `findCrossings`/`detectSelfIntersection` subsample every 2nd point (miss hairpins); `polylineLength` counts elevation while `totalLength` doesn't; `solve3` failure silent; `reverseTrack` untested.
18. **Championship row handling (M).** `createChampionship` crashes if `player.levels` missing; `applyRoundResult` doesn't validate `finished`/`dnf`/`bestLap` types; DNF at position 1 counted as a win; duplicate `clampLevel`.
19. **Misc robustness (M/L).** `tsconfig.json` `types: ["vite/client"]` excludes `@types/node` (simtest's `process.exit` only typechecks by accident); `typecheck`/`build` fight each other (`noEmit` + `tsc -b` writes `tsbuildinfo`); `allowScripts` in package.json is not a real npm field; `save.ts` name limit (32) vs Garage `maxLength` (16) inconsistent; `RaceScreen` mutates `ghostRef` during render; rematch `once`+`off` 5 s race with no server ack; `CarPreview` leaks GPU resources / throws if node removed.
20. **Hub/server broadcast churn (M).** `broadcastTracks()` re-sends the full registry (up to 500 tracks) on every publish/rate/moderate/report/delete.
21. **Test coverage gaps (M).** Weather grip multipliers (wet ×0.78 / storm ×0.62) untested; editor negative constraints (min lap length, self-crossing, ramp bounds, elevation return, lane-change blocking) untested; Clean Racing Bonus untested; client-only features (gamepad, cameras, audio presets) have zero automated tests; sectest gaps (set-ready, add-bots, set-track, reset-request, request-lobby, join-room variants, protocol clamping).
22. **Doc drift (M).** README contradicts implementation on: pit rule ("every lap / +5 s" vs once-per-race +5 s), "cars don't collide" (collision + anti-grief phasing now exist), camera default (chase vs broadcast per stale plan notes), track templates list.

## Suggested fix order

1. CI + aggregate test script (so any fix is gated).
2. Snapshot fidelity round-trip tests + fix (A1).
3. `laneCurvatureAt` denominator fix (A4/C1) + lap-crossing fix (A6).
4. StrictMode/effect deps, texture disposal, blur/pause input handling, audio stop/start race.
5. GP entrant mapping + paused input lease (race-flow correctness).
6. Track model validation (unknown kind, `validateTrack` → `validateTrackShape`) and the off-by/self-intersection sampling.
7. Deduplication pass (clampLevel, zone math, gap math, circular import) — the plan's "keep changes minimal" rule argues for doing this last, as a separate refactor phase.

---

# Methodology

1. **Inventory** — listed all files (12k lines total: `shared/` sim/track/spline/ai/championship/bodies, `server/server.ts`, `src/game/` GameCanvas/buildCar/trackMesh/audio, `src/screens/` App/Garage/Lobby/RaceScreen/GrandPrix/TrackHub/Editor/CarPreview, `src/store/save.ts`, `scripts/` simtest/sectest/socktest, CI workflow, tsconfig/vite configs).
2. **Baseline execution** — installed dependencies (`npm install`), then ran `tsc -b --noEmit`, `tsx scripts/simtest.ts`, and (with a spawned server) `tsx scripts/sectest.ts` and `tsx scripts/socktest.ts`. All existing checks pass; this established that reported issues are latent, not regressions.
3. **Parallel deep review** — four read-only explore subagents, each with the "very thorough" instruction:
   - A: physics core (`shared/sim.ts`, `trackModel.ts`, `spline.ts`, `ai.ts`, `championship.ts`, `bodies.ts`) + tests.
   - B: rendering/input (`GameCanvas.tsx`, `buildCar.ts`, `trackMesh.ts`, `audio.ts`, `audioPresets.ts`, `finishWorker.ts`, `types.ts`, `main.tsx`).
   - C: screens, store, server, cross-checks in `App.tsx`, plus cross-referencing README/IMPLEMENT_PLAN claims.
   - D: tests/tooling — package.json scripts, tsconfig, CI workflow, simtest/sectest/socktest structure and coverage gaps.
4. **Cross-checking** — subagent C compared documented requirements (README, IMPLEMENTATION_PLAN "Current state") against actual code and flagged contradictions (pit rule, collisions, camera default, track templates).
5. **Synthesis** — deduplicated overlapping findings (duplication issues cited in multiple reports), assigned severities, ordered by blast radius (core physics/online fidelity first), and derived a suggested fix order consistent with the repo's own phased-plan convention.

Artifacts produced: this report. No source files were modified (only `node_modules` installed and `package-lock.json` touched by npm install).
