# Phase 6–8 follow-up plan — security residuals after Phases 1–5

Context: Sessions 1–8 and Phases 1–5 all landed and are test-locked. The P0
admin-token rotation gate is **verified and recorded** (attestation
`1629b66`, host `turbo.trans.am`, 2026-12-25). This plan covers the residuals
the post-Phase-5 review surfaced that are **still open**, severity-ordered.
Baseline at HEAD `1629b66`: `typecheck` pass · `test:sim` **295 PASS** ·
`test:server` / `socktest` / `test:soak` all PASSED.

Three sessions, highest severity first. Phase 6 is the gate for public internet
exposure (online protocol security); Phase 7 is durability/ops hardening;
**Phase 8** (added after the Phase 6–7 review at HEAD `38ef1b8`) closes the
reconnect robustness/UX residuals and test/doc hygiene that review surfaced.
Phases 6–8 are implemented (Phase 8 landed as separate commits A–E; the manual
two-tab network-kill + spectator-reconnect attestation is recorded in
OPERATIONS.md). Low-severity caveats are a recorded backlog, not phased.

**Standard verification each phase:**

```sh
npm run typecheck && npm run test:sim && npm run build
npm run server &   # then: npm run test:server ; npx tsx scripts/socktest.ts
npm run test:soak
```

**Secret rule (unchanged):** never print, commit, or paste the `ADMIN_TOKEN`
value or its hash. Phase 6 touches `adminToken` *handling*, not the value.

## Residual → phase traceability

| Residual | Severity | Phase |
|---|---|---|
| SECURITY-1: `join-room` seat-resume unthrottled (`server.ts:1523,1534`) — bypasses the rejoin throttle's anti-token-guessing intent; a known room code + low-entropy `ownerId` lets an attacker steal a disconnected seat | **High** | 6 |
| Lobby spectating-tab reconnect (`Lobby.tsx:77`) sends `rejoin-room` without `spectator` → server live-takeover kicks the same-owner driving tab; pure spectator loses the channel | **Med-High** | 6 |
| `slot`/`carId` rejoin discriminator server-validated but no client sends it → multi-seat owner resumes the first disconnected seat, not the intended car | **Med-Low** | 6 |
| Rematch + new-race-start strand: rejoin after a rematch that already started a new race emits `race-start` (`server.ts:1184,1190`) but the results screen has no listener → stranded on stale results | **Med-Low** | 6 |
| `Lobby.tsx:60` sends `adminToken` on gameplay sockets where no admin capability is used (unnecessary credential exposure) | **Low** | 6 |
| Data-dir lock stale-takeover race (`server.ts:654`): unconditional `unlinkSync` after the dead-holder check can unlink a fresh live lock → two writers | **Medium** | 7 |
| Stale-lock PID-reuse/zombie false positive (`server.ts:594-598`) → refusal until manual removal (fail-safe, availability) | **Low** | 7 |
| `.bak` boot trust window (`server.ts:800,825` vs `:569-572`): a self-write marks main trusted while boot validation is pending → `.bak` can briefly carry invalid geometry | **Low** | 7 |
| Deploy migration orphan (`deploy.sh:350-361`): legacy npm-wrapper pid fallback can orphan a pre-Phase-4 server; lock then refuses the new instance | **Low** | 7 |
| Boot-bench numbers prose-only (commit + README) — no reproducible script | **Low** | 7 |
| Editor per-keystroke `fullValidation` ~94 ms over the stated 50 ms budget (only `validateTrack` subset met); no debounce | Low | Backlog |
| Legacy `chicane-curved` dir='L' forward shape change vs the "race identically" promise (officials unaffected; saved user tracks shift) | Low | Backlog |
| `adminToken` localStorage bearer credential (XSS blast radius); legacy ownerId-as-token fallback retained | Low | Backlog |
| Phase 3 minors: silent load-time mint-prune toast gap; `Math.random` no-crypto last resort; server imports name constant via `save.ts` re-export | Low | Backlog |

---

