# scripts/net-recovery — помощни средства за предпоставките на G1/G2

Само **четене** спрямо production: нищо тук не изисква `git pull`, build или рестарт на production сървъра, не променя Nginx и не пипа `database/`.
Контекст: `docs/net-recovery/PLAN.md` §4 (предпоставки), `docs/net-recovery/ROLLOUT.md`, `docs/net-recovery/DEVICE-CHECKLIST.md`.

| Файл | За какво |
|---|---|
| `netFlagsProbe/probe.mjs`, `netFlagsProbe/pack-probe.sh` | G2, предпоставка 2 — проба на `fs.watch`/inotify върху истинския модул `netFlags` във временна директория |
| `netdiag_aggregate.py`, `synthetic-netdiag.txt` | G2, предпоставка 3 — Python 3 агрегатор (еквивалент на jq заявката от RUNBOOK §3.2; на VPS няма `jq`) |
| `setNetFlags.sh` | активация: ЕДИН флаг наведнъж, атомична замяна на `net-flags.json`, валидиране; `--show`, `--off` (аварийно) — ROLLOUT §6.4 |

**Защо са в `scripts/`, а не в `ops/`:** Smart Deploy (`scripts/deploy-production.sh`) класифицира всеки променен път по allow-list; непознат път под `ops/` е `unclassified` и **спира** deploy-а. `scripts/**` е `non-runtime` (не се build-ва и не рестартира нищо).

Променливи на VPS (RUNBOOK §1): `APP=/var/www/belot-v2`, `DIAG=$APP/server/database/diagnostics`, `PM2OUT=<pm2 out лог>`.

---

## 1. Nginx `X-Forwarded-For` — **изпълнено** (резултат от потребителя, 19.12.2026)

`nginx -T`: за `/api/` се **презаписва** `X-Forwarded-For` с `$remote_addr`. Това е приетият вариант (PLAN §4, т. 1): ключът на телеметрията по клиент е истинският адрес, който Nginx вижда; клиентски подаден хедър не се доверява. **Конфигурацията не се променя.**
Остатъчен риск (записва се в журнала на активациите): ако пред Nginx има посредник (напр. Cloudflare) без `real_ip`, `$remote_addr` е адресът на посредника и клиентите зад един edge споделят лимита на телеметрията — безопасно, но телеметрията е по-ограничена.

---

## 2. inotify / `fs.watch` проба на VPS (в `/tmp`)

Какво прави: стартира **истинския** `createNetFlagsService` над собствена временна директория и измерва (а) атомична замяна (`mv`) на `net-flags.json` → колко ms до промяна на флаговете; (в) поведението при изтрита и създадена наново директория (и резервния път `noteConnected()`, ≤1/30 s). Отпечатва версия на node/ядро, лимитите на inotify и типа на файловата система. **Пише само в `/tmp/nf-probe-XXXX`, която сама изтрива.** Не слуша на портове, не чете production файлове.

### Стъпка 1 — на dev машината (без достъп до production)
```bash
cd <repo>                                         # commit-ът, който ще се деплойва
(cd server && npx tsc -p tsconfig.json)           # САМО ако server/dist е по-стар от server/src — локален build
bash scripts/net-recovery/netFlagsProbe/pack-probe.sh # → /tmp/nf-probe.tgz и sha256 сума
scp /tmp/nf-probe.tgz <потребител>@<vps>:/tmp/
```

### Стъпка 2 — на VPS (като потребителя на услугата, не като root)
```bash
sha256sum /tmp/nf-probe.tgz                        # трябва да съвпада със сумата от стъпка 1
mkdir -p /tmp/nf-probe-run && tar -xzf /tmp/nf-probe.tgz -C /tmp/nf-probe-run
cd /tmp/nf-probe-run/nf-probe
command -v node && node -v                         # node-ът на услугата (същият, с който работи production)
node probe.mjs --prod-dir="$DIAG"                  # ≈40 s (при мълчалив watcher изчаква 30 s за резервния път)
echo "код на изход: $?"                            # 0 = OK
```
Допълнително, **read-only** (лимити и натовареност на inotify; нужен е `sudo`):
```bash
cat /proc/sys/fs/inotify/max_user_instances /proc/sys/fs/inotify/max_user_watches
sudo find /proc/[0-9]*/fd -lname 'anon_inode:inotify' 2>/dev/null | cut -d/ -f3 | sort | uniq -c | sort -rn | head
ls -ld "$DIAG" 2>&1                                # (б) директорията съществува ли при старта
```
Почистване (задължително):
```bash
rm -rf /tmp/nf-probe-run /tmp/nf-probe.tgz
```

