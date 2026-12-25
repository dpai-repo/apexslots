# Remaining issues after Sessions 1–8 — severity-ordered fix plan

Context: `EVALUATION_AND_FIX_PLAN.md` Sessions 1–8 all landed (12 commits, HEAD `0371e48`).
Audit re-verification at HEAD: `typecheck` pass · `test:sim` **272 PASS** · `test:server`
**PASSED** (158 checks) · `socktest` **PASSED** · `test:soak` **PASSED**.
This plan covers **only the residuals** found by that audit, ordered by severity —
one phase per session, each with a copy-paste handoff prompt. Backlog items from the
previous plan (audio generation token, `sampleAtInto`, bundle splitting, key remapping,
delta broadcast protocol, compiled server) are unchanged and remain unphased.

**Standard verification for every phase** (as applicable):

```sh
npm run typecheck && npm run test:sim && npm run build
npm run server &   # then: npm run test:server ; npx tsx scripts/socktest.ts
npm run test:soak  # self-spawns a throwaway server (Phases 1, 2, 4)
```

## Residual → phase traceability

| Residual | Severity | Phase |
|---|---|---|
| Per-IP identity spoofable: server trusts first X-Forwarded-For entry (`server.ts:101-108`) while nginx appends real IP (`deploy.sh:470`) — nullifies per-IP socket caps and all per-IP rate buckets in deployed config; IPv6 rotation also bypasses | **Critical** | 1 |
| `ADMIN_TOKEN` rotation on the real host unverified (operator step from S6) | High (gate) | 1 |
| Rejoin-failure silent: client never listens for `room-rejoined`, banner clears on transport connect, client resumes solo prediction on rejection (S4-P1) | Medium-High | 2 |
| Player-car snapshot reconcile ignores new scalars (`fromLane` snap after reconnect, pit timers diverge) (S4-P8) | Medium | 2 |
| Solo-host lobby drop closes room instantly — lobby rejoin dead for 1-seat rooms (S4-P2) | Medium | 2 |
| Rematch missed while disconnected never replayed; spectator loses room context on rematch/rejoin (S4-P3/P4) | Medium-Low | 2 |
| Migrated host sees no Rematch button (stale `hostId` in results) (S4-P7) | Low-Med | 2 |
| Same-token second tab can live-takeover/kick the driving tab; multi-seat owner can resume wrong seat (S4-P5/P6) | Low-Med (security-adjacent) | 2 |
| Countdown/audio not frozen while offline (S4-P9); rejoin flips `ready=false` | Low | 2 |
| Touch/external input not cleared on blur/pause — stale lane/reset can fire, held touch throttle latches (S2) | Medium | 3 |
| Quota pruning silently diverges: storage copy pruned, UI unchanged, `persistSave` returns true — pruned custom tracks vanish on reload with no toast (S2) | Medium | 3 |
| Fresh-install `ownerId:''` paths never mint (`save.ts:66,134-136`); insecure-context `Math.random` fallback token | Low-Med | 3 |
| `App.tsx:230` preview-apply failure still silently discards bonus+round (no log) | Low-Med | 3 |
| Gamepad held-button edges re-fire on resume; `onConnectError` doesn't clear keys; toast timer not reset on repeat failure; roster `slice(0,32)` not unified | Low | 3 |
| `/health` only reflects load-time save blockage, not later save failures (S6) | Medium-Low | 4 |
| Registry load validation is structural only (no `fullValidation`); tampered geometry resurrects | Medium-Low | 4 |
| `.bak` poisoning (next save copies corrupt main over last-good), no multi-process lock, dir-fsync failure treated as success, relative `APEX_DATA_DIR` still cwd-resolved | Medium-Low | 4 |
| Nohup-fallback deploy records npm-wrapper PID — SIGTERM may never reach server child, orphan races new instance on same data dir | Medium-Low | 4 |
| `publishedListCache` unbounded between invalidations; room-cap check before detach blocks replacing own room at cap; deploy Node warn-range broader than `engines` floor | Low | 4 |
| No PR trigger, no nightly socktest, soak test not in CI, no job timeouts, unused `server.pid`, deploy not gated on server-tests job | Low | 5 |
| Editor validation now step-1 per keystroke — latency on 200-piece track unmeasured (S3-A4) | Low | 5 |
| Straight-sway `reverseTrack` walk doesn't retrace (test excludes it) — intended semantics undecided (S3-P11) | Low | 5 |
| `ANALYSIS_REPORT.md`, `EVALUATION_AND_FIX_PLAN.md` still untracked | Low (housekeeping) | 5 |