## Phase 6 — P1: Online protocol security & edges (High / Med-High)

**Goal:** close the token-guessing/seat-steal bypass and the spectator takeover,
and make multi-seat resume and post-rematch rejoin degrade visibly. This is the
public-exposure gate.

**Scope (commit separately):**

- **A. Throttle `join-room` resume (SECURITY-1).** The resume branch
  (`server.ts:1534`, `findResumableSeat(..., false)`) has no rate limit, so the
  `rejoin-room` throttle (`:1598-1601`) is bypassable via its sibling. Apply the
  same per-socket (10/min) + per-IP (`ipBucketAllow(myIp,'rejoin')`, `:261,1601`)
  bucket to `join-room`'s seat-resume attempt. Decide and document whether plain
  spectator joins of public rooms are also bounded (a wrong guess spectates and
  is observable) — prefer a per-IP `join` bound that does not throttle legitimate
  human-paced joins. Add a sectest case: rotating `ownerId` guesses against a
  known code via `join-room` are throttled exactly like `rejoin-room`.
- **B. Lobby spectating-tab guard.** `Lobby.tsx:77` must send `spectator:true`
  when the tab is spectating (the render-time `spectatingRoom` state is unreachable
  from the ref-closed handler — capture it in a ref). Server hardening: a
  `rejoin-room` that finds no owned *disconnected* seat must never live-takeover
  a live driving socket (`:1626` `allowLiveTakeover=true`); a seatless/spectator
  rejoin joins the channel as a spectator instead of erroring and losing context.
  Sectest: a same-owner spectating tab reconnecting does not kick the driving tab;
  a pure spectator keeps the channel.
- **C. Wire the rejoin discriminator client-side.** `GameCanvas` (`:338` area) and
  `Lobby` (`:77`) send the intended `slot`/`carId` on `rejoin-room` (the server
  already validates it, `:1608-1621`, `findResumableSeat` `match`). A multi-seat
  owner resumes the intended car; an unmatched discriminator is rejected visibly.
- **D. Post-rematch new-race revival.** A client sitting on results that reconnects
  after a rematch already started a new race receives `race-start` (`:1184,1190`)
  with no results-screen listener → stranded. Make the results screen (or `App`)
  handle a new-race revival (`race-start`/`room-rejoined` while on results) and
  transition into the race; or have the server emit a results-consumable signal.
  Sectest: reconnect after rematch+start lands in the new race, not stale results.
- **E. Stop sending `adminToken` on gameplay sockets.** `Lobby.tsx:60` includes
  `adminToken` in the gameplay handshake where no admin capability is used; only
  TrackHub/Editor need it. Remove it from the Lobby socket auth (keep `ownerId`).
  Never log/print the value.

**Acceptance:** sectest cases for A–D pass and fail when reverted; the join-room
guessing oracle is throttled; spectating-tab reconnect never kicks the driver;
multi-seat resume picks the right car; post-rematch reconnect enters the new race;
Lobby gameplay handshake carries no `adminToken`. Manual two-tab network-kill +
spectator-reconnect pass.

