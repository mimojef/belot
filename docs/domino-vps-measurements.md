# Домино — безопасни измервания на VPS (Етап 5Ж: R2 и N5)

> **Статус:** подготвено на 26.12.2026 (feature/domino). **Нищо от този документ не е изпълнявано на VPS.** Всяка стъпка от части Б–Г се пуска **само след отделно писмено разрешение на собственика**.
> Свързани раздели: `docs/domino-architecture.md` — раздел 45 (Етап 5Ж: резултати и анализ), 32.9 (общата процедура за измервания на Домино), 33.10 (R2/R3/R4).

## Правила, които важат за всички стъпки

1. **Production базата не се отваря, не се чете и не се пише от измерванията.** Всяка проба работи върху собствена изолирана база във временна папка (`mktemp -d`) на **същата файлова система** (иначе `fsync` не се измерва реално). Скриптът получава пътя на production базата само за да **откаже**, ако работната папка се застъпва с нея.
2. Не се пуска `sqlite3`/`node:sqlite` срещу production файла (и `-readonly` в WAL режим създава/пипа `-shm`). Наблюдението на production е само през файловата система, `systemd`, `pm2` и журналите — виж част А.
3. Измерванията се пускат **извън прозореца на резервното копие** (на минута 41 всеки час; скриптът отказва в минути 38–46), при ниско натоварване на сървъра, **по една стъпка наведнъж** и с `nice -n 19 ionice -c3`. При ръст на `event loop delay`, IO wait или оплаквания — спира се веднага (`Ctrl+C` е безопасно; временната папка се изтрива от скрипта).
4. Не се променя PM2 конфигурацията (`kill_timeout`, инстанции), `maxStopMs` (остава 1200 ms), env файлове, systemd единици или крон. Измерването само **събира данни** за решение на собственика.
5. Скриптът стартира `node` с **изчистена среда** (`env -i`), за да не наследи тайни/`NODE_ENV` на production. Изисква чист checkout със **собствен** `npm ci` — никога `node_modules` или файлове на production release-а.

## А. Само четене (без натоварване) — безопасно и може да се покаже на собственика преди разрешението

Подменете `DB` с пътя на production базата (само като низ — никоя команда по-долу не я отваря).

```bash
DB=/ПЪТ/ДО/belot-v2.sqlite

# 1) Размер на базата и на WAL/SHM (WAL над ~100 MiB или растящ = дълъг читател/спрян checkpoint)
ls -l --time-style=full-iso "$DB" "$DB-wal" "$DB-shm" 2>/dev/null

# 2) Кои процеси държат базата отворена (външни писатели = източник на BUSY за Домино; очакван е само процесът на сървъра)
# lsof не е инсталиран на VPS → кой държи базата, през /proc (в root обвивка)
who_has_db() { local r p f; r=$(readlink -f "$DB"); for p in /proc/[0-9]*; do for f in "$p"/fd/*; do case "$(readlink "$f" 2>/dev/null)" in "$r"|"$r-wal"|"$r-shm") echo "${p#/proc/} $(tr '\0' ' ' < "$p/cmdline" | cut -c1-110)"; break;; esac; done; done 2>/dev/null; }
who_has_db

# 3) PM2: kill_timeout (срещу maxStopMs 1200), брой инстанции, режим (две инстанции/припокриване = външен писател)
pm2 jlist | node -e 'const l=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const p of l)console.log(p.name,JSON.stringify({kill_timeout:p.pm2_env.kill_timeout??null,instances:p.pm2_env.instances,exec_mode:p.pm2_env.exec_mode,status:p.pm2_env.status,restarts:p.pm2_env.restart_time}))'

# 4) Ограничения на резервното копие (IOWriteBandwidthMax и т.н.) и график
systemctl show pikabg-db-backup.service -p IOWriteBandwidthMax -p IOReadBandwidthMax -p CPUQuotaPerSecUSec -p Nice
systemctl list-timers 'pikabg-*' --no-pager

# 5) Диск, файлова система, натоварване, налягане върху IO (PSI)
findmnt -T "$(dirname "$DB")" -o TARGET,SOURCE,FSTYPE,OPTIONS
df -h "$(dirname "$DB")"; lsblk -d -o NAME,ROTA,TYPE,SIZE
uptime; nproc; free -m; node -v
cat /proc/pressure/io 2>/dev/null

# 6) Какво казва самият сървър през последните 24 ч (медленият цикъл и Домино; логовете на приложението са PM2 файловете, не journalctl)
read OUT ERR < <(pm2 jlist 2>/dev/null | node -pe 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")).find(x=>x.name==="belot-v2-server").pm2_env;p.pm_out_log_path+" "+p.pm_err_log_path')
L() { tail -n 400000 "$OUT"; tail -n 400000 "$ERR"; }
L | grep -E "\[slow-loop\]|\[domino-match\]|\[domino-channel\]" | tail -n 40
L | grep -cE "SQLITE_BUSY|database is locked"
```

Какво да се търси: (а) **повече от един процес** в изхода на `who_has_db` (сверени по `ppid` с PID-а на PM2 — процес на самия сървър или негова обвивка не е външен писател) (особено втори `node` при `pm2 reload`/deploy) → има външен писател, който Домино ще усети като BUSY; (б) `kill_timeout` < 1600 ms → `maxStopMs` 1200 няма запас; (в) `IOWriteBandwidthMax` на резервното копие + `PSI some avg10` над ~10 → fsync може да се забави по време на копието; (г) растящ `-wal`.

