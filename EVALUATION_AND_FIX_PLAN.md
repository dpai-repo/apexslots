# Evaluation of ANALYSIS_REPORT.md + phased fix plan (grouped into sessions)

Evaluates `ANALYSIS_REPORT.md` (findings #1–#22) against the codebase at HEAD `9f10f81`.
The 13 original phases are **grouped into 8 sessions** below — smaller phases that share
files, risk profile, or a test surface are done in one session (preferably one commit per
original phase inside the session). Each session section ends with a **copy-paste handoff
prompt** for starting that session fresh.

**How to run:** sessions in order S1→S8 (S8 dedup must stay last; S6 is the gate before any
public/internet exposure of the server — internal/club use does not need to wait for it).
Each session adds tests for the behaviour it changes; coverage-only work is S7.

**Baseline (independently re-verified):** `tsc -b --noEmit` pass · `test:sim` 196 PASS / 0 FAIL ·
`npm audit` 0 vulnerabilities (npm itself warns `package.json`'s `allowScripts` is a real
npm 11 field — see finding #19) · `test:server` 66 checks by static count, conditional on a
server at `:3001`.

**Standard verification for every session** (as applicable):

```sh
npm run typecheck        # tsc -b --noEmit
npm run test:sim         # server-free
npm run build            # tsc -b && vite build
# server tests need a live server on :3001 (sectest's hub phase self-spawns one):
npm run server &         # then: npm run test:server ; npx tsx scripts/socktest.ts
```

## Overall verdict

The report is a good code inventory with accurate file locations, but severities are
systematically inflated because findings were assessed locally without tracing callers /
reachability. Of its seven Tier-1 **H** findings, none survives as H, one is refuted
(#7), and two proposed fixes are unsafe as written (#2 `Infinity`, #4 global throw).
Adopt it as a latent-bug backlog after the downgrades below — not as a prioritised list.

## Findings register (report # → verified verdict → session)

| # | Report claim | Verified verdict (true severity) | Disposition |
|---|---|---|---|
| 1 | Snapshot/restore lossy | Partial — omission list exact; player car bypasses `applySnapshotCar`, server authoritative. Only `fromLane` causes visible remote-car snap. Wrapped-`s` claim refuted (`totalProgress` mods, `sim.ts:218`). **M** | S3 (targeted scalars only) |
| 2 | `laneCurvatureAt` denominator wrong | Partial — formula exact, but clamp *caps* vs true value and is unreachable on shipped tracks (max \|k\|≈0.16 ⇒ `k·d≤0.30`). **L latent** | S3 (finite shared cap; **reject `Infinity`** — poisons grip/HUD) |
| 3 | Lap crossing missed | Partial — single-step wrap unreachable at 60 Hz (max move 0.84u vs 305u lap); real bug is the `speed ≤ 0.5` gate. **L/M** | S3 (unwrapped `floor` crossing, drop speed gate) |
| 4 | Unknown kind → Straight fallback | Partial — fallback real (`trackModel.ts:103`) but every untrusted boundary already rejects unknown kinds. **L** | S3 (assert in `TrackSpline` ctor; **reject global throw** in `catalogByKey` — used in render paths) |
| 5 | CI runs no tests | **Confirmed** (`pages.yml` builds only; build does typecheck). Note `test:sim` needs no server. **M–H** | S1 |
| 6 | GP round dropped by name mapping | Partial — silent `return 0` real (`App.tsx:203-209`) but cited triggers unreachable (player keys off `isPlayer`, GP local-only, names unique by construction). **M-low** | S1 (thread `entrantId`) |
| 7 | Paused clients refresh input lease | **Refuted** — sends gated `!paused` at `GameCanvas.tsx:421`; one neutral emit + 150 ms server lease already implements roll-to-stop. | **No action** |
| 8 | StrictMode double-mount, empty deps | Partial — real but dev-only in prod; `propsRef` + `raceKey` remounts cover dynamics. **L prod** | S2 (document mount-immutable props, guard `removeChild`; **reject** removing StrictMode or adding deps — would remount renderer at HUD rate) |
| 9 | Textures never disposed | **Confirmed** — cleanup disposes materials, not `map`s (`GameCanvas.tsx:767`). **M** | S2 |
| 10 | Stuck keys on blur / pause | **Confirmed** — no blur handler; `KeyW` latches, stale lane/reset fire on resume. **M** | S2 |
| 11 | `stopEngine`/`startEngine` race | Partial — window exists, but suspend guard (`audio.ts:165`) prevents muting a new engine; pause/resume never stop/starts audio. **L** | Backlog (generation token only if reproduced) |
| 12 | Duplication across modules | **Confirmed** (`clampLevel`, zone/gap math, sim⇄spline circular import; `positionOf` is dead). **L/M** | S8 (last, as report itself suggests; delete dead code first) |
| 13 | Camera two cycle sources | **Refuted as bug** — single `camIdxRef` incremented by C/HUD/gamepad; HUD reads it per frame. Sequential-after-`V` is semantics, not desync. **L** | **No action** (optional cosmetic `cycleCamera()`) |
| 14 | Per-frame garbage/perf | Allocations real, impact unproven — O(≤6 cars), no profiling evidence. **L** | Cheap scratch reuse optionally in S2; `sampleAtInto` **backlog, profiling-gated only** |
| 15 | Editor issues | Mostly **L**. `doImport` crash **refuted** (`Editor.tsx:461` optional chaining + catch; only a misleading "legacy" toast). Publish-not-undoable, per-keystroke autosave, every-render re-subscription, `escape/unescape` all confirmed. | S5 |
| 16 | Server validation gaps | **Confirmed, all L** (own-seat only, fail-safe codes, operator-only `PORT`, countdown guarded by identity check). | S5 |
| 17 | Track-model edge bugs | Partial — `j−12` subsumed by 30u `circDist` guard; `totalLength` unused; `solve3` handled downstream; `detectSelfIntersection` dead. Substantive item: `findCrossings` ×2 subsampling in the validation gate. Also found: `reverseTrack` doesn't flip `bulge` (chicane mirrors wrongly). **L, findCrossings low-M** | S3 |
| 18 | Championship row handling | Partial — all literally true, unreachable via current callers; DNF-at-P1 counted as win (`championship.ts:181`) is a real tie-break bug. **L** | S1 |
| 19 | Misc robustness | Partial, mostly **L**. `allowScripts` claim **refuted** — real npm field; removing it would be harmful. Confirmed: tsconfig `types` excludes node, name limit 32 vs 16, `ghostRef` set in render (harmless), rematch silent failure + non-hosts never auto-transition, `CarPreview` texture leak/unguarded `removeChild`. | Split: S1 (name), S2 (ghostRef/CarPreview/tsconfig), S4 (rematch). Keep `allowScripts`. |
| 20 | `broadcastTracks` churn | **Confirmed**, worse than reported (also on every registry-track race start, `server.ts:380`; `rate-track` has no rate limit). Cost is scale-conditional: **L typical / M at 500-track cap** | S5 (coalesce; delta protocol only if scale demonstrated) |
| 21 | Test coverage gaps | **Confirmed** (weather multipliers, editor negative constraints, Clean Racing Bonus payout, client-only features, sectest adversarial cases) — with lane-change-clamping partially covered. **M–L** | S7 (+ per-session tests throughout) |
| 22 | Doc drift | Partial — README pit rule ("every lap/+5s") and "cars don't collide" **confirmed stale**. Camera: README matches code; the stale side is plan notes. Track-template list **refuted** (matches exactly). **M for the two README items** | S1 (README only) |

### Additions not covered by the report

| ID | Addition | Severity | Session |
|---|---|---|---|
| A1 | Mid-race disconnect: no rejoin path. Seat identity is the socket id; a drop AI-takes-over the car (`server.ts:854-857`) and the client silently predicts alone forever. No disconnect handling or HUD connection state in `GameCanvas`/`RaceScreen`. | **M** | S4 |
| A2 | Sybil/admission: identities are self-minted (`save.ts:122`), so per-socket rate limits reset on reconnect; the 500-track cap counts pending/rejected junk and admins cannot purge (delete is owner-only) → registry can deadlock. No global room/socket cap; unlimited spectators. | **M before public exposure** | S6 |
| A3 | Registry persistence integrity: cwd-dependent data path (`server.ts:138`); corrupt file → empty registry → next save overwrites it; concurrent debounced writes share one `.tmp` path, errors swallowed, no shutdown flush. | M/L | S6 |
| A4 | Deploy/ops: `ADMIN_TOKEN` inlined into the systemd unit and installed `0644` (`deploy.sh:229,259`); dry-run copies the live token into `deploy-out/` (gitignored, `0600`); `verify()` always builds an `https` URL (`deploy.sh:553-557`) so no-cert deploys can't verify; dist publishes before health check; unit pins ephemeral node/tsx paths; no `engines` pin (CI Node 22 vs local 24). | L–M | S6 |
| A5 | Client resilience: `persistSave` swallows quota errors (`save.ts:131-132`) — purchases/rewards silently lost; ghost/custom-track counts uncapped; failed `ownerId` write re-mints a token every load, orphaning published tracks; only Editor has an error boundary — `new TrackSpline`/`WebGLRenderer` throws white-screen the app (Garage mounts 6 live previews). | L–M | S2 |
| A6 | Backlog: single 913 KB JS chunk, all screens statically imported (`App.tsx:10-15`), warning limit raised to mask it; physical `e.code` bindings, no remapping (AZERTY misthrottles); `user-scalable=no` zoom lock (`index.html:5`). | L | Backlog |

**Grouping map** (original phases → sessions): S1 = P1+P3 · S2 = P2+P11 · S3 = P5+P6 ·
S4 = P4 · S5 = P7+P9 · S6 = P8+P10 · S7 = P12 · S8 = P13.

---

## Session 1 — CI gate + championship/GP correctness + README rules (#5, #6, #18, #22, #19-name)

*Groups two small phases: the CI workflow (independent files) and the cheap scoring fixes.*

**Goal:** regressions are caught by CI; GP scoring can't silently drop a round; README rules match the game.
**Scope:**
- `.github/workflows/pages.yml`: add `test:sim` (server-free) without weakening the build typecheck; add a server-test job (start server → wait `/health` → `npm run test:server` → teardown). Leave `socktest` (240 s) nightly/`workflow_dispatch` only.
- Thread a stable `entrantId`: optional field on `RacerSetup`/`RaceResultRow` (`src/game/types.ts`), set from roster id (`App.tsx:165-167`), carried through local finish rows, map by id at `App.tsx:204` with name fallback. On mapping failure still award per-race bonus and log (no silent `return 0`).
- `championship.ts`: DNF P1 is not a win (`:181` guard `finished && !dnf`); type-check `finished/dnf/bestLap` in `applyRoundResult` mirroring `:316-317`; default `player.levels` when missing (`:132`).
- Single `MAX_DRIVER_NAME = 16` in `save.ts:100`, Garage `maxLength`, server `cleanName`.
- README only: pit rule = once-per-race single +5 s; remove "cars don't collide" (collision + anti-grief phasing exist). Do not touch template lists / camera-default text (correct).
**Acceptance:** breaking one sim check fails CI; green main passes typecheck+sim+build; sim tests cover DNF-win and row validation; GP round applies with a renamed player; one name-limit constant.

> **Handoff prompt — Session 1**
> ```text
> You are working in /home/dpai-repo/projects/apexslots on the Apex Slots game
> (TypeScript/React client, shared sim, authoritative socket.io server).
> Read EVALUATION_AND_FIX_PLAN.md, Session 1, in full — it is the authoritative
> scope for this session. Baseline at evaluation time (HEAD 9f10f81): tsc clean,
> test:sim 196 PASS, npm audit 0. Work from current HEAD.
>
> Do Session 1 only, as two logical commits:
> 1) CI gate: add test:sim to .github/workflows/pages.yml (it needs no server),
>    plus a server-test job that starts the server, waits for /health, runs
>    test:server, then tears down. Keep socktest out of the PR gate.
> 2) Championship/GP: thread a stable entrantId (see plan for exact files/lines),
>    fix DNF-P1-counted-as-win at championship.ts:181, add row type validation and
>    a levels default, unify MAX_DRIVER_NAME=16, and fix the two stale README
>    statements (pit rule, collisions). Do NOT edit README template lists or
>    camera-default text — verified correct.
>
> Constraints: keep changes minimal and additive (entrantId optional, name
> fallback retained). Do not remove allowScripts from package.json (real npm
> field) and do not touch paused-input behaviour (finding #7 is refuted).
> Add/extend sim tests for the DNF-win and row-validation fixes.
>
> Verify: npm run typecheck && npm run test:sim && npm run build; prove the CI
> sim step fails when a sim check is deliberately broken, then revert. Report
> files changed, test counts, and anything you deliberately left undone.
> ```

## Session 2 — Client lifecycle & resilience (#9, #10, #8-doc, #14-cheap, #19-partial, A5)

*Groups the GameCanvas/CarPreview lifecycle fixes with storage/error-boundary resilience —
same client files, same "fail loudly / clean up properly" theme.*

**Goal:** no latched input, no GPU leak on restart, storage failures surface, render throws degrade instead of white-screening.
**Scope:**
- `GameCanvas`: `blur` + `visibilitychange` handlers clearing `keys`/`pendingLane`/`pendingReset`/`laneForSim`/`laneForNet`; clear pending queues on pause-entry; remove listeners in cleanup.
- Texture disposal: `Set`-collect material `map`s during scene traverse and dispose (GameCanvas cleanup + `CarPreview.tsx:69-76`); `domElement.remove()` instead of unguarded `removeChild`.
- Document mount-immutable props in `GameCanvas` (keep `[]` deps + StrictMode — do not add deps).
- `RaceScreen`: pass `props.ghost` directly (drop `ghostRef` render mutation).
- Storage: `persistSave` returns success → toast on failure; prune oldest ghosts/custom tracks over quota; mint `ownerId` only after successful persist via `crypto.randomUUID()` (old tokens stay valid server-side).
- Error boundaries around Garage/race screens reusing the `EditorBoundary` pattern (`Editor.tsx:856-885`); guard `new TrackSpline` in `GameCanvas` like `RaceScreen.tsx:78`.
- `tsconfig.json`: add `"node"` to `types`. Optional cheap perf: reused scratch `Vector3`/inputs `Map` only.
**Acceptance:** Alt-Tab with throttle held doesn't latch after refocus; pause-queued lane-change doesn't fire on resume; 10+ race restarts show no texture-count growth; simulated quota failure toasts; throwing preview falls back gracefully.

> **Handoff prompt — Session 2**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 2, in full — authoritative scope.
> Work from current HEAD (Session 1 should already be merged; if not, stop
> and say so rather than duplicating it).
>
> Do Session 2 only, in logical commits:
> 1) Input/GPU lifecycle in src/game/GameCanvas.tsx + src/screens/CarPreview.tsx
>    + src/screens/RaceScreen.tsx: blur/visibilitychange clearing of keys and
>    pending queues, clearing pending queues on pause-entry, disposing material
>    maps (Set-collected) in both cleanups, domElement.remove() instead of
>    removeChild, drop ghostRef render mutation, document mount-immutable props.
> 2) Client resilience: persistSave (src/store/save.ts) returns success and
>    callers toast on failure; prune ghosts/custom tracks over quota; mint
>    ownerId only after successful persist using crypto.randomUUID(); add
>    Garage/race error boundaries modeled on EditorBoundary
>    (src/screens/Editor.tsx:856-885); guard new TrackSpline in GameCanvas.
> 3) tsconfig: add "node" to types.
>
> Hard constraints — do NOT: remove StrictMode or add props to the GameCanvas
> mount effect's deps (remounts the renderer at HUD rate); do a sampleAtInto /
> spline-allocation refactor (profiling-gated backlog); change paused-input
> semantics (finding #7 is refuted — sends are already gated !paused).
>
> Verify: npm run typecheck && npm run test:sim && npm run build. Manually
> check: Alt-Tab while holding throttle (no latch, no resume lane-change),
> 10+ race restarts (renderer.info.memory.textures stable). Report changes,
> test counts, and manual checks performed.
> ```

## Session 3 — Shared-core fidelity: sim + track model (#1, #2-rev, #3, #4-rev, #17)

*Groups the two `shared/` phases — same files, same test file, fixes are small and test-locked.*

**Goal:** fix the real sim/track bugs without the report's unsafe prescriptions.
**Scope:**
- Tests first (in `scripts/simtest.ts`): snapshot round-trip on restored fields; lap crossing at crawl speed; synthetic curvature (`k=0.5`); `reverseTrack` properties (double-reverse = identity; reversed walk ≈ reversed points for every catalog kind, incl. bulge/sway/ramps).
- Snapshot (`sim.ts:626,640`): add scalars `fromLane, deslotTimer, pitZoneIn, pitZoneLength, pitIllegalTime, pitPassTime, pitPenalized`; clear `contactCooldowns` on apply. Skip `stats/isAI/wrongWay` (immutable/dead — delete `wrongWay` if unread).
- Lap counting (`sim.ts:501`): unwrapped-`s` `floor` crossing; drop `speed > 0.5` gate.
- Curvature: one shared helper in `spline.ts`, finite sign-preserving cap `max(0.1, 1−k·d)`, used by sim/AI/`physicsCheck`. **No `Infinity`.**
- Track boundary: assert known kinds in `TrackSpline` ctor; keep `catalogByKey` tolerant for display (no global throw).
- `findCrossings`: step=1 for the validation gate (editor display may stay step-2 unless latency forces a broadphase grid); dedupe vertex crossings excluded at `trackModel.ts:576`.
- `reverseTrack`: flip `bulge` (`isCurve(p) || entry.sway || entry.bulge`). `solve3`: return `null` on singular pivot. Remove/redefine unused `totalLength` (never plan-only-ify `polylineLength`); delete or wire dead `detectSelfIntersection`.
**Acceptance:** new tests pass and fail when their fix is reverted; `test:sim` green overall; no behaviour change on shipped tracks; editor keystroke latency unchanged on a 200-piece track.

> **Handoff prompt — Session 3**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 3, in full — authoritative scope.
> Requires Sessions 1-2 merged (check git log); work from current HEAD.
>
> Do Session 3 only (shared/ core + scripts/simtest.ts), tests first:
> - Snapshot fidelity (shared/sim.ts snapshot/applySnapshotCar): add only the
>   scalar fields and contactCooldowns clearing listed in the plan. Do NOT
>   serialise stats/isAI/contactCooldowns per snapshot.
> - Lap counting: unwrapped-s floor-crossing detection, drop the speed>0.5 gate.
> - laneCurvatureAt: single shared helper in shared/spline.ts with a FINITE
>   sign-preserving cap. Using Infinity is explicitly rejected (poisons grip/HUD).
> - TrackSpline constructor asserts known piece kinds; do NOT make
>   catalogByKey throw globally (render/editor paths need the tolerant fallback).
> - findCrossings step=1 for validation; reverseTrack bulge flip
>   (isCurve||sway||bulge) with property tests; solve3 returns null on singular;
>   remove/redefine unused totalLength; delete or wire detectSelfIntersection.
>
> Write each failing test before its fix where practical. Verify behaviour is
> unchanged on shipped tracks (curvature clamp still never binds there).
> Verify: npm run typecheck && npm run test:sim && npm run build, with a live
> server also: npm run test:server. Report test-count delta and any track whose
> validation outcome changed (should be none for official/template tracks).
> ```

## Session 4 — Online resilience: disconnect/rejoin + rematch (A1, #19-rematch)

*Standalone session: it is the only protocol-changing session, touching client+server together.*

**Goal:** a dropped connection is visible and recoverable; rematch can't strand non-hosts.
**Scope:**
- Server: seat-bound resume via the handshake `ownerId` + `rejoin-room` handler reusing the spectator late-join snapshot path (`server.ts:589-604`); keep AI takeover while socketless.
- Client: `disconnect`/`connect_error` handling in `GameCanvas`; connection state in `HudState`/HUD banner; no silent local-only prediction while disconnected.
- Rematch: persistent all-client listener (or `rematch-reset` broadcast / socket ack) + `error-msg` on guard failure; non-hosts auto-transition to lobby.
**Acceptance:** network kill mid-race → banner, rejoin resumes same seat; host rematch moves every client; failed rematch shows feedback; rejoin covered in sectest.

> **Handoff prompt — Session 4**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 4, in full — authoritative scope.
> Requires Sessions 1-3 merged; work from current HEAD.
>
> Do Session 4 only (client+server protocol):
> 1) Reconnect/rejoin: today seat identity is the raw socket id
>    (server/server.ts disconnect handler ~:854), so a drop permanently
>    AI-takes-over the car and the client predicts alone with no UI signal.
>    Add seat-bound resume using the existing handshake ownerId auth plus a
>    rejoin-room handler reusing the late-join snapshot path (~server.ts:589).
>    Add disconnect/connect_error handling and a HUD connection banner in
>    GameCanvas/RaceScreen (extend HudState in src/game/types.ts).
> 2) Rematch: replace the host-only once+5s listener
>    (src/screens/RaceScreen.tsx ~:102) with a persistent all-client mechanism
>    (dedicated broadcast or ack) and surface server guard failures; non-hosts
>    must auto-transition to the lobby.
>
> Keep AI takeover for genuinely absent seats. Do not change snapshot format
> or the input lease (150ms) — finding #7 is refuted, paused behaviour is correct.
> Add sectest coverage: disconnect mid-race, rejoin same seat, rematch fan-out.
>
> Verify: typecheck, test:sim, build, and with a live server test:server +
> socktest. Manual check: kill network mid-race in two browser sessions —
> banner appears, rejoin resumes driving, rematch moves everyone. Report
> protocol additions explicitly (new events/fields) since client+server ship together.
> ```

## Session 5 — Small-fix batches: server validation/coalescing + editor/codec (#16, #20, #15)

*Groups two collections of small, independent, low-risk fixes (server one-liners + editor items) — commit separately.*

**Goal:** close the cheap validation gaps and stop registry broadcast churn; retire the deprecated share codec compatibly.
**Scope:**
- Server: `set-ready` boolean check (`server.ts:664-668`); exact-6 join code client+server (guard Enter bypass `Lobby.tsx:209-210`; generic server error, don't echo input); `PORT` integer 1–65535 with loud failure; rate-limit `rate-track` (copy publish/report buckets).
- `broadcastTracks`: dirty-flag + 250 ms–1 s debounce, per-`(ownerHash,isAdmin)` bucket cache; coalesce trivial broadcasts (race-start `plays :380`, rate, report); publish/moderate/delete stay immediate. No delta protocol.
- Editor: `doImport` non-objects = malformed (message only); conditional `pushHistory()` on publish when id/name/author change; autosave debounce **with pagehide flush**; keep keyboard-effect deps; `TextEncoder`/`TextDecoder` chunked base64url replacing `escape/unescape`, byte-compatible; export `glyphGeom` + invariant tests.
**Acceptance:** sectest cases for set-ready/join-code; publish burst → one broadcast; old share links open; emoji round-trips; publish undoable; draft survives tab-close.

> **Handoff prompt — Session 5**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 5, in full — authoritative scope.
> Requires Sessions 1-4 merged; work from current HEAD.
>
> Do Session 5 only, as two separate commits:
> A) Server small fixes (server/server.ts, src/screens/Lobby.tsx): set-ready
>    typeof-boolean guard; exact-6 join-code validation on client (including
>    the Enter-key path) and server (generic error, never echo raw input);
>    PORT parsed as integer 1-65535 with a clear startup failure; rate-limit
>    rate-track like publish/report. Then coalesce broadcastTracks: debounce
>    250ms-1s with a dirty flag, cache publishedListFor per (ownerHash,isAdmin),
>    coalesce plays/rate/report broadcasts, keep publish/moderate/delete
>    immediate. No delta-sync protocol.
> B) Editor (src/screens/Editor.tsx): doImport message fix for non-objects,
>    conditional pushHistory on publish, autosave debounce WITH pagehide flush,
>    TextEncoder/TextDecoder chunked-base64url share codec replacing
>    escape/unescape (must decode old links byte-identically), export glyphGeom
>    with invariant tests. Keep the keyboard effect deps as-is.
>
> Verify: typecheck, test:sim, build; live-server test:server (add set-ready /
> join-code cases) + socktest. Fixtures: old-format share link, new link,
> emoji/non-ASCII name. Report burst-broadcast behaviour observed and confirm
> hub updates land within ~1s.
> ```

