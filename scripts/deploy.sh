#!/usr/bin/env bash
# ── Apex Slots deploy ───────────────────────────────────────────────────────
# Run ON the target host (where this repo is cloned), e.g.:
#   sudo DOMAIN=slots.example.com scripts/deploy.sh
#   scripts/deploy.sh --dry-run --server nginx --domain slots.example.com
#
# What it does:
#   1. git pull --ff-only (refuses to clobber a dirty tree unless ALLOW_DIRTY=1)
#   2. npm ci && npm run build      (client connects to same-origin /socket.io/)
#   3. Runs the authoritative game server as a systemd service on 127.0.0.1:$GAME_PORT
#      and health-checks it (/health) BEFORE publishing anything
#   4. Publishes dist/ into <webroot>/<APP_PATH>/ (previous release kept for rollback)
#   5. Configures the detected web server (Apache or Nginx): serves the static
#      site at https://$DOMAIN/$APP_PATH/ and proxies /socket.io/ to the game
#      server. Obtains a Let's Encrypt cert via certbot (webroot) unless one
#      already exists or --skip-cert is given.
#
# Configuration via environment or flags (flags win):
#   DOMAIN          public FQDN                       (default: hostname.com — placeholder!)
#   APP_PATH        URL subpath                       (default: apexslots)
#   BRANCH          git branch to deploy              (default: main)
#   GAME_PORT       game server port                  (default: 3001)
#   GAME_HOST       game server bind/proxy target     (default: 127.0.0.1)
#   ADMIN_TOKEN     secret shared by admin clients (default: unset = keep the
#                   operator-installed file below; no file = no admins)
#   ADMIN_ENV_FILE  root-only env file for the secret, OUTSIDE the repo
#                   (default: /etc/apexslots/apexslots.env, installed 0600)
#   SERVER          auto|apache|nginx                 (default: auto = running server)
#   CERTBOT_EMAIL   email for certbot                  (default: register without email)
#   ALLOW_DIRTY=1   deploy the working tree as-is, skip pull (for testing WIP)
#   SKIP_CERT=1     don't obtain/manage a cert (HTTPS redirect + TLS blocks off)
#
# Flags: --dry-run (no system changes; configs written to deploy-out/),
#        --skip-pull --skip-install --skip-build --skip-cert, --force
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOMAIN="${DOMAIN:-hostname.com}"
APP_PATH="${APP_PATH:-apexslots}"
BRANCH="${BRANCH:-main}"
GAME_PORT="${GAME_PORT:-3001}"
GAME_HOST="${GAME_HOST:-127.0.0.1}"
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
ADMIN_ENV_FILE="${ADMIN_ENV_FILE:-/etc/apexslots/apexslots.env}"
SERVER_MODE="${SERVER:-auto}"
CERTBOT_EMAIL="${CERTBOT_EMAIL:-}"
ALLOW_DIRTY="${ALLOW_DIRTY:-0}"
SKIP_PULL=0; SKIP_INSTALL=0; SKIP_BUILD=0; SKIP_CERT=0; DRY_RUN=0; FORCE=0
OUT_DIR="${OUT_DIR:-$REPO_DIR/deploy-out}"

log()  { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy] WARNING: %s\n' "$*" >&2; }
die()  { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  awk 'NR >= 2 && /^set -euo pipefail$/{exit} NR >= 2' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)      DRY_RUN=1; SKIP_PULL=1 ;;
    --skip-pull)    SKIP_PULL=1 ;;
    --skip-install) SKIP_INSTALL=1 ;;
    --skip-build)   SKIP_BUILD=1 ;;
    --skip-cert)    SKIP_CERT=1 ;;
    --force)        FORCE=1 ;;
    --domain)       DOMAIN="${2:?}"; shift ;;
    --app-path)     APP_PATH="${2:?}"; shift ;;
    --server)       SERVER_MODE="${2:?}"; shift ;;
    --branch)       BRANCH="${2:?}"; shift ;;
    -h|--help)      usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done

# ── validation ──────────────────────────────────────────────────────────────
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]]        || die "invalid DOMAIN: $DOMAIN"
[[ "$APP_PATH" =~ ^[A-Za-z0-9._-]+$ ]]      || die "invalid APP_PATH: $APP_PATH"
[[ "$GAME_PORT" =~ ^[0-9]+$ ]]              || die "invalid GAME_PORT: $GAME_PORT"
export GAME_PORT
cd "$REPO_DIR"

run() { if [ "$DRY_RUN" = 1 ]; then log "(dry-run) $*"; else "$@"; fi; }

# Secret hygiene for dry-run artifacts: the systemd unit no longer embeds
# ADMIN_TOKEN at all, but scrub deploy-out/ literally anyway (belt and
# braces) so a preview tree can never carry the live token into the repo.
redact_literal() { # $1 = file, $2 = literal secret
  [ -n "$2" ] || return 0
  local tmp; tmp="$(mktemp)"
  # Secret via ENVIRON (not awk -v, which interprets backslash escapes).
  APEX_REDACT_SECRET="$2" awk '
    BEGIN { secret = ENVIRON["APEX_REDACT_SECRET"]; repl = "<redacted>" }
    { line = $0; out = ""
      while ((i = index(line, secret)) > 0) { out = out substr(line, 1, i - 1) repl; line = substr(line, i + length(secret)) }
      print out line }' "$1" > "$tmp" && mv "$tmp" "$1"
}
scrub_out_dir() {
  [ "$DRY_RUN" = 1 ] && [ -n "$ADMIN_TOKEN" ] || return 0
  [ -d "$OUT_DIR" ] || return 0
  local f
  while IFS= read -r f; do redact_literal "$f" "$ADMIN_TOKEN"; done \
    < <(grep -rlF -- "$ADMIN_TOKEN" "$OUT_DIR" 2>/dev/null || true)
}
SUDO=""
resolve_sudo() {
  [ "$DRY_RUN" = 1 ] && return 0
  [ "$(id -u)" = 0 ] && return 0
  if sudo -n true 2>/dev/null; then SUDO=sudo
  elif [ -t 0 ]; then SUDO=sudo
  else die "needs root/sudo to write system config on this host — re-run with sudo, or use --dry-run for a preview"; fi
}