---

## Phase 1 — P0: Proxy-IP trust & secret-rotation gate (Critical)

**Goal:** per-IP admission control actually works behind the deployed proxy; the admin secret is verified rotated.

**Scope:**
- `clientIpOf` (`server/server.ts:101-108`): when `APEX_TRUST_PROXY` is on, derive the client IP from the hop the *local proxy* set — prefer `X-Real-IP` if the generated nginx config sets it (`deploy.sh:469` sets it; Apache snippet `:369-370` doesn't — add it or take the **last** XFF entry), never the first. If neither is trustworthy, fall back to the socket remote address and document that proxied clients then share the proxy's bucket.
- Aggregate IPv6 identities by /64 for bucket/slot accounting (decision point: document privacy/rotation trade-off in code comment).
- Add a rejoin-attempt rate limit per IP+socket in the `rejoin-room` handler (`server.ts:1078` area) — after the IP fix, this is meaningful; token guessing against low-entropy custom tokens (`tokenHash` accepts any 8–128 chars, `:255-257`) should be throttled.
- Review cap values against shared-NAT reality (current: 24 sockets/IP, 30/min buckets): keep env-overridable (`envCap`, `:32-42`), document chosen defaults and reasoning in README ops section if changed. Do not blindly raise.
- **Operator step (stop-point, not agent work):** rotate `ADMIN_TOKEN` on the host, install `/etc/apexslots/apexslots.env` `0600`, restart service, confirm new token works as admin in TrackHub and the old token no longer does. Agent verifies only metadata (file perms, unit contents, absence of inline secret) — never prints or handles the token value.
**Acceptance:** sectest/soak case: rotating spoofed first-XFF entries no longer resets buckets or socket slots; legitimate proxied clients get stable per-IP identity; IPv6 rotation within a /64 shares one bucket; operator rotation checklist confirmed done (evidence recorded without the secret).

> **Handoff prompt — Phase 1 (P0)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> REMAINING_ISSUES_PLAN.md, Phase 1, in full — authoritative scope. HEAD at
> audit time: 0371e48 (Sessions 1-8 landed; simtest 272 PASS, sectest/socktest/
> soak all PASS). Work from current HEAD.
>
> Do Phase 1 only — this is the security gate for public exposure:
> 1) Fix clientIpOf (server/server.ts ~:101-108). It currently trusts the FIRST
>    X-Forwarded-For entry, but the generated nginx config APPENDS the real
>    client IP ($proxy_add_x_forwarded_for, scripts/deploy.sh ~:470), so the
>    first entry is attacker-controlled and every per-IP cap/bucket is spoofable
>    in the deployed config. Use the proxy-set hop instead: prefer X-Real-IP
>    where the deployed proxy sets it (add it to the Apache snippet if needed),
>    otherwise the LAST XFF entry under APEX_TRUST_PROXY; never the first.
>    Aggregate IPv6 identities by /64 for bucket/slot accounting, with a code
>    comment recording the trade-off. Add a per-IP+socket rate limit to the
>    rejoin-room handler (~server.ts:1078).
> 2) Review the per-IP cap values (24 sockets/IP, 30/min buckets) against
>    shared-NAT use; keep them env-overridable and document defaults/reasoning.
>    Do not raise limits blindly.
> 3) Extend sectest/soaktest: spoofed rotating XFF must NOT reset buckets or
>    socket slots; missing/proxied headers behave as documented.
>
> STOP-POINT (operator-only, do not improvise): rotating ADMIN_TOKEN on the
> host and installing /etc/apexslots/apexslots.env (0600). You must never
> print, read aloud, commit, or copy the token value. You may verify metadata
> only (stat perms, unit has EnvironmentFile and no inline secret, /health ok).
> When rotation is due, stop and tell the operator exactly which host commands
> to run, then resume verification after they confirm.
>
> Verify: typecheck, test:sim, build, live test:server, socktest, test:soak.
> Report: identity rule implemented per proxy type, cap values kept/changed and
> why, and token-rotation status (done by operator / still pending).
> ```

## Phase 2 — P1: Online edge correctness (rejoin/rematch failure paths)

**Goal:** every failure/edge path of the S4 protocol degrades visibly instead of stranding or silently diverging the player.

**Scope:**
- **Rejoin acknowledgement:** client waits for `room-rejoined` (or an error) before clearing the offline banner/`frozenOffline`; add an unfiltered connection-error surface in `GameCanvas`/`RaceScreen`; ack timeout → stay bannered with a retry/back-to-lobby path. (Today `GameCanvas.tsx:273-277` clears on transport connect and nobody listens for the ack.)
- **Player-car reconcile:** copy the S3 snapshot scalars (`fromLane, deslotTimer, pit*`) in the player-car field-by-field reconcile (`GameCanvas.tsx:311-329`), matching `applySnapshotCar` behaviour for remote cars.
- **Lobby grace:** don't close a lobby/finished room the instant the last socket drops — retain for a short grace window (e.g. 60 s, cancellable on join/rejoin, counted against room caps), so solo-host lobby rejoin works.
- **Rematch replay:** record pending rematch-reset state on the room; `emitResumePayloads` replays it to a rejoining client; `GameCanvas`/`RaceScreen` also handles `room-joined`/`lobby` revivals while sitting on results.
- **Spectator context:** seatless clients auto-transitioned by rematch/rejoin land in the room's lobby state (not create/join UI) — minimal mechanism (allow seatless `request-lobby` by code, or carry room code+track into Lobby).
- **Migrated host:** broadcast current `hostId` on migration in finished state (or re-emit race-finished payload on rejoin) so the new host sees the Rematch button; client updates from it.
- **Same-token/multi-seat guards:** `rejoin-room {spectator:true}` (or a spectating tab) must never live-takeover a driven seat; add an optional seat discriminator (`slot`/`carId`) to the rejoin payload and validate it when present, so a multi-seat owner resumes the intended car.
- **Freeze completeness:** countdown/`sim.start()` and engine audio don't fire while `frozenOffline`; `onConnectError` clears latched keys; preserve `ready` on same-seat lobby resume (or re-ready automatically).
**Acceptance:** sectest cases for rejected rejoin (banner stays, no solo drive), rematch-while-offline replay, migrated-host rematch, spectator-tab no-kick, wrong-seat rejection; manual two-client network-kill test.

> **Handoff prompt — Phase 2 (P1)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> REMAINING_ISSUES_PLAN.md, Phase 2, in full — authoritative scope. Requires
> Phase 1 merged (rejoin rate limiting builds on trustworthy client IPs);
> work from current HEAD.
>
> Do Phase 2 only (S4 edge paths in server/server.ts, src/game/GameCanvas.tsx,
> src/screens/RaceScreen.tsx, src/screens/Lobby.tsx):
> - Acknowledge rejoin: client must wait for room-rejoined (or error/timeout)
>   before clearing the offline banner and unfreezing the local sim. Today it
>   clears on transport connect and never listens for the ack — a rejected
>   rejoin silently resumes solo prediction. Fix that first.
> - Copy the S3 snapshot scalars (fromLane, deslotTimer, pit*) in the
>   player-car reconcile in GameCanvas (~:311-329) to match applySnapshotCar.
> - Lobby grace: retain a lobby/finished room briefly (tens of seconds,
>   cancellable) after the last disconnect instead of closing instantly.
> - Replay pending rematch-reset to rejoining clients; give spectators their
>   room context on rematch/rejoin instead of Lobby create/join UI.
> - Broadcast hostId changes on migration in finished state so the new host
>   gets a working Rematch button.
> - Guards: spectator rejoin never live-takes-over a driven seat; add an
>   optional slot/carId discriminator to rejoin-room and validate it.
> - Freeze countdown start and engine audio while frozenOffline; clear keys
>   on connect error; preserve ready state on same-seat lobby resume.
>
> Keep the happy-path protocol from S4 intact (same events where possible;
> any new fields additive). Add sectest cases for each bullet: rejected
> rejoin, rematch-while-offline replay, migrated-host rematch, spectator
> no-kick, wrong-seat rejection.
> Verify: typecheck, test:sim, build, live test:server, socktest, test:soak,
> plus a manual two-browser network-kill/rejoin/rematch pass. Report each
> bullet landed/partial with evidence.
> ```

