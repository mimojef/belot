# Окончателна последователност: deploy по групи, активация на флагове, мониторинг, rollback

Събира в едно място одобрения план (PLAN §4, §6, §7, §8; RUNBOOK §2–§4) след Е3. **Нищо тук не е изпълнено** — няма deploy и няма включен флаг в production.
Всяка стъпка по-долу, която променя production (deploy, файл с флагове), изисква **отделно изрично одобрение**. Резултатите и блокерите на Е3 — PLAN §2, Е3.

## 0. Принципи

1. **Deploy и активация са две отделни неща.** Deploy на G2+ сам по себе си не променя поведението (всички флагове са `0`); поведението се променя само от `net-flags.json`.
2. **Backend първо, адитивно, без миграции**; frontend деградира безшумно при липса на нещо от backend (стар backend → няма `netFlags` → всичко изключено).
3. **Един поведенчески флаг на стъпка**, по критерии (данни), не по фиксирано време: `QA override (локално)` → `5%` → `25%` → `100%`.
4. Преди **всеки** deploy: ревю, `tsc` (клиент и сървър), `vite build`, пакетът регресии от PLAN §3.3 (виж „Регресионен пакет“ по-долу), изричното одобрение.
5. След **всеки** deploy: смоук (`/health`, един `connected`, файлът с флагове липсва/празен → всичко `0`) и потвърждение, че поведението е непроменено при флагове `0`.
6. Аварийната мярка е флагът, но **не за „пауза“ при активни мачове** (връща legacy reload пътищата) — само при реален проблем.

## 1. Deploy по групи

| # | Група | Съдържание | Предпоставки (не са изпълнени) | Ред и проверки | Rollback |
|---|---|---|---|---|---|
| 1 | **G1** | **B1** (`[ludo-*]` логове) + **F1** (Back guard, чернови) | ~~T-BG13~~ — **изпълнено на Android (Chrome и PWA) 19.12.2026**; iOS отложен, остатъчният риск е приет (DEVICE-CHECKLIST §1) | B1 → проверка на `[ludo-*]` реда → F1. След F1: смоук, Back в мач на тестов профил | **Само frontend `--rollback`** (няма флаг): затова най-строго приемане |
| 2 | **G2** | **B2** (`netFlags` сървър, телеметричен ендпоинт, B3) + **F2** (`netFlags` клиент, ReloadGate-core, TransportControl, телеметрия, адаптери, Ludo контекст) | PLAN §4: (1) реалната Nginx конфигурация за `X-Forwarded-For`; (2) Linux `fs.watch`/inotify; (3) агрегатор на `[net-diag]` — на VPS няма `jq`: Python 3 еквивалент `scripts/net-recovery/netdiag_aggregate.py` (синтетична проверка сега, реален журнал при първото `telemetry`); (4) ограничения на аварийното изключване (приети); (5) регресии върху окончателния commit; (6) трите по-стари проверки на S1Б — **изяснени в Е3**: `checkLudoExplicitForfeit` и `checkLudoServerRestartRecovery` минават, когато се пуснат от `server/` с `--server-root=.`; `checkLudoMatchNotFoundLifecycle` е остарял тест от списъка със заварените (не е регресия) | B2 → смоук (`[net-flags]` ред; `connected` без `netFlags`; ендпоинтът връща `4xx` за невалидно тяло) → F2. Флагове `0` | Флаг (N/A при `0`); frontend `--rollback`; backend — повторен deploy на предишния commit (адитивно) |
| 3 | **G3** | **F3** (лоби reconcile/Retry, първо свързване) | Само ако G2 е стабилен; флагове `0` | Frontend; смоук | Флаг; frontend `--rollback` |
| 4 | **G4** | **F4** (ReloadGate политика, ConnectionSupervisor, PWA безопасност) | PLAN §4, G4: (1) наличност на старите hashed JS/CSS след deploy и `--rollback`; (2) стар frontend ↔ нов Service Worker (и обратно); (3) реални Android/iOS вкл. PWA standalone (DEVICE-CHECKLIST §4). `--gc-assets` не се пуска | Frontend; смоук; проверка (1) преди и след | Флаг; frontend `--rollback` (пулът с hashed файлове не се пипа) |