substitute() { # file DOMAIN APP_PATH GAME_HOST GAME_PORT PUBLISH_DIR DOCROOT
  sed -i \
    -e "s|__DOMAIN__|$2|g" -e "s|__APP_PATH__|$3|g" \
    -e "s|__GAME_HOST__|$4|g" -e "s|__GAME_PORT__|$5|g" \
    -e "s|__PUBLISH_DIR__|$6|g" -e "s|__DOCROOT__|$7|g" "$1"
}

# ── 1. update the clone ─────────────────────────────────────────────────────
git_update() {
  command -v git >/dev/null || die "git not found on this host"
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$REPO_DIR is not a git clone"
  if [ "$SKIP_PULL" = 1 ]; then
    log "skipping git pull (--skip-pull/--dry-run)"; return 0
  fi
  log "fetching origin/$BRANCH"
  git fetch --quiet origin "$BRANCH" || die "git fetch failed"
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    if [ "$ALLOW_DIRTY" != 1 ]; then
      warn "working tree has uncommitted changes to tracked files:"
      git status --short | head -20
      die "refusing to pull over local changes. Commit/stash them, or re-run with ALLOW_DIRTY=1 to deploy WIP for testing."
    fi
    warn "ALLOW_DIRTY=1: deploying the working tree as-is (uncommitted changes included), skipping pull"
    return 0
  fi
  if git merge-base --is-ancestor HEAD "origin/$BRANCH" 2>/dev/null; then
    local before after; before="$(git rev-parse --short HEAD)"
    git pull --ff-only --quiet origin "$BRANCH" || die "git pull --ff-only failed (diverged history?) — resolve manually"
    after="$(git rev-parse --short HEAD)"
    [ "$before" = "$after" ] && log "already up to date ($before)" || log "updated $before -> $after"
  else
    die "local HEAD is not an ancestor of origin/$BRANCH (diverged or detached) — resolve manually, deploy script will not force anything"
  fi
}

# ── 2. install + build ──────────────────────────────────────────────────────
install_and_build() {
  command -v node >/dev/null || die "node not found (expected on PATH for the service user too)"
  command -v npm  >/dev/null || die "npm not found"
  # Node is pinned (package.json engines + .nvmrc, used by CI): warn loudly
  # off-range instead of silently deploying on an untested runtime. The
  # warn-range matches engines EXACTLY (^22.12.0 || ^24.0.0, Phase 4):
  # v22.0–v22.11 are below the floor and must warn like any other version.
  local node_ver node_minor
  node_ver="$(node -v)"
  case "$node_ver" in
    v22.*)
      node_minor="${node_ver#v22.}"; node_minor="${node_minor%%.*}"
      if [[ "$node_minor" =~ ^[0-9]+$ ]] && [ "$node_minor" -ge 12 ]; then :; else
        warn "node $node_ver is outside the pinned range (.nvmrc: 24; engines: ^22.12 || ^24) — use a pinned LTS"
      fi ;;
    v24.*) ;;
    *) warn "node $node_ver is outside the pinned range (.nvmrc: 24; engines: ^22.12 || ^24) — use a pinned LTS" ;;
  esac
  if [ "$SKIP_INSTALL" = 0 ]; then log "npm ci"; npm ci || die "npm ci failed"; fi
  if [ "$SKIP_BUILD" = 0 ]; then
    # The built client connects to SOCKET_URL='/' by default, i.e. same-origin
    # /socket.io/ — the web server proxies that path to the game server, so the
    # subpath deployment needs no rebuild-time URL. Make it explicit anyway.
    log "npm run build"
    VITE_SOCKET_URL=/ npm run build || die "npm run build failed — nothing was published"
  fi
  [ -f dist/index.html ] || die "dist/index.html missing after build"
}

# ── 3. detect web server + document root ────────────────────────────────────
SERVER=""
DOCROOT=""
detect_server() {
  if [ "$SERVER_MODE" != auto ]; then SERVER="$SERVER_MODE"
  elif [ "$DRY_RUN" = 1 ]; then
    if command -v nginx >/dev/null && ! command -v apache2 >/dev/null; then SERVER=nginx; else SERVER=apache; fi
    command -v "$SERVER" >/dev/null 2>&1 || \
      warn "no web server binary found on this (dev) host — previewing a $SERVER config via --dry-run"
  elif systemctl is-active --quiet apache2 2>/dev/null; then SERVER=apache
  elif systemctl is-active --quiet nginx 2>/dev/null; then SERVER=nginx
  elif command -v apache2 >/dev/null; then SERVER=apache
  elif command -v nginx >/dev/null; then SERVER=nginx
  else die "neither apache2 nor nginx found. Install one (e.g. sudo apt install apache2), then re-run."; fi
  log "web server: $SERVER"
}

detect_docroot() {
  DOCROOT=""
  if [ "$SERVER" = apache ] && command -v apache2ctl >/dev/null; then
    DOCROOT="$(apache2ctl -S 2>/dev/null | awk '/DocumentRoot/ {print $2; exit}')"
  fi
  if [ -z "$DOCROOT" ] && [ "$SERVER" = nginx ] && command -v nginx >/dev/null; then
    DOCROOT="$(nginx -T 2>/dev/null | awk '/^[[:space:]]*root[[:space:]]/ {gsub(/;/,"",$2); print $2; exit}')"
  fi
  [ -n "$DOCROOT" ] || DOCROOT=/var/www/html
  [ "$DOCROOT" != / ] || die "refusing to use / as document root"
  log "document root: $DOCROOT (publishing $APP_PATH to $DOCROOT/$APP_PATH)"
}

