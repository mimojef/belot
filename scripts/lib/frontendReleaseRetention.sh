#!/usr/bin/env bash
#
# frontendReleaseRetention.sh — библиотека (source), НЕ самостоятелен скрипт.
#
# Ограничава frontend release директориите (releases/<YYYYmmddHHMMSS>-<id>)
# до 3 обикновени версии: активната (current + deployment marker) и двете
# най-нови предишни валидни версии, подходящи за rollback. Изключенията
# (защитени, rollback reference, по-нови от активната, непознат формат,
# symlink-ове) се запазват независимо от лимита и се изброяват изрично.
#
# Използва се от:
#   - scripts/deploy-frontend-production.sh — САМО след успешен switch,
#     успешни post-switch проверки и успешно записан frontend.json marker,
#     под същия flock (стъпка 9b; по подразбиране apply, FRONTEND_RELEASE_RETENTION
#     =dry-run само показва плана, =off изключва);
#   - scripts/frontend-release-retention.sh — ръчен преглед (dry-run по
#     подразбиране) / прилагане под същия flock.
#
# Пипа САМО директни поддиректории на releases/ с познат формат. Никога:
# shared assets/, current, server/database, backups, protected-releases,
# файлове/директории извън releases/, symlink записи в releases/ (изобщо не
# се трият). rm е с --one-file-system и не следва symlink-ове вътре в
# изтривания release. Fail-closed: при всяко несигурно състояние НИЩО не
# се трие.
#
# Изход на frr_run:
#   0 — планът е изпълнен (или dry-run), вкл. "няма какво да се трие";
#   2 — SKIPPED: предусловие не е изпълнено, НИЩО не е изтрито;
#   3 — ERROR по време на изтриване: спряно при първата грешка (частично).
#
# Изисква bash >= 4.4 (асоциативни масиви, mapfile -d ''), GNU readlink -f,
# GNU rm (--one-file-system), find, sort -z, du.

# Обикновени версии = активната + FRR_KEEP_PREVIOUS предишни.
FRR_KEEP_PREVIOUS=2

frr_log() { printf '[release-retention] %s\n' "$1"; }

# Познат формат на release директория:
#   deploy-frontend-production.sh: <UTC YYYYmmddHHMMSS>-<git short sha>
#   deployFrontendAtomic.sh:       <UTC YYYYmmddHHMMSS>-<BUILD_ID> (sha или t<ms>)
# Всичко друго е "непознат формат" и НИКОГА не се трие.
frr_is_release_name() {
  [[ "$1" =~ ^[0-9]{14}-[0-9a-f]{7,40}$ ]] || [[ "$1" =~ ^[0-9]{14}-t[0-9]{10,16}$ ]]
}

# Каноничен (абсолютен, без symlink компоненти) път; празно при грешка.
frr_canon() {
  readlink -f -- "$1" 2>/dev/null || true
}

# Валиден release за rollback: истинска директория (не symlink) с непразен,
# истински (не symlink) index.html.
frr_is_valid_release_dir() {
  local dir="$1"
  [ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/index.html" ] && [ ! -L "$dir/index.html" ] && [ -s "$dir/index.html" ]
}

# Стойност на "key": "value" от frontend.json — само ако ключът се среща
# ТОЧНО веднъж (формат, записван от deploy-frontend-production.sh).
frr_marker_field() {
  local file="$1" key="$2" lines count value
  lines="$(grep -E "^[[:space:]]*\"$key\"[[:space:]]*:" -- "$file" 2>/dev/null || true)"
  [ -n "$lines" ] || return 1
  count="$(printf '%s\n' "$lines" | wc -l | tr -d '[:space:]')"
  [ "$count" = "1" ] || return 1
  value="$(printf '%s\n' "$lines" | sed -nE "s/^[[:space:]]*\"$key\"[[:space:]]*:[[:space:]]*\"([^\"]*)\"[[:space:]]*,?[[:space:]]*\$/\\1/p")"
  [ -n "$value" ] || return 1
  printf '%s\n' "$value"
}

frr_skip() {
  frr_log "SKIPPED — нищо не е изтрито: $1"
  return 2
}