**Инструменти:** `scripts/deploy-production.sh` (оркестрация), `scripts/deploy-backend-production.sh`, `scripts/deploy-frontend-production.sh` / `npm run deploy:frontend` (`scripts/deployFrontendAtomic.sh`; `--list`, `--rollback`).
**Групите могат да се пускат в един ден само ако всяка е минала смоука си и има отделно одобрение;** между G1 и G2 няма технически зависимост освен реда B→F вътре в групата.

### Регресионен пакет (PLAN §3.3) — какво се пуска преди всяка група

- `tsc` на клиента и сървъра, `vite build`.
- Белот/Свара/лоби: `checkSocketReconnectPolicy`, `checkLobbySoftReconnect`, `checkLobbyReconnectSync`, `checkLobbySoftReconnectE2E`, `checkActiveRoomSoftReconnect`, `checkActiveRoomSoftReconnectE2E`, `checkActiveRoomWsIdentityResume`, `checkReconnectBackoffStage3`, `checkReconnectAttemptProofs` (от `server/`), `checkSilentResumeAttemptProofsE2E`, `checkConnectionLivenessMonitor`, `checkGameplayDeadSocketRecovery`, `checkBidSubmitRecovery`, `checkBootstrapRecovery`, `checkPwaAutoUpdate`, `checkSvaraReconnectRecoveryReal` (и с `E2E_NET_FLAGS='{"supervisor":100,"svaraCtx":100,"wakeObserve":100,"wakeAct":100}'`), `checkSvaraRecoveryGapsReal` (и с `--flags`), `checkSvaraRecoveryMarker`, `checkSvaraLinkDiagnostics` (от `server/`), `checkPrivateRoomReconnect*`.
- Ludo (от `server/` с `--server-root=.` за `checkLudoExplicitForfeit`, `checkLudoServerRestartRecovery`): `checkLudoAtomicFinish`, `checkLudoFinancialGuards`, `checkLudoProgressionIntegration`, `checkLudoDiagnosticsLog`, `checkLudoGameOverlaySingleMount`.
- Net-recovery: `checkNetRecoveryClient`, `checkReloadPolicyClient`, `checkFirstConnectClient`, `checkConnectionSupervisorClient`, `checkPwaAutoUpdate` и E2E: `checkNetRecoveryE2E`, `checkLudoReconnectE2E`, `checkLobbyReconnectE2E`, `checkFirstConnectE2E`, `checkConnectionSupervisorE2E`, `checkReloadPolicyE2E`, `checkReloadPolicyRaceE2E`, `checkPwaSafeE2E`, `checkPwaSafeAppE2E`, **`checkNetRecoveryIntegrationE2E`** (комбинации на флаговете).

## 2. Активация на флагове (след съответния deploy; отделно одобрение за всяка стъпка)

Файл: `$DIAG/net-flags.json`, атомична замяна (RUNBOOK §4). Преди първото включване — **данни за базата**: поне минимален брой видими часове без флагове (RUNBOOK §3) и работеща телеметрия.

| Стъпка | Флаг(ове) | Клас | Условие да се мине нататък | Следи |
|---|---|---|---|---|
| 0 | `telemetry` | B | Проверен агрегатор (Python 3, `scripts/net-recovery/netdiag_aggregate.py`) върху реален журнал; ендпоинтът не бави event loop | броячи по `build×ctx×layout`; няма `suppressed` лавина |
| 1 | `ludoCtx` (+ `ludoEndResolve`) | A | Данни и в двете рамена; `reloadAuto` в `ctx=ludo` пада; `unresolved` малък дял | `reloadAuto`, `softOk`, `[ludo-leave]`, `/ws` свързвания на клиент-час |
| 2 | `ludoLiveness` | A | Няма фалшиво изоставяне (`liveAbandon` ≪ реални прекъсвания) | `liveAbandon`, `[ws-close]` кодове |
| 3 | `lobbyReconcile`, после `lobbySoftRetry` | A | `reloadAuto` в `ctx=lobby` пада; `retryClick` без `retryOk` пада | `lb_*`, `reloadUser` |
| 4 | `firstConnectNoReload` | A | Нужно е „последно известно“ състояние (≤30 мин) — първите посетители са в legacy | `fc_*`, reload-и при зареждане |
| 5 | `wakeObserve` | B | Само брои (`wakeSuspect`) — без действие | `wakeSuspect` на клиент-час |
| 6 | `supervisor` | A | `/ws` свързвания на клиент-час **≤1,5×** рамото без флаг; без нови `[ws-close]` класове | свързвания, `watchdog`, `lb_outage`/`lu_outage` срещу `softOk` |
| 7 | `wakeAct` | A | `liveAbandon` е малка част от `wakeSuspect` | `liveAbandon` |
| 7б | `svaraCtx` (изисква `supervisor`; за пълния ефект и `wakeAct`) | A | `[svara-link]`/`[svara-recovery]` без нови класове; `/ws` свързвания на клиент-час ≤1,5× рамото без флаг; няма жалби за закъснял „Върни се“/бот | `[svara-link]` (`reconnect` без `snapshot_sent`), `[ws-close]` на Свара, `watchdog` |
| 8 | `reloadPolicy` | B | Спрените reload-и не растат `reloadUser` | `reloadUser`, репорти за „блокирана страница“ |
| 9 | `pwaSafe` | B | Не се оставят потребители на стар build за дни (сегментиране по `build`) | дял по `build`; повтарящи се зареждания на една страница |