# ── 4. TLS certificate ──────────────────────────────────────────────────────
CERT_DIR="/etc/letsencrypt/live/$DOMAIN"
have_cert() { [ "$SKIP_CERT" = 0 ] && [ -s "$CERT_DIR/fullchain.pem" ] && [ -s "$CERT_DIR/privkey.pem" ]; }

obtain_cert() {
  if [ "$SKIP_CERT" = 1 ]; then warn "--skip-cert: no TLS certificate handling; site will be plain HTTP (or use a cert you place in $CERT_DIR)"; return 0; fi
  if have_cert; then log "existing certificate for $DOMAIN found — skipping certbot"; return 0; fi
  if [ "$DRY_RUN" = 1 ]; then log "(dry-run) would obtain a Let's Encrypt cert for $DOMAIN via certbot webroot ($DOCROOT)"; return 0; fi
  [[ "$DOMAIN" != hostname.com ]] || die "DOMAIN is still the placeholder 'hostname.com' with no certificate. Re-run with your real FQDN, e.g. sudo DOMAIN=slots.example.com $0"
  if ! command -v certbot >/dev/null; then
    log "certbot not found — installing via apt"
    command -v apt-get >/dev/null || die "certbot missing and no apt-get to install it; install certbot manually or place a cert in $CERT_DIR"
    $SUDO apt-get update -qq || die "apt-get update failed"
    $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "certbot" "python3-certbot-$SERVER" || die "failed to install certbot"
  fi
  $SUDO mkdir -p "$DOCROOT/.well-known/acme-challenge"
  local webuser=www-data
  [ "$SERVER" = nginx ] && webuser="$(nginx -T 2>/dev/null | awk '/^user[[:space:]]/ {print $2; gsub(/;/,"",$2); exit}')"
  [ -n "$webuser" ] || webuser=www-data
  $SUDO chown -R "$webuser":"$webuser" "$DOCROOT/.well-known" 2>/dev/null || true
  local email_args=()
  if [ -n "$CERTBOT_EMAIL" ]; then email_args=(--email "$CERTBOT_EMAIL"); else email_args=(--register-unsafely-without-email); fi
  log "requesting certificate for $DOMAIN (DNS must point at this host)"
  $SUDO certbot certonly --webroot -w "$DOCROOT" -d "$DOMAIN" --non-interactive \
    --agree-tos "${email_args[@]}" --keep-until-expiring \
    || die "certbot failed — check that $DOMAIN resolves to this host and port 80 reaches it, then re-run"
  have_cert || die "certbot reported success but $CERT_DIR/fullchain.pem is missing"
  log "certificate obtained"
}

# ── 5. publish dist/ into the web root ──────────────────────────────────────
PUBLISH_DIR=""
move_dir() { # src dst — mv, falling back to copy+remove across filesystems
  $SUDO mv "$1" "$2" 2>/dev/null || { $SUDO cp -a "$1" "$2" && $SUDO rm -rf "$1"; }
}

publish_dist() {
  PUBLISH_DIR="$DOCROOT/$APP_PATH"
  if [ "$DRY_RUN" = 1 ]; then log "(dry-run) would publish dist/ -> $PUBLISH_DIR"; return 0; fi
  $SUDO mkdir -p "$DOCROOT"
  local staging backup
  staging="$($SUDO mktemp -d "$DOCROOT/.${APP_PATH}.new.XXXXXX")"
  $SUDO cp -a dist/. "$staging/"
  $SUDO find "$staging" -type d -exec chmod 0755 {} +
  $SUDO find "$staging" -type f -exec chmod 0644 {} +
  backup="$REPO_DIR/.deploy-backup/prev"
  $SUDO mkdir -p "$(dirname "$backup")"
  $SUDO rm -rf "$backup"
  if [ -e "$PUBLISH_DIR" ]; then move_dir "$PUBLISH_DIR" "$backup"; log "previous release kept at $backup (rollback: swap it back with $PUBLISH_DIR)"; fi
  move_dir "$staging" "$PUBLISH_DIR"
  log "published to $PUBLISH_DIR"
}

# ── 6. game server service ──────────────────────────────────────────────────
write_systemd_unit() { # $1 = output path — carries NO secret (EnvironmentFile below)
  local owner node tsx trust_env=""
  owner="$(stat -c %U "$REPO_DIR" 2>/dev/null || id -un)"
  node="$(command -v node)"
  tsx="$REPO_DIR/node_modules/tsx/dist/cli.mjs"
  # X-Forwarded-For is trusted only when the game server binds loopback
  # behind the local reverse proxy (deploy.sh configures that proxy).
  case "$GAME_HOST" in 127.0.0.1|localhost|::1) trust_env="Environment=APEX_TRUST_PROXY=1" ;; esac
  cat > "$1" <<EOF
[Unit]
Description=Apex Slots authoritative game server
After=network.target

[Service]
Type=simple
User=$owner
WorkingDirectory=$REPO_DIR
Environment=PORT=$GAME_PORT
Environment=HOST=$GAME_HOST
Environment=APEX_DATA_DIR=$REPO_DIR/server-data
$trust_env
EnvironmentFile=-$ADMIN_ENV_FILE
ExecStart=$node $tsx $REPO_DIR/server/server.ts
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
}