## Session 6 — Server hardening & deployment gate (A2, A3, A4) — before public exposure

*Groups admission/persistence with deploy/secrets: together they are the "safe to expose" gate.*

**Goal:** the server survives an untrusted network and restarts; deploys are verifiable and secrets aren't world-readable.
**Scope:**
- Admission: global room/socket caps, per-IP publish/report limits (per-socket buckets alone are Sybil-useless), admin purge + cap accounting so pending junk can't deadlock publishing, fix orphaned rooms from repeated `create-room`.
- Persistence: fixed data dir (not cwd-relative), serialized writes (unique temp + fsync), last-good `.bak` + quarantine-and-log corrupt files (never silent overwrite), validate loaded defs, SIGTERM flush, log save errors.
- Deploy/secrets: `ADMIN_TOKEN` → root-only `EnvironmentFile` (0600, outside repo), redact dry-run artifacts, **operator rotates the token** (agent must not print/commit it); fix `verify()` https bug (`deploy.sh:553-557`); health-check server before publishing dist; back up previous unit; readiness-aware `/health`; pin Node (`engines` + `.nvmrc`/CI version file).
**Acceptance:** soak script (many rooms/junk publishes) can't deadlock the registry; corrupt-file boot preserves/quarantines data; dry-run output secret-free; broken server fails deploy before site swap; rollback restores dist+unit.

