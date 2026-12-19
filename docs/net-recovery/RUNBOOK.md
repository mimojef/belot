# RUNBOOK — read-only VPS команди и операции с флагове

Само четене, освен §4 (изрична операция, изискваща одобрение). Без тежки заявки и пълни сканирания на production DB; без секрети и session токени.
Пътищата са от кода: приложение `/var/www/belot-v2`, БД `server/database/data/belot-v2.sqlite`, процес PM2 `belot-v2-server`,
флагове и превключватели `server/database/diagnostics/`. nginx форматът се предполага combined (колоната със статуса е `$9`) — коригира се при нужда.
Показателите и целите са в [PLAN.md](PLAN.md) §7, baseline — в [INCIDENT.md](INCIDENT.md) §8.

## 1. Общи променливи

```bash
APP=/var/www/belot-v2
DB=$APP/server/database/data/belot-v2.sqlite
DIAG=$APP/server/database/diagnostics
NGX='/var/log/nginx/access.log*'
PM2OUT=$(pm2 jlist | jq -r '.[]|select(.name=="belot-v2-server")|.pm2_env.pm_out_log_path')
DAY='17/Dec/2026'                                   # смени за друг ден
SQ() { sqlite3 -readonly "$DB" ".timeout 2000" "$@"; }   # като потребителя на сървъра; без immutable=1
# Не извеждай `pm2 jlist` цялостно — съдържа env.
```

## 2. Baseline и ежедневни показатели от наличните данни (без нови билдове)