install_admin_env_file() {
  # The token lives ONLY in a root-only file outside the repo (0600). The
  # installed unit references it via EnvironmentFile and carries no secret;
  # dry-run writes a redacted example, never the live value.
  if [ -z "$ADMIN_TOKEN" ]; then
    log "no ADMIN_TOKEN supplied at deploy time — keeping any existing $ADMIN_ENV_FILE (operator-managed); admins stay disabled if it is absent"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    mkdir -p "$OUT_DIR"
    printf '# Apex Slots admin secret — install on the host as %s (0600, root). Never commit the real value.\nADMIN_TOKEN=<redacted>\n' "$ADMIN_ENV_FILE" > "$OUT_DIR/apexslots.env.example"
    log "(dry-run) ADMIN_TOKEN would be installed root-only (0600) at $ADMIN_ENV_FILE; redacted example at $OUT_DIR/apexslots.env.example"
    return 0
  fi
  $SUDO mkdir -p "$(dirname "$ADMIN_ENV_FILE")"
  local tmp; tmp="$(mktemp)"
  printf 'ADMIN_TOKEN=%s\n' "$ADMIN_TOKEN" > "$tmp"
  $SUDO install -m 0600 "$tmp" "$ADMIN_ENV_FILE"
  rm -f "$tmp"
  log "ADMIN_TOKEN installed root-only (0600) at $ADMIN_ENV_FILE (the systemd unit carries no secret)"
}

# ── 6b. nohup predecessor stop (Phase 7: identity-verified + orphan sweep) ───
cmdline_of() { # $1 = pid — full command line (NULs → spaces), empty if gone
  if [ -r "/proc/$1/cmdline" ]; then tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null || true
  else ps -p "$1" -o args= 2>/dev/null || true; fi
}
srv_data_dir() { # $1 = pid → the data dir that server process owns
  # APEX_DATA_DIR from its environment (relative values resolve against the
  # repo root, exactly like server.ts); unset → the default server-data/.
  local envval=""
  if [ -r "/proc/$1/environ" ]; then
    envval="$(tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n 's/^APEX_DATA_DIR=//p' | head -1 || true)"
  fi
  if [ -n "$envval" ]; then
    case "$envval" in /*) printf '%s' "$envval";; *) printf '%s' "$REPO_DIR/$envval";; esac
  else
    printf '%s' "$REPO_DIR/server-data"
  fi
}
apex_exe_of() { # $1 = pid → basename of argv0 (NUL-aware), empty if gone
  local a0=""
  if [ -r "/proc/$1/cmdline" ]; then
    a0="$(tr '\0' '\n' < "/proc/$1/cmdline" 2>/dev/null | head -1 || true)"
  else
    a0="$(ps -p "$1" -o args= 2>/dev/null | awk '{print $1; exit}' || true)"
  fi
  printf '%s' "${a0##*/}"
}
apex_pid_kind() { # $1 = pid → "server" | "wrapper" | "" — identity check before ANY kill
  local pid="$1" cl cwd exe
  case "$pid" in ''|*[!0-9]*) return 0;; esac
  cl="$(cmdline_of "$pid")"
  [ -n "$cl" ] || return 0
  exe="$(apex_exe_of "$pid")"
  # Phase 8D: "server" requires a node/tsx EXECUTABLE prefix — a process that
  # merely carries the script path (less/grep/tail/sleep …/server.ts) is NOT
  # the server and must never be SIGTERMed.
  case "$exe" in
    node|nodejs|tsx)
      case "$cl" in *"$REPO_DIR/server/server.ts"*) echo server; return 0;; esac
      cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
      if [ "$cwd" = "$REPO_DIR" ]; then
        case "$cl" in *server/server.ts*) echo server; return 0;; esac
      fi
      ;;
  esac
  # Legacy npm/tsx launcher (pre-Phase-4 pidfile): cwd in the repo AND a
  # launcher executable AND an npm/tsx command line — not an arbitrary process
  # that happens to mention npm/tsx.
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  if [ "$cwd" = "$REPO_DIR" ]; then
    case "$exe" in
      npm|tsx|sh|bash|dash|node|nodejs)
        case "$cl" in *npm*|*tsx*) echo wrapper; return 0;; esac
        ;;
    esac
  fi
  return 0
}
orphan_server_pids() { # $1 = data dir — REAL apexslots server processes for THIS repo AND data dir
  local want="$1" p pid cl out=""
  if [ -d /proc ]; then
    for p in /proc/[0-9]*; do
      pid="${p#/proc/}"
      cl="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)" || continue
      case "$cl" in *server/server.ts*) ;; *) continue;; esac # cheap pre-filter
      # Phase 8D: identity-verified — only a node/tsx-executable server process
      # qualifies; a less/tail/sleep carrying the path is NOT swept.
      [ "$(apex_pid_kind "$pid")" = "server" ] || continue
      # Scope to the data dir being redeployed: never touch a different
      # instance (e.g. another APEX_DATA_DIR on the same host).
      if [ "$(srv_data_dir "$pid")" = "$want" ]; then out="$out $pid"; fi
    done
  elif command -v ps >/dev/null 2>&1; then
    # No /proc (e.g. macOS dev host): match the absolute script path AND a
    # node/tsx executable prefix; the awk filter itself (exe=awk) is excluded.
    # Environ is not readable here, so data-dir scoping falls back to the match.
    out="$(ps -eo pid=,args= | awk -v pat="$REPO_DIR/server/server.ts" '{ exe=$2; sub(/.*\//,"",exe); if (exe ~ /^(node|nodejs|tsx)$/ && index($0, pat)) print $1 }' || true)"
  fi
  printf '%s' "$out"
}
stop_nohup_predecessor() { # $1 = legacy pidfile, $2 = data dir
  local pidfile="$1" data_dir="$2"
  # Prefer the pid the SERVER wrote (Phase 4): npm (and tsx) wrappers spawn
  # children, so SIGTERM to a wrapper pid may never reach the real server —
  # an orphan would race the new instance on the same data dir. Fall back to
  # the legacy recorded pid ONLY when server.pid is absent (pre-Phase-4).
  local oldpid=""
  if [ -f "$data_dir/server.pid" ]; then oldpid="$(cat "$data_dir/server.pid" 2>/dev/null || true)"; fi
  if [ -z "$oldpid" ] && [ -f "$pidfile" ]; then oldpid="$(cat "$pidfile" 2>/dev/null || true)"; fi
  local kill_pids="" p kind
  if [ -n "$oldpid" ] && kill -0 "$oldpid" 2>/dev/null; then
    # Verify the recorded pid is actually ours before killing: a stale pidfile
    # whose pid was reused by an unrelated process must never be SIGTERMed.
    kind="$(apex_pid_kind "$oldpid")"
    if [ -n "$kind" ]; then
      kill_pids="$oldpid"
    else
      warn "recorded pid $oldpid is alive but not an apexslots server (pid reuse?) — leaving it alone"
    fi
  fi
  # Sweep REAL server processes for this repo + data dir: a pre-Phase-4 server
  # wrote no server.pid, and killing a legacy wrapper can orphan its server
  # child — either would keep writing the registry the new instance owns.
  for p in $(orphan_server_pids "$data_dir"); do
    case " $kill_pids " in *" $p "*) ;; *) kill_pids="$kill_pids $p";; esac
  done
  [ -n "$kill_pids" ] || return 0
  log "stopping previous apexslots server process(es):$kill_pids"
  kill $kill_pids 2>/dev/null || true
  local _i any
  for _i in $(seq 1 20); do
    any=0
    for p in $kill_pids; do kill -0 "$p" 2>/dev/null && any=1; done
    [ "$any" = 0 ] && break
    sleep 0.5
  done
  for p in $kill_pids; do
    if kill -0 "$p" 2>/dev/null; then
      warn "old server (pid $p) did not exit after SIGTERM — sending SIGKILL"
      kill -9 "$p" 2>/dev/null || true
    fi
  done
  sleep 0.5
}