> **Handoff prompt — Session 6**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 6, in full — authoritative scope.
> Requires Sessions 1-5 merged; work from current HEAD. This session is the
> gate before exposing the server to the public internet — internal club use
> may continue without it, but do not declare public readiness until done.
>
> Do Session 6 only, in logical commits:
> 1) Admission/persistence (server/server.ts): global room/socket caps and
>    per-IP limits (identities are self-minted, so per-socket buckets are not
>    abuse control); admin purge + registry-cap accounting that pending junk
>    cannot deadlock; fix orphaned rooms from repeated create-room. Fixed
>    data directory (not process.cwd()); serialized registry writes with
>    unique temp + fsync; last-good .bak; corrupt file = quarantine + loud log,
>    never silent overwrite; validate defs on load; flush on SIGTERM; stop
>    swallowing save errors.
> 2) Deploy/secrets (scripts/deploy.sh, server /health): ADMIN_TOKEN via a
>    root-only EnvironmentFile (0600, outside repo), installed unit carries no
>    secret; redact secrets from deploy-out dry-run artifacts; fix the verify()
>    scheme bug (~deploy.sh:553, always https); health-check the game server
>    BEFORE publishing dist; back up the previous systemd unit; /health becomes
>    readiness-aware; pin Node via engines + .nvmrc/CI node-version-file.
>
> STOP-points requiring the human operator, do not improvise: rotating
> ADMIN_TOKEN and installing the EnvironmentFile on the host. Never print,
> commit, or paste the token value anywhere. Flag when the operator step is due.
>
> Verify: typecheck/test:sim/build; live test:server + socktest; a soak script
> (many rooms, junk publishes, reconnect storms) against a throwaway server;
> corrupt-registry boot test; deploy.sh dry-run output inspected secret-free.
> Report which acceptance items need the operator to finish (token rotation).
> ```

## Session 7 — Coverage expansion (#21)

*Standalone session: test-only (plus the one approved extraction for Clean Racing Bonus).*

**Goal:** lock in Sessions 1–6 and close the report's genuine coverage gaps.
**Scope:**
- Weather grip behaviour (wet ×0.78/storm ×0.62) — all current `RaceSim`s are dry.
- Crafted-track editor negatives: min lap length, same-level self-crossing, ramp bounds, elevation return, lane-change-outside-zone blocking.
- Clean Racing Bonus: extract payout condition from `App.tsx:200,229` to a pure helper, test it (mechanics beneath already tested).
- Sectest adversarial: `add-bots`, `set-track`, `reset-request`, `request-lobby`, bogus join codes, input-clamping snapshot values.
- Pure-helper extraction for gamepad/camera/audio presets only where natural; no browser-automation framework.
**Acceptance:** every bullet has a test that fails when its behaviour is broken; suites green with grown counts.

> **Handoff prompt — Session 7**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 7, in full — authoritative scope.
> Requires Sessions 1-6 merged; work from current HEAD.
>
> Do Session 7 only: test coverage. No behaviour changes except the one
> approved extraction — pull the Clean Racing Bonus payout condition out of
> src/App.tsx (~:200,:229) into a pure, testable helper with identical semantics.
> Then add, per the plan: weather grip-multiplier behavioural tests (all
> existing RaceSims are dry); crafted-track editor negative constraints
> (min length, self-crossing, ramp bounds, elevation return, lane-change
> blocking); sectest adversarial cases (add-bots, set-track, reset-request,
> request-lobby, bogus join codes, input clamping assertions on snapshots).
> Extract pure helpers for gamepad/camera/audio-preset logic only where the
> seam is natural. Do not add a browser-automation/E2E framework this session.
>
> For each new test, confirm it actually fails when the behaviour is broken
> (temporarily mutate, observe red, revert) and note any case you could not
> make discriminating. Verify: typecheck, test:sim, build, live test:server.
> Report before/after counts for both suites and the extraction's diff size.
> ```

