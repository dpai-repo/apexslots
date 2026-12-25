# Apex Slots: Web Edition 🏎️

A browser-based, **physics-driven digital slot car racing game** — the tactile
feel of Scalextric/Carrera on your wooden table, with real-time multiplayer
and a community track editor. Built to the game design specification:
spline-bound slot physics, grip-based deslotting, lane changers, a
snap-to-grid editor with automated validation, an authoritative multiplayer
server, and a tabletop "macro photography" art direction.

## Quick start

```bash
npm install
npm run server   # authoritative game server on :3001 (terminal 1)
npm run dev      # Vite dev client on :5173     (terminal 2)
```

Open <http://localhost:5173>. The client proxies `/socket.io` to the game
server in dev. No server? The lobby detects it and offers offline AI racing.

Production build (client only; serve `dist/` and run the server separately,
pointing the client at it):

```bash
npm run build
VITE_SOCKET_URL=https://your-game-server.example.com npm run build
```

**GitHub Pages:** `.github/workflows/pages.yml` builds and deploys `dist/` on
every push to `main` (relative asset paths, `base: './'`). The static site
plays fully offline (Quick Race / GP / Time Trial / Editor / Hub). For
multiplayer + Hub sharing from Pages, deploy `server/server.ts` anywhere
(e.g. a small VPS or Fly.io) and set the repo variable `VITE_SOCKET_URL` to
its URL; the workflow passes it into the build. Published Hub tracks persist
server-side as JSON in `server-data/published-tracks.json`.

## How to play

| Input | Action |
|---|---|
| `W` / `↑` (hold) | Analog throttle trigger |
| `S` / `↓` | Brake |
| `Space` / `A` / `D` | Change lane — **only** inside yellow lane-changer zones |
| `R` | Reset now after deslotting (+3 s penalty) — or wait 3 s for a free auto-reset |
| `C` | Camera cycle: broadcast → chase → driver → leader → table → cinematic → reverse |
| `V` | Chase camera (return from any camera; chase is also the race-start default) |
| `Esc` / `P` | Pause |
| Touch | On-screen GAS / BRAKE / LANE / RESET buttons |

**Grip is the whole game.** Each car computes lateral demand `v²·κ` against
its grip limit on the spline. The GRIP meter in the HUD shows how close you
are — exceed it for more than a moment and you **deslot**: the car tumbles
off the table and you lose time. Full throttle everywhere is a guarantee to
crash in the first hairpin, exactly like the real thing.

## Default circuits (a progression)

Official tracks escalate from gentle to technical, labelled by difficulty:

1. **Doubled Oval** (Beginner) — folded oval, gentle sweepers, bridge on the way home.
2. **Ram GP** (Easy) — compact player-built club racer with banked sweepers.
3. **Plan 1** (Easy) — the guide's opening layout, faithfully rebuilt piece for piece.
4. **Lamikaya GP** (Medium) — the Kyalami layout (guide Plan 35/3): flowing sweepers and hairpins.
5. **Banks GP** (Technical) — six banked curves flex to close the loop (elastic closure, below).
6. **Lollipop Loop** (Technical) — long oval with a loop-the-loop circle and a bridge return.
7. **Paperclip Chicane** (Expert) — dented paperclip: banked kink up top, assembled chicane in the dent.

Community-seeded circuits in the Hub include **Chicane Forest** and
**Tarndanya GP** (player-built), plus Neon Docks and Hairpin Falls.

Cornering uses a **friction circle** with per-lane curvature (the inside
lane really is tighter than the outside): braking or hard throttle spends
longitudinal tyre force and shrinks the lateral grip available mid-corner,
so brake *before* turn-in and **lift off** to save a slide — panic-braking
mid-slide snaps the tail out. Past ~80% of the limit the car develops a
**slip angle** (visible nose-in yaw, DRIFT chip, tyre shriek) and excess
lateral impulse accumulates as deslot energy: slight over-entry is a
recoverable drift, full-throttle hairpin entry deslots almost instantly.
Banked curves carry a real banking bonus (10° physical banking, plus a
little extra when elastic flex has bent them tighter). Below ~11 u/s the
guide pin carries part of the lateral load (low-speed pin assist), so
crawling through hairpins isn't a trap, and lifting off unwinds deslot
energy twice as fast between linked corners. AI drivers brake
before corners and lift off to catch slides.