install_game_service() {
  local unit=/etc/systemd/system/apexslots.service tmp
  install_admin_env_file
  tmp="$(mktemp)"; write_systemd_unit "$tmp"
  if [ "$DRY_RUN" = 1 ]; then
    mkdir -p "$OUT_DIR/systemd"; cp "$tmp" "$OUT_DIR/systemd/apexslots.service"
    log "(dry-run) game server unit written to $OUT_DIR/systemd/apexslots.service"; rm -f "$tmp"; return 0
  fi
  if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
    # Back up the previous unit first (0600: a pre-Session-6 unit may still
    # carry an inlined ADMIN_TOKEN — rollback material, root-only).
    if [ -f "$unit" ]; then
      local bakdir=/var/backups/apexslots bak
      $SUDO mkdir -p "$bakdir"; $SUDO chmod 0700 "$bakdir"
      bak="$bakdir/apexslots.service.bak.$(date +%s)"
      $SUDO cp -a "$unit" "$bak" && $SUDO chmod 0600 "$bak" || warn "could not back up previous unit $unit"
      log "previous systemd unit backed up to $bak (rollback: install it back and restart apexslots)"
    fi
    $SUDO install -m 0644 "$tmp" "$unit"
    $SUDO systemctl daemon-reload
    $SUDO systemctl enable --now apexslots.service 2>/dev/null || $SUDO systemctl enable --now apexslots.service
    $SUDO systemctl restart apexslots.service
    log "apexslots game server service (re)started on $GAME_HOST:$GAME_PORT"
  else
    warn "systemd not available — falling back to a nohup process (not persistent across reboot)"
    local pidfile="$REPO_DIR/.deploy-backup/apexslots.pid"
    local data_dir="$REPO_DIR/server-data"
    mkdir -p "$(dirname "$pidfile")"
    # Stop the previous instance: identity-verified kill of the server-written
    # pid (legacy wrapper pid only as fallback) + a sweep of any orphaned real
    # server processes for this repo (Phase 7 — see stop_nohup_predecessor).
    stop_nohup_predecessor "$pidfile" "$data_dir"
    # Launch node+tsx directly (no npm wrapper): the recorded pid is the
    # process-tree root, and the authoritative kill target stays the
    # server-written pidfile, which is the process that flushes on SIGTERM.
    local node_bin tsx_cli
    node_bin="$(command -v node)"
    tsx_cli="$REPO_DIR/node_modules/tsx/dist/cli.mjs"
    [ -f "$tsx_cli" ] || die "tsx CLI not found at $tsx_cli (run npm ci first)"
    (cd "$REPO_DIR" && export HOST="$GAME_HOST" PORT="$GAME_PORT" APEX_DATA_DIR="$data_dir" \
       && if [ -r "$ADMIN_ENV_FILE" ]; then set -a; . "$ADMIN_ENV_FILE"; set +a; \
          elif [ -n "$ADMIN_TOKEN" ]; then export ADMIN_TOKEN="$ADMIN_TOKEN"; fi \
       && nohup "$node_bin" "$tsx_cli" "$REPO_DIR/server/server.ts" >"$REPO_DIR/.deploy-backup/apexslots.log" 2>&1 & echo $! > "$pidfile")
    log "game server started in background (launcher pid $(cat "$pidfile"); real server pid: $data_dir/server.pid), log: .deploy-backup/apexslots.log"
  fi
  rm -f "$tmp"
}

wait_for_health() {
  local _try
  for _try in $(seq 1 15); do
    if curl -fsS "http://$GAME_HOST:$GAME_PORT/health" >/dev/null 2>&1; then log "game server healthy"; return 0; fi
    sleep 1
  done
  die "game server did not answer http://$GAME_HOST:$GAME_PORT/health — check: systemctl status apexslots.service"
}

