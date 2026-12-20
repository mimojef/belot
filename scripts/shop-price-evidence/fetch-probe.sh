#!/usr/bin/env bash
# Сваля ЕДНА архивна снимка от Google Drive на потоци, проверява я и извлича само цените на
# 21-те продукта. Минимално натоварване на production VPS:
#   * архивът НЕ се записва на диска (rclone cat → zstd -dc → временен .sqlite);
#   * SHA-256 на потока се сверява със записания до архива .sha256;
#   * nice/ionice (idle) + ограничение на скоростта; едно сваляне наведнъж;
#   * временната база (≈ 1 GB) се трие веднага след четенето (trap), остава само малък JSON.
# Нищо не се пише в production базата или в /var/www.
#
#   ./fetch-probe.sh <YYYY-MM-DD>/belot-v2-<stamp>.sqlite.zst [изходна-папка]
set -euo pipefail

WORK_ROOT="${WORK_ROOT:-/var/tmp}"
REMOTE="${PIKABG_REMOTE:-pikabg-drive:PikaBG-Backups/database}"
BWLIMIT="${BWLIMIT:-8M}"
MIN_FREE_KB="${MIN_FREE_KB:-2621440}"        # 2,5 GB свободно в WORK_ROOT
export RCLONE_CONFIG="${RCLONE_CONFIG:-/root/.config/rclone/rclone.conf}"

rel="${1:?Употреба: $0 <YYYY-MM-DD>/belot-v2-<stamp>.sqlite.zst [изходна-папка]}"
out_dir="${2:-$PWD/probes}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

name="$(basename "$rel")"
[[ "$name" =~ ^belot-v2-([0-9]{8}T[0-9]{6}Z)\.sqlite\.zst$ ]] || { echo "Невалидно име на архив: $name" >&2; exit 2; }
stamp="${BASH_REMATCH[1]}"
stamp_iso="${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}.000Z"

umask 077
mkdir -p "$out_dir"
out_file="$out_dir/${name%.sqlite.zst}.json"
if [[ -s "$out_file" ]]; then echo "Вече е проверена: $out_file (пропускам)"; exit 0; fi

free_kb="$(df --output=avail -k "$WORK_ROOT" | tail -1 | tr -d ' ')"
(( free_kb >= MIN_FREE_KB )) || { echo "Недостатъчно място в $WORK_ROOT: ${free_kb} KB (нужни ${MIN_FREE_KB})" >&2; exit 3; }

work="$(mktemp -d "$WORK_ROOT/price-proof.XXXXXX")"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

expected="$(rclone cat "$REMOTE/$rel.sha256" | awk '{print $1}')"
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "Липсва/невалиден .sha256 до архива: $rel" >&2; exit 4; }

mkfifo "$work/sha.fifo"
sha256sum < "$work/sha.fifo" | awk '{print $1}' > "$work/actual.sha" &
sha_pid=$!

echo "[fetch] $rel → поток (bwlimit $BWLIMIT)"
nice -n 19 ionice -c3 rclone cat "$REMOTE/$rel" --bwlimit "$BWLIMIT" \
  | tee "$work/sha.fifo" \
  | nice -n 19 ionice -c3 zstd -dc > "$work/snapshot.sqlite"
wait "$sha_pid"
actual="$(cat "$work/actual.sha")"

if [[ "$actual" != "$expected" ]]; then
  echo "SHA-256 НЕ съвпада ($actual ≠ $expected) — снимката не се ползва." >&2
  exit 5
fi

node "$here/price-history-proof.mjs" probe "$work/snapshot.sqlite" \
  --stamp="$stamp_iso" --label="$name" --sha256="$actual" --expected-sha256="$expected" --out="$out_file"
echo "[fetch] готово: $out_file (sha256 съвпада; временната база е изтрита)"