AI drivers use a fraction of their own grip limit (skill-scaled margins,
early braking, occasional overdrive mistakes) on near-player equipment, so
races are winnable with clean driving and upgrades pull ahead over time
(grip now outgrows the v² demand of the top-speed gains, so upgraded cars
genuinely carry more corner speed). In pit-rule
races the AI brakes *before* the zone to the limit (compliant, no penalty);
one compliant pass through the pit zone satisfies the rule for the whole
race, and failing every pass (or never slowing) costs a single +5 s penalty
assessed once at the finish.

## Race modes

- **Quick Race** — 2–5 laps vs AI (2–6 racers) on official or your tracks.
- **Grand Prix** — longer race, weather grip multipliers (Wet ×0.78,
  Storm ×0.62) and, on tracks with a pit lane, the **pit rule**: complete one
  compliant pass through the blue pit zone at or below the speed limit at any
  point in the race; failing every pass costs a single +5 s penalty at the finish.
- **Time Trial** — solo against the clock (end the session any time from the
  pause menu); your best lap is stored as a translucent **ghost** you chase
  on the next run.
- **Custom Track** — anything from the Track Hub or the editor.
- **Multiplayer** — private rooms (6-digit codes), quick-match that drops
  you into an open lobby or auto-starts a race, and **spectator joins**
  mid-race with unlimited viewers.

## Track Editor & Hub

The editor is modelled on real plastic slot-track sets: tracks are a
**head-to-tail sequence of catalog pieces**, snapped together like physical
sections. The catalog (plain functional descriptors, no brand names) has:

- **Straights** — Straight, Starting Straight, Half, Quarter, and Short pieces.
- **Curves** — Inner (Radius 1), Standard (Radius 2), Outer (Radius 3), their
  half pieces, the 90° Double Inner, and the 60° **Banked Curve** (10°
  banking = real extra grip in the physics).
- **Specials** — the **Changeover** track (lane-change crossover). Chicanes
  are built by players from standard curve/straight assemblies, as in the
  guide's plans. Wherever the centreline crosses itself, the later strand
  is **automatically elevated as a bridge** — no ramp pieces needed
  (validation checks bridge clearance per crossing). Legacy pieces
  (pit lane, ramps, Radius 4, …) still load from older saved tracks.
  Part numbers from the reference catalog (e.g. C151 for the Standard Curve)
  appear in piece tooltips; piece names stay generic descriptors.

The palette is a searchable, collapsible tile grid (no scrolling hunts).
Hover a catalog piece to see a dashed **ghost preview** where it will land;
click to place it after the selected piece. **Simple-layout templates**
(Doubled Oval, Ram GP, Lamikaya GP, Banks GP, Paperclip Chicane, Plan 1,
Lollipop Loop, Chicane Forest, Tarndanya GP) load in one click, and your working layout
autosaves as a draft. The **Build Order** strip
below the canvas mirrors the physical chain — drag to reorder, flip bend
direction (`F`), duplicate, delete. Full **undo/redo** (`Ctrl/⌘+Z`,
`Ctrl/⌘+Shift+Z`) covers every edit. And if the loop won't close by hand,
**⛓ Finish Circuit** searches for a short run of pieces that links the end
of your chain cleanly back to the start/finish line (without crossing the
existing track) and appends it — undoable like everything else. The live
closure readout (gap distance + heading error) is still there when you
prefer to close it yourself, exactly like building on the table. **⇄ Reverse**
flips the whole circuit so start/finish runs the other way.

Every track is validated before it can be raced or published
(spec §4.2, adapted to sequences):

1. **Loop closure** — the final piece must meet the first within tolerance,
   with matching heading. Like real plastic track, banked and gentle curves
   **flex** (bounded: banked ±15°, others ±5–8°) to absorb small nominal gaps
   on full-size laps — *elastic closure*, reported in the validation panel.
   The whole road surface is also **banked cosmetically** from smoothly
   signed curvature over each whole corner (cars roll with it), and the
   editor can set an 8-way **start heading** for the first piece.
