#!/bin/bash
# net-recovery: безопасна промяна на net-flags.json на VPS — ЕДИН флаг наведнъж, атомична замяна (tmp в същата директория + mv), валидиране на името и процента.
# Не рестартира нищо; сървърът вижда промяната през fs.watch (< 1 s) и праща net_flags на свързаните клиенти (RUNBOOK §4).
#
#   bash setNetFlags.sh --show                 # текущото състояние (само чете)
#   bash setNetFlags.sh telemetry 100          # задава/променя ЕДИН флаг (0..100); останалите се запазват
#   bash setNetFlags.sh ludoCtx 5
#   bash setNetFlags.sh --off                  # АВАРИЙНО ИЗКЛЮЧВАНЕ: всички флагове → 0 (празен списък)
#
# Променливи (по подразбиране като в RUNBOOK §1): DIAG=/var/www/belot-v2/server/database/diagnostics ; PM2OUT=<pm2 out лог> (по избор — за показване на реда [net-flags]).
set -euo pipefail
DIAG="${DIAG:-/var/www/belot-v2/server/database/diagnostics}"
FILE="$DIAG/net-flags.json"
KNOWN="telemetry ludoCtx ludoLiveness ludoEndResolve svaraCtx dominoCtx lobbyReconcile lobbySoftRetry firstConnectNoReload reloadPolicy supervisor wakeObserve wakeAct pwaSafe"
command -v node >/dev/null || { echo "node не е намерен"; exit 1; }
[ -d "$DIAG" ] || { echo "Липсва директорията $DIAG"; exit 1; }

current() { [ -f "$FILE" ] && cat "$FILE" || echo '{"v":1,"flags":{}}'; }
show() { echo "Файл: $FILE"; current; if [ -n "${PM2OUT:-}" ] && [ -f "$PM2OUT" ]; then echo "--- последни [net-flags] редове:"; tail -n 400 "$PM2OUT" | grep '^\[net-flags\] ' | tail -n 3 || true; fi; }

case "${1:-}" in
  ""|-h|--help) sed -n '2,12p' "$0"; exit 0 ;;
  --show) show; exit 0 ;;
esac

if [ "$1" = "--off" ]; then
  NEXT='{"v":1,"flags":{}}'
else
  [ $# -eq 2 ] || { echo "Употреба: setNetFlags.sh <флаг> <0..100> | --off | --show"; exit 1; }
  NEXT="$(NAME="$1" PERCENT="$2" KNOWN="$KNOWN" CURRENT="$(current)" node -e '
    const { NAME, PERCENT, KNOWN, CURRENT } = process.env
    if (!KNOWN.split(" ").includes(NAME)) { console.error("Непознат флаг: " + NAME + "\nПознати: " + KNOWN); process.exit(2) }
    if (!/^(0|[1-9][0-9]?|100)$/.test(PERCENT)) { console.error("Процентът трябва да е цяло число 0..100"); process.exit(2) }
    let flags = {}
    try { const parsed = JSON.parse(CURRENT); if (parsed && typeof parsed.flags === "object" && parsed.flags !== null) flags = parsed.flags } catch { console.error("Текущият файл е повреден — коригирай го или ползвай --off"); process.exit(2) }
    flags[NAME] = Number(PERCENT)
    for (const key of Object.keys(flags)) if (flags[key] === 0) delete flags[key]
    process.stdout.write(JSON.stringify({ v: 1, flags }))
  ')" || exit 1
fi

TMP="$FILE.tmp.$$"
printf '%s\n' "$NEXT" > "$TMP"
mv "$TMP" "$FILE"          # атомична замяна в същата файлова система
echo "Записано:"; show
