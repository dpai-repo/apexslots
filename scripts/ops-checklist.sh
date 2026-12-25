#!/usr/bin/env bash
# Ops checklist runner — companion to OPERATIONS.md.
#
#   Layer 1 (host metadata)  : automated, pass/fail detected.
#   Layer 2 (browser test)   : human-required — prompted, never automated.
#   Layer 3 (attestation)    : human-required — prompted, optionally recorded.
#
# SECRET SAFETY: this script never reads, prints, or stores the ADMIN_TOKEN
# value. It checks permissions/structure and counts log lines only; grep is
# always -q (boolean) so a matched line that could hold a secret is never
# echoed. Run Layer 2 in the browser yourself; the script only asks outcomes.
#
# Usage:
#   sudo bash scripts/ops-checklist.sh                # full checklist (interactive)
#   sudo bash scripts/ops-checklist.sh --metadata-only # Layer 1 only (CI/automation)
#
# Env overrides: ADMIN_ENV_FILE, APEX_SERVICE, GAME_HOST, GAME_PORT.
# Exit codes: 0 = all pass (incl. human attestation); 1 = a check failed;
#             2 = incomplete (human steps skipped/pending).

set -uo pipefail

METADATA_ONLY=0
[ "${1:-}" = "--metadata-only" ] && METADATA_ONLY=1

ADMIN_ENV_FILE="${ADMIN_ENV_FILE:-/etc/apexslots/apexslots.env}"
SERVICE="${APEX_SERVICE:-apexslots.service}"
UNIT="/etc/systemd/system/${SERVICE}"
GAME_HOST="${GAME_HOST:-127.0.0.1}"
GAME_PORT="${GAME_PORT:-3001}"
HEALTH="http://${GAME_HOST}:${GAME_PORT}/health"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OPS_DOC="${REPO_ROOT}/OPERATIONS.md"

PASS=0; FAIL=0; WARN=0; PENDING=0
ok()   { printf '  [PASS] %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  [FAIL] %s\n' "$1"; FAIL=$((FAIL+1)); }
warn() { printf '  [WARN] %s\n' "$1"; WARN=$((WARN+1)); }
sect() { printf '\n== %s ==\n' "$1"; }

# Human prompt for a checklist item: tallies in the CURRENT shell and sets the
# global ask_result=pass|fail|pending. Returns 0=yes 1=no 2=skip. Reads the tty
# so it works under pipes/sudo. (Do NOT call inside $(...) — that forks a subshell
# and loses the counter increments.)
ask_result=""
ask() {
  local ans
  printf '  %s [y/n/s(kip)] ' "$1"
  read -r ans </dev/tty || ans=s
  case "$ans" in
    y|Y) ok "$1"; ask_result=pass; return 0;;
    n|N) bad "$1"; ask_result=fail; return 1;;
    *)   warn "$1 (skipped — attestation incomplete)"; PENDING=$((PENDING+1)); ask_result=pending; return 2;;
  esac
}
# Plain yes/no prompt that does NOT tally (for script-flow decisions).
confirm() {
  local ans
  printf '  %s [y/N] ' "$1"
  read -r ans </dev/tty || ans=n
  case "$ans" in y|Y) return 0;; *) return 1;; esac
}

printf 'Apex Slots ops checklist (repo: %s)\n' "$REPO_ROOT"
[ "$(id -u)" -ne 0 ] && warn "not root — host metadata checks may fail; re-run with sudo on the deployment host."

# ── Layer 1: host metadata (automated, secret-safe) ──────────────────────────
sect "Layer 1 — host metadata"

if [ ! -e "$ADMIN_ENV_FILE" ] && [ ! -f "$UNIT" ] && ! systemctl list-unit-files "$SERVICE" >/dev/null 2>&1; then
  warn "no env file, unit, or service found — this does not look like the deployment host."
fi