2. **Lane connectivity** — sequence pieces connect structurally; lane
   changers are counted (warns if there is no overtaking).
3. **Minimum length** — 240 world units (≈5¼ m at set scale; the guide's
   smallest simple plans are ~5.9 m), no spam-click tracks.
4. **Physics check** — tightest curve radius vs. a ghost car's grip; no
   impossible corners. Crossings are allowed only as bridges (≥½ level of
   elevation clearance between strands); same-level crossings are rejected.

Tracks are lightweight JSON: **export/import files, or copy a share link**
(`#track=…`) that opens the layout straight in the editor. The Hub lists
official, community, server-published and your local tracks with play counts;
**Publish** submits a track to the game server (persisted as JSON on the
server, written atomically via temp-file + rename).

Published tracks go through a **moderation queue**: a new submission is
`pending` — visible only to its owner — until an admin approves it, after
which every player sees it as a community track. Re-publishing your own
track bumps its version and sends it back to `pending` for another look;
rejected/hidden tracks likewise stay visible only to their owner (with a
status chip in the Hub). Operators enable moderation by setting the
`ADMIN_TOKEN` env var on the server (`ADMIN_TOKEN=… npm run server`; the
deployed systemd service reads it from a root-only `EnvironmentFile` under
`/etc/apexslots/`, installed `0600` by `scripts/deploy.sh` — the unit
itself carries no secret); a
client that presents that token as its handshake `adminToken` (separate from
its personal `ownerId`) is the admin and
gets Approve / Reject / Hide / Unhide / Purge controls in the Hub (unset env = no
admins, everything else unaffected). Ownership is a per-install token
presented in the socket handshake and stored server-side as a hash, never
broadcast; only the owner can delete their tracks (legacy registry entries
migrate to `approved` on load). Players can **rate** published tracks
★1–5 (one vote per install token — re-rating adjusts your vote) and
**report** tracks for the admins (rate-limited); the Hub shows the real
average and vote count, or ★ — when nobody has rated a track yet. Credits
are local: racing someone else's community/server track earns you a small
◆5 discovery bonus for its first few plays on your client (there is no
server account to pay creators into). Published and custom tracks are also
selectable in the multiplayer lobby.

## Garage & progression

Earn credits for finishes (win = ◆300 down to ◆30 for 6th, + best-lap and
record bonuses). Spend them on four upgrade lines — **Top Speed,
Acceleration, Cornering Grip, Lane Change Speed** (10 levels each, fair
bands: everything is earnable, no pay-to-win) — and on five car bodies
(Studio GT, 1967 Grand Prix, Group C Prototype, DTM Tourenwagen, Vortex
Concept) with paint swatches, on a 3D display rack. Progress persists in
`localStorage`.

## Architecture

```
shared/            fixed-step core, runs identically on client & server (seeded AI RNG)
  trackModel.ts    piece catalog, sequence walk, closure checks, officials
  spline.ts        closed Catmull-Rom centreline, curvature κ(s), zones
  sim.ts           fixed-step RaceSim: throttle, grip/deslot, laps, penalties
  ai.ts            racing-line AI (curvature braking lookahead, overtakes)
server/server.ts   Node + Socket.io authoritative server
src/game/          Three.js tabletop scene, cars, procedural audio, prediction
src/screens/       Menu, Garage, Editor, Track Hub, Lobby, Race HUD/results
scripts/simtest.ts headless validation + AI-lap + deslot checks
scripts/socktest.ts two-client authoritative race to the finish
scripts/sectest.ts adversarial socket tests (malformed payloads, ownership)
```

**Physics:** cars live on the spline as *(distance, lane offset, speed)* —
no rigid-body engine, per spec. The shared `RaceSim` is pure math:
the server steps it authoritatively at 60 Hz and broadcasts 18 Hz
snapshots; clients send **inputs only** (throttle/brake/lane-change edge),
predict locally, and reconcile against snapshots. The server validates every
payload (types, weather/laps unions, clamped upgrade levels, catalogued
bodies) and owns each car's stats and the official results, so a modified
client can't claim pace or a finish it didn't earn (spec §3.2). Inputs are
leased: pausing or dropping stops refreshing them and the car decays to
neutral. A dropped player is taken over by AI; an idle car is DNF-retired
after 30s without progress. Cars do collide with each other — contact slows
the closing car and counts as a hit (forfeiting the Clean Racing Bonus) —
except that an imminent high-speed hit briefly phases the trailing car
through as anti-grief protection instead of counting.