## Phase 3 — P2: Silent data/input loss in the client

**Goal:** no silent divergence between what the UI shows and what is persisted; external/touch/gamepad input obeys the same blur/pause rules as the keyboard.

**Scope:**
- **Touch/external input:** clear `externalInput` lane/reset queues and RaceScreen `heldRef` throttle/brake on `blur`/`visibilitychange`/pause-entry (extend `clearLatchedInput`, `GameCanvas.tsx:192-208`); release touch holds via the same pointer-cancel paths already used.
- **Gamepad edges:** resync `prevPadButtons` on blur/pause/resume so a button held through the hidden period doesn't re-fire as a fresh press.
- **Pruning divergence (data loss):** `persistSave` pruning currently mutates only the storage copy and returns `true`. Fix: return the pruned save (or a prune report) and have `App` adopt it as state; toast whenever anything is pruned, naming custom-track loss distinctly from ghost pruning; prune ghosts by recency (add/record an updated timestamp on ghost write; migrate missing = oldest) instead of insertion order.
- **ownerId mint paths:** mint a candidate on the fresh-install (`!raw`) and `getItem`-throws paths too, retained in memory until the first successful persist (existing candidate logic); replace the `Math.random` insecure-context fallback with `crypto.getRandomValues` minting where available, ephemeral candidate otherwise.
- **Silent GP discard:** `App.tsx:230` preview-failure `return 0` gets the same bonus+log treatment as the mapped-failure path (`:224-228`); audit the inner-vs-preview mismatch (`:231-241`) so bonus/purse are only credited when actually applied.
- **Nits:** reset the save-failure toast timer on repeat failures (`App.tsx:73-77`); unify roster name `slice(0,32)` in `championship.ts` to the single name-limit constant (find a shared home that doesn't create an import cycle).
**Acceptance:** touch held across Alt-Tab doesn't throttle on refocus; pause-queued touch lane-change doesn't fire; quota-fit persist leaves UI == storage (reload shows exactly what UI showed, with a toast if anything was pruned); first-session fresh install has a working ownerId after first successful save; GP preview-failure path credits bonus with a log line.

> **Handoff prompt — Phase 3 (P2)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> REMAINING_ISSUES_PLAN.md, Phase 3, in full — authoritative scope. Requires
> Phases 1-2 merged; work from current HEAD.
>
> Do Phase 3 only (client silent-failure paths):
> 1) Input parity: extend GameCanvas clearLatchedInput to the external/touch
>    input (pending lane/reset queues and RaceScreen heldRef throttle/brake)
>    on blur, visibilitychange and pause-entry. Resync gamepad prevPadButtons
>    on blur/pause/resume so held buttons don't re-fire. Clear keys on
>    socket connect error.
> 2) Pruning divergence (src/store/save.ts + App.tsx callers): persistSave's
>    quota pruning must not silently diverge from in-memory state. Return the
>    pruned save/report, adopt it in App state, and toast whenever entries are
>    pruned — custom-track loss must be called out distinctly (user tracks are
>    not regenerable). Prune ghosts by recency, not insertion order (record an
>    updated timestamp on ghost write; missing timestamp = oldest).
> 3) ownerId: mint candidate also on fresh-install and getItem-throws paths,
>    retained until first successful persist; replace the Math.random fallback
>    with getRandomValues minting where available.
> 4) GP silent discard: give the App.tsx preview-failure return the same
>    bonus+log treatment as the mapped-failure path; audit the
>    inner-vs-preview mismatch so bonus/purse credit only when actually applied.
> 5) Nits: save-toast timer resets on repeat failure; unify championship
>    roster name slicing to the single name-limit constant (shared home, no
>    import cycle).
>
> Constraints: keyboard blur/pause behaviour from S2 already works — extend it,
> don't rewrite it. Keep persistSave's boolean-ish contract compatible for
> non-UI callers or update all callers (grep them). Add simtest coverage for
> pruning-adoption and ownerId candidate paths where the logic is pure.
> Verify: typecheck, test:sim, build; manual quota-exhaustion check (fill
> localStorage, save, reload — UI and storage must agree, toast shown).
> Report each bullet landed/partial with evidence.
> ```

## Phase 4 — P3: Ops durability & observability leftovers

**Goal:** registry persistence and health reporting stay truthful after boot, under failure, and across restarts.

**Scope:**
- **Ongoing save health:** track last-save-error state in the server; `/health` returns 503 when saves are currently failing (clears on next success), not just load-time `saveBlocked` (`server.ts:596-610`, `:447-449`).
- **Load validation:** run `fullValidation` on registry load (or a bounded equivalent) and quarantine geometrically invalid entries like corrupt ones; measure boot cost at the 2,000-track cap and record it — if too slow, validate asynchronously with tracks unavailable until checked, and say so in the commit.
- **`.bak` poisoning:** only rotate `.bak` from a state known-good (e.g. copy main→bak only after main parses/validates, or keep a second generation); externally corrupting main then saving must not destroy last-good.
- **Multi-process safety:** exclusive lock file on `APEX_DATA_DIR` (pid + stale detection) refusing a second writer, or explicitly document/enforce single-process and fail start when the lock is held.
- **Write-path honesty:** directory-fsync failure propagates as a save error (feeds `/health`); clean up stranded `.bak.tmp-` files; resolve a relative `APEX_DATA_DIR` against the repo root, not cwd (or require absolute + warn).
- **Nohup fallback SIGTERM:** deploy fallback path records the real server PID (launch node/tsx directly rather than via the npm wrapper, or have the server write its own pidfile) so redeploy kills reach the child and no orphan races the new instance on the same data dir.
- **Bounds:** cap/evict `publishedListCache` (`server.ts:472-480`); room-cap check accounts for replacing your own room at cap (net-count logic); align deploy Node warn-range with `engines` floor (`^22.12`).
**Acceptance:** disk-failure injection flips `/health` to 503 and back; corrupt-main-then-save preserves `.bak`; second server process on same data dir refuses/arbitrates; nohup redeploy leaves exactly one server; boot time at cap recorded.

> **Handoff prompt — Phase 4 (P3)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> REMAINING_ISSUES_PLAN.md, Phase 4, in full — authoritative scope. Requires
> Phases 1-3 merged; work from current HEAD.
>
> Do Phase 4 only (server persistence/ops leftovers in server/server.ts and
> scripts/deploy.sh):
> - /health must reflect ONGOING save failures, not just load-time blockage:
>   track last-save-error state, 503 while saves fail, clear on next success.
> - Registry load: run fullValidation (or a measured bounded equivalent) and
>   quarantine geometrically invalid entries; record boot cost near the
>   2000-track cap in your report.
> - Stop .bak poisoning: never overwrite the last-good backup from an
>   unvalidated state; an externally corrupted main + a subsequent save must
>   leave .bak intact.
> - Multi-process safety: exclusive lock on APEX_DATA_DIR (pid + stale
>   detection) so a second server cannot clobber the registry; relative
>   APEX_DATA_DIR resolves against repo root, not cwd.
> - Write honesty: directory-fsync failure = save failure (feeds /health);
>   clean stranded .bak temp files.
> - Nohup fallback in deploy.sh: record the real server PID (bypass the npm
>   wrapper or server-written pidfile) so redeploy SIGTERM reaches the child —
>   no orphaned server racing the new one on the same data dir.
> - Bounds/nits: cap or evict publishedListCache; net-count the room cap when
>   a socket replaces its own room; align deploy Node warn-range with engines.
>
> Preserve S6 guarantees (serialized unique-temp writes, fsync, quarantine,
> SIGTERM flush) — extend, don't redesign. Add sectest/soak coverage for:
> health flips on save failure, corrupt-main+.bak survival, lock refusal.
> Verify: typecheck, test:sim, build, live test:server, socktest, test:soak.
> Report boot-time measurement and each item landed/partial.
> ```