# ── 7a. Apache config ───────────────────────────────────────────────────────
write_apache_snippet() { # $1 = output path ; TLS redirect only when have_cert
  {
    cat <<'EOF'
# Apex Slots — generated by scripts/deploy.sh; re-running deploy overwrites this file.
<IfModule mod_proxy.c>
    ProxyRequests Off
    ProxyPreserveHost On
    # WebSocket upgrade must go out as ws://; plain HTTP polling uses the http ProxyPass below.
    <IfModule mod_rewrite.c>
        RewriteEngine On
        RewriteCond %{HTTP:Upgrade} websocket [NC]
        RewriteCond %{HTTP:Connection} upgrade [NC]
        RewriteRule ^/socket\.io/(.*)$ ws://__GAME_HOST__:__GAME_PORT__/socket.io/$1 [P,L]
    </IfModule>
    ProxyPass "/socket.io/" "http://__GAME_HOST__:__GAME_PORT__/socket.io/"
    ProxyPassReverse "/socket.io/" "http://__GAME_HOST__:__GAME_PORT__/socket.io/"
    # Phase 1: tell the game server the real client IP. RequestHeader SET
    # overwrites any client-sent X-Real-IP (nginx does the same via
    # proxy_set_header X-Real-IP $remote_addr). If this header does not
    # reach the server on some path (e.g. the ws RewriteRule above), the
    # server falls back to the LAST X-Forwarded-For entry, which
    # mod_proxy appends with the real client IP — never an earlier,
    # client-controlled hop. APEX_TRUST_PROXY is only set when the game
    # server binds loopback behind this proxy (see write_systemd_unit).
    <IfModule mod_headers.c>
        <Location "/socket.io/">
            RequestHeader set X-Real-IP "%{REMOTE_ADDR}e"
        </Location>
    </IfModule>
</IfModule>

<IfModule mod_headers.c>
    # HSTS only once TLS is actually in use for this request.
    <If "%{HTTPS} == on">
        Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
    </If>
</IfModule>

<Location "/__APP_PATH__">
    <IfModule mod_headers.c>
        Header always set X-Content-Type-Options "nosniff"
        Header always set Referrer-Policy "strict-origin-when-cross-origin"
    </IfModule>
</Location>
EOF
    if have_cert; then
      cat <<EOF
<IfModule mod_rewrite.c>
    RewriteEngine On
    # HTTPS for the game path only; the rest of the site served on port 80 is untouched.
    RewriteCond %{HTTPS} off
    RewriteRule ^/?__APP_PATH__(/.*)?\$ https://%{HTTP_HOST}/__APP_PATH__\$1 [R=301,L]
</IfModule>
EOF
    fi
    cat <<'EOF'

<Directory "__PUBLISH_DIR__">
    Options -Indexes +FollowSymLinks
    AllowOverride None
    Require all granted
    <FilesMatch "^index\.html$">
        <IfModule mod_headers.c>
            Header set Cache-Control "no-cache"
        </IfModule>
    </FilesMatch>
</Directory>

<Directory "__PUBLISH_DIR__/assets">
    <IfModule mod_headers.c>
        Header set Cache-Control "public, max-age=31536000, immutable"
    </IfModule>
</Directory>
EOF
  } > "$1"
  substitute "$1" "$DOMAIN" "$APP_PATH" "$GAME_HOST" "$GAME_PORT" "$PUBLISH_DIR" "$DOCROOT"
}

apply_apache() {
  local snippet=/etc/apache2/conf-available/apexslots.conf tmp
  tmp="$(mktemp)"; write_apache_snippet "$tmp"
  if [ "$DRY_RUN" = 1 ]; then
    mkdir -p "$OUT_DIR/apache2/conf-available"; cp "$tmp" "$OUT_DIR/apache2/conf-available/apexslots.conf"
    log "(dry-run) Apache snippet written to $OUT_DIR/apache2/conf-available/apexslots.conf"; rm -f "$tmp"; return 0
  fi
  $SUDO install -m 0644 "$tmp" "$snippet"; rm -f "$tmp"
  for m in proxy proxy_http proxy_ws rewrite headers ssl; do
    command -v a2enmod >/dev/null && $SUDO a2enmod -q "$m" || warn "a2enmod missing — ensure mod_$m is enabled manually"
  done
  command -v a2enconf >/dev/null && $SUDO a2enconf -q apxslots || warn "a2enconf missing — include $snippet manually"
  $SUDO apache2ctl configtest || die "apache config test FAILED — fix $snippet (previous config untouched); see 'apache2ctl configtest'"
  $SUDO systemctl reload apache2 2>/dev/null || $SUDO systemctl restart apache2 || $SUDO apache2ctl graceful
  log "Apache reloaded"
  have_cert || warn "no certificate: /$APP_PATH/ is served over HTTP. Add HTTPS (certbot --apache -d $DOMAIN) or re-run deploy after placing a cert in $CERT_DIR"
}

# ── 7b. Nginx config ────────────────────────────────────────────────────────
write_nginx_snippet() { # $1 = output path
  cat > "$1" <<'EOF'
# Apex Slots — generated by scripts/deploy.sh; re-running deploy overwrites this file.
location = /__APP_PATH__ { return 301 /__APP_PATH__/; }

location /__APP_PATH__/ {
    root __DOCROOT__;
    try_files $uri $uri/ =404;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header Cache-Control "no-cache" always;
}

# Hashed build assets: cache forever (filenames change every build).
location ~* ^/__APP_PATH__/assets/ {
    root __DOCROOT__;
    try_files $uri =404;
    expires 365d;
    add_header Cache-Control "public, immutable" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
}

location /socket.io/ {
    proxy_pass http://__GAME_HOST__:__GAME_PORT__;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
    proxy_send_timeout 60s;
}
EOF
  substitute "$1" "$DOMAIN" "$APP_PATH" "$GAME_HOST" "$GAME_PORT" "$PUBLISH_DIR" "$DOCROOT"
}