Deliberate simplifications vs. the spec's aspirational stack (documented,
not hidden): Three.js instead of Babylon (spec allows either); the shared
TypeScript sim instead of a Wasm core (identical client/server code path,
same determinism guarantees, no toolchain friction); in-memory rooms +
JSON-file track registry + `localStorage` saves instead of
Postgres/Redis/S3 (single-node deployment);
CSS vignette instead of a DOF post-pass for the tilt-shift feel.

## Operations: proxy identity & per-IP admission caps

Per-IP identity is self-minted per install, so per-socket/per-identity abuse
controls reset on reconnect — the abuse bounds that survive are the global
socket cap and the **per-IP** socket cap + rate buckets, keyed on the client
IP as resolved by `clientIpOf` in `server/server.ts`:

| Setup | Identity used for caps/buckets |
|---|---|
| No `APEX_TRUST_PROXY` (direct client) | Socket remote address; `X-Real-IP`/`X-Forwarded-For` ignored entirely |
| `APEX_TRUST_PROXY=1` (loopback behind the local proxy only) | **`X-Real-IP`** if the proxy sets it (nginx: `proxy_set_header X-Real-IP $remote_addr`; Apache: `RequestHeader set` — both overwrite client-sent values), else the **last** `X-Forwarded-For` entry (nginx `$proxy_add_x_forwarded_for` and Apache `mod_proxy` *append* the real client IP, so the last hop is proxy-set; earlier entries are client-controlled and never trusted — the first entry must never be used), else the socket remote address (the proxy itself: all proxied clients then share one bucket, fail-closed) |
| IPv6 (any setup) | Aggregated by **/64** prefix: a site/customer delegation, inside which clients rotate addresses freely (privacy extensions). Trade-off: distinct users behind one /64 share a bucket — raise the caps below for such deployments (e.g. a university /64) |

Default caps (all env-overridable, invalid values fail loudly at boot):

| Env var | Default | Meaning |
|---|---|---|
| `APEX_MAX_SOCKETS_PER_IP` | 24 | Concurrent sockets per client-IP identity |
| `APEX_IP_PUBLISH_PER_MIN` / `APEX_IP_REPORT_PER_MIN` / `APEX_IP_RATE_PER_MIN` / `APEX_IP_ROOM_PER_MIN` / `APEX_IP_REJOIN_PER_MIN` | 30 each | Per-IP attempts per minute, per kind (rejoin also has a strict per-socket 10/min layer) |
| `APEX_IP_JOIN_PER_MIN` | 60 | Per-IP **plain** (non-resume) joins per minute — new lobby seat or spectator. Deliberately generous so human-paced joins are never throttled; it caps spectator floods and repeated joins of **existing** rooms. Seat-**resume** attempts via `join-room` are throttled by the stricter shared `rejoin` bucket instead (see below). Joins with a malformed or unknown code are rejected with the generic error **before any bucket is consumed**, so room-code *discovery* probes are not rate-limited (see SECURITY-1 below) |
| `APEX_ROOM_GRACE_MS` | 60000 | Grace window (ms) before an empty **lobby/finished** room retires after its last seated socket drops, so a dropped solo host can still rejoin their seat. Join/rejoin/start cancels it; grace rooms count against `APEX_MAX_ROOMS`. Intentional room switches close immediately (no grace) |

These defaults are deliberately not higher: a legitimate client holds one
socket per tab, so 24 covers a large household or shared NAT plus stray
tabs while capping a single-IP flood at 24 of the global 1000 sockets, and
30/min per kind is far above human-paced publish/rate/report/room/rejoin
rates. If your players sit behind one known large NAT (school, café, LAN
event), raise `APEX_MAX_SOCKETS_PER_IP` (and buckets if needed) for that
deployment — accepting the weaker per-IP abuse bound. `APEX_TRUST_PROXY`
must only be enabled when the game server is reachable solely through the
local loopback proxy (`scripts/deploy.sh` binds it that way); enabling it
on a publicly bound server lets direct clients forge forwarded headers.