### Как се чете резултатът
| Ред | Очаквано | Ако не |
|---|---|---|
| `(а) атомична замяна (mv) #1/#2` | `< 1000 ms` (на Windows ~330 ms) | `НЯМА СЪБИТИЕ` → `fs.watch` не доставя на тази файлова система; остава резервният път при нова връзка (≤1/30 s) — записва се като ограничение (PLAN §4, т. 4) |
| `(а) същото съдържание` | няма нов rev | нов rev при непроменено съдържание = дублиран broadcast (T-NF12) |
| `(в) директорията е изтрита и създадена наново` | събитие **или** `НЯМА СЪБИТИЕ` + успех на реда `(в) резервен път` | И двата липсват → промяна може да остане незасечена до рестарт — ВНИМАНИЕ |
| `inotify: max_user_instances/watches` | далеч над броя използвани | близо до лимита → риск `fs.watch` да откаже (ENOSPC) |
| файлова система на пробата ≠ на production | — | `/tmp` може да е `tmpfs`; ако типът е различен от този на `--prod-dir`, повтори с `--base=<директория на същата файлова система>` (пише само в нова подпапка, която се изтрива) |

Резултатът (изходът на `probe.mjs`) се записва в журнала на активациите (RUNBOOK §4).

---

## 3. Агрегатор на `[net-diag]` на Python 3 (вместо `jq`)

`netdiag_aggregate.py` — само стандартната библиотека (Python 3.6+), чете stdin/файл, нищо не пише. Прави същото като jq заявката в RUNBOOK §3.2: пропуска обобщаващите редове (`suppressed`) и редовете без `build`, групира по `build × layout × флагове`, смята `visH_*` и `*_reloadAuto_per100h`.

**Статус на проверката:** на dev машината няма Python интерпретатор, затова скриптът **не е изпълняван локално**. Логиката и очакваните стойности са в `--selftest` (вградени синтетични данни с предварително изчислени на ръка очаквания); **първото изпълнение е `--selftest` на VPS** (без данни, без файлове — виж по-долу).

### Синтетична проверка (сега; нищо от production не се чете)
```bash
# а) самопроверка без файлове — скриптът се подава през stdin на ssh:
ssh <потребител>@<vps> 'python3 - --selftest' < scripts/net-recovery/netdiag_aggregate.py        # очаквано: "selftest: OK (3 групи, 5 страници; …)"

# б) пълният път с файл (stdin → JSON) върху синтетичния журнал:
scp scripts/net-recovery/netdiag_aggregate.py scripts/net-recovery/synthetic-netdiag.txt <потребител>@<vps>:/tmp/
ssh <потребител>@<vps> 'python3 --version; python3 /tmp/netdiag_aggregate.py --check < /tmp/synthetic-netdiag.txt; echo "код: $?"'
ssh <потребител>@<vps> 'rm -f /tmp/netdiag_aggregate.py /tmp/synthetic-netdiag.txt'
```
Очакван резултат на б): в stderr `[check] редове общо=10 [net-diag]=9 с build=5 обобщаващи(suppressed)=1 без build=1 повредени=2 групи=3 страници=5` и `[check] OK`; в stdout JSON с **3 групи**:
1. `aaaa1111 / m / ""` — `pages 2`, `visH_lb 1.5`, `visH_lu 0.5`, `lb_reloadAuto 2`, `lb_reloadAuto_per100h ≈ 133.33`;
2. `aaaa1111 / m / "ludoCtx,telemetry"` — `pages 2`, `visH_lb 2`, `visH_lu 2`, `lu_reloadAuto 1`, `lu_reloadAuto_per100h 50`, `watchdog 1`, `wakeSuspect 2`, `liveAbandon 1`, `unresolved 1`;
3. `bbbb2222 / d / ""` — `pages 1`, `visH_* 0`, `*_per100h null`.
Критерий (PLAN §4, т. 3): няма група с `build=null`; сумата на `pages` = редовете с `build`.

### Реалният журнал (при първото включване на `telemetry`, след G2)
```bash
tail -n 2000000 "$PM2OUT" | python3 /path/netdiag_aggregate.py --check     # JSON в stdout, проверка в stderr
# пропуснати редове поради лимита: tail -n 2000000 "$PM2OUT" | grep '^\[net-diag\] .*"suppressed"'
```
