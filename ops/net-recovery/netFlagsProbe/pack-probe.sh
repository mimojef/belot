#!/bin/bash
# Пакетира пробата ЛОКАЛНО (на dev машината) в /tmp/nf-probe.tgz — без build и без достъп до production.
# Предпоставка: server/dist е компилиран от commit-а, който ще се деплойва (npm run build в server/ — само локално).
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../../.. && pwd)"
SRC="$ROOT/server/src/diagnostics"; DIST="$ROOT/server/dist/diagnostics"
for f in netFlags reconnectDiagnostics; do
  [ -f "$DIST/$f.js" ] || { echo "Липсва $DIST/$f.js — първо: (cd server && npx tsc -p tsconfig.json)"; exit 1; }
  [ "$DIST/$f.js" -nt "$SRC/$f.ts" ] || { echo "ВНИМАНИЕ: $DIST/$f.js е по-стар от $SRC/$f.ts — прекомпилирай локално (cd server && npx tsc -p tsconfig.json)"; exit 1; }
done
STAGE="$(mktemp -d)"
mkdir -p "$STAGE/nf-probe/diagnostics"
cp probe.mjs package.json "$STAGE/nf-probe/"
cp "$DIST/netFlags.js" "$DIST/reconnectDiagnostics.js" "$STAGE/nf-probe/diagnostics/"
tar -czf /tmp/nf-probe.tgz -C "$STAGE" nf-probe
rm -rf "$STAGE"
echo "Готово: /tmp/nf-probe.tgz"; tar -tzf /tmp/nf-probe.tgz
(command -v sha256sum >/dev/null && sha256sum /tmp/nf-probe.tgz) || true
