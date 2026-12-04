#!/usr/bin/env bash
#
# frontend-release-retention.sh — ръчен преглед/прилагане на retention за
# frontend release директориите (същата логика като стъпка 9b в
# scripts/deploy-frontend-production.sh, виж scripts/lib/frontendReleaseRetention.sh).
#
# Употреба (на production сървъра, от /var/www/belot-v2):
#   bash scripts/frontend-release-retention.sh            # DRY-RUN (по подразбиране)
#   bash scripts/frontend-release-retention.sh --dry-run  # същото
#   bash scripts/frontend-release-retention.sh --apply    # реално изтриване
#
# Държи СЪЩИЯ flock като frontend deploy-а — не върви паралелно с deploy.
# Изисква current и frontend.json marker да сочат към един и същ release
# (след ръчен rollback marker-ът не съвпада -> SKIPPED, нищо не се трие).
# Никога не пипа shared assets/, current, база, backups. Не вика --gc-assets.
#
# Изход: 0 — OK/dry-run; 2 — SKIPPED (нищо не е изтрито); 3 — грешка при
# изтриване (частично); 1 — грешка в самия скрипт (lock, аргументи).

set -euo pipefail

# Production стойности (същите като в deploy-frontend-production.sh).
# FRR_* override-ите са само за тестовете със симулирана директория.
PROJECT_ROOT="${FRR_PROJECT_ROOT:-/var/www/belot-v2}"
RELEASES_DIR="${FRR_RELEASES_DIR:-$PROJECT_ROOT/releases}"
CURRENT_LINK="${FRR_CURRENT_LINK:-$PROJECT_ROOT/current}"
LOCK_FILE="${FRR_LOCK_FILE:-/var/lock/belot-v2-frontend-production.lock}"
DEPLOY_STATE_DIR="${FRR_DEPLOY_STATE_DIR:-/var/lib/belot-v2/deploy-state}"
FRONTEND_STATE_FILE="$DEPLOY_STATE_DIR/frontend.json"
FRONTEND_PROTECTED_RELEASES_FILE="$DEPLOY_STATE_DIR/frontend-protected-releases"

log() { printf '[release-retention-cli] %s\n' "$1"; }
fail() { printf '[release-retention-cli] STOP: %s\n' "$1" >&2; exit 1; }

MODE="dry-run"
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) fail "Непознат аргумент: $1" ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RETENTION_LIB="$SCRIPT_DIR/lib/frontendReleaseRetention.sh"
[ -f "$RETENTION_LIB" ] || fail "Библиотеката липсва: $RETENTION_LIB"

command -v flock >/dev/null 2>&1 || fail "flock не е намерен в PATH."
exec 200>"$LOCK_FILE"
if ! flock -n 200; then
  fail "Друг frontend deploy/retention държи lock-а ($LOCK_FILE) — изчакай го. Нищо не е изтрито."
fi
log "Lock: OK ($LOCK_FILE). Режим: $MODE"

# shellcheck source=lib/frontendReleaseRetention.sh
. "$RETENTION_LIB"
set +e
frr_run --mode "$MODE" \
  --project-root "$PROJECT_ROOT" \
  --releases-dir "$RELEASES_DIR" \
  --current-link "$CURRENT_LINK" \
  --marker-file "$FRONTEND_STATE_FILE" \
  --protected-list "$FRONTEND_PROTECTED_RELEASES_FILE"
RC=$?
set -e
case "$RC" in
  0) log "Готово ($MODE)." ;;
  2) log "SKIPPED — нищо не е изтрито (виж причината по-горе)." ;;
  *) log "ГРЕШКА при изтриване (rc=$RC) — виж реда ERROR по-горе; останалите releases не са пипани." ;;
esac
exit "$RC"