```bash
# 2.1 Версии: frontend release, build, backend старт
readlink -f $APP/current
stat -c '%y %n' $APP/releases/*/index.html | sort | tail -5
F=$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' $APP/current/index.html | head -1); grep -c "$(git -C $APP rev-parse --short=8 HEAD)" "$APP$F"
pm2 jlist | jq -r '.[]|select(.name=="belot-v2-server")|"started=\((.pm2_env.pm_uptime/1000)|todate) restarts=\(.pm2_env.restart_time)"'

# 2.2 Всички offlineReload, анонимно групирани (IP+UA -> C1..Cn) с всички параметри и статус
zcat -f $NGX | grep -F "$DAY" | grep -E 'GET /lobby\?offlineReload=' | awk -F'"' '
function get(u,k){ if (match(u,"[?&]" k "=[^& ]*")) return substr(u,RSTART+2+length(k),RLENGTH-2-length(k)); return "-" }
{ split($1,a," "); ip=a[1]; if (match($1,/\[[^]]+\]/)) t=substr($1,RSTART+13,8); else t="?";
  split($3,s," "); key=ip "|" $6; if(!(key in id)) id[key]="C" ++n; split($2,r," "); u=r[2];
  print t, id[key], "via=" get(u,"via"), "reason=" get(u,"reason"), "attempt=" get(u,"attempt"), "outageMs=" get(u,"outageMs"),
        "code=" get(u,"code"), "authCheck=" get(u,"authCheck"), "retries=" get(u,"retries"),
        "ctx=" get(u,"ctx"), "hid=" get(u,"hid"), "conn=" get(u,"conn"), "trg=" get(u,"trg"), "dirty=" get(u,"dirty"), "tabs=" get(u,"tabs"),
        "status=" s[1] }' | sort > /tmp/reloads.txt
wc -l /tmp/reloads.txt
awk '{print $3}' /tmp/reloads.txt | sort | uniq -c | sort -rn                      # по via
awk '{print substr($1,1,2), $3}' /tmp/reloads.txt | sort | uniq -c                 # по час
awk '{c[$2]++} END{for(k in c) print c[k], k}' /tmp/reloads.txt | sort -rn | head   # по група
awk '$3=="via=stale"{split($6,o,"="); b=int(o[2]/30000)*30; h[b]++} END{for(k in h) print k"-"k+30" s", h[k]}' /tmp/reloads.txt | sort -n
# Полетата ctx/hid/conn/trg/dirty/tabs са "-" за билдове преди S1Φ.

# 2.3 Bootstrap recovery, SW проверки, WS и health статуси
zcat -f $NGX | grep -F "$DAY" | grep -c 'recoveryReload='
zcat -f $NGX | grep -F "$DAY" | grep -E '"GET /sw\.js' | awk '{print $9}' | sort | uniq -c
zcat -f $NGX | grep -F "$DAY" | grep -E '"GET /ws[ ?]' | awk '{print $9}' | sort | uniq -c    # 101 се логва при затваряне
zcat -f $NGX | grep -F "$DAY" | grep -oE 'GET /assets/index-[A-Za-z0-9_-]+\.js' | sort | uniq -c | sort -rn   # стари builds

# 2.4 Презареждания и устройства от site_visit_events (по профил — само за конкретно разследване)
SQ "SELECT strftime('%H:00',occurred_at) h, navigation_type, view_layout, COUNT(*) FROM site_visit_events
    WHERE occurred_at >= '2026-12-17 00:00:00' AND is_entry=1 GROUP BY 1,2,3 ORDER BY 1;"
SQ "SELECT anonymous_visitor_id, SUM(navigation_type='reload') reloads, COUNT(*) n FROM site_visit_events
    WHERE occurred_at >= '2026-12-17 00:00:00' AND is_entry=1 GROUP BY 1 ORDER BY reloads DESC LIMIT 15;"

# 2.5 WS затваряния (кодове и продължителност) около интервал
tail -n 600000 "$PM2OUT" | grep '^\[ws-close\]' | grep -E '"at":"2026-12-17T19:(1[5-9]|2[0-9])' | sed -E 's/.*"code":([0-9]+).*/\1/' | sort | uniq -c
tail -n 600000 "$PM2OUT" | grep '^\[ws-close\]' | grep '"at":"2026-12-17' | grep -oE '"lifetimeMs":[0-9]+' | cut -d: -f2 \
  | awk '{b=int($1/600000)*10; h[b]++} END{for(k in h) print k" мин", h[k]}' | sort -n | head -30       # H10: дълги животи
SQ "SELECT datetime(sampled_at/1000,'unixepoch') t, ws_conns, online_players FROM monitoring_history
    WHERE sampled_at BETWEEN strftime('%s','2026-12-17 19:05:00')*1000 AND strftime('%s','2026-12-17 19:35:00')*1000 ORDER BY sampled_at;"

# 2.6 Ludo: мачове и продължителност (преди S1А-1 причината за край не се записва)
#     $P_GR = profile_id: SQ "SELECT profile_id, display_name FROM profiles WHERE display_name='Grettell' COLLATE NOCASE;"
SQ "SELECT date(finished_at) d, COUNT(*) total, SUM((julianday(finished_at)-julianday(started_at))*86400 < 120) under_2min
    FROM ludo_room_matches WHERE status='finished' AND finished_at >= '2026-12-10 00:00:00' GROUP BY 1;"
SQ "SELECT match_id,status,stake,player_count,started_at,finished_at,
           CAST(ROUND((julianday(finished_at)-julianday(started_at))*86400) AS INT) dur_s, winner_profile_id
    FROM ludo_room_matches WHERE started_at BETWEEN '2026-12-17 15:00:00' AND '2026-12-17 18:10:00' AND players_json LIKE '%'||'$P_GR'||'%';"
```

## 3. След G1/G2 — Ludo логове и телеметрия

