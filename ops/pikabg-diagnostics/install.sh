#!/usr/bin/env bash
# Инсталира колектора от ТОЧЕН commit, без да пипа production checkout-а:
# ползват се само git cat-file / ls-tree / show. Не рестартира нищо.
#
#   install.sh <40-знаков SHA> [път до хранилището]

set -euo pipefail
# Услугата върви с непривилегирован потребител и трябва да чете инсталацията.
umask 022

die() { echo "install: $*" >&2; exit 1; }

SHA="${1:-}"
REPO="${2:-/var/www/belot-v2}"
PREFIX="${PIKABG_DIAG_PREFIX:-}"
SRC="ops/pikabg-diagnostics"
LIB="$PREFIX/usr/local/lib/pikabg-diagnostics"
SBIN="$PREFIX/usr/local/sbin"

[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "нужен е пълен 40-знаков commit SHA"
git -C "$REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || die "commit $SHA липсва в $REPO (пуснете git fetch)"

if [[ -z "$PREFIX" ]] && systemctl is-active --quiet pikabg-diag.service; then
    die "колекторът работи - първо: pikabg-diag stop"
fi

mapfile -t FILES < <(git -C "$REPO" ls-tree -r --name-only "$SHA" -- "$SRC" | grep -v "^$SRC/test/")
[[ ${#FILES[@]} -gt 0 ]] || die "commit $SHA не съдържа $SRC"

mkdir -p "$LIB/releases" "$SBIN"
STAGING="$(mktemp -d "$LIB/.staging.XXXXXX")"
trap 'rm -rf -- "$STAGING"' EXIT

for file in "${FILES[@]}"; do
    relative="${file#"$SRC"/}"
    mkdir -p "$STAGING/$(dirname "$relative")"
    git -C "$REPO" show "$SHA:$file" > "$STAGING/$relative"
done

{
    echo "commit $SHA"
    (cd "$STAGING" && for file in "${FILES[@]}"; do sha256sum "${file#"$SRC"/}"; done)
} > "$STAGING/VERSION"
chmod 0755 "$STAGING/bin/pikabg-diag"
chmod 0755 "$STAGING"

DEST="$LIB/releases/$SHA"
rm -rf -- "$DEST"
mv -- "$STAGING" "$DEST"
trap - EXIT

printf '#!/usr/bin/env bash\nexec bash "%s/bin/pikabg-diag" "$@"\n' "$DEST" > "$SBIN/pikabg-diag"
chmod 0755 "$SBIN/pikabg-diag"

echo "Инсталирано: $DEST"
cat "$DEST/VERSION"
echo "Следва: pikabg-diag preflight"