frr_run() {
  local LC_ALL=C
  local mode="" project_root="" releases_dir="" current_link="" marker_file=""
  local protected_list="" expected_release="" expected_git_sha="" rollback_ref=""

  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || { frr_skip "аргументът $1 няма стойност"; return 2; }
    case "$1" in
      --mode) mode="$2" ;;
      --project-root) project_root="$2" ;;
      --releases-dir) releases_dir="$2" ;;
      --current-link) current_link="$2" ;;
      --marker-file) marker_file="$2" ;;
      --protected-list) protected_list="$2" ;;
      --expected-release) expected_release="$2" ;;
      --expected-git-sha) expected_git_sha="$2" ;;
      --rollback-ref) rollback_ref="$2" ;;
      *) frr_skip "непознат аргумент $1"; return 2 ;;
    esac
    shift 2
  done

  case "$mode" in
    apply|dry-run) ;;
    *) frr_skip "невалиден режим '$mode' (очаквам apply или dry-run)"; return 2 ;;
  esac
  [ -n "$project_root" ] && [ -n "$releases_dir" ] && [ -n "$current_link" ] && [ -n "$marker_file" ] \
    || { frr_skip "липсва задължителен аргумент"; return 2; }

  frr_log "Режим: $mode (обикновени версии: активна + $FRR_KEEP_PREVIOUS предишни)"

  # ── 1. Структура: project root, releases/ ────────────────────────────────
  local pr_c rel_c
  pr_c="$(frr_canon "$project_root")"
  [ -n "$pr_c" ] && [ -d "$pr_c" ] || { frr_skip "project root не съществува: $project_root"; return 2; }
  [ -d "$releases_dir" ] && [ ! -L "$releases_dir" ] || { frr_skip "releases/ не е истинска директория (липсва или е symlink): $releases_dir"; return 2; }
  rel_c="$(frr_canon "$releases_dir")"
  [ -n "$rel_c" ] && [ "$(dirname -- "$rel_c")" = "$pr_c" ] \
    || { frr_skip "releases/ ($rel_c) не е директно в project root ($pr_c)"; return 2; }

  # ── 2. Активен release по current symlink ────────────────────────────────
  [ -L "$current_link" ] || { frr_skip "current не е symlink: $current_link"; return 2; }
  [ "$(frr_canon "$(dirname -- "$current_link")")" = "$pr_c" ] || { frr_skip "current не е в project root: $current_link"; return 2; }
  local cur_c active
  cur_c="$(frr_canon "$current_link")"
  [ -n "$cur_c" ] && [ -d "$cur_c" ] || { frr_skip "current сочи към несъществуваща цел"; return 2; }
  [ "$(dirname -- "$cur_c")" = "$rel_c" ] || { frr_skip "current сочи извън releases/: $cur_c"; return 2; }
  active="$(basename -- "$cur_c")"
  frr_is_release_name "$active" || { frr_skip "активният release има непознат формат: $active"; return 2; }
  frr_is_valid_release_dir "$cur_c" || { frr_skip "активният release не е валиден (липсва index.html): $active"; return 2; }
  if [ -e "$current_link.new" ] || [ -L "$current_link.new" ]; then
    frr_skip "$current_link.new съществува — switch в ход или недовършен"; return 2
  fi

  # ── 3. Deployment marker трябва да сочи към същия release ────────────────
  [ -f "$marker_file" ] && [ ! -L "$marker_file" ] && [ -r "$marker_file" ] \
    || { frr_skip "deployment marker липсва/не е обикновен четим файл: $marker_file"; return 2; }
  local marker_release marker_sha marker_release_c
  marker_release="$(frr_marker_field "$marker_file" releasePath)" || { frr_skip "marker: releasePath липсва/повторен/невалиден"; return 2; }
  marker_sha="$(frr_marker_field "$marker_file" gitSha)" || { frr_skip "marker: gitSha липсва/повторен/невалиден"; return 2; }
  [[ "$marker_sha" =~ ^[0-9a-f]{40}$ ]] || { frr_skip "marker: gitSha не е пълен SHA: $marker_sha"; return 2; }
  marker_release_c="$(frr_canon "$marker_release")"
  [ -n "$marker_release_c" ] && [ "$marker_release_c" = "$cur_c" ] \
    || { frr_skip "marker releasePath ($marker_release) != current ($cur_c)"; return 2; }

  # ── 4. Очакван резултат от току-що завършения deploy (worker режим) ─────
  if [ -n "$expected_release" ]; then
    [ "$(frr_canon "$expected_release")" = "$cur_c" ] || { frr_skip "current ($cur_c) != току-що публикувания release ($expected_release)"; return 2; }
  fi
  if [ -n "$expected_git_sha" ]; then
    [ "$expected_git_sha" = "$marker_sha" ] || { frr_skip "marker gitSha ($marker_sha) != deploy SHA ($expected_git_sha)"; return 2; }
  fi
  frr_log "Активен release: $active (current + marker съвпадат, gitSha $marker_sha)"

  # ── 5. Изрично защитени releases ─────────────────────────────────────────
  local -A protected=()
  if [ -n "$protected_list" ] && { [ -e "$protected_list" ] || [ -L "$protected_list" ]; }; then
    [ -f "$protected_list" ] && [ ! -L "$protected_list" ] && [ -r "$protected_list" ] \
      || { frr_skip "списъкът със защитени releases не е обикновен четим файл: $protected_list"; return 2; }
    local line
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      line="${line#"${line%%[![:space:]]*}"}"
      line="${line%"${line##*[![:space:]]}"}"
      [ -z "$line" ] && continue
      [ "${line:0:1}" = "#" ] && continue
      frr_is_release_name "$line" || { frr_skip "невалиден ред в списъка със защитени releases: '$line' (очаквам само име на release)"; return 2; }
      protected["$line"]="изрично защитен ($(basename -- "$protected_list"))"
    done < "$protected_list"
  fi

  # ── 6. Rollback reference на току-що завършения deploy ───────────────────
  if [ -n "$rollback_ref" ]; then
    local rr_c rr_name
    rr_c="$(frr_canon "$rollback_ref")"
    rr_name="$(basename -- "$rr_c")"
    if [ -n "$rr_c" ] && [ "$(dirname -- "$rr_c")" = "$rel_c" ] && frr_is_release_name "$rr_name"; then
      [ "$rr_name" = "$active" ] || protected["$rr_name"]="${protected[$rr_name]:+${protected[$rr_name]}; }rollback reference (предишният current на този deploy)"
    else
      frr_log "Бележка: rollback reference ($rollback_ref) не е release в releases/ — не влияе на плана."
    fi
  fi

  # ── 7. Други symlink-ове в project root, сочещи към release ─────────────
  local link link_c link_target
  while IFS= read -r -d '' link; do
    link_c="$(frr_canon "$link")"
    [ -n "$link_c" ] && [ "$link_c" != "$cur_c" ] && [ "$(dirname -- "$link_c")" = "$rel_c" ] || continue
    link_target="$(basename -- "$link_c")"
    protected["$link_target"]="${protected[$link_target]:+${protected[$link_target]}; }symlink reference ($(basename -- "$link"))"
  done < <(find "$pr_c" -mindepth 1 -maxdepth 1 -type l -print0 2>/dev/null)

  # ── 8. Инвентар на releases/ ─────────────────────────────────────────────
  local -a entries=() candidates=()
  mapfile -d '' -t entries < <(find "$rel_c" -mindepth 1 -maxdepth 1 -print0 2>/dev/null | sort -z)
  local entry name skip_count=0
  for entry in "${entries[@]}"; do
    name="$(basename -- "$entry")"
    if [ -L "$entry" ]; then
      frr_log "SKIP: $name (symlink — никога не се трие)"; skip_count=$((skip_count + 1))
    elif [ ! -d "$entry" ]; then
      frr_log "SKIP: $name (не е директория — никога не се трие)"; skip_count=$((skip_count + 1))
    elif ! frr_is_release_name "$name"; then
      frr_log "SKIP: $name (непознат формат — никога не се трие)"; skip_count=$((skip_count + 1))
    else
      candidates+=("$name")
    fi
  done

  # Двете най-нови валидни версии, по-стари от активната (имената започват с
  # UTC timestamp, сортират се хронологично).
  local -A keep_prev=()
  local i kept=0
  for (( i=${#candidates[@]}-1; i>=0; i-- )); do
    name="${candidates[$i]}"
    [[ "$name" < "$active" ]] || continue
    [ "$kept" -lt "$FRR_KEEP_PREVIOUS" ] || break
    if frr_is_valid_release_dir "$rel_c/$name"; then
      kept=$((kept + 1))
      keep_prev["$name"]="предишна версия #$kept за rollback"
    fi
  done

  # ── 9. План ──────────────────────────────────────────────────────────────
  local -a to_delete=()
  local keep_count=0 protected_count=0 delete_kb=0 kb reason
  for name in "${candidates[@]}"; do
    if [ "$name" = "$active" ]; then
      frr_log "KEEP: $name (активна — current + marker)${protected[$name]:+; също: ${protected[$name]}}"
      keep_count=$((keep_count + 1))
    elif [ -n "${keep_prev[$name]:-}" ]; then
      frr_log "KEEP: $name (${keep_prev[$name]})${protected[$name]:+; също: ${protected[$name]}}"
      keep_count=$((keep_count + 1))
    elif [ -n "${protected[$name]:-}" ]; then
      frr_log "PROTECTED: $name (${protected[$name]})"
      protected_count=$((protected_count + 1))
    elif [[ "$name" > "$active" ]]; then
      frr_log "PROTECTED: $name (по-нова от активната — напр. неуспешен/непревключен deploy или ръчен rollback; изчиства се след следващ успешен deploy)"
      protected_count=$((protected_count + 1))
    else
      if frr_is_valid_release_dir "$rel_c/$name"; then reason="стара версия извън лимита"; else reason="невалидна (липсва index.html), по-стара от активната"; fi
      kb="$(du -sk -- "$rel_c/$name" 2>/dev/null | awk '{print $1}')"
      delete_kb=$((delete_kb + ${kb:-0}))
      frr_log "DELETE: $name ($reason, ~${kb:-?} KB)"
      to_delete+=("$name")
    fi
  done

  frr_log "План: KEEP $keep_count (обикновени), PROTECTED $protected_count, SKIP $skip_count, DELETE ${#to_delete[@]} (~$((delete_kb / 1024)) MB по du)."
  [ "$protected_count" -eq 0 ] && [ "$skip_count" -eq 0 ] \
    || frr_log "Остават повече от $((FRR_KEEP_PREVIOUS + 1)) записа заради изключенията (PROTECTED/SKIP) по-горе."

  if [ "$mode" = "dry-run" ]; then
    frr_log "DRY-RUN: нищо не е изтрито."
    return 0
  fi
  if [ "${#to_delete[@]}" -eq 0 ]; then
    frr_log "Няма какво да се изтрие."
    return 0
  fi

  # ── 10. Изтриване — всеки път се проверява отново непосредствено преди rm ─
  local path path_c deleted=0
  for name in "${to_delete[@]}"; do
    path="$rel_c/$name"
    if [ "$(frr_canon "$current_link")" != "$cur_c" ]; then
      frr_log "ERROR: current се промени по време на почистването — спирам (изтрити до момента: $deleted)."
      return 3
    fi
    frr_is_release_name "$name" && [ -d "$path" ] && [ ! -L "$path" ] || {
      frr_log "ERROR: $name вече не е обикновена release директория — спирам (изтрити до момента: $deleted)."; return 3; }
    path_c="$(frr_canon "$path")"
    [ "$path_c" = "$path" ] && [ "$(dirname -- "$path_c")" = "$rel_c" ] && [ "$path_c" != "$cur_c" ] || {
      frr_log "ERROR: каноничният път на $name ($path_c) не е директно в releases/ — спирам (изтрити до момента: $deleted)."; return 3; }
    if ! rm -rf --one-file-system -- "$path" || [ -e "$path" ] || [ -L "$path" ]; then
      frr_log "ERROR: неуспешно изтриване на $name — спирам (изтрити до момента: $deleted)."
      return 3
    fi
    deleted=$((deleted + 1))
  done
  frr_log "Изтрити: $deleted release директории (~$((delete_kb / 1024)) MB по du преди изтриването)."
  return 0
}