```bash
# 3.1 Ludo диагностика (след B1): източници на напускане, причини за край
tail -n 600000 "$PM2OUT" | grep '^\[ludo-leave\]' | grep -v '"suppressed"' | sed -E 's/.*"src":"([a-z_]+)".*"matchStatus":"([a-z_]+)","result":"([a-z_]+)".*/\1 \2 \3/' | sort | uniq -c
tail -n 600000 "$PM2OUT" | grep '^\[ludo-finish\]' | grep -v '"suppressed"' | sed -E 's/.*"reason":"([a-z_]+)".*/\1/' | sort | uniq -c
tail -n 600000 "$PM2OUT" | grep '^\[ludo-link\]' | grep -v '"suppressed"' | sed -E 's/.*"evt":"([a-z_]+)".*/\1/' | sort | uniq -c
# Пропуснати редове поради лимита на обема (ако има): grep '^\[ludo-\(leave\|finish\|link\)\].*"suppressed"'

# 3.2 Агрегиране на телеметрията (след B2): групиране по build × layout × флагове; нормализация по видими часове на контекста
# На VPS НЯМА jq: еквивалент на Python 3 (само стандартна библиотека), същите групи и полета: tail -n 2000000 "$PM2OUT" | python3 scripts/net-recovery/netdiag_aggregate.py --check   (виж scripts/net-recovery/README.md §3)
# Обобщаващите редове при лимита на обема ({"at":…,"suppressed":N,"windowMs":…}) нямат build/vis/c и се пропускат (иначе дават ред с build=null).
tail -n 2000000 "$PM2OUT" | grep '^\[net-diag\] ' | sed 's/^\[net-diag\] //' | jq -s '
  map(select(.suppressed == null and .build != null))
  | group_by([.build, .layout, ((.f // [])|sort|join(","))])
  | map({ build: .[0].build, layout: .[0].layout, flags: ((.[0].f // [])|sort|join(",")), pages: length,
          visH_lb: ((map(.vis.lb // 0)|add)/3600), visH_lu: ((map(.vis.lu // 0)|add)/3600),
          lb_reloadAuto: (map(.c.lb_reloadAuto // 0)|add), lb_softOk: (map(.c.lb_softOk // 0)|add),
          lb_retryClick: (map(.c.lb_retryClick // 0)|add), lb_retryOk: (map(.c.lb_retryOk // 0)|add),
          lu_reloadAuto: (map(.c.lu_reloadAuto // 0)|add), lu_softOk: (map(.c.lu_softOk // 0)|add),
          unresolved: (map(.c.unresolved // 0)|add), watchdog: (map(.c.watchdog // 0)|add), wakeSuspect: (map(.c.wakeSuspect // 0)|add), liveAbandon: (map(.c.liveAbandon // 0)|add) })
  | map(. + { lb_reloadAuto_per100h: (if .visH_lb>0 then (.lb_reloadAuto/.visH_lb*100) else null end),
              lu_reloadAuto_per100h: (if .visH_lu>0 then (.lu_reloadAuto/.visH_lu*100) else null end) })'
# Сравнението е между редовете с еднакъв build и различен `flags` (А/Б вътре в един build). Ред с твърде малко видими часове не се тълкува.
# Пропуснати редове поради лимита (ако има): tail -n 2000000 "$PM2OUT" | grep '^\[net-diag\] .*"suppressed"'

# 3.3 Флагове: журнал на промените
tail -n 600000 "$PM2OUT" | grep '^\[net-flags\] '
```

## 4. Операции с флагове (изискват изрично одобрение; не са част от deploy)

`netFlags` се въвежда в S1Φ (G2); до тогава файлът няма ефект. Back guard и чернови **нямат** флагове и не се управляват оттук.

```bash
# Текущо състояние (read-only)
cat "$DIAG/net-flags.json" 2>/dev/null || echo "няма файл → всички флагове = 0"

# Включване/промяна (атомична замяна; сървърът го вижда през fs.watch и праща net_flags до свързаните клиенти)
printf '{"v":1,"flags":{"ludoCtx":5}}\n' > "$DIAG/net-flags.json.tmp" && mv "$DIAG/net-flags.json.tmp" "$DIAG/net-flags.json"
# Временният файл е в СЪЩАТА директория (rename е атомарен само в една файлова система); не пиши директно в net-flags.json (`>`/`tee`).

# Аварийно изключване (всички флагове → 0)
printf '{"v":1,"flags":{}}\n' > "$DIAG/net-flags.json.tmp" && mv "$DIAG/net-flags.json.tmp" "$DIAG/net-flags.json"

# Изключване на телеметрията (независимо от флагове)
touch "$DIAG/net-diag.off"        # отново включване: rm "$DIAG/net-diag.off"
```

