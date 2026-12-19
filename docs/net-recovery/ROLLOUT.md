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
| 1 | **G1** | **B1** (`[ludo-*]` логове) + **F1** (Back guard, чернови) | **T-BG13:** Back guard на реален Android и iOS, вкл. PWA (DEVICE-CHECKLIST §1) | B1 → проверка на `[ludo-*]` реда → F1. След F1: смоук, Back в мач на тестов профил | **Само frontend `--rollback`** (няма флаг): затова най-строго приемане |
| 2 | **G2** | **B2** (`netFlags` сървър, телеметричен ендпоинт, B3) + **F2** (`netFlags` клиент, ReloadGate-core, TransportControl, телеметрия, адаптери, Ludo контекст) | PLAN §4: (1) реалната Nginx конфигурация за `X-Forwarded-For`; (2) Linux `fs.watch`/inotify; (3) агрегатор на `[net-diag]` — на VPS няма `jq`: Python 3 еквивалент `ops/net-recovery/netdiag_aggregate.py` (синтетична проверка сега, реален журнал при първото `telemetry`); (4) ограничения на аварийното изключване (приети); (5) регресии върху окончателния commit; (6) трите по-стари проверки на S1Б — **изяснени в Е3**: `checkLudoExplicitForfeit` и `checkLudoServerRestartRecovery` минават, когато се пуснат от `server/` с `--server-root=.`; `checkLudoMatchNotFoundLifecycle` е остарял тест от списъка със заварените (не е регресия) | B2 → смоук (`[net-flags]` ред; `connected` без `netFlags`; ендпоинтът връща `4xx` за невалидно тяло) → F2. Флагове `0` | Флаг (N/A при `0`); frontend `--rollback`; backend — повторен deploy на предишния commit (адитивно) |
| 3 | **G3** | **F3** (лоби reconcile/Retry, първо свързване) | Само ако G2 е стабилен; флагове `0` | Frontend; смоук | Флаг; frontend `--rollback` |
| 4 | **G4** | **F4** (ReloadGate политика, ConnectionSupervisor, PWA безопасност) | PLAN §4, G4: (1) наличност на старите hashed JS/CSS след deploy и `--rollback`; (2) стар frontend ↔ нов Service Worker (и обратно); (3) реални Android/iOS вкл. PWA standalone (DEVICE-CHECKLIST §4). `--gc-assets` не се пуска | Frontend; смоук; проверка (1) преди и след | Флаг; frontend `--rollback` (пулът с hashed файлове не се пипа) |

**Инструменти:** `scripts/deploy-production.sh` (оркестрация), `scripts/deploy-backend-production.sh`, `scripts/deploy-frontend-production.sh` / `npm run deploy:frontend` (`scripts/deployFrontendAtomic.sh`; `--list`, `--rollback`).
**Групите могат да се пускат в един ден само ако всяка е минала смоука си и има отделно одобрение;** между G1 и G2 няма технически зависимост освен реда B→F вътре в групата.

### Регресионен пакет (PLAN §3.3) — какво се пуска преди всяка група

- `tsc` на клиента и сървъра, `vite build`.
- Белот/Свара/лоби: `checkSocketReconnectPolicy`, `checkLobbySoftReconnect`, `checkLobbyReconnectSync`, `checkLobbySoftReconnectE2E`, `checkActiveRoomSoftReconnect`, `checkActiveRoomSoftReconnectE2E`, `checkActiveRoomWsIdentityResume`, `checkReconnectBackoffStage3`, `checkReconnectAttemptProofs` (от `server/`), `checkSilentResumeAttemptProofsE2E`, `checkConnectionLivenessMonitor`, `checkGameplayDeadSocketRecovery`, `checkBidSubmitRecovery`, `checkBootstrapRecovery`, `checkPwaAutoUpdate`, `checkSvaraReconnectRecoveryReal`, `checkPrivateRoomReconnect*`.
- Ludo (от `server/` с `--server-root=.` за `checkLudoExplicitForfeit`, `checkLudoServerRestartRecovery`): `checkLudoAtomicFinish`, `checkLudoFinancialGuards`, `checkLudoProgressionIntegration`, `checkLudoDiagnosticsLog`, `checkLudoGameOverlaySingleMount`.
- Net-recovery: `checkNetRecoveryClient`, `checkReloadPolicyClient`, `checkFirstConnectClient`, `checkConnectionSupervisorClient`, `checkPwaAutoUpdate` и E2E: `checkNetRecoveryE2E`, `checkLudoReconnectE2E`, `checkLobbyReconnectE2E`, `checkFirstConnectE2E`, `checkConnectionSupervisorE2E`, `checkReloadPolicyE2E`, `checkReloadPolicyRaceE2E`, `checkPwaSafeE2E`, `checkPwaSafeAppE2E`, **`checkNetRecoveryIntegrationE2E`** (комбинации на флаговете).

