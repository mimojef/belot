#!/usr/bin/env bash
# Две временни копия на сървъра (WIP и база) извън repo-то + еднаква добавка + build.
set -euo pipefail
S="$1"
REPO="d:/PROJECT/Belot-V2"
for pair in wip:cd8f6ffb base:406c4b76; do
  name="${pair%%:*}"; sha="${pair##*:}"
  root="$S/final-test/$name"
  mkdir -p "$root"
  git -C "$REPO" archive "$sha" server/src server/database/migrations server/package.json server/tsconfig.json | tar -x -C "$root"
  mkdir -p "$root/server/database/data"
  MSYS2_ARG_CONV_EXCL='*' cmd /c mklink /J "$(cygpath -w "$root/server/node_modules")" "$(cygpath -w "$REPO/server/node_modules")" >/dev/null
  MSYS2_ARG_CONV_EXCL='*' cmd /c mklink /J "$(cygpath -w "$root/node_modules")" "$(cygpath -w "$REPO/node_modules")" >/dev/null
  node -e '
    const fs = require("node:fs"); const f = process.argv[1]; let s = fs.readFileSync(f, "utf8")
    for (const team of ["teamA", "teamB"]) {
      const re = new RegExp("(match: \\{[^}]*?" + team + ": )0,")
      if (!re.test(s)) throw new Error("patch anchor missing " + team)
      s = s.replace(re, "$1room.config.tournamentRoundType === \x27semifinal\x27 ? 150 : 0,")
    }
    fs.writeFileSync(f, s)
  ' "$root/server/src/game/createInitialAuthoritativeGameState.ts"
  (cd "$root/server" && node node_modules/typescript/bin/tsc -p tsconfig.json)
  echo "$name $sha prepared"
done
git diff --no-index --stat "$S/final-test/base/server/src" "$S/final-test/wip/server/src" || true
grep -n "semifinal" "$S"/final-test/*/server/src/game/createInitialAuthoritativeGameState.ts