> **Handoff prompt — Phase 6 (P1)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read FOLLOWUP_PLAN.md,
> Phase 6, in full — authoritative scope. HEAD at plan time: 1629b66 (Phases 1-5
> landed; rotation gate verified; simtest 295 PASS, sectest/socktest/soak PASS).
> Work from current HEAD. This phase is the public-exposure security gate.
>
> Do Phase 6 only, as separate commits:
> A) SECURITY-1: join-room seat-resume (server/server.ts ~:1534) is unthrottled,
>    bypassing the rejoin-room throttle (~:1598-1601). Apply the same per-socket
>    10/min + per-IP ipBucketAllow(...,'rejoin') bucket to the resume attempt;
>    decide/document a per-IP bound for plain spectator joins that does not
>    throttle human-paced joins. Add a sectest proving rotating ownerId guesses
>    via join-room are throttled like rejoin-room.
> B) Lobby spectating-tab reconnect (src/screens/Lobby.tsx ~:77) sends rejoin-room
>    WITHOUT spectator, so the server live-takes-over and kicks the same-owner
>    driving tab. Send spectator:true when spectating (capture spectating state in
>    a ref). Server: a rejoin with no owned disconnected seat must never kick a
>    live driving socket (~:1626); seatless/spectator rejoin joins the channel as
>    spectator. Sectest: spectating tab no-kick + pure spectator keeps channel.
> C) Wire the rejoin slot/carId discriminator client-side (GameCanvas ~:338,
>    Lobby ~:77) — server already validates it. Multi-seat owner resumes the
>    intended car; unmatched discriminator rejected visibly.
> D) Post-rematch new-race strand: a client on results reconnecting after a
>    rematch that already started gets race-start (~:1184,1190) with no listener.
>    Make the results screen/App handle new-race revival and transition; sectest.
> E) Remove adminToken from the Lobby gameplay handshake (Lobby.tsx ~:60); only
>    TrackHub/Editor need it. Keep ownerId.
>
> SECRET RULE: never print/commit/paste the ADMIN_TOKEN value or hash. You are
> changing adminToken handling, not reading the secret.
> Constraints: keep the S4/Phase-2 happy-path protocol intact (additive fields;
> host-change/room-rejoined/rematch-reset unchanged). Do not weaken the rejoin
> ack-gate or lobby grace. Add sectest for each bullet; confirm each fails when
> its fix is reverted.
> Verify: typecheck, test:sim, build, live test:server, socktest, test:soak, plus
> a manual two-tab network-kill + spectator-reconnect pass. Report each bullet
> landed/partial with evidence and any new protocol fields.
> ```

## Phase 7 — P2: Data-dir lock concurrency & ops caveats (Medium / Low)

**Goal:** make the single-writer lock race-safe and close the small durability/ops
caveats. Lower severity than Phase 6; can follow it.

**Scope:**

- **A. Lock stale-takeover race (`server.ts:636-655`).** The unconditional
  `unlinkSync(LOCK_FILE)` at `:654` after the dead-holder check can unlink a
  *fresh live* lock under a tight interleaving (B reads stale dead pid → A takes
  over and links → B unlinks A's live lock → two writers). Preferred fix: hold an
  `flock` on an open fd for the process lifetime (auto-released on crash/SIGKILL,
  no stale-pid logic needed); keep the pidfile for operator visibility. If flock
  is impractical on the target FS, make stale takeover atomic (re-verify ownership
  immediately before unlink, or rename-based takeover) **and** re-verify lock
  ownership at each save so a displaced writer aborts. Add a concurrent-boot test:
  two servers racing a stale lock → exactly one writer, the other refuses.
- **B. Stale-lock PID-reuse false positive (`:594-598`).** `kill(pid,0)`/EPERM
  treats a reused pid/zombie as live → refusal. Add a process start-time/identity
  check (e.g. `/proc/<pid>/stat` starttime vs a stored boot token) or, if flock is
  adopted (A), this disappears. Otherwise document the manual-removal runbook step
  (already noted in OPERATIONS.md).
- **C. `.bak` boot trust window (`:800,825` vs `:569-572`).** A self-write during
  async boot validation marks main trusted while memory still holds unchecked
  entries. Gate `mainTrusted` on boot validation completing (or only trust entries
  already validated) so `.bak` never carries unvalidated geometry.
- **D. Deploy migration orphan (`deploy.sh:350-361`).** The legacy wrapper-pid
  fallback can orphan a pre-Phase-4 server. Prefer the server-written
  `server-data/server.pid` first; only fall back to the legacy pidfile when the
  real one is absent, and verify the killed pid is actually the server.
- **E. Reproducible boot bench.** Commit a small `scripts/bench-boot.ts` (or extend
  the existing bench) measuring parse+sanitize and full-validation at the
  2000-track cap, so the README numbers are reproducible rather than prose-only.

**Acceptance:** concurrent-boot race test yields exactly one writer; `.bak` never
rotates from unvalidated state; redeploy kills the real server (no orphan); boot
bench script committed and runs; full suites green.

> **Handoff prompt — Phase 7 (P2)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read FOLLOWUP_PLAN.md,
> Phase 7, in full — authoritative scope. Requires Phase 6 merged; work from
> current HEAD.
>
> Do Phase 7 only (server persistence concurrency + ops caveats):
> A) Fix the data-dir lock stale-takeover race (server/server.ts ~:636-655): the
>    unconditional unlinkSync at ~:654 after the dead-holder check can unlink a
>    fresh LIVE lock -> two writers. Prefer flock on an open fd held for the
>    process lifetime (auto-release on crash, no stale logic); keep the pidfile
>    for operators. If flock is impractical, make stale takeover atomic AND
>    re-verify lock ownership at each save so a displaced writer aborts. Add a
>    concurrent-boot test: two servers racing a stale lock -> exactly one writer.
> B) Stale-lock PID-reuse false positive (~:594-598): add a process start-time /
>    identity check, or rely on flock from (A); otherwise keep the OPERATIONS.md
>    manual-removal runbook note.
> C) .bak boot trust window (~:800,825 vs :569-572): do not mark main trusted on
>    a self-write while async boot validation is pending; gate on validation
>    completing so .bak never carries unvalidated geometry.
> D) Deploy migration orphan (scripts/deploy.sh ~:350-361): prefer the
>    server-written server-data/server.pid; fall back to the legacy pidfile only
>    when absent, and verify the killed pid is the server.
> E) Commit a reproducible boot bench (scripts/bench-boot.ts or extend the
>    existing bench) measuring parse+sanitize + full-validation at the 2000 cap.
>
> Preserve Phase-4 guarantees (serialized unique-temp writes, fsync, quarantine,
> SIGTERM flush, real pidfile). Extend, don't redesign. Add sectest/soak coverage
> for the lock race, .bak trust window, and redeploy-kill. Verify: typecheck,
> test:sim, build, live test:server, socktest, test:soak. Report the lock approach
> chosen (flock vs atomic-takeover) and why, plus each item landed/partial.
> ```