**Seat-resume guessing is throttled on both paths (SECURITY-1).** A seat is
bound to the handshake `ownerId`, so reclaiming a disconnected seat is a guess
at (room code × owner token). Both `rejoin-room` and the seat-resume branch of
`join-room` consume the **same** per-socket 10/min + per-IP `rejoin` budget on
**every** identified attempt (a wrong guess is never free), so alternating the
two handlers cannot double the allowance. Plain joins that do not resume a seat
(new lobby seat / spectator) instead consume the generous per-IP `join` bucket
above; anonymous joins (no `ownerId`, cannot resume) hit only `join`. This keeps
human-paced joins unthrottled while closing the token-guessing/seat-steal bypass.

**Room-code discovery probes are not rate-limited (deliberate, documented).**
A `join-room`/`rejoin-room` whose code is malformed or unknown is rejected with
the same generic `No room with that code.` error *before* any bucket is
consumed — the raw input is never echoed, and the error is identical for
malformed and unknown codes. Probing random codes to *discover* live rooms is
therefore free; what is throttled is acting on a discovered room (every
identified resume attempt) and joining it (the `join` bucket). The code space
is 32^6 ≈ 1.07 billion against at most `APEX_MAX_ROOMS` (200) live rooms, so
blind discovery is impractical; targeted guessing of a *known* code is exactly
what the SECURITY-1 budgets bound.

Admin-token rotation is an operator step on the host: replace
`ADMIN_TOKEN` in `/etc/apexslots/apexslots.env` (`0600`, root-only; the
systemd unit references it via `EnvironmentFile` and carries no secret),
restart `apexslots.service`, and confirm the new token works as admin in
the Track Hub while the old token no longer does.

There is no in-game admin-token field, and the admin token is **separate
from `ownerId`**: `ownerId` is this profile's personal publishing/seat
identity and must not be overwritten. The client sends an optional
`adminToken` save field (browser `localStorage` save under key
`apexslots-save-v1`) as its own handshake credential; the server treats a
client whose `adminToken` hashes to `ADMIN_TOKEN` as admin (older clients
that presented the token *as* `ownerId` are still accepted, but don't do
that — it replaces your publishing identity). On the admin's browser
profile, load the site once (so a save exists), back up the save JSON,
then in DevTools → Console set only `adminToken` and reload:

```js
const k = 'apexslots-save-v1';
const s = JSON.parse(localStorage.getItem(k) ?? '{}');
s.adminToken = '<ADMIN_TOKEN>'; // paste locally only — never commit/share it
localStorage.setItem(k, JSON.stringify(s));
location.reload();
```

The token must match `^[A-Za-z0-9-]{8,128}$` or the client discards it
(`openssl rand -hex 32` output qualifies); a malformed `ownerId` likewise
gets replaced with a freshly minted identity. Success is visible in the
Track Hub: an admin button row (Approve / Reject / Hide / Unhide / Purge)
appears on server tracks, while your own tracks stay `mine` under your
unchanged `ownerId`. If an older client already overwrote `ownerId` with
the token, restore your original `ownerId` value from the pre-change
backup into `ownerId` and move the token into `adminToken` as above.
Test the old token in a separate browser profile to confirm it no longer
shows admin controls.

## Operations: registry durability, health & the data-dir lock

**Data directory.** `APEX_DATA_DIR` overrides the default `server-data/`;
a *relative* value resolves against the **repo root**, never the launcher's
cwd. The directory is exclusively locked by one server: a second server on
the same data dir **refuses to start** instead of clobbering the registry.
The lock is an `flock(2)` held for the process lifetime by a small coprocess
(`flock → sh → cat`, visible in `ps`): the **kernel releases it on any death,
including SIGKILL**, so a crashed predecessor never blocks the next boot and
there is no stale-pid logic (and no PID-reuse false positive). Concurrent
boots are arbitrated by the kernel — exactly one writer wins. `server.lock`
still carries the holder pid (+ a per-boot token) for operators, and every
save re-verifies lock ownership, so a displaced writer aborts instead of
writing. Where util-linux `flock` is unavailable (or `APEX_LOCK_FLOCK=0`),
the server falls back to the Phase-4 `link(2)` lock with a re-verified stale
takeover — see `OPERATIONS.md` for that mode's manual-removal runbook note.
Keep the data dir on a **local disk**: on NFS, `flock(2)` is emulated with
POSIX locks and crash-release depends on NFS state recovery — see the
filesystem caveat in `OPERATIONS.md`.
The server also writes its real pid to `server.pid` — `scripts/deploy.sh`'s
nohup fallback and any manual stop should SIGTERM **that** pid (npm/tsx
wrapper pids do not reliably deliver signals to the server child). A clean
shutdown flushes the registry, then releases both files.