# 1. env file perms/owner (stat only — never cat the file)
if [ -e "$ADMIN_ENV_FILE" ]; then
  perms="$(stat -c '%a' "$ADMIN_ENV_FILE" 2>/dev/null || true)"
  owner="$(stat -c '%U' "$ADMIN_ENV_FILE" 2>/dev/null || true)"
  if [ "$perms" = "600" ] && [ "$owner" = "root" ]; then
    ok "env file is 0600 root ($ADMIN_ENV_FILE)"
  else
    bad "env file perms/owner = ${perms:-?}/${owner:-?} (want 600/root; readable only by root)"
  fi
else
  bad "env file missing: $ADMIN_ENV_FILE"
fi

# 2. unit references EnvironmentFile and carries NO inline secret (grep -q only)
if [ -f "$UNIT" ]; then
  if grep -q 'Environment=ADMIN_TOKEN=' "$UNIT"; then
    bad "unit contains an INLINE ADMIN_TOKEN secret — reinstall via EnvironmentFile (deploy.sh) and rotate"
  elif grep -q 'EnvironmentFile=' "$UNIT"; then
    ok "unit uses EnvironmentFile, no inline secret"
  else
    warn "unit has no EnvironmentFile reference — admin token may not be loaded"
  fi
else
  bad "unit missing: $UNIT"
fi

# 3. service active
state="$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
if [ "$state" = "active" ]; then ok "service active ($SERVICE)"; else bad "service state = ${state:-unknown} (want active)"; fi

# 4. /health ready (capture status + body; body holds no secret — reason/saveError only)
resp="$(curl -sS --max-time 5 -w $'\n%{http_code}' "$HEALTH" 2>/dev/null || true)"
code="${resp##*$'\n'}"; json="${resp%$'\n'*}"
if [ "$code" = "200" ] && printf '%s' "$json" | grep -q '"ready":true'; then
  ok "/health 200 ready"
elif [ "$code" = "503" ]; then
  reason="$(printf '%s' "$json" | grep -o '"reason":"[^"]*"' || true)"
  bad "/health 503 ${reason:-not ready} — see OPERATIONS.md (save-failing / registry-unavailable)"
else
  bad "/health unreachable at $HEALTH (code=${code:-none})"
fi

# 5. valid-length token loaded (server logs only when it did NOT; count, never echo).
#    Only meaningful when the service is actually active — otherwise skip, don't pass.
if [ "$state" != "active" ]; then
  warn "service not active — cannot confirm a valid token loaded"
elif ! command -v journalctl >/dev/null 2>&1; then
  warn "journalctl not installed — cannot confirm token loaded"
else
  jout="$(journalctl -u "$SERVICE" -b 2>&1)"; jrc=$?
  if [ "$jrc" -ne 0 ]; then
    warn "journalctl unavailable/permission-denied — cannot confirm token loaded (need root or systemd-journal)"
  else
    n="$(printf '%s' "$jout" | grep -c 'ADMIN_TOKEN unset/short')"
    if [ "$n" = "0" ]; then ok "no 'ADMIN_TOKEN unset/short' this boot (valid token loaded)"
    else bad "server logged 'ADMIN_TOKEN unset/short' ($n) — token invalid/short, admin disabled"; fi
  fi
fi

# 6. dry-run artifacts secret-free (boolean grep; never echo matched lines)
ex="${REPO_ROOT}/deploy-out/apexslots.env.example"
if [ -f "$ex" ]; then
  if grep -q '<redacted>' "$ex" && ! grep -qE 'ADMIN_TOKEN=[A-Za-z0-9]' "$ex"; then
    ok "dry-run env example is redacted"
  else
    bad "dry-run env example may contain a real token — scrub deploy-out/"
  fi
else
  warn "no dry-run env example artifact (generate with: sudo DRY_RUN=1 scripts/deploy.sh)"
fi
du="${REPO_ROOT}/deploy-out/systemd/apexslots.service"
if [ -f "$du" ]; then
  if grep -q 'Environment=ADMIN_TOKEN=' "$du"; then bad "deploy-out unit has an inline secret"; else ok "deploy-out unit secret-free"; fi
fi

L1_RESULT="pass"; [ "$FAIL" -gt 0 ] && L1_RESULT="fail"

if [ "$METADATA_ONLY" -eq 1 ]; then
  sect "Summary (metadata only)"
  printf 'PASS=%d FAIL=%d WARN=%d\n' "$PASS" "$FAIL" "$WARN"
  [ "$FAIL" -gt 0 ] && exit 1 || exit 0
fi

# ── Layer 2: functional new/old test (HUMAN — browser) ───────────────────────
sect "Layer 2 — functional test (perform in the browser, then confirm)"
cat <<'EOF'
  Do these yourself; the script never handles the token. Set adminToken (NOT
  ownerId) in the apexslots-save-v1 localStorage save — see README admin section.
    a) Admin profile, NEW token, reload -> Track Hub admin row appears.
    b) Own tracks still 'mine'; ownerId unchanged.
    c) One real moderation action succeeds (e.g. approve a pending track).
    d) SEPARATE profile, OLD token, reload -> NO admin controls.
    e) If a legacy client overwrote ownerId with the token: restore original.