---

## Phase 8 — P3: Reconnect robustness, discriminator completeness & test/doc hygiene (Medium / Low)

**Goal:** close the reconnect strands and UX regressions the Phase 6–7 review
surfaced, complete the rejoin discriminator, and make the client-only fixes
test-locked. No security holes remain (the High/Med-High items landed in Phase 6);
this is robustness/UX + hygiene. Added after the review at HEAD `38ef1b8`.

### Phase 8 residuals

| Residual | Severity | Part |
|---|---|---|
| D-spectator strand: spectator rejoin into a **racing** room emits no `race-start` (`server.ts:1874-1876`, vs the join-room spectator path `:1776,1788`) → a results-screen spectator never revives after rematch+start | **Medium** | A |
| B half-open-window dead end: a legitimate driver reconnecting within the server `pingTimeout` window (~20–45 s) is rejected; **Lobby has no retry** (error alert + disabled create/join → stuck until reload), GameCanvas manual-only; misleading "not yours to resume" wording (`server.ts:1885`) | **Medium** | B |
| C/D stale-carId strand: a mid-race drop spanning rematch+start sends the old `carId` (`GameCanvas.tsx:347`, `serverFinished=false`) → rejected (`server.ts:1326-1330,1885`); Retry resends the same stale carId forever | **Med-Low** | A |
| D stale-results / missed `host-change`: `room-rejoined.hostId` ignored (`GameCanvas.tsx:366-372`) → `isHost` stale after a host migration during the drop; `finishedSent` blocks a newer finished-replay refresh | **Low** | A |
| C manual `join-room` resume ignores the discriminator (`server.ts:1756`, no `match`) → manual re-join resumes the first owned seat | **Low** | C |
| Deploy `apex_pid_kind` substring match (`deploy.sh:335-349`) classifies any process carrying the script path (e.g. `less …/server.ts`) as "server" → could SIGTERM a non-server | **Low-Med** | D |
| Test quality: C/E sectests non-discriminating (pass pre-fix), B/D client halves untested; README "code-probing" claim overstated (invalid-code joins consume no bucket, `server.ts:1733-1736`); main sectest timing-sensitive under the shared 30/min rejoin budget | **Low** | E |
| Doc/cosmetic: NFS/flock-emulation caveat undocumented; no `bench:boot` npm alias | **Low** | E |