**`/health` truthfulness.** 200 only while the registry load settled, saves
are not blocked, **and the most recent save succeeded**. An ongoing write
failure (disk full, permissions, failed fsync — including the directory
fsync) flips it to 503 with `reason: "save-failing"` plus `saveError` /
`saveErrorAt`; the writer retries every 2 s and health recovers on the next
good write. Load-time blockage reports `reason: "registry-unavailable"`.
`pendingValidation` counts loaded tracks not yet geometry-checked (below).

**Boot geometry validation.** Every loaded registry entry passes the same
`fullValidation` gate as publishing; geometrically invalid entries are
quarantined to a preserved `published-tracks.json.invalid-<ts>` file, never
silently dropped or overwritten. Measured at the 2,000-track cap
(Node 24, dev host, `scripts/bench-boot.ts`, official-catalog corpus):
parse+sanitize ≈ **140 ms**, full validation ≈ **13–14 s**
(~6.6–7 ms/track) — too slow to block boot, so it runs **asynchronously** in
~40 ms time-budgeted chunks: the server accepts connections and races
immediately (boot ≈ 0.6–0.8 s including tsx startup), while loaded tracks stay
**unavailable** (not listed, raceable, quick-matched or rateable) until
checked. Runtime publishes are validated synchronously in the handler and
are available immediately. Reproduce the numbers with
`npm run bench:boot` (or `npx tsx scripts/bench-boot.ts`; spawns a real server
seeded with 2,000 valid tracks and reports its own parse+sanitize /
full-validation timings).

**Last-good backup.** `published-tracks.json.bak` is only ever rotated from
a main file that is digest-verified known-good (written by this server, or
boot-loaded and fully validated). A self-write establishes trust **only
once the boot validation pass has completed** — while it is pending, memory
can still hold unchecked geometry, so `.bak` never rotates from an
unvalidated state (even on the SIGTERM shutdown flush). An externally
corrupted or modified main is never copied over the backup — the save
rewrites main from the in-memory registry and `.bak` survives byte-for-byte.
Stranded `*.tmp-*` files from a crashed writer are cleaned at boot (the lock
guarantees a single writer).

## Development

```bash
npm run test:sim        # headless physics/validation checks
npm run test:client     # headless client reconnect decision-logic + wiring checks
npm run test:server     # adversarial socket tests (needs a running server)
npm run test:soak       # soak/abuse test (self-spawns a throwaway server)
npm run typecheck
npm run build
tsx scripts/socktest.ts # needs `npm run server` running; full 2-client race
npm run bench:boot      # reproducible boot bench at the 2000-track cap
```

## Spec coverage map

| Spec section | Status |
|---|---|
| §2.1 Slot physics, lane binding, lane changers, deslotting | ✅ |
| §2.2 Car stats (top speed / accel / grip / lane change) | ✅ upgradeable |
| §2.3 Quick Race / Grand Prix (weather + pit) / Time Trial ghost / Custom | ✅ |
| §3.1 6-player lobbies, codes, spectators, quick match | ✅ |
| §3.2 Authoritative server, prediction, input-only clients | ✅ |
| §4 Editor grid, elevation, ghost preview, §4.2 validation, JSON/URL sharing, Hub | ✅ |
| §5 Three.js, spline physics, React UI, Socket.io server | ✅ (see simplifications) |
| §6 Macro-photography tabletop, warm light, procedural “ASMR” audio | ✅ |
| §7 Garage rack, bodies/decals-by-paint, no pay-to-win | ✅ (no battle pass) |
| §8 Phases 1–3 | ✅ playable end-to-end |