## Phase 5 — P4: CI completeness, editor latency, geometry residual & docs

**Goal:** close the low-severity tail: CI actually runs everything, step-1 validation is measured, sway semantics are decided, docs are committed.

**Scope:**
- **CI (`pages.yml`):** add `pull_request` trigger; nightly `socktest` via `schedule` (UTC cron, dispatch kept); add a `soak` job (`npm run test:soak`, self-spawns its server); `timeout-minutes` on the server-test job; use the written pidfile for teardown (drop reliance on `pkill`); gate the Pages `deploy` job on `build` + server-tests (socktest stays non-gating).
- **Docs housekeeping:** commit `ANALYSIS_REPORT.md`, `EVALUATION_AND_FIX_PLAN.md`, and this plan if still untracked (verify content is the final versions first).
- **Editor latency:** benchmark `validateTrack` (now step-1 `findCrossings`) per keystroke on a 200-piece track; record numbers. If over budget (~16 ms/frame is the wrong bar for a memoised validation — use a stated budget, e.g. <50 ms), add a broadphase grid for the validation gate or debounce the validation memo; editor *display* crossings stay step-2.
- **Sway retrace:** investigate `walkSequence` sway construction vs `reverseTrack`'s flip. Either make reversed sway walks retrace (property test for every kind, no exclusions) **or** — if mirroring is the intended player-facing semantics — state that decision explicitly in code/test names and docs instead of a silent test exclusion. If the evidence is ambiguous, stop and report the finding with a recommendation rather than guessing product semantics.
**Acceptance:** PRs run sim+server CI; nightly socktest schedule exists; soak runs in CI; benchmark numbers recorded (and fix landed if over budget); sway property test passes unexcluded or the exception is explicitly documented/decided; docs committed; full suites green.