EOF
ask 'a) NEW token shows admin controls'; L2_NEW=$ask_result
ask 'b) own tracks mine / ownerId unchanged'; L2_MINE=$ask_result
ask 'c) moderation action succeeded with new token'; L2_ACT=$ask_result
ask 'd) OLD token (separate profile) shows NO admin controls'; L2_OLD=$ask_result
ask 'e) legacy ownerId restored (or n/a)'; L2_RESTORE=$ask_result

# ── Layer 3: attestation (HUMAN — record without the secret) ─────────────────
sect "Layer 3 — record attestation"
printf '  Operator name (for the log): '
read -r operator </dev/tty || operator="unknown"
[ -z "$operator" ] && operator="unknown"
host="$(hostname 2>/dev/null || echo unknown)"
day="$(date -u +%F)"
oid="yes"; { [ "$L2_MINE" = "fail" ] || [ "$L2_RESTORE" = "fail" ]; } && oid="no"
row="| ${day} | ${host} | ${L1_RESULT} | ${L2_NEW} | ${L2_OLD} | ${oid} | ${operator} |"
printf '\n  Rotation-log row (no secret):\n  %s\n' "$row"

if [ -f "$OPS_DOC" ] && grep -qF '|---|---|---|---|---|---|---|' "$OPS_DOC"; then
  if confirm "Append this row to the OPERATIONS.md rotation log?"; then
    tmp="$(mktemp)"
    awk -v row="$row" 'BEGIN{d=0} {print} /^\|---\|---\|---\|---\|---\|---\|---\|$/ && !d {print row; d=1}' "$OPS_DOC" > "$tmp" \
      && mv "$tmp" "$OPS_DOC" \
      && ok "appended to OPERATIONS.md (commit it: git add OPERATIONS.md && git commit)" \
      || { bad "could not append to OPERATIONS.md"; rm -f "$tmp"; }
  else
    warn "not appended — paste the row into OPERATIONS.md manually and commit"
  fi
else
  warn "OPERATIONS.md rotation-log table not found — paste the row manually"
fi

# ── Summary ──────────────────────────────────────────────────────────────────
sect "Summary"
printf 'PASS=%d FAIL=%d WARN=%d PENDING=%d\n' "$PASS" "$FAIL" "$WARN" "$PENDING"
if [ "$FAIL" -gt 0 ]; then
  printf 'RESULT: FAILED — resolve the [FAIL] items above before declaring the gate verified.\n'
  exit 1
elif [ "$PENDING" -gt 0 ]; then
  printf 'RESULT: INCOMPLETE — human steps were skipped; finish Layer 2/3 to close the gate.\n'
  exit 2
else
  printf 'RESULT: VERIFIED — rotation gate closed. Commit the OPERATIONS.md attestation row.\n'
  exit 0
fi
