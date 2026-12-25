#!/usr/bin/env bash
# Домино — безопасно измерване на VPS (Етап 5Ж: R2 конкуренция за SQLite, N5 спиране/възстановяване при много мачове).
#
# НЕ СЕ ПУСКА без отделно писмено разрешение на собственика. Скриптът:
#   • НЕ отваря, не чете и не пише production базата — всяка проба работи върху СОБСТВЕНА изолирана база във временна папка (`mktemp -d`) на същата файлова система;
#   • НЕ чете `.env` и production тайни — node се стартира с изчистена среда (`env -i`), само с PATH/HOME;
#   • отказва да тръгне при: работна папка вътре в/равна на папката на production базата, малко свободно място, високо натоварване, прозорец на резервното копие (минути 38–46), `NODE_ENV=production` в средата;
#   • пуска пробите със снижен приоритет (`nice -n 19`, `ionice -c3`, ако ги има), по една наведнъж, с таймаут; прекъсване (Ctrl+C) почиства САМО собствената временна папка;
#   • резултатите (текст + JSON + описание на средата) се пишат в `--out` (по подразбиране `$WORK_PARENT/domino-measure-results-<време>`), а не в production папки.
#
# Употреба (стъпките са от най-леката към най-тежката; пускай ПО ЕДНА и гледай натоварването на сървъра):
#   run-domino-measure.sh --checkout=/var/tmp/domino-5j/repo --production-db=/ПЪТ/ДО/production/belot-v2.sqlite --step=env
#   … --step=analysis        (≈ 1 мин; суров fsync / FULL / FULL без автоматичен checkpoint върху диска на production)
#   … --step=contention-quick (≈ 2 мин; 40 мача × 8 s и външен писател)
#   … --step=scale-quick     (≈ 2–3 мин; 250 и 1000 мача: спиране и възстановяване)
#   … --step=contention      (≈ 6–8 мин)   … --step=scale (≈ 10–15 мин)
# Допълнителни аргументи: --work-parent=<папка> (по подразбиране /var/tmp/domino-measure; ТРЯБВА да е на същата файлова система като production базата), --out=<папка>, --dry-run, --ignore-backup-window.
#
# `--checkout` е ЧИСТ checkout на `feature/domino` на документирания SHA със СОБСТВЕН `npm ci` (никога node_modules или файлове на production release-а).
set -euo pipefail

STEP=""
CHECKOUT=""
PRODUCTION_DB=""
WORK_PARENT="/var/tmp/domino-measure"
OUT=""
DRY_RUN=0
IGNORE_BACKUP_WINDOW=0

for arg in "$@"; do
  case "$arg" in
    --step=*) STEP="${arg#*=}" ;;
    --checkout=*) CHECKOUT="${arg#*=}" ;;
    --production-db=*) PRODUCTION_DB="${arg#*=}" ;;
    --work-parent=*) WORK_PARENT="${arg#*=}" ;;
    --out=*) OUT="${arg#*=}" ;;
    --dry-run) DRY_RUN=1 ;;
    --ignore-backup-window) IGNORE_BACKUP_WINDOW=1 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

die() { echo "REFUSED: $*" >&2; exit 2; }
say() { echo "[domino-measure] $*"; }
run() { if [ "$DRY_RUN" = 1 ]; then echo "DRY-RUN: $*"; else "$@"; fi; }

case "$STEP" in env|analysis|contention-quick|scale-quick|contention|scale) ;; *) die "--step must be one of: env, analysis, contention-quick, scale-quick, contention, scale" ;; esac
[ -n "$CHECKOUT" ] || die "--checkout=<clean checkout of feature/domino with its own npm ci> is required"
[ -n "$PRODUCTION_DB" ] || die "--production-db=<path of the production database> is required (only to REFUSE overlapping paths; the file is never opened)"
[ -d "$CHECKOUT/server/scripts" ] || die "the checkout has no server/scripts: $CHECKOUT"
[ -d "$CHECKOUT/server/node_modules" ] || die "the checkout has no own node_modules (run npm ci INSIDE the checkout, never reuse the production release): $CHECKOUT/server/node_modules"
[ "${NODE_ENV:-}" != "production" ] || die "NODE_ENV=production is set in this shell — open a clean shell (the measurement must not inherit the production environment)"