## Б. Подготовка (след разрешение; не натоварва)

```bash
sudo install -d -m 0755 -o "$USER" /var/tmp/domino-5j          # собствена папка, НЕ в папката на production базата
cd /var/tmp/domino-5j
git clone --branch feature/domino --single-branch <адрес-на-репото> repo
cd repo && git checkout <ДОКУМЕНТИРАНИЯ-SHA> && git rev-parse HEAD     # към 29.12.2026: 65cd78d5d295d2a368adf7be230fe51af8468766; точните команди (плитък fetch по SHA) — docs/domino-stage10-runbook.md, Част Б
cd server && npm ci                                             # СОБСТВЕН node_modules; production release-ът не се пипа
```

Преди първата стъпка — запомнете контрола за „production базата не е докосвана“:

```bash
stat -c '%n %s %Y' "$DB" "$DB-wal"   # след измерванията: mtime/размер могат да се променят САМО от самия сървър; сравнява се и с `ls` на част А
```

## В. Стъпки (от най-леката към най-тежката; ПО ЕДНА)

Всички се пускат през опаковащия скрипт (`ops/domino-measure/run-domino-measure.sh`), който прилага предпазните проверки (път, свободно място, натоварване, прозорец на копието, изчистена среда, `nice`/`ionice`, таймаут, почистване). Проверка на плана без изпълнение: добавете `--dry-run`.

```bash
S=/var/tmp/domino-5j/repo/ops/domino-measure/run-domino-measure.sh
ARGS="--checkout=/var/tmp/domino-5j/repo --production-db=$DB --work-parent=/var/tmp/domino-measure"

bash $S $ARGS --step=env                 # 0) само запис на средата (без натоварване)
bash $S $ARGS --step=analysis            # 1) ≈ 1 мин: суров fsync / SQLite FULL / FULL без автоматичен checkpoint (повтори ≥ 3 пъти в различно време на деня)
bash $S $ARGS --step=contention-quick    # 2) ≈ 2 мин: 40 мача × 8 s с външен писател/читател/checkpoint (R2)
bash $S $ARGS --step=scale-quick         # 3) ≈ 2–3 мин: 250 и 1000 мача — спиране и възстановяване (N5)
# САМО ако стъпки 1–3 са минали без проблем и собственикът даде отделно разрешение за по-тежките:
bash $S $ARGS --step=contention          # 4) ≈ 6–8 мин: 100 мача × 20 s, всички сценарии
bash $S $ARGS --step=scale               # 5) ≈ 10–15 мин: до 4000 мача, порции 100/250/500/1000
```

Резултатите (`*.txt`, `*.json`, `env-*.txt`) са в `/var/tmp/domino-measure/domino-measure-results-<време>/`. Копират се за анализ; **не се commit-ват**.

## Г. Какво се прави с резултатите (решения — на собственика)

| Измерване | Как се чете | Какво решава |
|---|---|---|
| `analysis` (суров fsync, FULL) | p99/p99.9 на `fsync` на ДИСКА на production; разликата FULL − суров fsync | колко „струва“ всеки трайен запис на Домино на този диск и колко от него е checkpoint |
| `contention`: *само Домино* | трайни записи p99, `event loop` p99/макс, закъснение на сроковете при 100 мача | базова линия на VPS (сравнява се с локалните числа от раздел 45.3 на архитектурния документ) |
| `contention`: външни писатели | `повторения при BUSY`, `компенсации`, `компенсирано време`, p99 закъснение | колко устойчиво е Домино на външен писател (особено при припокриване на процеси при deploy) |
| `contention`: дълъг читател, PASSIVE checkpoint | трябва да е ≈ базовата линия | потвърждава, че резервното копие (`VACUUM INTO`) не пречи на записите на Домино |
| `contention`: TRUNCATE checkpoint | броят BUSY/компенсации | дали външен `wal_checkpoint(TRUNCATE)` (напр. ръчен) е допустим при активни мачове |
| `scale`: спиране | времето до записа на маркерите и дали се побира в **1200 ms**; ефектът на порцията (100–1000) | дали `maxStopMs` 1200 и `maxMarkersPerTransaction` 250 стигат за реалния брой мачове (при нужда — предложение за промяна, отделно решение) |
| `scale`: възстановяване | време до `ready`, най-дълъг цикъл, `event loop` макс | колко време след рестарт Домино е недостъпно при N мача |

Праговете за приемане **не са предварително зададени**: определят се от собственика след първите реални измервания (както в раздел 32.9 т. 5).

## Д. Прекъсване и почистване

```bash
pgrep -af "dominoCrashWorker|benchDomino" || echo "няма останали процеси"
ls -d /var/tmp/domino-measure/run-* 2>/dev/null && rm -rf /var/tmp/domino-measure/run-*     # само ако скриптът е бил убит принудително
```

Контрол след края: `ls -l --time-style=full-iso "$DB" "$DB-wal"` (част А, т. 1) — размерът/`mtime` се променят само от нормалната работа на сървъра, не от измерването; `who_has_db` не показва процеси на измерването.