## 2. Активация на флагове (след съответния deploy; отделно одобрение за всяка стъпка)

Файл: `$DIAG/net-flags.json`, атомична замяна (RUNBOOK §4). Преди първото включване — **данни за базата**: поне минимален брой видими часове без флагове (RUNBOOK §3) и работеща телеметрия.

| Стъпка | Флаг(ове) | Клас | Условие да се мине нататък | Следи |
|---|---|---|---|---|
| 0 | `telemetry` | B | Проверен агрегатор (Python 3, `ops/net-recovery/netdiag_aggregate.py`) върху реален журнал; ендпоинтът не бави event loop | броячи по `build×ctx×layout`; няма `suppressed` лавина |
| 1 | `ludoCtx` (+ `ludoEndResolve`) | A | Данни и в двете рамена; `reloadAuto` в `ctx=ludo` пада; `unresolved` малък дял | `reloadAuto`, `softOk`, `[ludo-leave]`, `/ws` свързвания на клиент-час |
| 2 | `ludoLiveness` | A | Няма фалшиво изоставяне (`liveAbandon` ≪ реални прекъсвания) | `liveAbandon`, `[ws-close]` кодове |
| 3 | `lobbyReconcile`, после `lobbySoftRetry` | A | `reloadAuto` в `ctx=lobby` пада; `retryClick` без `retryOk` пада | `lb_*`, `reloadUser` |
| 4 | `firstConnectNoReload` | A | Нужно е „последно известно“ състояние (≤30 мин) — първите посетители са в legacy | `fc_*`, reload-и при зареждане |
| 5 | `wakeObserve` | B | Само брои (`wakeSuspect`) — без действие | `wakeSuspect` на клиент-час |
| 6 | `supervisor` | A | `/ws` свързвания на клиент-час **≤1,5×** рамото без флаг; без нови `[ws-close]` класове | свързвания, `watchdog`, `lb_outage`/`lu_outage` срещу `softOk` |
| 7 | `wakeAct` | A | `liveAbandon` е малка част от `wakeSuspect` | `liveAbandon` |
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
| **G1** | (1) **T-BG13** — Back guard на реален Android и iOS, вкл. PWA (DEVICE-CHECKLIST §1) | Няма флаг → единственият лост е `--rollback`; затова (1) е строго задължителна |
| **G2** | (1) Nginx `X-Forwarded-For` на VPS; (2) Linux `fs.watch`/inotify; (3) агрегатор на `[net-diag]` (Python 3; на VPS няма `jq`) — синтетично сега, върху реален журнал при първото `telemetry`; (4) **повторно пускане на пакета §1 върху окончателния commit за deploy** (Е3 е на `d285d49e`) | Трите „по-стари проверки на S1Б“ са изяснени (две минават от `server/`, третата е в заварените остарели) |
| **G3** | Стабилен G2; регресиите върху commit-а за deploy | — |
| **G4** | (1) наличност на старите hashed JS/CSS на реалния сървър след deploy и `--rollback`; (2) стар frontend ↔ нов Service Worker върху реален build; (3) реални Android/iOS вкл. PWA standalone (DEVICE-CHECKLIST §4) | Междутабов протокол (решено: не се разработва) |

**Не блокират, но се записват като риск:** Safari/Firefox не са пускани; soak и KPI спрямо baseline са възможни само с production данни (§2: активацията е по критерии); `private_room_waiting`/`voice_active` на ReloadGate са покрити с unit и статично, не с E2E в приложението.

**Изпълнено в Е3 и валидно за всяка група:** интеграция на всички механизми при 11 набора флагове (никога два жив сокета, без цикли, черновата не се губи, мачът не се напуска, без двойно начисляване); Белот/Свара/лоби с всички флагове включени; аварийно изключване по време на цикъл; съвместимост при rollback в двете посоки (стар клиент ↔ нов backend, нов клиент ↔ стар backend).