> **Handoff prompt — Phase 5 (P4)**
> ```text
> You are working in /home/dpai-repo/projects/apexslots. Read
> REMAINING_ISSUES_PLAN.md, Phase 5, in full — authoritative scope. Requires
> Phases 1-4 merged; work from current HEAD.
>
> Do Phase 5 only (low-severity tail):
> 1) CI (.github/workflows/pages.yml): add pull_request trigger; nightly
>    socktest via schedule cron (keep workflow_dispatch); add a soak job
>    (npm run test:soak); timeout-minutes on server-tests; teardown via the
>    pidfile instead of pkill; gate the Pages deploy job on build +
>    server-tests (socktest stays non-gating by design).
> 2) Docs: commit ANALYSIS_REPORT.md, EVALUATION_AND_FIX_PLAN.md and
>    REMAINING_ISSUES_PLAN.md if still untracked (confirm final content first).
> 3) Editor latency: benchmark validateTrack on a 200-piece track (step-1
>    findCrossings now runs per keystroke through the validation memo). Record
>    timings. Only if over a stated budget, optimise (broadphase grid for the
>    validation gate, or debounced validation) — display crossings stay step-2.
> 4) Sway geometry: investigate why straight-sway pieces don't retrace under
>    reverseTrack (simtest currently excludes them). Either fix the geometry so
>    the all-kinds retrace property holds with no exclusions, or — only with
>    clear evidence mirroring is intended — document that decision in code,
>    test names and README. If ambiguous, STOP on this item and report a
>    recommendation instead of guessing.
>
> Verify: typecheck, test:sim, build, live test:server, socktest, test:soak.
> For CI changes, validate the workflow YAML (e.g. actionlint if available, or
> a local parse) and note that real CI confirmation happens on push/PR.
> Report: benchmark numbers, sway outcome (fixed / documented / escalated),
> and docs committed hashes.
> ```

---

## Explicitly unchanged (backlog & rejected — do not do in these phases)

- **Backlog:** audio generation token (#11, only if reproduced), `sampleAtInto` perf refactor (profiling-gated), bundle code-splitting, key remapping/AZERTY + zoom lock, delta broadcast protocol, compiled-server build. Revisit only on new evidence (scale, device targets, reproduced symptoms).
- **Rejected:** paused-lease changes (#7 refuted), `Infinity` curvature, throwing `catalogByKey`, removing StrictMode or adding GameCanvas effect deps, removing `allowScripts`, plan-only `polylineLength`, snapshot-serialising `stats/isAI/contactCooldowns`.
- **Accepted residual:** editor autosave can lose the last <300 ms of edits on a hard crash/power loss (pagehide flush covers tab-close; per-keystroke sync writes were the previous behaviour and are not being restored).