# ── Пътища: никога върху/вътре в production ─────────────────────────────────────────────
real() { (cd "$1" 2>/dev/null && pwd -P) || echo "$1"; }
PROD_DIR="$(real "$(dirname "$PRODUCTION_DB")")"
mkdir -p "$WORK_PARENT"
WORK_PARENT_REAL="$(real "$WORK_PARENT")"
case "$WORK_PARENT_REAL/" in "$PROD_DIR"/*|"$PROD_DIR/") die "the work folder is inside the production database folder ($PROD_DIR)" ;; esac
case "$PROD_DIR/" in "$WORK_PARENT_REAL"/*) die "the work folder contains the production database folder ($PROD_DIR)" ;; esac
CHECKOUT_REAL="$(real "$CHECKOUT")"
case "$CHECKOUT_REAL/" in "$PROD_DIR"/*) die "the checkout is inside the production database folder" ;; esac

# ── Свободно място и натоварване ────────────────────────────────────────────────────────
if command -v df >/dev/null 2>&1; then
  FREE_KB="$(df -Pk "$WORK_PARENT_REAL" | awk 'NR==2 {print $4}')"
  [ "${FREE_KB:-0}" -ge 2097152 ] || die "less than 2 GiB free in $WORK_PARENT_REAL"
fi
if [ "$DRY_RUN" != 1 ] && [ -r /proc/loadavg ] && command -v nproc >/dev/null 2>&1; then
  LOAD1="$(cut -d' ' -f1 /proc/loadavg)"
  CORES="$(nproc)"
  awk -v l="$LOAD1" -v c="$CORES" 'BEGIN { exit !(l > c * 0.5) }' && die "the 1-minute load ($LOAD1) is above 50% of $CORES cores — not a quiet moment"
fi
MINUTE="$(date +%M)"
if [ "$DRY_RUN" != 1 ] && [ "$IGNORE_BACKUP_WINDOW" != 1 ] && [ "$((10#$MINUTE))" -ge 38 ] && [ "$((10#$MINUTE))" -le 46 ]; then die "the hourly backup window (minute 41) — wait until minute 47 or pass --ignore-backup-window with the owner's permission"; fi
SAME_FS="unknown"
if command -v findmnt >/dev/null 2>&1; then
  A="$(findmnt -n -o TARGET -T "$WORK_PARENT_REAL" 2>/dev/null || true)"; B="$(findmnt -n -o TARGET -T "$PROD_DIR" 2>/dev/null || true)"
  if [ -n "$A" ] && [ -n "$B" ]; then if [ "$A" = "$B" ]; then SAME_FS="yes ($A)"; else SAME_FS="NO ($A vs $B)"; fi; fi
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
[ -n "$OUT" ] || OUT="$WORK_PARENT_REAL/domino-measure-results-$STAMP"
WORK="$(mktemp -d "$WORK_PARENT_REAL/run-$STAMP-XXXXXX")"
cleanup() { case "$WORK" in "$WORK_PARENT_REAL"/run-*) rm -rf "$WORK" ;; esac; }
trap cleanup EXIT INT TERM
run mkdir -p "$OUT"

# ── Среда (без тайни) ───────────────────────────────────────────────────────────────────
describe_env() {
  {
    echo "stamp=$STAMP"; echo "step=$STEP"; echo "checkout=$CHECKOUT_REAL"; echo "git_sha=$(cd "$CHECKOUT_REAL" && git rev-parse HEAD 2>/dev/null || echo unknown)"
    echo "work=$WORK"; echo "same_filesystem_as_production_database=$SAME_FS"
    uname -a 2>/dev/null || true; node -v 2>/dev/null || true
    command -v nproc >/dev/null 2>&1 && echo "nproc=$(nproc)" || true
    command -v free >/dev/null 2>&1 && free -m || true
    uptime 2>/dev/null || true
    command -v lsblk >/dev/null 2>&1 && lsblk -d -o NAME,ROTA,TYPE,SIZE 2>/dev/null || true
    command -v findmnt >/dev/null 2>&1 && findmnt -T "$WORK_PARENT_REAL" -o TARGET,SOURCE,FSTYPE,OPTIONS 2>/dev/null || true
    df -h "$WORK_PARENT_REAL" 2>/dev/null || true
  } > "$OUT/env-$STEP.txt" 2>&1
  say "environment written to $OUT/env-$STEP.txt (same filesystem as production database: $SAME_FS)"
}
if [ "$DRY_RUN" = 1 ]; then say "dry run: nothing is executed; environment would be written to $OUT/env-$STEP.txt"; else describe_env; fi
[ "$STEP" = "env" ] && { say "done (environment only)"; exit 0; }

# ── Изпълнение със снижен приоритет и ИЗЧИСТЕНА среда ───────────────────────────────────
LOW=()
command -v nice >/dev/null 2>&1 && LOW+=(nice -n 19)
command -v ionice >/dev/null 2>&1 && LOW+=(ionice -c3)
bench() { # име, таймаут (сек), аргументи на npm скрипта
  local name="$1" limit="$2"; shift 2
  say "running $name (timeout ${limit}s) …"
  if [ "$DRY_RUN" = 1 ]; then echo "DRY-RUN: (cd $CHECKOUT_REAL/server && ${LOW[*]:-} timeout $limit env -i PATH=$PATH HOME=$HOME TMPDIR=$WORK NODE_ENV=measure node --import tsx scripts/$name.ts $* )"; return 0; fi
  ( cd "$CHECKOUT_REAL/server" && "${LOW[@]}" timeout "$limit" env -i "PATH=$PATH" "HOME=$HOME" "TMPDIR=$WORK" "NODE_ENV=measure" node --import tsx "scripts/$name.ts" "$@" ) 2>&1 | tee "$OUT/$name-$STEP.txt"
}
case "$STEP" in
  analysis)         bench benchDominoReliability 600 --only=analysis --dir="$WORK" --json="$OUT/reliability-analysis.json" ;;
  contention-quick) bench benchDominoContention 600 --quick --dir="$WORK" --json="$OUT/contention-quick.json" ;;
  contention)       bench benchDominoContention 1500 --dir="$WORK" --json="$OUT/contention.json" ;;
  scale-quick)      bench benchDominoScale 900 --quick --dir="$WORK" --json="$OUT/scale-quick.json" ;;
  scale)            bench benchDominoScale 2400 --dir="$WORK" --json="$OUT/scale.json" ;;
esac
say "finished: results are in $OUT; the temporary work folder $WORK is removed on exit; the production database was never opened"
