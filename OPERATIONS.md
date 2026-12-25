# Operations checklist

Actionable runbook for the deployment host. Detail and rationale live in
`README.md` (Operations sections); this file is the checklists. The game
server is `apexslots.service`, bound to `127.0.0.1:3001` behind the local
proxy; data dir defaults to `<repo>/server-data` (`APEX_DATA_DIR` overrides,
relative values resolve against the repo root).

Run the rotation checklist with the companion script (Layer 1 automated with
pass/fail detection; Layers 2–3 prompted where a human is required):

```sh
sudo bash scripts/ops-checklist.sh                 # full checklist, interactive
sudo bash scripts/ops-checklist.sh --metadata-only # Layer 1 only (automation)
```

It never reads or prints the token; exit codes: 0 verified, 1 a check failed,
2 incomplete (human steps skipped).

**Secret rule:** the `ADMIN_TOKEN` value is never printed, pasted into chat,
committed, or copied into artifacts. Verify by metadata and behavior only;
record attestations without the value or its hash.

---

## Admin-token rotation — verification

Rotation is an operator step. "Confirmed working" is layer 2; the gate is
**verified** only when all three layers pass and layer 3 is recorded.

### Layer 1 — host metadata (no secret exposed)

- [ ] Env file is root-only, outside the repo:
      `stat -c '%a %U %n' /etc/apexslots/apexslots.env` → `600 root`
- [ ] Unit references it and carries **no** inline secret:
      `grep -n ADMIN_TOKEN /etc/systemd/system/apexslots.service`
      → only `EnvironmentFile=-/etc/apexslots/apexslots.env`,
      never `Environment=ADMIN_TOKEN=…`
- [ ] Service active and healthy:
      `systemctl is-active apexslots.service` → `active`;
      `curl -fsS http://127.0.0.1:3001/health` → `200`, `"ready":true`