## Session 8 — Dead-code deletion & dedup refactor (#12) — last, behaviour-free

*Standalone session by design: a pure refactor, only safe after S7's coverage locks behaviour.*

**Goal:** single definitions, no dead code, no circular import — zero behaviour change.
**Scope:**
- Delete dead code found in verification (`positionOf`, `wrongWay` if still unread, unused `totalLength` if not already resolved, dead exports).
- Dedupe `clampLevel`, zone-length/membership logic, signed-gap wrap math.
- Break sim⇄spline circular import (move `bankGripFactor` to `spline.ts` or a constants module, respecting import direction).
- Full suite + build green before and after; own commit/PR.
**Acceptance:** `grep` shows single definitions; tests pass unchanged in substance.

> **Handoff prompt — Session 8**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> EVALUATION_AND_FIX_PLAN.md, Session 8, in full — authoritative scope.
> Requires Sessions 1-7 merged; work from current HEAD. If any earlier session
> is unmerged, stop — this refactor is only safe on top of their tests.
>
> Do Session 8 only: a behaviour-free refactor in shared/ (sim, spline,
> trackModel, championship, ai). First run the full verification suite and
> record it green. Then, in small steps re-running tests after each:
> delete verified-dead code (positionOf, wrongWay if unread, leftover unused
> totalLength/exports — re-grep for callers before deleting anything);
> dedupe clampLevel to a single definition respecting import direction;
> dedupe zone-length/membership and signed-gap wrap math; break the
> sim<->spline circular import by relocating bankGripFactor.
>
> Hard rule: no behaviour change. If a "dedupe" turns out to hide a semantic
> difference (e.g. the two zone implementations), STOP on that item, keep both
> copies, and report the discrepancy instead of forcing unification.
> Verify: typecheck, test:sim (same count as baseline unless a test was
> duplicated by the dedupe itself — explain any delta), build, live
> test:server + socktest. End with grep evidence of single definitions.
> ```

---

## Backlog (explicitly not phased)

- **#11 audio race:** generation token + scheduled `osc.stop()` — only if a click/double-play is reproduced.
- **#14 `sampleAtInto`:** only with profiling evidence on a target device; touches shared spline (aliasing risk).
- **#13 camera `cycleCamera()`:** cosmetic unification if touched anyway; changing `V` semantics would *create* desync.
- **A6 bundle splitting** (lazy Editor/Hub/Garage, split three) and **key remapping/AZERTY + zoom lock**: worthwhile polish when mobile/low-end becomes a target.
- **Delta protocol for track broadcasts** (`track-updated`/`track-removed`): only if registry/socket scale demonstrably hurts after S5 coalescing.
- **Compiled server build** instead of running `tsx` in production: revisit if Node-version drift bites (S6 pinning first).

## Explicitly rejected (do not implement)

- #7 paused-lease "fix" — behaviour already correct.
- #2 `Infinity` curvature; #4 throwing `catalogByKey`; #8 removing StrictMode / adding all props to deps.
- Removing `allowScripts` from `package.json` (real npm 11 field).
- Making `polylineLength` plan-only; "fixing" README template lists or camera-default text (both correct).
- Snapshot-serialising `stats`/`isAI`/`contactCooldowns` at snapshot rate.