**S2Б (`supervisor` A, `wakeAct` A, `wakeObserve` B):** препоръчан ред на активиране (по един флаг на стъпка, по критерии — PLAN §6): `wakeObserve` (само брои `wakeSuspect` — без действие) → `supervisor` (собственик на цикъла за лоби/Ludo; следи `watchdog`, скоростта на `/ws` свързванията и `lb_outage`/`lu_outage` срещу `lb_softOk`) → `wakeAct` (действа; следи `liveAbandon` — трябва да е малка част от `wakeSuspect`). Клас A флаговете се латчват в началото на прекъсването — аварийното изключване важи от следващото; `wakeObserve` се изключва веднага. `supervisor` важи и за първоначално свързване само заедно с `firstConnectNoReload`. Критерий за спиране: ръст на `/ws` свързванията на клиент-час >1,5× спрямо рамото без флаг или `liveAbandon` без съответен ръст на реални прекъсвания.

**`pwaSafe` (S2В, клас B):** важи веднага при следващото събитие (без латч). Включването е отделна стъпка от `reloadPolicy` (двата флага са независими) и не се прави, преди да са изпълнени предпоставките на PLAN §4 за G4 (старите hashed файлове, стар frontend ↔ нов Service Worker, реални Android/iOS вкл. PWA standalone). Какво се променя при включен флаг: смяната на контролиращия Service Worker не презарежда на сляпо — таб в игра, с чернова/фокусиран composer, чакалня, глас или търсене чака скрита чиста страница; недостъпен chunk (`vite:preloadError`) води до най-много един reload за 10 мин (само онлайн). Наблюдение: в nginx лога няма `offlineReload=` за тези reload-и (презарежда се текущият адрес) и няма специални броячи; клиентската конзола пише `[pwa-safe] <решение> <причина>`. Критерий за спиране: потребители на стар build за дни (сегментирани по `build` в §2.2) без поява на нов build след deploy, или ръст на `chunk_failure`-подобни презареждания (повтарящи се зареждания на една страница). Аварийно изключване → следващият `controlling` е досегашното `window.location.reload()`; вече отложено обновяване се изпълнява при следващия чист момент.

**`reloadPolicy` (S2А, клас B):** важи веднага (без латч по цикъл). Аварийно изключване → при следващо решение/преглед е досегашното поведение; вече отложен автоматичен reload се изпълнява при следващия чист момент (скрита страница), ако причината е още актуална. Изричните reload-и носят `via=user_confirmed` (не `retry`); в агрегатите по `via` (§2.2) `retry` вече е само досегашният бутон „Опитай отново“. Лог/метрика за спрени reload-и няма (само адресите на реалните reload-и в nginx и броячите `reloadAuto/reloadUser`).

Правила: стойности `0..100` (процент cohort); един поведенчески флаг на стъпка; след всяка промяна — проверка на `[net-flags]` реда и на защитните метрики
(PLAN §7). Клиент с полуотворен сокет получава промяната при следващо `connected`. Повреден файл → всичко 0 (fail-closed) и ред `[net-flags]` с `invalid`.
Ако `fs.watch` е недостъпен или е спрял да доставя събития, промяната се засича при следваща нова връзка (най-много веднъж на 30 s); при нужда от незабавно действие — рестарт на услугата (`connected` е авторитетно).

**Журнал на активациите** (попълва се от оператора; сървърът също пише `[net-flags]`):

| Дата/час (UTC) | Флаг | От → към | Причина/одобрение | Резултат |
|---|---|---|---|---|
| — | — | — | — | — |