- [ ] A valid-length token actually loaded (server logs only when it didn't):
      `journalctl -u apexslots.service -b | grep -c 'ADMIN_TOKEN unset/short'` → `0`
- [ ] Repo/artifacts clean: `deploy-out/apexslots.env.example` is `<redacted>`;
      no tracked file contains a literal token (fixtures/variables only)

> Token must match `^[A-Za-z0-9-]{8,128}$` (`openssl rand -hex 32` qualifies);
> a malformed/short token silently disables admin (the `unset/short` log).

### Layer 2 — functional new/old test (operator browser)

Admin is decided by `sha256(presented) === sha256(env ADMIN_TOKEN)`
(`server/server.ts`), so rotation is proven when the new token matches and
the old one no longer does. Set **`adminToken`**, never `ownerId`
(console snippet: `README.md` admin-token section).

- [ ] New token, admin profile: set `adminToken`, reload → Track Hub shows the
      admin row (Approve / Reject / Hide / Unhide / Purge) on server tracks
- [ ] Own tracks still `mine` under an **unchanged `ownerId`** (personal
      publishing/seat identity preserved)
- [ ] One real moderation action succeeds with the new token (e.g. approve a
      pending track)
- [ ] Old token, **separate** browser profile: set `adminToken` to the old
      value, reload → **no** admin controls
- [ ] If a legacy client had overwritten `ownerId` with the token: original
      `ownerId` restored from the pre-change backup

### Layer 3 — record the attestation

- [ ] Add a row to the Rotation log below (date, host, results). No token
      value, no token hash.

### Rotation log

| Date (UTC) | Host | L1 metadata | L2 new admin | L2 old rejected | ownerId intact | Operator |
|---|---|---|---|---|---|---|
| 2026-12-25 | turbo.trans.am | pass | pass | pass | yes | d0gZpAw |
| _yyyy-mm-dd_ | _hostname_ | pass/fail | pass/fail | pass/fail | yes/no | _name_ |

---

## Routine ops checks

### Health

- [ ] `curl -fsS http://127.0.0.1:3001/health` → `200`, `"ready":true`
- `503 reason:"save-failing"` → a write is failing (disk/permissions/fsync);
      writer retries every 2 s, recovers on next good write. Check disk space
      and data-dir permissions.
- `503 reason:"registry-unavailable"` → load blocked or quarantine failed;
      inspect `server-data/` for `.corrupt-*` / `.invalid-*` files (preserved,
      never auto-deleted).
- `pendingValidation > 0` → loaded tracks still being geometry-checked
      (async, ~13–16 s at the 2000-track cap; reproduce with
      `npx tsx scripts/bench-boot.ts`); they're unavailable until done.
      Officials race immediately. Normal shortly after boot.

### Data-dir lock & pid

- [ ] Exactly one server per data dir: a second server on the same dir
      **refuses to start**. `/health` reports `"lock":"flock"` (primary) or
      `"lock":"link"` (fallback).
- **flock mode (primary, Linux with util-linux):** the lock is an `flock(2)`
      held by a coprocess chain (`flock → sh → cat`, visible in `ps`) for the
      server's lifetime. The kernel releases it on **any** death, including
      SIGKILL — a crashed server never blocks the next boot, and there is no
      stale-pid logic or PID-reuse false positive. **Never `rm server.lock`
      to "fix" a refusal while a server is running**: the refusal is real
      (another live writer). `server.lock` carries the holder pid + a
      per-boot token for operators; every save re-verifies ownership, so a
      displaced writer blocks its saves (`/health` 503) instead of clobbering.
- Stop/redeploy via the **real** pid: `kill -TERM "$(cat server-data/server.pid)"`
      (npm/tsx wrapper pids don't reliably signal the server child). Clean
      shutdown flushes the registry, then releases `server.lock` + `server.pid`.
- **link fallback (no util-linux flock, or `APEX_LOCK_FLOCK=0`):** the
      Phase-4 link-based lock with re-verified stale takeover. A dead holder's
      lock is taken over automatically on next boot. If a boot refuses citing
      a *live* pid that isn't a server (pid reuse), remove `server.lock`
      manually and restart — this manual step applies to the fallback only.
- **Filesystem caveat — keep the data dir on a LOCAL disk.** The flock
      primary assumes local-filesystem semantics. On **NFS** (and similar
      network shares) Linux emulates `flock(2)` with POSIX byte-range locks:
      crash-release then depends on the NFS server's lock/state recovery (a
      crashed client may hold the lock until the grace period expires, and
      some NFS configurations do not propagate locks between clients at all),
      so the "kernel releases it on any death" guarantee no longer holds
      verbatim. The `link(2)` fallback's atomicity is likewise not guaranteed
      on every network filesystem. Use a local disk (ext4/xfs/btrfs/…) for
      `APEX_DATA_DIR`; if a network share is unavoidable, verify `/health`
      reports `"lock":"flock"`, exercise a crash-takeover (SIGKILL the server,
      boot a replacement) before trusting it, and keep the manual-removal
      runbook step above handy.

### Deploy / redeploy (`scripts/deploy.sh`)

- [ ] Dry-run first: `sudo DRY_RUN=1 DOMAIN=… scripts/deploy.sh` — inspect
      `deploy-out/` (no inline secret; redacted env example).
- [ ] Live deploy health-checks the server **before** publishing dist; a dead
      backend fails the deploy before the site swaps.
- nohup fallback (no systemd): the redeploy stop prefers `server-data/server.pid`,
      falls back to the legacy wrapper pidfile only when absent, **verifies the
      pid is actually an apexslots server before killing** (a reused unrelated
      pid is left alone with a warning), and sweeps any orphaned real server
      processes for the same repo + data dir (pre-Phase-4 migration orphans).
- Previous unit backed up to `/var/backups/apexslots/` (0600); previous dist
      kept at `.deploy-backup/prev` for rollback.
- No-token deploy keeps any existing operator-managed env file (admins stay
      disabled if absent). Supply `ADMIN_TOKEN=…` only on the host, never in CI.

### Tests (before/after changes)

- [ ] `npm run typecheck && npm run test:sim && npm run test:client && npm run build`
- [ ] With a live server: `npm run test:server`, `npx tsx scripts/socktest.ts`
- [ ] `npm run test:soak` (self-spawns a throwaway server)
- Editor latency spot-check: `npx tsx scripts/bench-editor-latency.ts`
- Boot bench (parse+sanitize + full-validation at the 2000-track cap):
      `npm run bench:boot` (or `npx tsx scripts/bench-boot.ts`)

---

## Phase 8 manual reconnect attestation (two-tab network-kill + spectator-reconnect)

| Date (UTC) | Host | Operator | Client | Server |
|---|---|---|---|---|
| 2026-12-25 | dev host (loopback) | opencode (Phase 8) | Chrome ×2 tabs via `browse`, Vite dev `:5173` | `npm run server` `:3001`, `/health` `lock:"flock"` |

**Setup.** Two tabs of the same browser profile (so both share one `ownerId` —
this also exercises the same-owner multi-seat discriminator). Tab A hosts;
tab B joins as driver or spectator. Rooms raced: `JMNCHY`, `294KPE`, `UN74WB`.

**Network-kill method (finding).** CDP offline emulation (`browse.emulate
offline:true`) sets `navigator.onLine=false` but does **not** sever an already
established socket.io WebSocket — the tab kept receiving broadcasts. A faithful
drop therefore closes the tab's socket.io WebSocket directly (captured in the
page's main world via a `WebSocket.prototype.send` hook), optionally combined
with offline emulation to block the auto-reconnect and sustain the drop.
Restore = `offline:false`; socket.io auto-reconnects and `rejoin-room` fires.

**Observed (all passed):**

1. **Driver drop + auto-reconnect (ack-gate).** Closed B's WebSocket mid-race →
   socket.io reconnected (~1–2 s), `room-rejoined` ack cleared the banner, and
   B resumed its seat (pedals back, old WS `CLOSED`, new WS `OPEN`).
2. **Sustained driver kill.** WS close + offline → banner held at
   "⚠ Connection lost — reconnecting… Your car is being driven by AI until you
   rejoin." (no solo resume; frozen prediction).
3. **Driver revival spanning rematch+start (stale-carId recovery, Part A2).**
   B killed mid-race; the race finished, A rematched and started a NEW race
   while B stayed offline. On restore, B reconnected sending its old `carId`
   (prior generation, `serverFinished=false`), was rejected, recovered by slot,
   and revived into the new race — banner cleared, racing the fresh generation,
   not stranded on stale results.
4. **Spectator-reconnect (Part A1).** B spectating mid-race, killed → banner
   "⚠ Connection lost — reconnecting… Spectating resumes when you reconnect."
   On restore, B reconnected and resumed spectating the live race (the spectator
   rejoin now carries the `race-start` revival signal; standings showed live
   FIN/L1 state, new WS open).
5. **Rematch fan-out.** A seatless spectator received `rematch-reset` and
   auto-transitioned to the spectating lobby.

**Covered by automated tests instead of a browser trigger:** the Lobby
rejected-rejoin Retry/Leave affordance and the "still connected elsewhere" vs
"not yours to resume" wording (Part B) depend on the timing-sensitive half-open
window; they are locked by `sectest` p8 B and `clienttest` (wiring + pure
logic). The stale-carId rejection contract and spectator racing/finished
revival are locked by `sectest` p8 A.

**Suites at attestation:** `typecheck` ✓ · `test:sim` 295 ✓ · `test:client` 41 ✓
· `build` ✓ · `test:server` 316 ✓ · `socktest` ✓ · `test:soak` ✓. Screenshot of
the reconnected spectator retained in the session's browser-files folder.