**Scope (commit separately):**

- **A. Reconnect revival completeness.**
  - Spectator rejoin into a racing room emits `raceStartPayload(room,-1)` (mirror
    the join-room spectator path) so a results-screen spectator revives. Sectest.
  - Stale-carId: a rejoin whose `carId` is from a prior race generation must not
    strand. Either the server accepts a slot-match when the carId is stale (race
    advanced) **without** breaking multi-seat disambiguation, or the client retries
    by slot on a carId-mismatch rejection. Decide and document the mechanism;
    preserve multi-seat correctness; sectest the mid-race-drop-spanning-rematch case.
  - Reconcile `hostId` from `room-rejoined` (`onRoomRejoined` currently ignores it)
    so `isHost` is correct after a host migration during the drop; refresh a stale
    results display when a finished replay for a newer race arrives.
- **B. Reconnect UX (half-open window).** Lobby gains a retry/reconnect affordance
  on rejoin rejection (don't leave create/join disabled with only an error alert);
  GameCanvas may add bounded auto-retry/backoff before falling back to manual Retry.
  Server: clearer wording distinguishing "your seat is still connected elsewhere"
  from "not yours to resume".
- **C. Discriminator completeness.** `join-room` resume parses and applies
  `slot`/`carId` (`server.ts:1756`) so manual re-join resumes the intended car. Sectest.
- **D. Deploy pid-match tightening.** `apex_pid_kind` requires a node/tsx executable
  prefix, not just a substring path match, so a non-server process carrying the
  script path isn't killed. Test: a `sleep`/`less` carrying the path is not "server".
- **E. Test quality + docs.** Make the C/E fixes test-locked — extract the client
  decision logic to a pure helper and test it (or a lightweight harness); the C/E
  checks must fail when their fix is reverted. If a browser harness is out of scope,
  extract + test the pure logic and say so. Correct the README "code-probing" claim
  (or throttle invalid-code joins). Reduce main-sectest timing sensitivity under the
  shared rejoin budget (isolate per-test-server budgets / raise caps for dense
  reconnect sections). Document the NFS/flock-emulation caveat; add a `bench:boot`
  npm alias.

**Acceptance:** spectator-on-results revives; mid-race-drop-spanning-rematch reconnect
lands in the new race (no stale-carId loop); Lobby rejected-rejoin has a retry path;
manual join resumes the intended car; deploy doesn't kill non-server path-carriers;
C/E tests discriminating; full suites green; **manual two-tab network-kill +
spectator-reconnect attestation recorded** (the Phase 6 manual pass was never recorded).

> **Handoff prompt — Phase 8 (P3)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read FOLLOWUP_PLAN.md,
> Phase 8, in full — authoritative scope. Requires Phases 6-7 merged (HEAD at
> plan time 38ef1b8; simtest 295 PASS, sectest/socktest/soak PASS, /health
> lock=flock). Work from current HEAD. No security holes remain; this is
> reconnect robustness/UX + test/doc hygiene.
>
> Do Phase 8 only, as separate commits:
> A) Reconnect revival: (1) spectator rejoin into a RACING room must emit
>    raceStartPayload(room,-1) like the join-room spectator path (server.ts
>    ~:1874-1876 vs :1776,1788) so a results-screen spectator revives. (2) Fix the
>    stale-carId strand: a mid-race drop spanning rematch+start sends an old carId
>    (GameCanvas ~:347) and is rejected; Retry loops forever. Accept a slot-match
>    when the carId is from a prior race generation WITHOUT breaking multi-seat
>    disambiguation, or retry by slot on carId-mismatch — decide/document, keep
>    multi-seat correct, add a sectest. (3) Reconcile hostId from room-rejoined
>    (GameCanvas onRoomRejoined ~:366 ignores it) and refresh stale results on a
>    newer finished replay.
> B) Half-open-window UX: Lobby (~:128) leaves a rejected rejoin stuck (error
>    alert, disabled create/join, no retry) — add a retry/reconnect affordance;
>    GameCanvas may add bounded auto-retry/backoff. Server: clearer wording for a
>    live-owned seat (~:1885) vs "not yours".
> C) join-room resume (~:1756) must parse+apply slot/carId so manual re-join
>    resumes the intended car. Sectest.
> D) deploy.sh apex_pid_kind (~:335-349): require a node/tsx executable prefix,
>    not a substring path match, so a non-server carrying the script path isn't
>    SIGTERMed. Add a test (sleep/less carrying the path is not "server").
> E) Test quality + docs: make the Phase-6 C/E fixes test-locked (extract pure
>    client decision logic and test it, or a lightweight harness; the checks must
>    fail when reverted — currently they don't). Correct the README "code-probing"
>    claim (invalid-code joins consume no bucket) or throttle them. Reduce main
>    sectest timing sensitivity under the shared 30/min rejoin budget. Document
>    the NFS/flock-emulation caveat; add a bench:boot npm alias.
>
> Constraints: keep the rejoin ack-gate, lobby grace, flock lock, and S4 protocol
> intact; additive fields only. Do not weaken the SECURITY-1 throttle. The
> link-fallback microscopic TOCTOU is plan-sanctioned (flock primary eliminates
> it) — leave it. SECRET RULE: never print/commit the ADMIN_TOKEN value or hash.
> Verify: typecheck, test:sim, build, live test:server, socktest, test:soak. Then
> perform and RECORD a manual two-tab network-kill + spectator-reconnect pass
> (attestation in OPERATIONS.md or a test note) — the Phase 6 manual pass was never
> recorded. Report each part landed/partial with evidence and any new fields.
> ```

---

## Backlog (recorded, not phased — revisit on evidence/decision)

- **Editor keystroke latency:** the real per-keystroke memo is `fullValidation`
  (~94 ms), over the stated 50 ms budget; only the benchmarked `validateTrack`
  subset (36 ms) is within. Debounce the validation memo or split spline/physics
  out of the per-keystroke path. Transparently disclosed in Phase 5; UX polish.
- **Legacy `chicane-curved` 'L' shape:** the Phase-5 sway fix changes forward
  geometry of that legacy piece vs the `LEGACY_CATALOG` "race identically" promise
  (officials/templates unaffected; saved user tracks with it shift ~1.6 u). Decide:
  accept + document, or version-gate old saves. Product decision, not a bug fix.
- **`adminToken` XSS blast radius:** the bearer admin credential persists in
  localStorage; a real fix needs session-bound admin auth (httpOnly cookie /
  short-lived token) — a larger design change. The legacy ownerId-as-token
  fallback also remains (removing it needs a migration for legacy admin clients).
- **Phase 3 minors:** silent load-time mint-prune shows no toast; `Math.random`
  survives only in the no-crypto last resort; server imports `MAX_DRIVER_NAME`
  via a `save.ts` re-export rather than `shared/championship.js` (no cycle, smell).

## Explicitly unchanged (carry forward — do not do in these phases)

- Rejected: paused-lease changes (#7 refuted), `Infinity` curvature, throwing
  `catalogByKey`, removing StrictMode / adding GameCanvas effect deps, removing
  `allowScripts`, plan-only `polylineLength`, snapshot-serialising
  `stats/isAI/contactCooldowns`.
- Backlog from earlier plans: audio generation token, `sampleAtInto`, bundle
  code-splitting, key remapping/zoom lock, delta broadcast protocol, compiled
  server build.
- The rotation gate is closed; do not re-open it. Re-verify only on a future
  rotation via `scripts/ops-checklist.sh`.