write_nginx_server_block() { # $1 = output path (full server{} block(s) for a fresh vhost)
  {
    if have_cert; then
      cat <<EOF
server {
    listen 443 ssl http2;
    server_name __DOMAIN__;

    ssl_certificate $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    root __DOCROOT__;
    server_tokens off;
    client_max_body_size 64k;

    include __SNIPPET_PATH__;

    location / { try_files \$uri \$uri/ =404; }
}

server {
    listen 80;
    server_name __DOMAIN__;

    # Send game traffic to HTTPS; other paths on this name fall through to the docroot.
    location ~ ^/__APP_PATH__(/.*)?\$ { return 301 https://\$host/__APP_PATH__\$1; }
    location / { try_files \$uri \$uri/ =404; }
}
EOF
    else
      cat <<EOF
server {
    listen 80;
    server_name __DOMAIN__;

    root __DOCROOT__;
    server_tokens off;
    client_max_body_size 64k;

    include __SNIPPET_PATH__;

    location / { try_files \$uri \$uri/ =404; }
}
EOF
    fi
  } > "$1"
}

# Insert "include <snippet>;" just before the closing brace of the first
# server {} block whose server_name mentions $DOMAIN. Exits 42 if it cannot.
insert_nginx_include() { # $1 = config file, $2 = snippet include path, $3 = output file
  # Inserts "include <snippet>;" before the closing brace of EVERY server{}
  # block whose server_name mentions $DOMAIN that doesn't already have it
  # (e.g. both :80 redirect and :443 blocks — the old first-match-only version
  # left /socket.io/ unproxied on HTTPS). Idempotent per block, so re-running
  # repairs a partial earlier insertion. Exits 42 if no block matched.
  awk -v dom="$DOMAIN" -v inc="    include $2;" -v incstr="include $2;" '
    function delta(s,   t) { t = s; return gsub(/\{/, "{", t) - gsub(/\}/, "}", t) }
    BEGIN { depth = 0; matched = 0; matched_any = 0; nbuf = 0; hasinc = 0; inserted = 0 }
    {
      before = depth; depth += delta($0)
      if (!matched && index($0, "server_name") && index($0, dom)) {
        matched = 1; matched_any = 1; target = before; nbuf = 0; hasinc = 0
      }
      if (matched) {
        buf[++nbuf] = $0
        if (index($0, incstr)) hasinc = 1
        if (depth < target) {
          for (i = 1; i < nbuf; i++) print buf[i]
          if (!hasinc) { print inc; inserted++ }
          print buf[nbuf]
          matched = 0; nbuf = 0
        }
      } else print
    }
    END {
      if (matched) { for (i = 1; i <= nbuf; i++) print buf[i] }
      if (!matched_any || matched) exit 42
    }
  ' "$1" > "$3"
}

apply_nginx() {
  local snippet_dir=/etc/nginx/snippets snippet_path=/etc/nginx/snippets/apexslots.conf tmp
  mkdir -p "$OUT_DIR/nginx/snippets" 2>/dev/null || true
  tmp="$(mktemp)"; write_nginx_snippet "$tmp"
  if [ "$DRY_RUN" = 1 ]; then
    mkdir -p "$OUT_DIR/nginx/snippets"; cp "$tmp" "$OUT_DIR/nginx/snippets/apexslots.conf"
    log "(dry-run) Nginx snippet written to $OUT_DIR/nginx/snippets/apexslots.conf"
    if ! grep -Rl "server_name[^;]*$DOMAIN" /etc/nginx/sites-enabled/ /etc/nginx/conf.d/ 2>/dev/null | grep -q .; then
      write_nginx_server_block "$OUT_DIR/nginx/sites-enabled-$DOMAIN.conf"
      sed -i "s|__SNIPPET_PATH__|/etc/nginx/snippets/apexslots.conf|g; s|__DOMAIN__|$DOMAIN|g; s|__APP_PATH__|$APP_PATH|g; s|__DOCROOT__|$DOCROOT|g" "$OUT_DIR/nginx/sites-enabled-$DOMAIN.conf"
      log "(dry-run) no existing server_name $DOMAIN block found — sample full server block at $OUT_DIR/nginx/sites-enabled-$DOMAIN.conf"
    else
      log "(dry-run) would insert 'include /etc/nginx/snippets/apexslots.conf;' into the existing server_name $DOMAIN block"
    fi
    rm -f "$tmp"; return 0
  fi
  $SUDO mkdir -p "$snippet_dir"
  $SUDO install -m 0644 "$tmp" "$snippet_path"; rm -f "$tmp"

  # Search BOTH config dirs: the block that actually wins for a server_name on
  # a given listen socket may live in conf.d while sites-enabled holds another
  # copy — editing only one leaves /socket.io/ unproxied (nginx 404).
  local confdirs=()
  [ -d /etc/nginx/sites-enabled ] && confdirs+=(/etc/nginx/sites-enabled)
  [ -d /etc/nginx/conf.d ] && confdirs+=(/etc/nginx/conf.d)
  local existing_files=""
  [ ${#confdirs[@]} -gt 0 ] && existing_files="$(grep -Rl "server_name[^;]*\b$DOMAIN\b" "${confdirs[@]}" 2>/dev/null | grep -v '\.bak\.' | sort -u || true)"
  if [ -n "$existing_files" ]; then
    local f bak out bakdir=/var/backups/apexslots
    $SUDO mkdir -p "$bakdir"
    for f in $existing_files; do
      # Backups must NOT live in sites-enabled/conf.d — nginx includes every
      # file there, so a .bak copy becomes a duplicate (ignored) server block.
      bak="$bakdir/$(basename "$f").bak.$(date +%s)"; out="$(mktemp)"
      $SUDO cp -a "$f" "$bak"
      if insert_nginx_include "$f" "$snippet_path" "$out" && $SUDO install -m 0644 "$out" "$f" \
         && $SUDO nginx -t 2>/dev/null; then
        log "include ensured in every matching block of $f (backup $bak)"
      else
        $SUDO cp -a "$bak" "$f"
        die "could not safely add the Apex Slots locations to $f (or nginx -t failed) — restored backup. Add this line inside EVERY server_name $DOMAIN block (e.g. the :443 one) manually:  include $snippet_path;  (snippet already installed)"
      fi
      rm -f "$out"
    done
  else
    local block; block="$(mktemp)"
    write_nginx_server_block "$block"
    sed -i "s|__SNIPPET_PATH__|$snippet_path|g; s|__DOMAIN__|$DOMAIN|g; s|__APP_PATH__|$APP_PATH|g; s|__DOCROOT__|$DOCROOT|g" "$block"
    $SUDO install -m 0644 "$block" "/etc/nginx/sites-enabled/$DOMAIN" || $SUDO install -m 0644 "$block" "/etc/nginx/conf.d/$DOMAIN.conf"
    rm -f "$block"
    $SUDO nginx -t || die "nginx -t FAILED after adding the Apex Slots server block — remove /etc/nginx/sites-enabled/$DOMAIN and investigate"
    log "created Nginx server block for $DOMAIN"
  fi
  $SUDO systemctl reload nginx 2>/dev/null || $SUDO systemctl restart nginx || $SUDO nginx -s reload
  log "Nginx reloaded"
}

# ── 8. verify ───────────────────────────────────────────────────────────────
verify() {
  [ "$DRY_RUN" = 1 ] && { log "(dry-run) skipping live verification"; return 0; }
  wait_for_health
  # Bug fixed in Session 6: this used to be "http${scheme:+s}" with scheme
  # holding a port number — always non-empty, so always https, and no-cert
  # (plain HTTP) deploys could never verify. scheme/port now track have_cert.
  local scheme=http port=80
  have_cert && { scheme=https; port=443; }
  local site_ok=0
  if curl -s --resolve "$DOMAIN:$port:127.0.0.1" -o /dev/null -w '%{http_code}' "$scheme://$DOMAIN/$APP_PATH/" 2>/dev/null | grep -q '^200$' \
     || curl -sk --resolve "$DOMAIN:$port:127.0.0.1" "$scheme://$DOMAIN/$APP_PATH/" 2>/dev/null | grep -q 'id="root"'; then
    site_ok=1
    log "site answers at $scheme://$DOMAIN/$APP_PATH/"
  else
    warn "could not verify $scheme://$DOMAIN/$APP_PATH/ locally (--resolve to 127.0.0.1 failed) — check DNS/firewall, then open the URL in a browser"
  fi
  # The proxy is the part that silently breaks (wrong server block wins → nginx
  # 404 while the static site still serves fine), so probe it explicitly: a
  # real Socket.io polling handshake returns a session id.
  if curl -sk --resolve "$DOMAIN:$port:127.0.0.1" "$scheme://$DOMAIN/socket.io/?EIO=4&transport=polling" 2>/dev/null | grep -q '"sid"'; then
    log "socket.io answers through the proxy at $scheme://$DOMAIN/socket.io/"
  elif [ "$site_ok" = 1 ]; then
    die "site serves but /socket.io/ does not reach the game server through the proxy — check which server block actually wins: sudo nginx -T | grep -nE 'listen|server_name|apexslots' (the snippet must be included in the :443 (or serving) block for $DOMAIN)"
  else
    warn "could not verify /socket.io/ through the proxy either (site itself unreachable locally — see warning above)"
  fi
}

main() {
  resolve_sudo
  if [ "$DOMAIN" = hostname.com ] && [ "$DRY_RUN" != 1 ] && [ "$SKIP_CERT" != 1 ] && [ "$FORCE" != 1 ] && ! have_cert; then
    die "DOMAIN defaults to the placeholder hostname.com. Set your real domain, e.g. sudo DOMAIN=slots.example.com scripts/deploy.sh  (or pass --skip-cert/--force to preview-configure with the placeholder)"
  fi
  log "deploying $REPO_DIR (branch=$BRANCH domain=$DOMAIN path=/$APP_PATH game=$GAME_HOST:$GAME_PORT server=$SERVER_MODE dry_run=$DRY_RUN)"
  git_update
  install_and_build
  detect_server
  detect_docroot
  PUBLISH_DIR="$DOCROOT/$APP_PATH"
  obtain_cert
  # Game server FIRST (Session 6): install + health-check it before the
  # static site is swapped. A broken server fails the deploy here and the
  # previously published dist keeps serving untouched.
  install_game_service
  if [ "$DRY_RUN" = 1 ]; then
    log "(dry-run) would health-check http://$GAME_HOST:$GAME_PORT/health before publishing dist"
  else
    wait_for_health
  fi
  publish_dist
  if [ "$SERVER" = apache ]; then apply_apache; else apply_nginx; fi
  scrub_out_dir # dry-run artifacts must be secret-free (see redact_literal)
  verify
  if have_cert; then
    log "DONE — public testing URL: https://$DOMAIN/$APP_PATH/"
  else
    log "DONE — site: http://$DOMAIN/$APP_PATH/ (no TLS cert configured yet)"
  fi
  log "multiplayer socket: wss://$DOMAIN/socket.io/  (add --skip-cert off / place a cert in $CERT_DIR and re-run to enable HTTPS)"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