Всяка стъпка: `QA override` → `5%` → `25%` → `100%` (поне една пълна стъпка данни между повишенията). **Никога два поведенчески флага едновременно.** Всяка промяна се записва (кой, кога, кой процент, защо).

## 3. Мониторинг

- **Ежедневно (RUNBOOK §2):** анонимизирани `offlineReload` с `via`, `reason`, `ctx`, `hid`, `conn`, `trg`, `dirty`, `tabs`; `site_visit_events navigation_type='reload'`.
- **След G1/G2 (RUNBOOK §3):** `[ludo-*]` логове; `[net-diag]` обобщения (jq): `reloadAuto/reloadUser/softOk/outage/retryClick`, хистограма на времето до възстановяване, `watchdog`, `wakeSuspect`, `liveAbandon`.
- **Защитни метрики (PLAN §7) — веднага изключване на флага при:** скорост на `/ws` свързванията на клиент-час **>1,5×** спрямо рамото без флаг; нови класове в `[ws-close]`; рязък ръст на `unresolved`; ръст на `reloadUser`; регресия в проверка от §3.3; репорти за блокирана игра или чат.
- **Видимост на PWA:** няма специални броячи за `pwa_update`/`chunk_failure` (F4 е само frontend); следи се делът потребители на стар build (`build` в `[net-diag]`) и повтарящи се зареждания.

## 4. Rollback (PLAN §8)

| Ситуация | Действие | Бележки |
|---|---|---|
| Проблем с конкретен флаг | `net-flags.json` → `0`/`{}` (атомична замяна) | `fs.watch` → `net_flags` до свързаните <1 s; клас B важи веднага; клас A — от следващия цикъл (до 10 мин за цикъл в ход); клиент с полуотворен сокет — при следващото `connected`. Не прекъсва цикъл в ход и играта |
| `fs.watch` не доставя | Флагът се засича при следваща нова връзка (≤1/30 s); незабавно: рестарт на услугата | `connected` е авторитетно |
| Само телеметрията | `touch $DIAG/net-diag.off` и/или `telemetry`=0 | без рестарт |
| Проблем във frontend release | `deployFrontendAtomic.sh --rollback` | клиентите получават старата версия бавно (PWA); пулът с hashed файлове не се пипа; **за G1 е единственият лост** |
| Проблем в backend | повторен deploy на предишния commit | всичко е адитивно; няма миграции; B1/B2 са безвредни при флагове `0` |
| Стар клиент/стар сървър | не е нужно действие | стар клиент игнорира `netFlags`/`net_flags`/B3; нов клиент със стар сървър → флагове `0` (потвърдено в Е3: стар build ↔ нов backend с включени флагове) |
| Данни | няма какво да се връща | без DB записи; черновите са локални с TTL |

## 5. Готовност и блокери (след Е3, 19.12.2026)

**Автоматичните проверки на програмата са изчерпани и зелени** (PLAN §2, Е3). Няма намерен дефект в приложния код. Остават само неща, които не могат да се докажат на разработческа машина:

| Група | Блокери преди production deploy | Какво НЕ е блокер |
|---|---|---|
| **G1** | ~~(1) T-BG13~~ — **Android Chrome и PWA: изпълнено (19.12.2026)**; iOS: отложен, приет остатъчен риск | Няма флаг → единственият лост е `--rollback` (затова Android проверката беше задължителна и е изпълнена) |
| **G2** | (1) Nginx `X-Forwarded-For` на VPS; (2) Linux `fs.watch`/inotify; (3) агрегатор на `[net-diag]` (Python 3; на VPS няма `jq`) — синтетично сега, върху реален журнал при първото `telemetry`; (4) **повторно пускане на пакета §1 върху окончателния commit за deploy** (Е3 е на `d285d49e`) | Трите „по-стари проверки на S1Б“ са изяснени (две минават от `server/`, третата е в заварените остарели) |
| **G3** | Стабилен G2; регресиите върху commit-а за deploy | — |
| **G4** | (1) наличност на старите hashed JS/CSS на реалния сървър след deploy и `--rollback`; (2) стар frontend ↔ нов Service Worker върху реален build; (3) реални Android/iOS вкл. PWA standalone (DEVICE-CHECKLIST §4) | Междутабов протокол (решено: не се разработва) |

**Не блокират, но се записват като риск:** Safari/Firefox не са пускани; soak и KPI спрямо baseline са възможни само с production данни (§2: активацията е по критерии); `private_room_waiting`/`voice_active` на ReloadGate са покрити с unit и статично, не с E2E в приложението.

**Изпълнено в Е3 и валидно за всяка група:** интеграция на всички механизми при 11 набора флагове (никога два жив сокета, без цикли, черновата не се губи, мачът не се напуска, без двойно начисляване); Белот/Свара/лоби с всички флагове включени; аварийно изключване по време на цикъл; съвместимост при rollback в двете посоки (стар клиент ↔ нов backend, нов клиент ↔ стар backend).

## 6. Единен Smart Deploy и активация до 100% (решение 19.12.2026)

**Решение (потребителят, 19.12.2026):** вместо четири отделни deploy-а на групите — **един цялостен Smart Deploy** на текущия HEAD (G1+G2+G3+G4 заедно), след което флаговете се активират **последователно до 100%** с наблюдение в production. iOS проверките са отложени (приет остатъчен риск, не блокират). Отклонение от PLAN §4 (групите поотделно) — приема се изрично; смекчения: (1) при deploy **всички флагове са 0** (поведението е непроменено); (2) Smart Deploy `FULL` е „backend първо, frontend само при успех“; (3) **кодът на deploy-а е идентичен с тествания в Е3** (`git diff d285d49e HEAD -- src server` е празен); (4) без миграции и без промяна на зависимостите (`server/package.json` — само нов npm script); (5) rollback: флаг (`--off`), `deployFrontendAtomic.sh --rollback`, повторен deploy на предишния commit.

### 6.1 Последни read-only проби на VPS (преди deploy)
Виж `scripts/net-recovery/README.md` §2–§3 (inotify проба в `/tmp`, Python selftest). Nginx проверката е изпълнена (презаписва `X-Forwarded-For` с `$remote_addr` за `/api/`).

### 6.2 Smart Deploy (на VPS, от `/var/www/belot-v2`)
```bash
cd /var/www/belot-v2
git status --short                          # трябва да е празно (Smart Deploy отказва при нечисто дърво)
git branch --show-current                   # клонът, който production следва (очаквано: v2-clean-architecture); при друг — СПРИ
git fetch origin && git merge --ff-only origin/v2-clean-architecture
git log -1 --oneline                        # = commit-ът за deploy (<HEAD>)
# Преди: текущите hashed файлове (G4, предпоставка 1)
curl -s https://<домейн>/ | grep -oE 'assets/[A-Za-z0-9._-]+-[0-9A-Za-z_-]{8,10}\.(js|css)' | sort -u > /tmp/assets-before.txt; wc -l < /tmp/assets-before.txt
bash scripts/deploy-production.sh           # печата PLAN: очаквано FULL (backend → frontend), без миграции; backend worker-ът иска „RESTART“
```
Очакван PLAN: **FULL**, 8 backend + 32 frontend файла, останалото non-runtime, **0 миграции**, **0 unclassified** (инструментите са в `scripts/net-recovery/`, не в `ops/` — непознат път под `ops/` би спрял deploy-а). Потвърди с `RESTART` само ако PLAN съвпада. **Не** въвеждай `MIGRATE` (не се очаква такъв prompt).

### 6.3 Смоук след deploy (флагове = 0)
```bash
curl -s https://<домейн>/health                                   # ok
for a in $(cat /tmp/assets-before.txt); do printf '%s ' "$a"; curl -s -o /dev/null -w '%{http_code} %{content_type}\n' "https://<домейн>/$a"; done
#   всички: 200 + javascript/css (НЕ text/html) — старите hashed файлове са налични
tail -n 200 "$PM2OUT" | grep -E '^\[(net-flags|http)\]|Error' | tail      # без грешки; ред [net-flags] липсва/празен (всичко 0)
bash scripts/net-recovery/setNetFlags.sh --show                    # {"v":1,"flags":{}}
```
Ако нещо от смоука не е в ред → rollback (по-долу) и спиране.

### 6.4 Активация — един флаг на стъпка, 5% → 25% → 100%
Команда за всяка стъпка: `bash scripts/net-recovery/setNetFlags.sh <флаг> <процент>` (атомично; запазва останалите). **Следващата стъпка — само след „всичко е зелено“ (6.5).** Предлагано минимално наблюдение между стъпките: ≥60 мин и поне ~30 `[net-diag]` резюмета от рамото с флага (ако няма данни — чакай; не се повишава „на сляпо“). Ред:

| # | Флаг | Забележка |
|---|---|---|
| 0 | `telemetry` | първо; при първото включване — реалната проверка на агрегатора (`netdiag_aggregate.py --check` върху истинския журнал) |
| 1 | `ludoCtx` | |
| 2 | `ludoEndResolve` | |
| 3 | `ludoLiveness` | |
| 4 | `lobbyReconcile` | |
| 5 | `lobbySoftRetry` | |
| 6 | `firstConnectNoReload` | ефектът идва едва при посетители с „последно известно“ състояние (≤30 мин) |
| 7 | `wakeObserve` | само брои |
| 8 | `supervisor` | следи скоростта на `/ws` свързванията |
| 9 | `wakeAct` | |
| 9б | `svaraCtx` | **след** `supervisor`; Свара: висящо свързване се прекъсва от watchdog-а (9 s), един график (≤5 s), събуждането проверява сокета — docs/svara-recovery-incident.md |
| 10 | `reloadPolicy` | |
| 11 | `pwaSafe` | **последен; преди него — проверка на PWA обновяване на реално Android устройство (DEVICE-CHECKLIST §4, първите точки)** |

### 6.5 Наблюдение и критерии за незабавно изключване
```bash
tail -n 2000000 "$PM2OUT" | python3 scripts/net-recovery/netdiag_aggregate.py --check      # групи по build × флагове: reloadAuto/softOk/retry/unresolved/watchdog/liveAbandon
tail -n 600000 "$PM2OUT" | grep '^\[ludo-leave\]' | grep -v '"suppressed"' | sed -E 's/.*"src":"([a-z_]+)".*/\1/' | sort | uniq -c    # източници на напускане (очаквано: само явни)
tail -n 600000 "$PM2OUT" | grep '^\[ws-close\]' | sed -E 's/.*"code":([0-9]+).*/\1/' | sort | uniq -c | sort -rn | head                 # кодове на затваряне — без нови класове
```
Скорост на `/ws` свързванията на клиент-час и reload-ите (`offlineReload`) — по RUNBOOK §2. **Спри и изключи флага веднага при:** `/ws` свързвания на клиент-час >1,5× спрямо рамото без флага; нови класове в `[ws-close]`; рязък ръст на `unresolved`; ръст на `reloadUser`; репорти за блокирана игра/чат; всяка регресия на Белот/Свара.
```bash
bash scripts/net-recovery/setNetFlags.sh <флаг> 0     # само този флаг
bash scripts/net-recovery/setNetFlags.sh --off        # аварийно: ВСИЧКИ флагове → 0 (клас A важи от следващия цикъл; клас B веднага)
```

### 6.6 Rollback на самия deploy
`bash scripts/deployFrontendAtomic.sh --rollback` (frontend; пулът с hashed файлове не се пипа) и/или повторен Smart Deploy на предишния commit (backend; адитивно, без миграции). Преди това — `setNetFlags.sh --off`. Smart Deploy внедрява винаги текущия HEAD и изисква маркерът да е негов предшественик — за rollback на backend се води отделно изрично одобрение.
