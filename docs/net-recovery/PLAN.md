# PLAN — етапи, приемане, тестове, deploy, rollback

Дизайнът е в [ARCHITECTURE.md](ARCHITECTURE.md) (`A§*`), дефектите в [INCIDENT.md](INCIDENT.md) (`D*`, `H*`).
Всеки подетап има **собствена имплементация, тестове, преглед и commit**; deploy-ите са по групи и **всеки изисква
отделно изрично одобрение**. Фиксирано време за изчакване след малък подетап **не** се изисква; етапите се
активират по критерии, базирани на данни (§6).

## 1. Етапи и deploy групи

| Група | Подетапи | Backend | Frontend |
|---|---|---|---|
| **G1** | **S1А-1** Ludo диагностика · **S1А-2** Ludo Back guard (постоянна поправка) · **S1В-1** чернови (независима функционалност) | **B1**: `[ludo-*]` логове | **F1**: Back guard + чернови (+ диагностично поле `source`) |
| **G2** | **S1Φ** основи (вкл. `netFlags`) · **S1Б** Ludo контекст (1Б-1…4) · **B3** | **B2**: `netFlags` сървър + телеметричен ендпоинт + B3 | **F2**: `netFlags` клиент, ReloadGate-core, TransportControl, телеметрия, адаптери, Ludo контекст |
| **G3** | **S1В-2** лоби reconcile/Retry · **S1В-3** първо свързване | — | **F3** |
| **G4** | **S2А** политика ReloadGate · **S2Б** Supervisor · **S2В** PWA безопасност | — | **F4** |
| **Е3** | Интеграция, реални устройства, soak, окончателно KPI сравнение | — | — |

**Ред на внедряване:** `Е0 → S1А-1 → S1А-2 → S1В-1 → [G1] → S1Φ → S1Б(+B3) → [G2] → S1В-2 → S1В-3 → [G3] → S2А → S2Б → S2В → [G4] → Е3`.
Зависимости: S1Б, S1В-2, S2Б → S1Φ; S2В → S2А; S1В-2 и S1Б редактират общи функции в `socketReconnectPolicy.ts`/`main.ts` → последователно.

**Решение за флаговете (одобрено 18.12.2026):**
- **Back guard (S1А-2) е постоянна поправка на доказан дефект (D1)** и **няма флаг**; не може да се изключи чрез reconnect флаговете.
- **Чернови (S1В-1) са независима функционалност** и **не изискват `netFlags`**; нямат флаг.
- **Новите поведенчески reconnect механизми** (S1Φ нататък) остават **изключени по подразбиране** зад `netFlags` (A§10); `netFlags` се въвежда в **S1Φ (G2)**, не по-рано.
- Следователно G1 няма механизъм за аварийно изключване: сигурността му е в малкия обхват, тестовете (§3) и възможността за frontend rollback (§8).
  Deploy на G2+ сам по себе си не променя поведението на reconnect механизмите (флаговете са 0).

Защо тази последователност: чернови (S1В-1) са независими и защитават срещу **всички** съществуващи reload-и; Back guard е най-евтината защита срещу
загуба на мач (D1); S1Φ е нужна, защото „Retry без reload“ изисква `abortConnecting`/single-flight (D5), а S1Б и S1В-2 иначе ще дублират логика;
първото свързване (S1В-3) е отделно, защото споделя флаг с резервния път на Белот (D6).

## 2. Подетапи: обхват, приемане, тестове

Файловете са **индикативни** (нови модули — в нови директории; редакциите в `main.ts` са минимални блокове за регистрация).

### S0 — Документация и baseline
- **Обхват:** `docs/net-recovery/*`. **Приемане:** прегледан и одобрен план; baseline записан (INCIDENT §8). Без код.

### S1А-1 — Ludo диагностика (B1)
- **Статус:** **завършен и одобрен (18.12.2026)**; commit `feat(ludo): add bounded lifecycle diagnostics`; без deploy. Клиентът още не праща `source` (ще го прави S1А-2/F1) → до тогава `src=unknown_legacy`.
- **Резултати от проверките (18.12.2026):** `check:ludo-lifecycle-diagnostics` **35/0** (в-процес + реален изолиран сървър през WebSocket); свързани: `checkLudoDiagnosticsLog` 25/0, `checkLudoExplicitForfeit` 25/0, `checkLudoServerRestartRecovery` 31/0, `checkLudoFinancialGuards` 25/0; `tsc` — сървър, скриптове и клиент без грешки. Не са пускани несвързани проверки.
- **Бележка за остаряла проверка:** `server/scripts/checkLudoAuthoritativeRuntime.ts` вика `createMatch(room(n))` без `matchId`, а подписът е `createMatch(room, matchId, precomputed?)` → заварен провал, документиран и в `docs/sqlite-reliability/stage-9d3-ludo.md`. **Не е пускана и не е пипана в S1А-1**; не е част от тази програма. Новата проверка подава явен `matchId` и не зависи от нея.
- **Обхват:** `[ludo-leave]`, `[ludo-finish]`, `[ludo-link]` (A§11.1); парсерът приема по желание `source`; без промяна в `ludoMatchRuntime`, правила, финанси, статистика. Без DB записи и миграции.
- **Реализация:** `server/src/diagnostics/ludoLifecycleDiagnostics.ts` (чисти функции + писач), малки куки в `server/src/index.ts` (leave, state request, ws close, onSnapshot, boot recovery), `source?` в `protocol/messageTypes.ts` и `parseClientMessage.ts`; проверка `server/scripts/checkLudoLifecycleDiagnostics.ts` (`npm run check:ludo-lifecycle-diagnostics`).
- **Приемане:** редовете са коректни и rate-limited; **причината за край следва терминалния преход**, не `leftColors` (T-LD2/3); `src` е само диагностичен и не влияе на `leave()` (T-LD4); стар клиент → `unknown_legacy`; нямат лични данни.
- **Тестове:** T-LD1…T-LD8 (разширява `checkLudoDiagnosticsLog`/`checkLudoExplicitForfeit` по стил).

### S1А-2 — Ludo Back guard (постоянна поправка на D1; без флаг)
- **Статус:** **завършен и одобрен (18.12.2026)**; commit `fix(ludo): guard system back against unintended forfeit`; push-нат в `origin/v2-clean-architecture`; **без deploy**. Сървърът не е променян (приема `source` от S1А-1). **Ръчните проверки на реален Android и iOS не са изпълнени и са задължителни преди production deploy на G1** (§3.5, T-BG13).
- **Обхват:** history guard + потвърждение при popstate (по модела на `ensureSvaraBackGuard`); клиентът праща `source`. **Не чете `netFlags` и локален override** — не може да бъде изключен от reconnect флаговете.
- **Реализация:** нов `src/app/games/ludo/ludoBackGuard.ts` (без импорти) — един запис в историята със същия адрес и маркер `ludoMatchGuard` в `history.state`; popstate го изразходва → `restoreAfterBack()` връща един запис (нетно 0); след мача записът е целеви (`replaceState`); reload не добавя втори (маркерът оцелява). `createLudoFlowController.handleSystemBack()`: **играч** → потвърждение (`back_confirm`), **зрител** → непроменен директен изход (без guard), **приключен мач** → показва финалния прозорец (`presentGameEndOnce`, еднократно), без потвърждение и без `leave_ludo_match`. Тип `LudoLeaveSource` (`back_confirm`/`exit_confirm`/`end_ack`) → `leaveLudoMatch(matchId, source?)`; кадърът без `source` е байт-идентичен със стария. `onGameEndAcknowledged` е идемпотентен (двойно „ОК“ → един `end_ack`). Редът на popstate е непроменен: image viewer → тема → Ludo мач → Ludo лоби → Свара → router. Файлове: `ludoBackGuard.ts` (нов), `createLudoFlowController.ts`, `createLobbyFlowController.ts`, `createGameServerClient.ts`, `main.ts` (1 ред); проверки `scripts/checkLudoBackGuard.ts`, `scripts/checkLudoBackGuardReal.ts` (`LUDO_BG_ONLY=B17` пуска избрани проверки).
- **Приемане:** Back/жест/хардуерен бутон (браузър и PWA) **никога** не праща `leave_ludo_match` без потвърждение; „Отказ“ запазва играта и вдига guard-а наново; потвърждение води до същия forfeit като сега; зрителят е непроменен; редът на popstate (image viewer, теми) е непроменен; reload не увеличава историята.
- **Тестове:** T-BG1…T-BG9 (приемане), T-BG10…T-BG12 (допълнителни, §3.1), T-BG13 (реално устройство, §3.5).
- **Окончателни резултати (18.12.2026):**
  - `tsc` клиент и сървър — без грешки; `vite build` — успешен.
  - `checkLudoBackGuard` (U1–U9 + S1–S9; вкл. T-BG5, T-BG7, T-BG9) — **18/0**.
  - `checkLudoBackGuardReal` (изолиран backend + продукционен `dist` + Chromium; B1–B17) — **17/0**.
  - Свързани, след последната корекция: `checkLudoGameEndCampaignCredit` 22/0; `checkLudoGameOverlaySingleMount` 5/0; `checkLudoSpectatorFrontend` 23/1 (единственият провал `[S9]` е заварен, виж по-долу).
  - Регресии, пуснати **преди** последната корекция на `handleSystemBack` (приключен мач) — всички зелени: `checkSocketReconnectPolicy` 9/0, `checkLobbySoftReconnect` 10/0, `checkLobbyReconnectSync` 10/0, `checkActiveRoomSoftReconnect` 9/0, `checkConnectionLivenessMonitor` 8/0, `checkBidSubmitRecovery` 32/0, `checkPwaAutoUpdate` 36/0, `checkSvaraStage0ExitReal` 3/0; сървърни Ludo: `checkLudoExplicitForfeit`, `checkLudoDiagnosticsLog` 25/0, `checkLudoAtomicFinish` 13/0, `checkLudoFinancialGuards` 25/0, `checkLudoServerRestartRecovery`, `checkLudoProgressionIntegration`, `checkLudoProfileRefreshAfterMatchEnd`. **След** корекцията широкият пакет не е повтарян (сървърът не е променян; променен е един метод на клиента) — преди deploy на G1 §3.3 се пуска наново.
- **Допълнителни проверки B14–B17** (по искане на прегледа преди одобрението; в `checkLudoBackGuardReal`):
  - **B14 — прозорец при асинхронно монтиране:** Ludo chunk-ът е задържан; Back преди монтирането **не** праща `leave_ludo_match` и не дава служебна победа на опонента; след монтирането guard-ът се вдига и Back иска потвърждение. Причина: до монтирането няма контролер, а `leave_ludo_match` излиза само от потвърждението и от „ОК“ на финалния прозорец; в прозореца Back минава през router-а (най-много `leave_ludo_room`, което сървърът игнорира за стартирана/задържана стая).
  - **B15 — пропуснат guard (симулация на Chrome history intervention), същият документ:** `history.go(-2)` към по-стар запис → потвърждение, без leave, guard вдигнат наново.
  - **B16 — пропуснат guard, излизане от страницата:** междудокументно излизане → без доброволно напускане (`beforeunload` само затваря сокета), опонентът не печели служебно, при връщане мачът се възстановява.
  - **B17 — `end_ack`:** „ОК“ при затворена връзка → кадърът е изпуснат; след reload защитата срещу двойно изпращане **не** блокира повторния опит (нова страница, празно множество) → точно един `end_ack`. Откри, че възстановен вече приключен мач няма финален прозорец и Back е бил безполезен → **корекция в `handleSystemBack`** (приключен мач → показва финалния прозорец; „ОК“ е изричното потвърждение). Остатъкът е **D14**, не е поправен тук.
- **Граници на проверката:** CDP `goBack` и `history.go()` **заобикалят** Chrome history intervention (прескачане на записи, добавени без потребителско действие); реалният Back на браузъра не може да се автоматизира локално. Firefox/WebKit не са пускани — всичко е в Chromium. Затова T-BG11 е симулация, а **реалният Back е задължителна ръчна проверка (T-BG13)**.
- **Заварени регресионни провала (девет; потвърдени на чист `8f79d5d9` в изолирано копие — същата причина; не са пипани, не са част от програмата):**
  1. `checkLudoMatchNotFoundLifecycle` — липсващи котви в `server/src/index.ts`;
  2. `checkLudoNotYourTurnLifecycle` — същото;
  3. `checkLudoForfeitPawnVisibility` — същото;
  4. `checkLudoEndGameNavigation` — таймаут на harness-а;
  5. `checkLudoHiddenCatchUp` — таймаут на harness-а;
  6. `checkLudoEndGameNavigationReal` — регистрацията пада;
  7. `checkLudoWaitingRoomLeaveRemount` — регистрацията пада;
  8. `checkSvaraFinishedExitReal` — таймаут;
  9. `checkLudoSpectatorFrontend` `[S9]` — шаблонът липсва и в `8f79d5d9`.
  (`[S7]` на `checkLudoSpectatorFrontend` стана червен от първия вариант на S1А-2 и е оправен в кода — литералът на бутона „Изход“ е запазен.) Това е референтният списък: при следващите етапи **провал извън него е регресия**; провал в него не е, докато не бъде отделно поправен.
- **Известни наблюдения (не са поправяни):** Back в чакаща маса напуска масата без потвърждение (`leave_ludo_room`, непроменено); при затворен WS потвърждението може да остане на „Напускане...“ до reconnect/reload (`send()` изпуска кадъра); след мач навигацията на лобито добавя заварени записи в историята (общата дължина е както преди S1А-2); аналитика — всеки Back дава едно `back_forward`, а `replaceState` след мача не се брои като `spa`; **D14** (виж INCIDENT §5) — за S1Б (T-LC11).

### S1В-1 — Чернови (независима функционалност; без флаг)
- **Статус:** **завършен и одобрен (18.12.2026)**; commit `feat(chat): persist profile-scoped chat drafts`; push-нат в `origin/v2-clean-architecture`; **без deploy**. Без флаг; не чете `netFlags`. Сървърът, чат протоколът и базата не са променяни.
- **Обхват:** `src/app/drafts/draftStore.ts` + свързване на личен и лоби чат (A§9.3). **Не зависи от `netFlags`**; работи независимо от всички reconnect механизми.
- **Реализация:**
  - `draftStore.ts` (нов, **без импорти**; среда се инжектира: `getProfileId`, `getStorage`, `now`, `timers`) — `createDraftStore`, `attachDraftLifecycle`, `createBrowserDraftEnv`. Ключ `pika.draft.v1:{enc(profileId)}:{personal|lobby}:{enc(id)}`, стойност само `{t, at}`; лоби чатът ползва константно `id = 'lobby'`.
  - **Лимити:** TTL 24 ч (изтекъл или от бъдещето >60 с запис се изтрива при четене); ≤4096 B сериализирана стойност (над лимита не се пише и старият запис се маха); ≤20 записа на профил (изхвърля се най-старият по `at`); при квота — изхвърля още и повтаря веднъж, иначе ключът се маха тихо; празен/само интервали текст маха ключа веднага. Всеки достъп до `sessionStorage` е в `try/catch`.
  - **Запис:** debounce 400 ms; принудителен flush при `pagehide` и `visibilitychange → hidden`. Възстановяването не пише и **никога не изпраща**.
  - **Версии и поколения:** `version` на слот расте при всяка редакция, `generation` — при смяна на профил. `beginSend` дава билет; `completeSend(билет, 'ok'|'failed')` връща `cleared` (изчиства само изпратената версия), `newer` (по-нов текст остава), `kept` (неуспех) или `stale` (друг профил/поколение — игнорира се изцяло).
  - **Профил:** `syncSession()` сравнява текущия профил при всяко извикване; при смяна/изход отменя таймерите, изчиства слотовете, трие записите на предишния профил и **на всички други профили**. Профилът се чете **само от сървърно потвърдена сесия** (`isAuthSessionServerConfirmed` в `main.ts`, опция `isAuthSessionConfirmed` на лоби контролера); кеширана, непотвърдена сесия не чете и не пише чернови.
  - **Свързване (`createLobbyFlowController.ts`, +111/−2; `main.ts`, +6):** личен чат — възстановяване при `openChatConversation`, запис при `onChatDraftChange`, билет в `sendChatMessage`; лоби чат — `updateLobbyChatDraft`, билет по `requestId` в `submitLobbyChatMessage`, завършване в `lobby_chat_message`/`lobby_chat_error`. `render()` и `resetToLobby()` (общата точка на изход/вход) викат `syncDraftSession()`; при смяна на профил живите полета се нулират изрично (DOM елементът не се подменя, когато HTML-ът е същият). `PENDING_VIP_DM` ключът не се пази.
  - Файлове: `src/app/drafts/draftStore.ts` (нов), `createLobbyFlowController.ts`, `main.ts`; проверки `scripts/checkDraftStore.ts`, `scripts/checkChatDraftPersistence.ts`, `scripts/fixtures/chatDraftPersistenceHarness.{ts,html}`.
- **Приемане:** reload възстановява черновата на същия разговор за същия профил; друг профил не вижда нищо; успешно изпращане я изчиства; **закъснял callback не изтрива по-нова чернова**; смяна/изход на профил по време на изпращане не пише и не трие в чужд профил; квота/частен режим → без грешка и без промяна на сегашното поведение.
- **Тестове:** T-DR1…T-DR12 — T-DR3…T-DR12 в `checkDraftStore` (U1–U14; T-DR12 е статична проверка, че модулът няма импорти и флагове), T-DR1, T-DR2 и T-DR4…T-DR11 и в браузър (`checkChatDraftPersistence`, E1–E15). T-RC10 е покрит от U/E (закъснели callback-и на личен и лоби чат).
- **Окончателни резултати (18.12.2026):**
  - `tsc` клиент — без грешки; `vite build` — успешен. Сървърът не е променян → сървърен `tsc` не е пускан.
  - `checkDraftStore` (unit, U1–U14) — **14/0**.
  - `checkChatDraftPersistence` (реалният лоби контролер + реален `sessionStorage` + Chromium; E1–E15: reload с неизпратен текст, превключване на разговори, смяна на профил, logout с чакащ debounce, закъснели callback-и, успешно/неуспешно изпращане, нов текст по време на изпращане, няколко таба, TTL и лимит 20, недостъпен/пълен/повреден `sessionStorage`, непотвърдена сесия, само `{t, at}`, мобилен layout, без JS грешки) — **15/0**.
  - Свързани чат проверки: `checkChatDraftPreserved` 22/0, `checkChatSendRefocus` 11/0, `checkMultilineChatComposers` 45/0.
  - `checkAllChatTypingStability` — **заварен провал**: 3 × FAIL за лоби чата (полето е `readonly` за роля извън екипа) и `TypeError 'filter'`; **идентично на чист `0995111b`** (изолирано копие на HEAD преди S1В-1). Личният чат в същата проверка минава. Не е пипан.
  - Широкият пакет от §3.3 (Ludo/reconnect) **не е пускан** за S1В-1: сървърът и reconnect кодът не са променяни; `createLobbyFlowController.ts` и `main.ts` са общи файлове → пакетът (вкл. остатъка от S1А-2) се пуска наново преди deploy на G1.
- **Ограничения и наблюдения (не са поправяни):**
  - **Лоби чатът** е записваем само за роли admin / pika_team / marketing → неговата чернова е релевантна само за тях; за останалите полето е `readonly`.
  - **Лимитът 4 KB** е недостижим през личния чат (`maxlength` 1000) — покрит е само с unit тест.
  - **Профил `null` (не е потвърден)** при зареждане **не** чисти чужди записи — остава само TTL 24 ч; чистенето става при първия потвърден профил.
  - **Reload по време на изпращане:** черновата остава в хранилището; ако отговорът е бил изгубен, потребителят може да изпрати ръчно повторно (автоматично повторно изпращане няма — A§9.3, REST `POST` няма idempotency ключ).
  - **Дублиране на таб:** браузърът копира `sessionStorage` → новият таб започва със същите чернови. `sessionStorage` е по таб; затварянето на таба ги губи (по замисъл).
  - **Заварено, не е част от S1В-1:** `chatUploadingFriendshipIds` и сливането на късни лични съобщения между профили не са пипани.
  - **Не е изпълнено:** реални Android/iOS (писане в личен чат → заспиване/смяна на приложение → връщане; §3.5), Firefox/WebKit, E2E срещу истински сървър. Не са нови задължителни условия за G1, но попадат в смоука на Е3 (`писане в личен чат при прекъсване`).

### S1Φ — Основи (B2 + F2, без промяна на поведението)
- **Статус:** **завършен и одобрен (18.12.2026)**; commit `feat(network): add net recovery foundations`; push-нат в `origin/v2-clean-architecture`; **без deploy**. Всички нови поведенчески механизми са **изключени** (флаговете са 0; без файл `net-flags.json` и без `telemetry` клиентът не прави нищо допълнително). Белот и Свара не са променяни и не викат новите методи. **Преди production deploy на G2 — предпоставките в §4.**
- **Обхват:** **`netFlags`** (сървър + клиент, A§10; въвежда се тук); `ReloadGate-core` (P0, A§3); `client.abortConnecting()`; `TransportControl` (A§4); телеметрия клиент + `POST /api/net-diag/summary`; `ReconnectAdapter` интерфейс и регистър (A§6); полета в reload URL.
- **Приемане:** за **всеки** съществуващ път на `forceOfflineLobbyReload` URL и поведение са идентични на сегашните (плюс новите полета) — golden; Белот и Свара E2E зелени; `reconnectNow` е single-flight и коалесира; `abortConnecting` е адитивен; при всички флагове 0 и липсващ ендпоинт клиентът е no-op; телеметрията спазва лимитите и schema (A§11.3); `netFlags` — T-NF1…T-NF12 (вкл. атомарна подмяна на файла и защита от дублирани broadcast-и, A§10.1).
- **Тестове:** T-NF1…T-NF12, T-RG1…T-RG6, T-TC1…T-TC8, T-TL1…T-TL10.
- **Реализация (какво е направено):**
  - **netFlags, сървър** (`server/src/diagnostics/netFlags.ts`): файл `server/database/diagnostics/net-flags.json` (`{"v":1,"flags":{име:0..100}}`, ≤32 флага, ≤2 KB; липсващ/повреден/невалиден → 0, fail-closed); `fs.watch` на **директорията** с филтър по име, debounce 300 ms, single-flight четене, ЕДНО повторно четене при пресечено/невалидно съдържание (без мигане `стойност → 0 → стойност`); `rev = max(предишен + 1, mtime)` само при реална промяна на ефективните флагове; ≤3 повторни отваряния при грешка на наблюдението; предпазно препрочитане при нова връзка (≤1 на 30 s, без таймер); ред `[net-flags]` (≤20/мин). `connected.netFlags` се пропуска при rev 0; `net_flags` се излъчва само до отворени връзки.
  - **netFlags, клиент** (`src/app/network/netFlags.ts`): `connected` е авторитетно състояние (липсва → всичко изключено), live `net_flags` само при по-голям rev, непознати имена се игнорират; ефективен = процент > 0 И (override ?? bucket < процент); клас A се латчва по цикъл (≤10 мин), клас B е моментален. Флаговете **никога** не викат `connect()`/`close()`.
  - **ReloadGate-core P0** (`reconnect/reloadGate.ts`): `forceOfflineLobbyReload` минава през него; поведението е идентично на досегашното (single-flight, `caches.delete('navigation-cache')`, 300 ms, `location.replace`); добавени са само полета `ctx|hid|conn|trg|dirty|tabs` в адреса (изброявания/ограничени числа). Политиката е кука `allow-all`.
  - **`abortConnecting()` / `getConnectionInfo()`** в `createGameServerClient.ts` — чисто адитивни: затварят само CONNECTING сокет; закъснели събития от стар сокет се игнорират от защитата `socket === thisSocket`.
  - **TransportControl** (`reconnect/transportControl.ts`): `reconnectNow(reason)` → `started | coalesced | rate_limited`; single-flight, ≥2 s между изрични опити, опит по-млад от 2 s не се прекъсва. **Спящ:** никой съществуващ път не го вика.
  - **ReconnectAdapter** — интерфейс и регистър (`reconnect/reconnectAdapter.ts`); адаптери още няма.
  - **Телеметрия:** клиентско резюме само при `hidden`/`pagehide` (≤1 на 10 мин, ≤6/ден, само cohort на флага `telemetry`, без профил/текст/URL/IP/токени); `POST /api/net-diag/summary` — kill switch (`net-diag.off` + флаг `telemetry` > 0), тяло ≤1 KB (четене с граница), строг whitelist, лимити 10/мин по клиент и 120/мин общо (429 преди четене на тялото), ≤30 реда `[net-diag]`/мин, карта по клиент ≤2000 с ключове ≤64 знака, без база. **Ключът по клиент** (`getNetDiagClientKey`): X-Forwarded-For се вярва само ако TCP връзката е loopback, само последният запис и само ако е валиден IP (`node:net isIP`); иначе — адресът на самата връзка (зад Nginx: общ лимит), НЕ `getRequestIp`.
  - Файлове: сървър — `diagnostics/netFlags.ts`, `diagnostics/netDiagSummary.ts` (нови), `protocol/messageTypes.ts`, `index.ts` (само wiring); клиент — `network/netFlags.ts`, `network/reconnect/*` (7 нови), `createGameServerClient.ts`, `main.ts`; тестове — `server/scripts/checkNetFlagsService.ts`, `scripts/checkNetRecoveryClient.ts`, `scripts/checkNetRecoveryE2E.ts`, `scripts/fixtures/netRecoveryTransportHarness.{ts,html}`; `scripts/giftBackTestHarness.ts` (+3 реда: read-only `serverDir`).
- **Окончателни резултати (18.12.2026):**
  - `checkNetFlagsService` (сървър; виртуален часовник + реална ФС и HTTP) — **24/0** (N1–N13, D1–D3, K1–K3, W1–W2, R1). `checkNetRecoveryClient` (unit) — **17/0**. `checkNetRecoveryE2E` (реален Chromium + изолиран бекенд + TCP прокси) — **13/0**: B1–B2 (висящо свързване, `online` → abort + нов сокет, race около момента на приемане: един жив сокет, един `connected`), F1–F9 (флагове, kill switch, повреден файл, телеметрия, лимити, golden reload `via=restart` с новите полета, без JS грешки), **F10** (реален Белот мач: аварийно изключване при жива връзка и по време на reconnect — точно един нов сокет, един `resume_room`, без reload/екран, мачът продължава).
  - Регресии: `checkSocketReconnectPolicy` 9/0, `checkLobbySoftReconnect` 10/0, `checkLobbyReconnectSync` 10/0, `checkActiveRoomSoftReconnect` 9/0, `checkConnectionLivenessMonitor` 8/0; E2E: `checkLobbySoftReconnectE2E` 12/0, `checkActiveRoomSoftReconnectE2E` (Белот) 18/0, `checkSvaraCommandRecoveryReal` 7/0 (със свеж server и `vite build`). `tsc` клиент и сървър — без грешки.
  - **Ред на проверките:** регресиите (lobby/Белот/Свара E2E) са пуснати преди корекциите от прегледа преди commit (override, граница на латча, предпазно четене, ключ по клиент). Корекциите са покрити от целеви проверки (K1–K3, W1–W2, R1, C1в–C1д, F10; последното пускане на K1/K2 е след окончателната промяна на ключа). Lobby/Белот/Свара E2E **не са повтаряни** след корекциите — пускат се наново преди deploy на G2 (§4).
  - Заварено, извън S1Φ: `checkGameplayActionStaleConnectionGuard` пада на регистрация („Регистрацията временно не е налична“) — известен проблем на старите HTTP harness-и; не е пипан.
- **Интерпретации и ограничения (не са поправяни):**
  - `dirty` в адреса е 0, докато няма регистрирани адаптери (S1Б/S1В-2); `hid`, `tabs`, `vis` са приблизителни. През `ReloadGate` минава само семейството `OfflineReloadVia`; другите `location.*` точки (takeover, `publicInfoPagesLazy`, inline скриптът в `index.html`) не са пренасочени; PWA (`pwa_update`) и недостъпен chunk (`chunk_failure`) минават през гейта от S2В (само при флаг `pwaSafe`). `retry` носи `detail` само ако извикващият го подаде (`main.ts` не го подава — паритет на адреса).
  - TransportControl е спящ; реалният браузърен тест на `online` → abort е през fixture (в приложението няма такъв път до S1В-2/S2Б).
  - **QA override** (`pika.net.override`) не заобикаля сървъра: при процент 0 флагът е изключен; `1` включва само флаг, който сървърът държи на > 0. Следствие: QA стъпката от A§10.4 изисква флагът да е **поне на 1%** (bucket 0). Отделен QA-only механизъм не се изгражда (одобрено решение).
  - Латчът на клас A е ограничен до 10 мин; **Изискване към S1Б:** всеки `beginCycle()` да има `endCycle()` на всички изходи (recovered/ended/abandon). Към момента няма потребител на клас A.
  - При реален `abortConnecting` Chromium пише в конзолата „WebSocket is closed before the connection is established“ — очаквано и безвредно (пътят е спящ).
  - Обобщаващият ред `[net-diag] {"at":…,"suppressed":N,…}` няма `build`/`vis`/`c` — агрегаторът в RUNBOOK §3.2 го пропуска (`select(.suppressed == null and .build != null)`); не е изпълняван с `jq` (липсва локално) — виж предпоставките в §4.
  - Клиентското `at` в резюмето само се валидира; редът носи сървърното време. Ако Nginx не подава валиден X-Forwarded-For, всички клиенти споделят един лимит от 10 резюмета/мин (виж §4).

### S1Б — Ludo контекст (флагове `ludoCtx`, `ludoLiveness`, `ludoEndResolve`) + B3
- **Статус:** **завършен и одобрен (18.12.2026)**; commit `feat(ludo): implement resilient match reconnect`; push-нат в `origin/v2-clean-architecture`; **без deploy**. Новото клиентско поведение е **изключено по подразбиране** (флагове 0 → досегашният път, golden); B3 на сървъра е само за четене и не е зад флаг (клиентският `ludoEndResolve` решава дали се ползва). Белот, Свара, правила, таймери, финанси и статистика не са променяни.
- **Реализация (какво е направено):**
  - **B3, сървър** (`server/src/game/ludoMatchStatus.ts`, обработчик в `index.ts`): `ludo_match_status_request {matchId}` → `ludo_match_status {matchId, state: active|left|ended|pending|unknown, winnerProfileId?, finishedAt?}`. Само четене (една заявка по първичен ключ + търсене в runtime); ростерът е официалният `players_json`; липсващ мач, не-участник, без профил, rate limit и грешка в БД дават **еднакъв** `unknown`; лимит 3 наведнъж и 6/мин по връзка (≤4096 записа, изчиства се при затваряне на връзката). Победа не се присъжда от проверката.
  - **Ludo адаптер** (`reconnect/ludoReconnect.ts`, регистриран в `netRecovery.adapters`): цикълът започва при първата загуба на транспорт (`ludoCtx`) или при `ludo_match_not_found` (`ludoEndResolve`) и приключва ТОЧНО веднъж през единствения `finish()` (възстановено / потвърден край / изход / затворен мач / планиран reload); бордът остава монтиран; входът е заключен до авторитетно `ludo_game_state` по нова връзка; без автоматичен `ludo_reclaim_request` (бот остава, „Върни се“ е изричен клик); без reload от health/online/offline/stale/ws — единственият reload е изричният бутон „Презареди страницата“ след ≥2 неуспешни опита (през ReloadGate; от S2А `via=user_confirmed`). „Опитай отново“ след ~5 s, опит ≤10 s, ≥2 s между опити.
  - **Лента** (`reconnect/ludoConnectionBar.ts`): неблокираща (`pointer-events:none`, бутоните `auto`), състояния lost / syncing / checking / unresolved / left.
  - **Проверка на край** (`reconnect/ludoEndResolve.ts`, A§8.1): B3 (4 s) → резервен път `ludo_games_list` (4 s); backoff 1/2/4/8 s, ≤5 опита, после окончателно „Не успяхме да потвърдим…“ с „Опитай пак“/„Към списъка с игри“ (локално затваряне, без `leave_ludo_match`). Край се показва САМО при B3 `ended` или списък `finished`; липсата на мач в списъка е неуспешен опит, не доказателство.
  - **D14:** (а) изпуснат `end_ack` (`send` връща false при незатворен сокет) се пази (≤8, флаг `ludoCtx`) и се праща отново при всяко `connected` до отговора `ludo_match_left` (отговорът не навигира и не затваря нищо); (б) мач, монтиран вече приключен, показва финалния прозорец сам (флаг `ludoEndResolve`); (в) `ludo_match_not_found` никога не се показва като приключила игра.
  - **Политика:** `socketReconnectPolicy.ts` — нов параметър `hasActiveLudoMatch?` (default false → непроменени решения; нови `ludo-reconnect`/`ludo-resync`) и трети аргумент на `shouldOfflineRecoveryForceLobbyReload`. **Liveness:** трети екземпляр на непроменения `createConnectionLivenessMonitor`, `start/stop` с мача, без нов постоянен интервал.
  - **Актуалност на потвърждението (преглед преди commit):** `ludo_game_state` прекратява синхронизацията/проверката само ако връзката е проверена (`connected.profileId` = очаквания профил), `matchId` е текущият и ревизията не е по-ниска от държаната (равна е валидна); късни събития на стар сокет се отхвърлят още от клиента (`socket !== thisSocket`).
  - Файлове: сървър — `game/ludoMatchStatus.ts` (нов), `index.ts`, `protocol/messageTypes.ts`, `protocol/parseClientMessage.ts`; клиент — `network/reconnect/ludoReconnect.ts`, `ludoEndResolve.ts`, `ludoConnectionBar.ts` (нови), `netRecoveryRuntime.ts`, `socketReconnectPolicy.ts`, `createGameServerClient.ts`, `createLudoFlowController.ts`, `createLobbyFlowController.ts`, `main.ts`; тестове — `server/scripts/checkLudoMatchStatus.ts`, `scripts/checkLudoReconnectClient.ts`, `scripts/checkLudoReconnectE2E.ts` (нови); обновени `scripts/checkNetRecoveryClient.ts` (C10) и `scripts/checkLudoBackGuard.ts` (S5, S6, S8) — статични проверки на изходния код, зависими от променения код.
- **Окончателни резултати (18.12.2026):**
  - `checkLudoMatchStatus` (сървър) — **10/0** (S1–S8, L1, P1). `checkLudoReconnectClient` (unit с виртуален часовник, реален `netFlags` и реален монитор; баланс на `beginCycle`/`endCycle`) — **21/0** (P1–P2, E1–E5, A1–A8, V1–V9). **`checkLudoReconnectE2E`** (реален Chromium + изолиран бекенд + продукционен bundle; `routeWebSocket`; флагове през истинския `net-flags.json`) — **13/0**: G1 (флагове по подразбиране), R1 (реален reconnect без reload, същият overlay), R2 (бот остава, без автоматичен reclaim, изричен клик → точно един), R3 („Опитай отново“ → „Презареди“), R4 (приключил мач по време на прекъсване; reload ≤10 s → прозорецът сам), R5 (изпуснат `end_ack`), **R5b** (`end_ack` след изтичане на 10 s задържане → `not_found` → `ludo_match_left`; нито една таблица с портфейли/транзакции/статистика/мисии/награди/мачове не се променя, и при три допълнителни дублирани `end_ack`), R6 (`not_found` при жив мач → B3 `active` → resync), R7 (B3 `ended`), R8 (B3 и списък без отговор → само „Не успяхме да потвърдим…“, никога финален прозорец), R9 (аварийно изключване), R10 (B3: еднакъв `unknown`, без странични ефекти, лимит), R11 (без JS грешки).
  - Свързани: `checkNetRecoveryClient` 17/0, `checkSocketReconnectPolicy` 9/0, `checkLudoBackGuard` 18/0, `checkLudoGameOverlaySingleMount` 5/0, `checkLudoAtomicFinish` 13/0, `checkLudoFinancialGuards` 25/0, `checkNetFlagsService` 24/0, `checkSvaraProtocolStage4` 56/0, `checkShutdownBidSubmitErrorPathSource` 9/0. `tsc` клиент и сървър — без грешки; `vite build` — без грешки.
  - **Покритие по матрицата:** T-LC1/2 (R1; z-index и hit-test на лентата не са проверени), T-LC3 (P2, статично), T-LC4 (A4), T-LC7 (R2), T-LC8 (A5, R3), T-LC9 (A1, P1, G1), **T-LC11 (а: R5, R5b; б: R4; в: R7, R8, R5b)**, T-LV1/2/3/4/5/7/8/9 (V1–V9 върху реалния монитор), T-ER1 (E1, R6), T-ER2/3 (S1, R7), T-ER4 (S2, E3), T-ER5 (E3, R8), T-ER6 (E4; реален стар сървър не е тестван), T-ER7 (S5, R10), T-ER8 (R10), T-ER9 (L1, R10), T-ER10 (S6), T-ER11 (S4; без E2E), T-ER12 (`checkLudoAtomicFinish`, `checkLudoFinancialGuards`, R5b).
- **Непреминаващи по-стари проверки — НЕПОТВЪРДЕНИ РЕГРЕСИИ, да се проверят преди G2 (не са разследвани):** не е проверено дали са заварени на чист `5a23bcd7`. Наблюдавани симптоми:
  - `scripts/checkLudoMatchNotFoundLifecycle.ts` — „patch anchor not found in index.ts“ (проверката пачва изолирано копие на `server/src/index.ts` по низ с `\n`; работното копие е CRLF при `core.autocrlf=true`; `index.ts` е променян в S1Б). Покрива `ludo_match_not_found` — пряко свързана с S1Б област.
  - `server/scripts/checkLudoExplicitForfeit.ts` — `ENOENT … database/migrations` (хармонията копира `database/migrations` от корена на repo-то, а такава директория няма). Покрива изричното напускане (forfeit).
  - `server/scripts/checkLudoServerRestartRecovery.ts` — същото `ENOENT … database/migrations`. Покрива T-LC6 (рестарт на сървъра с мач), който затова **не е потвърден**.
  - Следствие: T-LC6 не е изпълнен; трябва или да се установи, че проверките падат и на чист HEAD (среда), или да се поправят преди G2.
- **Интерпретации и ограничения (не са поправяни):**
  - **Liveness** изисква едновременно `ludoLiveness` и `ludoCtx` (без Ludo контекст няма какво да се възстановява).
  - „Неуспешен опит“ за бутона „Презареди“ = затворен сокет по време на изричен опит или изтекъл 10 s прозорец на синхронизация; автоматичните опити по backoff не се броят.
  - B3 на сървъра не е зад флаг (само четене, ограничен по честота); клиентът го ползва само при `ludoEndResolve`. `left` е терминално неутрално състояние („Вече не участваш…“, само „Към списъка с игри“). В Ludo контекст влиза само участник; зрителите са непроменени.
  - Всеки актуален `ludo_game_state` за същия мач (проверена връзка, ревизия ≥ държаната) прекратява проверката за край — жив авторитетен снапшот е доказателство, че мачът съществува. За симулация на изчезнал мач в E2E сървърните `ludo_game_state` се скриват.
  - Окончателното „Не успяхме да потвърдим…“ идва след ~55–65 s (5 опита); дотогава лентата е „Проверяваме…“. Потребителят има „Към списъка с игри“ само в окончателното състояние.
  - При здрав /health и затворен сокет в Ludo контекст само се насрочва обикновеният backoff (без ускорение — избягва синхронни бури след рестарт); сокет с дълго мълчание се изоставя.
  - Reload от `reloadClick` минава през ReloadGate. В S1Б беше с `via=retry` (в S1Φ нямаше `user_confirmed`); **от S2А е `via=user_confirmed`** (както го описва T-LC8).
  - **Не е изпълнено:** реални Android/iOS и Safari/Firefox; висящ `CONNECTING`, смяна на мрежа и мъртъв сокет (T-LC5) на реален браузър — покрива ги само S1Φ fixture; z-index/hit-test на лентата над модалните слоеве (T-LC2); T-LC10 (провал на лоби sync) само статично; T-LV2/T-LV5 E2E; `ludo_games_list` резервният път срещу реален стар сървър; Belot/Свара/lobby E2E не са повтаряни (остават за G2, §4 т. 5).
  - Не е променян `ludoMatchRuntime.ts` (golden T-LV9: правилото за bot takeover при `disconnect` е непроменено — всяко прекъсване на сокета в активен мач слага контрола на бот; клиентът само показва „Върни се“).
- **Преди production deploy:** флаговете се включват по процедурата в RUNBOOK §4; редът на активиране не е определен тук и се решава при G2. Предпоставките на G2 (§4) важат и за S1Б.
- **Първоначален обхват и приемане:**
- **1Б-1 Политика и UI** (A§7.1) · **1Б-2 Liveness** (A§7.2) · **1Б-3 Край на мач / B3** (A§8) · **1Б-4 Retry** (A§7.3).
- **Приемане:** при прекъсване на WS в Ludo мач няма reload; бордът не мига и остава монтиран; снапшотът е авторитетен, ревизията не отива назад;
  `ludo_match_not_found` **никога** не показва „приключила“ без `ended` (B3 или списък); `unresolved` е ясно различим; B3 е read-only, с права по ростера, еднакъв `unknown`, rate limit,
  без изтичане; никакъв `ludo_reclaim_request` не се праща автоматично; ≥2 неуспешни опита → втори бутон „Презареди“; правилата за bot takeover са непроменени.
- **Задължителна проверка (от S1А-2; D14, не е поправен там):** **T-LC11** — (а) изпуснат `end_ack` (кадърът не е изпратен, защото сокетът не е `OPEN`) → **soft reconnect без reload** → поведението е определено и тествано: клиентът не остава с мач, който сървърът още държи като приключил, нито го заглушава безусловно чрез `_acknowledgedLudoMatchIds`; (б) **възстановяване на вече приключил мач** (reload и reconnect, в рамките на 10 s retention) → играчът вижда финалния прозорец/„ОК“ и има изход (S1А-2 покрива само пътя през Back); (в) след изтичане на retention (`ludo_match_not_found`) не се твърди „приключила“ без `ended` (A§8). Проверката е условие за приемане на S1Б — не може да се пропусне.
- **Изискване от S1Φ:** всеки `beginCycle()` на клас A флаговете има `endCycle()` на **всички** изходи (recovered/ended/abandon/reload); латчът е с горна граница 10 мин (A§10.3), но не се разчита на нея.
- **Тестове:** T-LC1…T-LC11, T-LV1…T-LV9, T-ER1…T-ER12.

### S1В-2 — Лоби reconcile и Retry (флагове `lobbyReconcile`, `lobbySoftRetry`)
- **Статус:** **завършен и одобрен (18.12.2026)**; commit `feat(network): reconcile lobby without unnecessary reload`; push-нат в `origin/v2-clean-architecture`; **без deploy**. Новото поведение е **изключено по подразбиране** (флагове 0 → досегашният път, golden). Белот (`active_room`), Свара и Ludo адаптерът на S1Б, правила, таймери, финанси и статистика не са променяни.
- **Реализация (какво е направено):**
  - **Lobby адаптер** (`reconnect/lobbyReconnect.ts`, регистриран в `netRecovery.adapters`; `isDirty` = неизпратена чернова на лоби/личен чат чрез `lobby.hasUnsentDraft()`): цикълът започва при първата загуба на транспорт в лоби контекст, ако е ефективен поне един от двата флага, и приключва ТОЧНО веднъж през единствения `finish()` (възстановено / планиран reload / преход към игра). Стойностите на флаговете се латчват при начало на цикъла (клас A).
  - **`lobbyReconcile`:** `stale` (>120 s) не е основание за reload — `createLobbySoftReconnect` получава по избор `isReconcileEnabled` (латчва се веднъж при начало на прекъсването; само контекст `lobby`): без `stale` проверка, а неуспешна синхронизация (сесия по HTTP, лоби, просрочване) → тих повторен опит с нова връзка и пауза 1/2/4/8 s ±25% (`onTransientFailure`), без reload. **Непроменени:** смяна на процеса (`via=restart`) и смяна на сесията (`via=session`) → reload. Дълбочина по отсъствие (`decideLobbyReconcileDepth`): <120 s — основна синхронизация (абонаменти за чата/теми, членство, открит личен чат — gap fetch); ≥120 s — и REST (`/api/auth/me`, броячи на мисии/награди/поддръжка, покани за турнирен партньор); ≥30 мин — и искане за проверка за нова версия (`requestPwaUpdateCheckAndRetryApply`, без reload).
  - **`lobbySoftRetry`:** неблокираща лента (`reconnect/lobbyConnectionBar.ts`; светъл вид на телефон) замества пилюлата и цял екран (и след 15 s); „Опитай отново" (след ~5 s) = `netRecovery.transport.reconnectNow('user_retry')` (single-flight, ≥2 s между изрични опити, 10 s прозорец на опита), никога reload; след ≥2 неуспешни опита — втори, изричен бутон „Презареди страницата" през ReloadGate (от S2А `via=user_confirmed`; в S1В-2 беше `via=retry`). `online` събитие при лоби цикъл → `reconnectNow('online')`.
  - **Общ латч:** `reconnect/cycleOwners.ts` — netFlags латчът е един и не е броячен, затова Ludo (`forOwner('ludo')`) и лобито (`forOwner('lobby')`) го делят: `endCycle()` само когато и последният собственик е приключил; идемпотентно за собственика.
  - **Преходи лоби ↔ игра:** (а) мач на „Човече", затворен локално при още прекъсната връзка (след прекъсване, поето от Ludo пътя) → лобито поема прекъсването (лента + синхронизация); Белот/Свара не се засягат; (б) лоби цикъл, който вече не е в лоби контекст (игра/зрител) → `standDown()`; (в) **остатъчно reconcile прекъсване в `createLobbySoftReconnect`** (`isLobbyContext`/`onAbandoned`/`abandonIfContextLeft`): щом играта е поела, прекъсването се отказва тихо — без reload, без нов опит за свързване, без `recovered`, без цял екран; обичайният `onOpen` път на играта продължава непроменен. Без този отказ остатъчното прекъсване би (1) засенчило `active_room` кандидата на Белот в `onClose`, (2) отвлякло `onOpen` (`handleOpen()` = true) и (3) при късен неуспех на лоби синхронизацията би изоставило жив сокет на играта (тих повторен опит) или би показало цял екран. Важи само за прекъсвания с латчнат `lobbyReconcile`; legacy и `active_room` — непроменени.
  - Файлове: нови — `network/reconnect/lobbyReconnect.ts`, `lobbyConnectionBar.ts`, `cycleOwners.ts`; променени — `network/createLobbySoftReconnect.ts`, `socketReconnectPolicy.ts` (`skipStale`, `decideLobbyReconcileDepth`), `createGameServerClient.ts` (`getLastServerMessageAt`), `lobby/createLobbyFlowController.ts` (`hasUnsentDraft`), `main.ts`; тестове — `scripts/checkLobbyReconnectClient.ts`, `scripts/checkLobbyReconnectE2E.ts` (нови); обновени `scripts/checkNetRecoveryClient.ts` (C10: броячи на `reconnectNow`/`netRecovery.transport`, импорти между `reconnect/` модулите; `createLobbySoftReconnect.ts` вече не е „непроменен“) и `scripts/checkLudoReconnectClient.ts` (V8).
- **Окончателни резултати (18.12.2026):**
  - `checkLobbyReconnectClient` (unit; виртуален часовник, реален `netFlags` и реален `createLobbySoftReconnect`) — **15/0** (P1, S1–S5, A1–A8, M1). `checkLobbyReconnectE2E` (реален Chromium + изолиран бекенд + продукционен bundle; `routeWebSocket`; флагове през истинския `net-flags.json`; дългото отсъствие е симулирано с изместване на `Date.now()` на страницата с +3 ч) — **9/0** за G1–R7 (пуснати преди корекцията на прехода лоби → игра; цялият комплект не е повтарян по изрично указание) и **R8, R9 по 1/0 на окончателния код**: G1 (флагове по подразбиране: пилюла, reload `via=stale`), R1 (3 ч отсъствие без reload; чернова, екран, документ; абонаменти по новия сокет; дълбок reconcile), R2 (реален WS drop, базова дълбочина), R3 (Retry без reload; лента и след 15 s; ≥2 неуспеха → „Презареди"; най-много един жив сокет), R3b (изричен reload, точно един), R4 (`online`, мобилен вид), R5 (преход игра → лоби офлайн; `end_ack` точно веднъж), R6 (аварийно изключване), R7 (без JS грешки), **R8 (T-LB7: отворен личен чат)**, **R9 (преход лоби → игра)**.
  - **T-LB7 (R8):** двама приятели; `a` е в личния чат с написана чернова; връзката на `a` пада (+3 ч); `b` изпраща две съобщения офлайн; след възстановяване: разговорът е още отворен, черновата е запазена, и двете пропуснати съобщения са налични, всяко точно веднъж (по текст и по `messageId`), ново съобщение по WS идва точно веднъж, без reload (същият документ), дълбок reconcile.
  - **Преход лоби → игра (преди commit):** unit `[S5]` (детерминистично: игра поема преди отварянето, по време на синхронизацията при късен неуспех/изтичане/грешка на сесията, преди 15 s цял екран; закъснял резултат след отказ се игнорира; legacy и `active_room` — без промяна) и E2E R9 (стая на „Човече" стартира, докато `a` е офлайн; при възстановяване мачът се монтира без reload, без лента, без цял екран, един жив сокет). **Забележка:** R9 е реален преход, но не доказва, че състезанието (монтиране по време на още течаща синхронизация) е настъпило в този прогон — това е покрито детерминистично от `[S5]`.
  - Свързани (преди последната корекция): `checkLobbySoftReconnect` 10/0, `checkSocketReconnectPolicy` 9/0, `checkNetRecoveryClient` 17/0, `checkLudoReconnectClient` 21/0, `checkLudoBackGuard` 18/0, `checkActiveRoomSoftReconnect` 9/0 (Белот). `tsc` клиент и сървър — без грешки.
  - **Покритие по матрицата:** T-LB1 (P1, S1, A2, R1), T-LB2 (R1; часовникът е изместен в страницата, не виртуален), T-LB3 (P1, S2), T-LB4 (P1, S2), T-LB5 (A3, R3, R3b), T-LB6 (R4; `offline` събитието не е тествано отделно), T-LB7 (R8), T-LB8 (`checkActiveRoomSoftReconnect` 9/0 + статично M1: `startActiveRoomSync` не споменава reconcile; Белот E2E не е пускан), T-LB9 (S1, A1, G1).
- **Интерпретации и ограничения (не са поправяни):**
  - **Отсъствие** = колко отдавна е последното съобщение по стария сокет + продължителността на прекъсването (по часовник, не по „видимо" време, за да може заспал таб за часове да направи пълно обновяване). В тих лоби без трафик кратко прекъсване може да задейства излишно REST опресняване (безвредно). Прагове 120 s и 30 мин са начални стойности.
  - Лоби цикълът няма горна граница на повторенията; изходът е изричният „Презареди страницата" след ≥2 неуспешни опита. Ако ReloadGate върне решение, различно от `reload`, лентата остава (с политика „позволи всичко" не е възможно).
  - С включен само `lobbyReconcile` (без `lobbySoftRetry`) няма лента: остават пилюлата и цял екран след 15 s, а „Опитай отново" там е reload (legacy). Само `lobbySoftRetry` (без `lobbyReconcile`): лента и Retry, но `stale` >120 s още презарежда.
  - Регистриран адаптер → `dirty=1` в адреса за reload при неизпратена чернова (само при ефективен флаг; политиката е „позволи всичко" до S2А).
  - Телеметрия: при отказ на прекъсване заради преход към игра `onLobbyRecovered` не се вика — следващото лоби прекъсване се брои като продължение на предишното (`lb_outage` не се удвоява; времето за възстановяване е завишено). Не е поправяно в S1В-2 и S1В-3 → **записано за S2Б** (виж там: „Задача, пренесена от S1В-2“).
  - **Не е изпълнено:** реални Android/iOS, Safari/Firefox; реално чакане над 120 s (часовникът е изместен); `offline` събитие отделно; смяна на мрежа; Белот/Свара/lobby E2E на старите комплекти (`checkLobbySoftReconnectE2E`, `checkActiveRoomSoftReconnectE2E`) не са повтаряни (остават за G3, §4 т. 5); z-index/hit-test на лентата над всички модални слоеве на лобито.
- **Преди production deploy:** флаговете се включват по процедурата в RUNBOOK §4; редът на активиране не е определен тук. Предпоставките на G2/G3 (§4) важат и за S1В-2.
- **Първоначален обхват и приемане:**
- **Приемане:** `stale` от лоби контекст не презарежда; `reconcile` с дълбочина по видимо отсъствие (A§9.1); черновата и отвореният чат са запазени; Retry = `reconnectNow`, без reload; блокиращият екран → лента; Белот `active_room` непроменен.
- **Тестове:** T-LB1…T-LB9 (обновява `[S3]` само за `lobby`).

### S1В-3 — Първо свързване (флаг `firstConnectNoReload`)
- **Приемане:** няма `via=ws`/`via=health` след успешно първо свързване; засяга само `lobby-reconnect && !hasGameServerConnectedOnce`; пътят на Белот непроменен.
- **Тестове:** T-FC1…T-FC5.
- **Статус (18.12.2026): завършен и предварително одобрен** (с три корекции преди commit, по-долу); commit `fix(network): recover initial connection without reload`, push-нат, **без deploy**; новото поведение е **изключено по подразбиране** (`firstConnectNoReload` = 0). Дизайнът е в ARCHITECTURE A§9.2. Нови: `reconnect/firstConnect.ts` (+ свързване в `main.ts`), „последно известно“ състояние на флага в `netFlags.ts`; тестове `checkFirstConnectClient.ts` (19/0) и `checkFirstConnectE2E.ts` (G1–G3, N0–N7, N9, N10, N8 — 14/14; при пълния пуск на пресглобен `dist` минаха 13, а N10 падна заради тестова грешка — виж т. 3 — и после мина при отделен пуск; реален backend + Chromium). Също: `tsc` без грешки, `checkNetRecoveryClient` 17/0, `checkLobbyReconnectClient` 15/0, `checkLudoReconnectClient` 21/0 (по указание не са пускани други проверки).
  - **Корекции преди commit (по указание на преглед):**
    1. **Срок на запомненото състояние 30 мин** (беше 6 ч; обновяване на всеки 5 мин, за да остане по-малко от срока). Запомненото **не отменя авторитетно получени нулеви флагове**: важи само преди първото авторитетно състояние (`connected`/`net_flags`), което го заменя веднага; записаният `0` (включително празно състояние) се запазва, а `override=1` не включва нищо без запомнен процент > 0 (F1, F1б, F3).
    2. **Състезание „`/health` OK преди първото затваряне“.** Блокиращият екран за недостъпност (браузър офлайн при boot) вдигаше reload флага, а здрав `/health` преди първото затваряне на сокета (сокетът още не е бил създаден — boot свързването чака `guest/trial-status`) даваше ненужен `via=health` reload. Сега цикълът започва при първия сигнал — първо затваряне, **показване на екрана за недостъпност** или `online` — **преди** флагът да се вдигне (`engage`); `/health` OK и `online` преди първия реален сокет (`epoch` 0) не действат, за да не се надбягва boot свързването; `disturbed` отделя случая „нищо не е пропадало“. При изключен флаг поведението е непроменено (G3: reload `via=health`), защитният резервен път на Белот — също (M1 статично, N6). Покрито от P1/P1б (единично) и N9/G3 (браузър).
    3. **Връщане от Stripe / чакаща поръчка.** Проверка по код: адресът за reload не носи Stripe параметри; boot прави `history.replaceState` към `/lobby`; `handleStripePaymentSuccessReturn` и попъпът за чакаща поръчка за персонализация (`pika.profileCustomization.pendingCheckout`) се пускат **веднъж в boot** след `loadAuthSession` и изискват сесия. Досегашният reload ги пускаше наново; без-reload възстановяването не би ги повторило → **риск потвърден**, затова за `isStripePaymentReturn || getPendingProfileCustomizationCheckout() !== null` се запазва досегашният път (reload `via=ws|health`; `decideFirstConnectCloseAction` → `not-first-connect`, без цикъл; изключение при проверката → защитен път). **Финансовата логика не е променяна**; плащането не се обработва повторно — reload-ът пуска същия еднократен boot път като досега (S1, N10). Забележка за N10(б): поръчка, неизвестна на сървъра, се изчиства от попъпа още при boot проверката (`markResultShown`), затова тестът връща временна грешка (503) за проверката — както при реална чакаща поръчка.
  - **Покритие:** T-FC1 (D1 — 48 комбинации), T-FC2 (C1, C2, N1), T-FC3 (C3, N3, N4), T-FC4 (C4, N7), T-FC5 (M1 статично — Белот `active-room-reconnect` клонът е идентичен до празно пространство; N6 — игра на Белот: кратко прекъсване = тих resume като досега, boot със спрян сървър при активна игра → без reload и „Върни се“ → играта се възстановява).
  - **Съществени интерпретации и ограничения (не са скрити):**
    - **Флагът е неизвестен преди първото `connected`** (сървърът го праща само там), а страница с пропаднало първо свързване никога не го е получавала → без промяна флагът би бил винаги изключен точно в целевия случай. Решение: `netFlags` запомня само `firstConnectNoReload` (`pika.net.flags.last`, срок **30 мин**, обновява се при промяна/5 мин, fail-closed при липса/повреда/изтекло). Следствие: **аварийното изключване не засяга страница, заредена при недостъпен сървър, докато запомненото не изтече (≤30 мин от последното `connected` на коя да е страница на същия браузър) — само за един цикъл и към доброкачествения (без reload) път.** Първоначалният план (A§10.3) не е предвиждал това.
    - Блокиращият екран остава (лентата е на `lobbySoftRetry`, S1В-2); „Опитай отново“ там е изричен опит, а след ≥2 неуспешни — „Презареди страницата“ през ReloadGate. Няма автоматичен reload.
    - Начално състояние след възстановяване: настройки + сесия наново (`/api/auth/me` отговор 5xx/не-JSON при boot изчиства кеша на сесията — досегашно поведение, което reload лекуваше; **не е променяно**, лекува се с повторното вземане на сесията); за гост без cookie — гост cookie и едно тихо ново свързване. Еднократните boot действия, зависещи от сесията (връщане от Stripe, чакаща поръчка за персонализация), **не се повтарят без reload** → за такива страници се запазва досегашният reload (корекция 3).
    - Висящо `CONNECTING` при boot (без `close`) не се засича (няма watchdog преди S2Б); засича се само реално затваряне. **Остава за S2Б** (ConnectionSupervisor).
    - Ако браузърът е офлайн при boot, екранът се показва преди първото затваряне: цикълът започва от екрана (корекция 2) и reload флагът не се вдига, така че `/health` OK преди първото затваряне вече **не** дава `via=health` reload (флаг включен). При изключен флаг е досегашното поведение. Граница: страница, заредена при недостъпен сървър, чийто флаг е неизвестен (няма запомнено ≤30 мин), остава на досегашния път.    - **Не е изпълнено:** реални устройства, мобилен вид на екрана, Safari/Firefox, `checkActiveRoomSoftReconnectE2E` и другите широки регресии (по указание); Белот `active-room-reconnect` резервният път не е предизвикван в браузър (статично доказан непроменен).
  - **Записано за S2Б (не е реализирано):** `lb_outage` при преход лоби → игра — виж „Задача, пренесена от S1В-2“ в S2Б.

### S2А — Политика на ReloadGate (флаг `reloadPolicy`)
- **Статус (18.12.2026):** **реализиран, принципно одобрен и внесени корекциите от прегледа; commit `feat(network): add ReloadGate reload policy` (S2А), push-нат в `origin/v2-clean-architecture`; без deploy.** Флагът `reloadPolicy` (клас B) е **изключен по подразбиране**; при изключен флаг политиката връща `reload` без да докосва хранилище и поведението е досегашното. Белот, Свара, `via=restart`, `via=session`, takeover на сесията, самоизтриване, Stripe/плащания и PWA не са променяни (PWA остава за S2В). Сървърът, протоколът и базата не са променяни.
- **Приемане:** dirty блокира автоматичен reload; loop guard ≤3/10 мин; lease ≤1/мин между табове; отлагане до чисто състояние; `user_confirmed` работи; Белот/Свара (без доставчици) → `reload` както сега.
- **Тестове:** T-RP1…T-RP9.
- **Реализация (какво е направено):**
  - **Причина `user_confirmed`** (`OfflineReloadVia`): трите изрични бутона „Презареди страницата“ (Ludo лента, лоби лента, първоначално свързване) и бутонът на екрана за прекъсване, след като политиката е спряла автоматичен reload. **Не е автоматична:** не се спира от dirty, loop guard или lease, **не се брои** в тях, записва черновите преди навигацията. Досегашният `retry` (бутонът „Опитай отново“ на legacy екрана) **остава автоматична причина** и не се третира като потвърждение. Адресът носи `via=user_confirmed&…&trg=click`.
  - **ReloadGate P1** (`reconnect/reloadGate.ts`, адитивно; без `confirm`/`onTriggered` е точно P0): едно чакащо отложено решение (последното печели), `reevaluate()` по събитие, `getReasonEpoch`/`isReasonCurrent` (повторна проверка на причината), `confirm` (последна проверка преди навигацията; асинхронна, ограничена до 3 s), `onTriggered`, `beforeReload`, `onAborted`, `onPendingChange`. **„Задействан“ reload = момент непосредствено преди `location.replace`:** тогава се отчитат и loop guard, и телеметричният брояч (`reloadAuto/reloadUser`) — не заявките, отложените, спрените, single-flight или отказаните в последния момент.
  - **Политика** (`reconnect/reloadPolicy.ts`), по ред: флагът изключен → `reload`; `user_confirmed` → `reload`; `restart`/`session`/`offline_page` → `reload`; контекст Белот/Свара → `reload`; loop guard изчерпан → `suppressed` (не се опашка); dirty → `deferred`; (при преглед на отложено заради dirty — и страницата трябва да е скрита); lease отказан → `deferred` с еднократен преглед при изтичането.
  - **Доставчици на dirty** (`reconnect/reloadDirtyProviders.ts`; регистрират се в `main.ts`): `chat_draft` (`lobby.hasUnsentDraft()`), `composer_focus` (видима страница и фокус върху `textarea`/текстов `input`/`contenteditable`; скрита страница → не), `ludo_match` (`lobby.hasActiveLudoMatch()`), `private_room_waiting` (`lobby.getMyPrivateRoom() !== null` — вкл. „Изчакай в лоби“), `voice_active` (`isInVoice(voiceController.getSnapshot())`). Счупен доставчик не е „dirty“. Полето `dirty` в адреса отразява и тях само при включен флаг (иначе — както досега, само адаптерите).
  - **Отлагане:** чист момент = **нищо dirty И скрита страница**; преглед само по събития — `visibilitychange→hidden` и един еднократен таймер до изтичането на lease (само докато има отложено заради lease решение). **Няма постоянен или периодичен таймер.** Страница, скрита още при заявката и чиста → reload веднага.
  - **Повторна проверка на причината** (`main.ts`; уточнена след прегледа): „епоха“ (расте при всяко махане на екрана/пилюлата за прекъсване — възстановено по друг път) + предикат: нужно е неразрешено прекъсване (флагът за reload или активно тихо прекъсване), **което не е потвърдено като възстановено**. Отворен WebSocket сам не е възстановяване; състоянието „reloading“ също не е основание. **Сесия потвърдена (`session === 'same'`) + синхронизация на лобито приключила успешно** (единствената причина за reload е била продължителността >120 s) → отложеният reload се **отменя**: `ReloadGate.cancelPending()`, прекъсването завършва като възстановено (`onRecovered` → `lb_softOk`, край на цикъла) и се правят REST опресняванията на дълбочина „rest“ (`refreshLobbyRestData()` — изнесено, без промяна за reconcile). При reload **преди** синхронизация (отваряне/`connected`), неуспешна синхронизация, смяна на сесията или процеса отмяна няма. Неактуална причина при преглед → решението се отхвърля **без reload**. Основата е `createLobbySoftReconnect.isReloadHeldAfterConfirmedSync()` / `recoverHeldReload()` (решението е белязано при `settle`, само при `stale` след успешна синхронизация).
  - **Loop guard** (`reconnect/reloadLoopGuard.ts`): списък от времеви печати в `sessionStorage` (оцелява reload на таба): ≥3 задействани автоматични reload-а за 10 мин → `suppressed`. Невалидни/бъдещи (>60 s) записи се игнорират; недостъпно хранилище → fail-open.
  - **Lease между табове** (`reconnect/reloadLease.ts`): **не разчита на атомарност на `localStorage`.** (1) претенция `{id,at,st:'claim'}` — отказ при пресечен чужд `done` (<60 s) или `claim` (<5 s); записва се и веднага се чете наново — ако записът не е наш, отказ; (2) потвърждение непосредствено преди навигацията (≥300 ms по-късно, когато записите вече са се разпространили), в критична секция, **сериализирана чрез Web Locks** (`navigator.locks`, опашка, ограничена до 2 s): успява само ако записът е нашата претенция (или свободен/изтекъл) и тогава записва `done`. Без Web Locks секцията е без заключване — претенцията + повторното четене (най-добро усилие). Победеният таб не навигира, сваля „насрочен reload“ (`offlineLobbyReloadScheduled`), връща решението в отложено (пауза 5 s, после преглед при изтичането на lease) и показва избор. Недостъпно хранилище/Web Locks → разрешава се (fail-open, както досега).
  - **Предложение при спрян reload** (`main.ts`; уточнено след прегледа): повърхността се избира по контекста — **неблокираща лента**, когато потребителят вече е в лобито/чата (`lobbyConnectionBar`, изглед `reloadHeld`) или в мач на „Човече“ (`ludoConnectionBar`, изглед `reloadHeld`); **блокиращият legacy екран остава** при първоначално зареждане (още няма успешно свързване) и на самостоятелни страници. Преизползват се съществуващите компоненти (нов изглед с един бутон „Презареди страницата“ → `user_confirmed`); лентата замества екрана/пилюлата за прекъсване, без да „възстановява“ (епохата и решението остават), а лентите на адаптерите (S1Б/S1В-2) не я презаписват. Белот и Свара са изключени по контекст — не се променят. **Текстът** е общ (`reconnect/reloadHeldText.ts`): „Написаното е запазено“ само когато `lobby.confirmDraftsSaved()` е записал чакащите чернови и ги е **прочел обратно** от sessionStorage (`draftStore.isPersisted`); при отказан/невъзможен запис — „Написаното може да не бъде запазено“; без неизпратен текст — без твърдение. Без това бутонът „Опитай отново“ би бил „мъртъв“ при спрян reload. `lobby.flushDrafts()` се вика преди навигацията при `user_confirmed` и при включен флаг.
  - **Файлове:** нови — `network/reconnect/reloadPolicy.ts`, `reloadLease.ts`, `reloadLoopGuard.ts`, `reloadDirtyProviders.ts`; променени — `reloadGate.ts`, `netRecoveryRuntime.ts`, `socketReconnectPolicy.ts` (+`user_confirmed`), `lobby/createLobbyFlowController.ts` (+`flushDrafts`), `main.ts`; тестове — `scripts/checkReloadPolicyClient.ts`, `scripts/checkReloadPolicyRaceE2E.ts`, `scripts/checkReloadPolicyE2E.ts`, `scripts/fixtures/reloadPolicyTabHarness.{ts,html}`; обновени статични/E2E твърдения за `user_confirmed` — `checkLudoReconnectClient`, `checkFirstConnectClient`, `checkLobbyReconnectE2E` (R3b), `checkFirstConnectE2E` (N3), `checkNetRecoveryClient` (C11 — броячът е при реалната навигация).
- **Окончателни резултати (18.12.2026):**
  - `tsc` клиент — без грешки; `vite build` — успешен. Сървърът не е променян → сървърен `tsc` не е нужен (E2E го компилира без грешки).
  - **`checkReloadPolicyClient` (unit; виртуален часовник, подменени Web Locks, два „таба“ със закъснели записи) — 15/0** ([P1]–[P11] от основната реализация; вкл. наивен протокол за контраст, 3 таба, хванато заключване, счупени хранилища/доставчици; [P12]–[P15] — корекциите от прегледа, виж по-долу).
  - **`checkReloadPolicyRaceE2E` (реален Chromium; истинските модули; 2–3 таба в един контекст; едновременни заявки) — 7/0:** 30 състезания с 2 таба + Web Locks (**и в 30/30 двата таба са взели претенция едновременно** → състезанието е реално; навигира точно един), 20 с 3 таба, 30 без Web Locks (пак точно един), loop guard оцелява реален reload на таба, реален фокусиран composer, `user_confirmed` при зает lease и изчерпан loop guard, без JS грешки.
  - **`checkReloadPolicyE2E` (реално приложение: продукционен bundle + изолиран бекенд; флагът през истинския `net-flags.json`) — 12/0:** [G1] изключен флаг → досегашният reload `via=stale` дори с чернова; [R1] отложен reload + неблокираща лента; [R1б]/[R1в] честният текст; [R2] `user_confirmed` + чернова записана преди навигацията и възстановена; [R3] видима чиста страница → не, скрита чиста → reload; [R4] чиста страница → reload веднага, точно един запис в loop guard и lease; [R5] loop guard; [R6] потвърдена синхронизация → отменен reload; [R7] мач на „Човече“ → лента; [R8] аварийно изключване; [R9] без JS грешки.
  - **Обновени и преминаващи по-стари проверки:** `checkNetRecoveryClient` 17/0 (C11), `checkLudoReconnectClient` 21/0, `checkFirstConnectClient` 19/0, `checkLobbyReconnectE2E` R3b, `checkFirstConnectE2E` N3, `checkLudoReconnectE2E` R3 (бутонът „Презареди страницата“ → `via=user_confirmed`).
  - **Регресии по засегнатите пътища (зелени):** unit — `checkLobbyReconnectClient` 15/0, `checkSocketReconnectPolicy` 9/0, `checkLudoBackGuard` 18/0, `checkSoftReconnectRetryStage3` 11/0, `checkLobbySoftReconnect` 10/0, `checkLobbyReconnectSync` 10/0, `checkActiveRoomSoftReconnect` 9/0, `checkConnectionLivenessMonitor` 8/0, `checkDraftStore` 14/0, `checkPwaAutoUpdate` 36/0; E2E (финален код) — **Белот** `checkActiveRoomSoftReconnectE2E` 18/0 (вкл. R11 `via=session` непроменен), **Свара** `checkSvaraReconnectRecoveryReal` 11/0 и `checkSvaraCommandRecoveryReal` 7/0, `checkNetRecoveryE2E` — F1–F4, F6–F9, F10 зелени (вкл. реален Белот мач и `via=restart` с новите полета).
  - **`checkNetRecoveryE2E` [F5] е нестабилен и не е свързан със S2А:** очаква `ludoCtx` (30%) да е в cohort-а на страницата, а `pika.net.bucket` е случаен и не е фиксиран в теста → пада в ≈70% от прогоните (в прогоните за S2А: 1 зелен, 3 червени; [F10] един път червен при проверка на „нови снимки“ — времева нестабилност). Не е пипан.
  - **Не са пускани** (по указание — само целеви проверки): широкият пакет от §3.3, `checkLobbySoftReconnectE2E`, Ludo/Svara проверки извън засегнатите пътища; те остават за deploy групата (G4).
  - **Корекции след прегледа (18.12.2026) — целеви проверки:** `tsc` клиент без грешки; `checkReloadPolicyClient` **15/0** ([P12] потвърдена синхронизация и случаите без потвърждение: stale при отваряне/`connected`, неуспешна синхронизация, смяна на сесия/процес; [P13] `isPersisted` — квота, над лимита, друг текст, липсващ профил; [P14] честен текст; [P15] статично: повърхности, предикат, ленти, Белот/Свара непроменени); `checkReloadPolicyE2E` **12/0** на новия bundle ([R1] неблокираща лента и достъпно лоби; [R1б] отказан запис → без твърдение; [R1в] без неизпратен текст → без твърдение; [R6] синхронизацията тече, минават >120 s, сесията/лобито са потвърдени → без reload, без лента, възстановено, REST опресняване, следващо прекъсване — нов цикъл; [R7] активен мач на „Човече“ → лента върху мача, без екран; останалите — както преди, но с лентата); `checkDraftStore` 14/0, `checkLobbySoftReconnect` 10/0, `checkNetRecoveryClient` 17/0, `checkLobbyReconnectClient` 15/0, `checkLudoReconnectClient` 21/0, `checkFirstConnectClient` 19/0. Широките регресии не са повтаряни (по указание; последният им зелен пуск е в този раздел по-горе).
- **Покритие по матрицата:** T-RP1 ([P4], [RE], [R1]), T-RP2 ([P7], [RD], [R5]), T-RP3 ([P8], [P9], [RA], [RB], [RC]), T-RP4/T-RP7 ([P5], [R3]), T-RP5 ([P2], [RF], [R2]), T-RP6 ([P3]), T-RP8 ([P6]), T-RP9 ([P1], [G1]), T-RC9 ([P10]).
- **Интерпретации и ограничения (не са скрити):**
  - **„Връзката е възстановена → без reload“** (решено след прегледа): възстановяване = сесия потвърдена + синхронизация успешна; отворен WebSocket или само състоянието „reloading“ не са основание нито за reload, нито за отмяна. Reload, взет **преди** синхронизация (stale при отваряне/`connected`, неуспешна синхронизация), остава актуален и се предлага на потребителя; **чиста страница с потвърдена синхронизация** все пак презарежда при `stale` (досегашното поведение — отмяната е само за отложено/спряно решение).
  - Чистият момент се оценява при `visibilitychange→hidden` и при изтичане на lease. **Няма събитие „dirty→чисто“ при вече скрита страница** (напр. мачът приключва във фонов таб) — решението се преглежда при следващото скриване. **Прието поведение (18.12.2026); не се добавят таймери.** Безопасна страна: reload-ът не става, потребителят има бутона.
  - Доставчиците важат само за контексти `lobby`/`ludo`/`none`; Белот и Свара са изключени по контекст (байт-за-байт). Ludo зрител също е `ludo_match` (контекстът `ludo` включва и зрител — както `getContext`).
  - **Два таба на един профил:** сървърът затваря по-старата лоби връзка при втори таб (без автоматично връщане), затова в приложението двата таба не могат да бъдат прекъснати и върнати едновременно; междутабовото състезание е проверено в реален браузър с истинските модули (`checkReloadPolicyRaceE2E`) и в unit с отложено разпространение на записите. Резервният протокол без Web Locks е „най-добро усилие“ (в Chromium е 30/30).
  - Отказ на потвърждението в последния момент (друг таб) оставя цикли на адаптерите (`onReloadScheduled`) вече затворени — крайно рядък случай, без последица за връзката.
  - Неблокиращата лента оставя лобито достъпно, докато то може още да не е маркирано като свързано (reload, взет при отваряне преди `connected`): потребителят може да довърши текст, но изпращането може да не мине до избора „Презареди“. Блокиращият екран остава само при първоначално зареждане и на самостоятелни страници.
  - **Браузъри без Web Locks** (`navigator.locks`; напр. Safari <15.4, Firefox <96, някои WebView): междутабовата критична секция е без заключване — остава претенцията + повторно четене на `localStorage`, потвърдена ≥300 ms преди навигацията. Това е **най-добро усилие**: два таба биха презаредили само ако записите на `localStorage` се разпространяват между процесите повече от тази пауза (в Chromium: 30/30 състезания с точно един reload; Safari/Firefox не са пускани). Web Locks, който не се освобождава, се прекъсва след 2 s (отказ + пауза 5 s).
  - **Недостъпно/блокирано хранилище** (`localStorage`/`sessionStorage` хвърля, частен режим, квота): lease и loop guard не могат да координират → **fail-open** (разрешава се, както преди S2А): без защита срещу два едновременни reload-а и без ограничение 3/10 мин (цикъл от reload-и остава възможен, както досега). Dirty проверките не ползват хранилище и продължават да важат. Невъзможен запис на чернови → текстът не твърди „запазено“ (виж по-горе).
  - При аварийно изключване (флаг 0) отложено решение се изпълнява при следващия преглед като досегашното (reload).
- **Заварени/открити, не са поправяни:** `checkReconnectBackoffStage3` `[B4]` (статичният прозорец от 1200 знака над `handleBrowserOnline` е надраснат) пада и на чист `dddc2ff5`; на тази машина липсваше Playwright Chromium (инсталиран с `playwright install chromium`).
- **Не е изпълнено:** реални Android/iOS, Safari/Firefox; E2E в приложението за доставчиците `ludo_match`, `private_room_waiting`, `voice_active` (покрити с unit и статично окабеляване); PWA (S2В); две таба в приложението (виж по-горе).

### S2Б — ConnectionSupervisor (флагове `supervisor`, `wakeObserve`, `wakeAct`)
- **Статус (18–19.12.2026):** **завършен и принципно одобрен; корекциите от прегледа (потвърждаващ ping, доказателство за живот, замразяване, освобождаване при преход към игра) са внесени**; commit `feat(network): add ConnectionSupervisor`, push-нат в `origin/v2-clean-architecture`; **без deploy**. И трите флага са **изключени по подразбиране** (клас A: `supervisor`, `wakeAct`; клас B: `wakeObserve`); при `supervisor` = 0 модулът е изцяло неактивен (без латч, епизод, таймер) и поведението е досегашното. Белот, Свара, зрители и самостоятелни страници остават на legacy пътя (`scheduleServerReconnect`); сървърът, протоколът и базата не са променяни. S2В не е започнат.
- **Приемане:** watchdog прекъсва висящ `CONNECTING` (начална стойност 8–10 s); backoff с jitter и нулиране при стабилност; няма опити офлайн/скрито; wake сигнали се коалесират; `wakeObserve` не действа; **няма постоянен 1 s таймер**; единствен собственик на цикъла (I-4).
- **Тестове:** T-SV1…T-SV12 (+ T-SV13 за `lb_outage`).
- **Реализация (какво е направено):**
  - **`reconnect/connectionSupervisor.ts`** (нов; чист, без импорти от игри) — собственик на цикъла САМО за лоби (`isLobbySoftReconnectEligible`), мач на „Човече“ (при ефективен `ludoCtx`) и първоначално свързване (при латчнат цикъл на S1В-3). **Собственикът се латчва веднъж при първото искане за график след срива** (`ensureEpisode`: флагът се чете, латчва се през `cycleOwners.forOwner('supervisor')`) и важи до края на епизода; смяна на флага по време на епизод не го променя; напускане на контекста (игра/зрител) → `standDown` и legacy поема. Епизодът приключва **≥30 s след `connected`** без затваряне (еднократен таймер) — тогава backoff-ът се нулира и латчът се освобождава.
  - **Backoff** 1 → 2 → 4 → 8 → 15 s с ±25% jitter (`SUPERVISOR_BACKOFF_STEPS_MS`); паузата от синхронизацията на лобито (`consumeRetryDelayMs`) се зачита като override. **Един график:** `scheduleServerReconnect` делегира на supervisor-а (`requestAttempt`) преди legacy таймера; `TransportControl.reconnectNow` отменя чакащия график (`cancelPendingReconnect`); опитът минава само през `reconnectNow` (single-flight). Причините `supervisor`/`watchdog` не се ограничават по честота от TransportControl (собственият график е ≥0,75 s).
  - **Watchdog за висящ `CONNECTING`:** еднократен таймер за всеки започнат опит (слушател `TransportControl.onAttemptStarted` — важи и за „Опитай отново“ от адаптерите) и за първоначалното свързване (`noteBootConnectStarted`, само при латчнати `supervisor` + `firstConnectNoReload`, не на страници на Stripe). След **9 s** сокетът се прекъсва (`abortConnecting`) само ако още е СЪЩАТА епоха и още е `CONNECTING`; затварянето минава през обичайния път → график с backoff (**не** мигновен нов опит — без бури). **Срокът расте при последователни прекъсвания (9 → 13 → 18 → 25 s) и се нулира при успешно отваряне**, така че бавна, но работеща връзка в крайна сметка се свързва. Брояч `watchdog`. `supervisor` е добавен към „последно известните“ флагове (`NET_FLAGS_PRE_CONNECT`) — иначе флагът е неизвестен преди първото `connected`.
  - **Офлайн / скрита страница:** няма опити (и няма таймер) докато `navigator.onLine === false` или страницата е скрита; при `online` / преход скрита → видима опитът тръгва със случайно разпръскване 0–1 s и не по-рано от 1 s след предишния опит (`SUPERVISOR_RESUME_JITTER_MAX_MS`, `SUPERVISOR_MIN_ATTEMPT_SPACING_MS`).
  - **Събуждане (A§5), без постоянен таймер:** сигнали — `visibilitychange→visible`, `pageshow`, `online`, `focus`, `resume`, `navigator.connection` `change` (смяна Wi-Fi ↔ мобилна мрежа) и **закъснение на ВЕЧЕ СЪЩЕСТВУВАЩИ таймери** (health проверката 30 s/3 s и собственият график: изстрелян >max(5 s, 2×срок) по-късно). Всички сигнали в 250 ms се сливат в **една** проверка: OPEN сокет с тишина ≥2 s → `ping` със срок 3 s. **Всяко валидно сървърно съобщение от ТЕКУЩИЯ сокет след ping-а (не само `pong`) е доказателство за жива връзка** (по `lastServerMessageAt`; съобщение преди ping-а не се брои). **Един пропуснат срок НЕ изоставя сокета:** следва потвърждаващ `ping` с пълен срок (`SUPERVISOR_PROBE_MISSES_TO_ABANDON` = 2 → изоставяне най-рано 6 s след първия ping, + брояч `liveAbandon`). **Замразен таб** (таймерът на проверката изстрелян >2×срока по-късно): изтеклото във фонов режим време НЕ е пропуснат ping — праща се нов `ping` с пълен срок, а пропуските остават непроменени (при многократно замразяване без истински два пропуска сокетът не се изоставя). Скорошен трафик → проверка няма. **`wakeObserve`** (клас B) само брои `wakeSuspect`; **`wakeAct`** (клас A) действа. Затворен/свързващ сокет — пътят на прекъсването (график/watchdog) е отговорен.
  - **Здрава връзка не се прекъсва заради забавен таймер или временно неуспешна health проверка:** при `supervisor` и контекст лоби неуспешна `/health` при OPEN сокет вече дава само проверка с `ping` (два срока по 3 s, виж по-горе), а не изоставяне (`connectionSupervisor.probe`); Белот и флаг изключен — досегашното. Закъснял таймер е само сигнал за проверка, никога решение.
  - **Преход лоби → Белот/Свара (или зрител):** собствеността се освобождава и ВСИЧКО чакащо се отменя (`release()`: график, watchdog, срок на стабилност, проверка на живота, коалесирана проверка, ескалация; латчът се освобождава) — сокетът е на играта и supervisor-ът не го пипа (нито abort, нито изоставяне, нито нов опит). Контекстът се проверява (а) при всяко действие — изстрелване на график, watchdog, краен срок на ping, ескалация, събитие за събуждане/видимост, `requestAttempt`; и (б) **след всяко пристигнало сървърно съобщение** (`noteServerMessage` от `onMessage`, микрозадача; в покой — O(1), без таймер), така че освобождаването става веднага щом играта поеме, без да се чака таймерът. Преди тази корекция краен срок на ping и watchdog не проверяваха контекста.
- **Видимо време** (A§4): `getVisibleOutageMs()` е натрупаното видимо време на епизода; ескалацията „цял екран след 15 s“ на лоби пътя (`whenVisibleOutageReaches`) е по видимо време — сън/фон не я задействат. Отворен сокет я отхвърля.
  - **Закъснели събития и бури:** watchdog и ping се проверяват по епоха/състояние на сокета (закъснели събития от изоставени сокети са без ефект, както и `socket === thisSocket` в клиента); масово възстановяване се разпръсква от jitter-а на backoff-а и от 0–1 s при resume (2000 симулирани клиента: първият опит е в 750–1250 ms без бучка >35% в 100 ms прозорец; resume ≤1 s, без бучка >30%).
  - **Пренесеният дефект `lb_outage` (S1В-2) е поправен:** `netRecovery.onLobbyOutageAbandoned()` затваря изоставеното лоби прекъсване в телеметрията (без `lb_softOk`, без запис във времето за възстановяване); вика се от `onAbandoned` на `createLobbySoftReconnect` при преход към игра/зрител. Следващото лоби прекъсване започва ново (`lb_outage` се удвоява, времето се мери от новото начало). Само телеметрия — без промяна на reconnect поведението.
  - **Файлове:** нови — `network/reconnect/connectionSupervisor.ts`; променени — `transportControl.ts` (`onAttemptStarted`, `SCHEDULED_REASONS`), `netRecoveryRuntime.ts` (`onLobbyOutageAbandoned`), `netFlags.ts` (`NET_FLAGS_PRE_CONNECT`), `main.ts` (създаване, куки в onOpen/onClose/`connected`/boot/online, `getSupervisedContext`, health проба и закъснение на таймера, видимо време, `onAbandoned`); тестове — `scripts/checkConnectionSupervisorClient.ts` (нов), `scripts/checkConnectionSupervisorE2E.ts` (нов); обновени статични твърдения в `checkNetRecoveryClient` (C10: броят на `netRecovery.transport`) и `checkFirstConnectClient` (M1: boot куката).
- **Окончателни резултати (18.12.2026, финалният код):**
  - `tsc` клиент — без грешки; `vite build` — успешен. Сървърът не е променян.
  - **`checkConnectionSupervisorClient` (unit; виртуален часовник, реален `netFlags`/`cycleOwners`/`TransportControl`, реален runtime за `lb_outage`) — 17/0** ([S1] watchdog и растящ срок, [S2] backoff и стабилност, [S3] офлайн/скрито/focus, [S4] събуждане и замразен таб, [S5] флагове, [S6] закъснели таймери, [S7] без постоянен таймер, [S8] единствен собственик, [S9] закъснели събития, [S10] флаг изключен, [S11] бури (2×2000 клиента), [S12] видимо време, [S13] health, [S14] `lb_outage`, [S16] доказателство за живот, потвърждаващ ping и замразяване, [S17] преход към Белот/Свара — всичко чакащо е отменено, [S15] статично окабеляване). Проверено с мутации: без проверките на контекста и без потвърждението [S4], [S13], [S16], [S17] падат.
  - **`checkConnectionSupervisorE2E` (реален Chromium + изолиран бекенд + продукционен bundle; TCP прокси за `hang`/`delay`/`blackhole` на WebSocket; флагове през истинския `net-flags.json`) — 11/0:** [E0] флагове по подразбиране — висящо CONNECTING не се пипа; [E1] watchdog ≈9 s, един опит наведнъж, възстановяване без reload; [E2] бавно рукостискане (5 s) → без прекъсване; [E3] офлайн без опити, online → опит ≤~2 s; [E4] скрита страница без опити; [E5] висящо първоначално свързване → watchdog без reload; [E6] замлъкнала връзка + смяна на мрежата → ping + потвърждаващ ping (≥6 s) → възстановяване; [E7] същото след „сън“ (скрита → видима); [E8] `wakeObserve` само брои; [E9] здрава връзка не се прекъсва; [E10] без JS грешки.
  - **Свързани unit (зелени):** `checkNetRecoveryClient` 17/0 и `checkFirstConnectClient` 19/0 (обновени статични твърдения), `checkReloadPolicyClient` 15/0, `checkLobbyReconnectClient` 15/0, `checkLudoReconnectClient` 21/0, `checkSocketReconnectPolicy` 9/0, `checkLobbySoftReconnect` 10/0, `checkSoftReconnectRetryStage3` 11/0.
  - **Регресии по пряко засегнатите пътища (E2E, флагове по подразбиране; пуснати преди последната малка корекция „focus освобождава чакането за видима страница“, която не променя нищо при `supervisor` = 0):** legacy лоби `checkLobbySoftReconnectE2E` 12/0; **Белот** `checkActiveRoomSoftReconnectE2E` 18/0; **Свара** `checkSvaraReconnectRecoveryReal` 11/0; Ludo `checkLudoReconnectE2E` 13/0; първоначално свързване `checkFirstConnectE2E` 14/0; `checkLobbyReconnectE2E` 11/0.
  - **Не са пускани** (по указание — само целеви проверки): широкият пакет от §3.3, реални Android/iOS, Safari/Firefox.
- **Покритие по матрицата:** T-SV1 ([S1], [E1], [E2], [E5]), T-SV2 ([S2]), T-SV3 ([S3], [E3], [E4]), T-SV5 ([S4], [S16], [E6], [E7]), T-SV6 ([S5], [E8], [E9]), T-SV7 ([S6]), T-SV8 ([S7]), T-SV9 ([S8], [E1] — един опит наведнъж), T-SV10 ([S10], [E0]), T-RC1 ([S9]), T-LV4 (замразен таб в [S4], [S16]), T-SV9/I-4 при преход към игра ([S17]), T-SV13 ([S14]); избягване на бури — [S11]; видимо време — [S12]; health — [S13].
- **Интерпретации и ограничения (не са скрити):**
  - **Watchdog 9 s (начална стойност A§4: 8–10 s) с растящ срок** е решение за „бавна, но работеща връзка“: с фиксиран срок рукостискане, което трае >9 s, би било прекъсвано завинаги. Горната граница (25 s) и стъпките са начални стойности за настройка по данни.
  - **Watchdog при първоначално свързване** действа само при `supervisor` + `firstConnectNoReload` (иначе прекъсването на висящо свързване би ввело reload път там, където досега просто е висяло) и използва „последно известното“ състояние на флага (≤30 мин, виж S1В-3) — аварийното изключване не засяга страница, заредена при недостъпен сървър, докато запомненото не изтече.
  - **Мач на „Човече“:** supervisor-ът води цикъла само при ефективен `ludoCtx` (`isLudoRecoveryContext`); мач без него остава на legacy. Проверката на живота на Ludo (`ludoLiveness`, S1Б) не е променена; health проба на supervisor-а е само за лоби.
  - **Скрита страница = без опити,** включително в мач на „Човече“: сървърът така или иначе поема мястото от бот при прекъсване; свързването се възобновява при връщане. Това е изискването на A§4.
  - **Wi-Fi ↔ мобилна мрежа** се засича от `online`, `navigator.connection` `change` (Chromium/Android; няма в Safari/Firefox) и от тишината + ping при следващия сигнал; в браузър без тях първото доказателство е закъснял таймер/видимост/следващата health проверка (≤30 s).
  - **Ping на сървъра** е съществуващото съобщение `ping` → `pong` (без промяна на протокола); проверка с `wakeAct` пита само при тишина ≥2 s. Доказателство за живот е всяко съобщение от текущия сокет (клиентът обновява `lastServerMessageAt` при всяко получено съобщение, вкл. непарсваемо — транспортът е жив).
  - **Директните `client.connect()`** извън supervisor-а остават на legacy пътищата (boot, legacy таймер, обновяване на сесията, legacy online клонове); при собственик supervisor онлайн клоновете на лобито/Ludo не свързват директно. Резервният `reconnectNow('online')` на адаптерите на S1В-3 при boot контекст е непроменен (коалесира се от single-flight).
  - **Не е E2E:** health проба при реален неуспех на `/health` (интервалът е 30 s; покрито с unit [S13] и статично), преход лоби → игра с `lb_outage` (unit върху реалния runtime), реални Android/iOS устройства (сън, смяна на мрежа), Safari/Firefox.
- **Задача, пренесена от S1В-2 (записана 18.12.2026; не е реализирана в S1В-2 и S1В-3) — РЕАЛИЗИРАНА в S2Б (виж „Реализация“ по-горе):** поправка на телеметрията `lb_outage` при преход **лоби → игра**.
  - **Дефект:** когато лоби прекъсване бъде изоставено, защото контекстът напуска лобито (стартира игра/зрител: `lobbySoftReconnect.abandonIfContextLeft()` + `lobbyRecoveryRef.standDown()`), `netRecovery.onLobbyRecovered()` не се вика. `netRecovery.onLobbyOutageBegin()` игнорира ново прекъсване, докато `outageStartedAt !== null`, затова следващото лоби прекъсване се брои като продължение на изоставеното: `lb_outage` не се удвоява, а времето за възстановяване е завишено (включва времето в играта).
  - **Какво да се направи:** при изоставяне заради преход към игра/зрител прекъсването да се затваря в телеметрията като „изоставено“ (без да се брои като възстановено и без да участва в медианата), така че следващото лоби прекъсване да започва ново; да се добави тест (T-SV13: лоби → игра по време на прекъсване → ново лоби прекъсване = отделен `lb_outage`, времето се мери от новото начало).
  - **Къде:** `netRecovery.onLobbyOutageBegin()/onLobbyRecovered()` (`reconnect/netRecoveryRuntime.ts`, `netTelemetry.ts`) и точките на изоставяне в `main.ts` (`onClose` → `abandonIfContextLeft`/`standDown`). Само телеметрия: без промяна на reconnect поведението, на игровите правила, финансите, статистиката и таймерите.
- **Заварени, не са поправяни:** `checkNetRecoveryE2E` [F5] е нестабилен (случаен `bucket`, виж S2А) — не е свързан със S2Б.

### S2В — PWA безопасност (флаг `pwaSafe`)
- **Статус (19.12.2026):** **завършен и одобрен; ограниченията са приети; commit `feat(network): add PWA update safety` (S2В), push-нат в `origin/v2-clean-architecture`; без deploy.** При одобрението са добавени три предпоставки преди production deploy на G4 (§4) и е решено **да не се разработва междутабов протокол**. Флагът `pwaSafe` (клас B) е **изключен по подразбиране**; при изключен флаг поведението е досегашното (`onNeedReload` → `window.location.reload()`, всеки опит стига до координатора, няма handler за `vite:preloadError`). Само frontend (група F4); сървърът вече познава `pwaSafe`.
- **Приемане:** `onNeedReload` минава през `ReloadGate`; опитът за прилагане не тръгва на всяко WS съобщение; dirty-aware; без втори таб да презарежда игра (D10).
- **Тестове:** T-PW1…T-PW6 (разширява `checkPwaAutoUpdate`).
- **Реализация (подробности — ARCHITECTURE A§3, „Реализация на S2В“):**
  - **Причини** `pwa_update` и `chunk_failure` в `OfflineReloadVia` (презареждат текущия адрес; без полета в URL; извън `lb_reloadAuto`/`lu_reloadAuto`). `ReloadGate`: `reloadCurrent` (`location.reload()`), `getReasonEpoch(via)` (PWA причините имат своя константна „епоха“ — възстановяването на лобито не отменя чакащо обновяване).
  - **`initPwa(cb, { onControllerChanged })`** → `onNeedReload` на `registerSW`; `reconnect/pwaReloadController.ts` — чист контролер без таймери (изключен флаг = `legacyReload`; включен = гейт; не подава второ искане при отложено/насрочено решение; `onSafeMomentHint` връща изместено обновяване; `vite:preloadError` → `chunk_failure` само онлайн, ≤1 искане/30 s).
  - **Политика** (`decidePwa`): loop guard 3/10 мин; `chunk_failure` ≤1/10 мин, fail-closed без хранилище; в риск (пет доставчика + Белот/Свара + търсене/покани/екран „Частни маси“/неготово зареждане и връзка; за chunk — по-тясно множество) → `deferred` до скрита и чиста страница; **без lease**.
  - **Координатор:** `hasDirtyInput` (чернова/composer) блокира SKIP_WAITING; `shouldAttemptPwaApply` (опит при събитие винаги, при общо WS съобщение — само при промяна на подписа на състоянието); `clearPendingPwaUpdate` при смяна на контролера; прилагане и при скрита страница.
  - **`main.ts`:** окабеляване; трите общи обработчика на съобщения са `'message'`; отложен PWA reload не показва „Презареди страницата“ и не вдига екран за прекъсване.
  - **Не е пипано:** `src/sw.ts` и протоколът `SKIP_WAITING`; `vite.config.ts`; `index.html` (inline скриптът за неуспешно първоначално зареждане); Белот/Свара (нито един файл на игрите не знае за S2В); сървърът; финансовите потоци.
- **Покритие (19.12.2026):**
  - **Unit (`checkPwaAutoUpdate` 42/0 = старите 36 + T-PW1…T-PW6):** истински gate + политика + контролер + координатор върху виртуален часовник. PW1 (изключен флаг = legacy; включен = reload на текущия адрес, без `/lobby?offlineReload=`, извън KPI, контрола с `via=ws`); PW2 (200 съобщения без промяна → 0 опита до координатора; 201 без флаг); PW3 (Белот/Свара, десет вида „в риск“, два таба на общ lease storage, chunk при недовършено зареждане); PW4 (шест `controlling` → един reload; цикъл от обновявания 1,1,1,0,0; chunk ≤1/10 мин, fail-closed, офлайн, рояк; изместено решение се връща); PW5 (SW непроменен, URL на лобийните причини непроменен, kill switch, `vite:preloadError` съществува във Vite); PW6 (координатор: чернова, watchdog, предикати). Мутационни проверки: премахване на правилото за игра, на проверката „гейтът е зает“, на офлайн проверката, на fail-closed и на филтъра по подписа — всяка пада.
  - **Реален браузър + ИСТИНСКИ Service Worker (`checkPwaSafeE2E` 8/0, PE1–PE8):** истинските `initPwa` + `registerSW` + workbox-window + SW с `SKIP_WAITING`, превключваема версия на `/sw.js`, нетокоподменена навигация. **D10 е възпроизведен** (PE1: без обратен извик табът В ИГРА се презарежда, щом друг таб приложи update-а); PE2 (флаг изкл. = същото); PE3 (флаг вкл.: A се обновява веднъж, B в игра не се презарежда, при край на играта + скрита страница — точно един reload); PE4 (истински фокусиран composer); PE5 (две `waiting` → два `controlling` слушателя → един reload); PE6 (4 версии подред: 3 reload-а, 4-тият спрян); PE7 (chunk: един reload, повторен спрян, в игра отложен, офлайн игнориран, без `preventDefault`); без JS грешки.
  - **Реално приложение (`checkPwaSafeAppE2E` 4/0, A1–A4; продукционен bundle + изолиран бекенд):** истинският `main.ts` — флагът през `net-flags.json`; `vite:preloadError` без флаг не прави нищо; с флаг — reload на текущия `/lobby` (не `offlineReload=`), повторен спрян; с чернова — без reload и без лента „Презареди страницата“, изчистена + скрита → reload. Мутация: премахнат филтърът по `pending.via` във `main.ts` → A3 пада.
  - **Регресии (зелени):** `checkReloadPolicyClient` 15/0 (две статични проверки на S2А са адаптирани към новия код — виж по-долу), `checkNetRecoveryClient` 17/0, `checkFirstConnectClient` 19/0, `checkConnectionSupervisorClient` 17/0, `checkSocketReconnectPolicy` 9/0, `checkLobbySoftReconnect` 10/0, `checkLudoReconnectClient` 21/0, `checkLobbyReconnectClient` 15/0, `checkBootstrapRecovery` 18/0, `checkConnectionLivenessMonitor` 8/0, `checkDraftStore` 14/0; реален браузър: `checkReloadPolicyRaceE2E` 7/0, `checkReloadPolicyE2E` 12/0; `tsc` без грешки; `vite build` (injectManifest) успешен — `sw.js` пази `SKIP_WAITING`, без `clients.claim`.
  - **Адаптирани проверки на S2А:** `checkReloadPolicyClient` [P11] (редът „флагът преди хранилище“ се проверява в тялото на `decide()` — `decidePwa` има собствен флаг) и [P15] (регулярният израз за `onReloadPendingChange` включва филтъра по причина).
- **Не е изпълнено / ограничения (приети за преглед):**
  - **Реални устройства и браузъри** (Android/iOS PWA, Safari, Firefox) — **задължителни преди production deploy на G4** (§4, предпоставка 3), не само в Е3. Поведението на `controllerchange`/`waiting` между табове е проверено само в Chromium; Safari/iOS PWA е известно по-различно.
  - **Табът с игра остава на стар код под нов SW**, докато не стане чист момент (скрита страница, без игра): недостъпен lazy chunk там се обработва като `chunk_failure` (отложен) — функцията, която се зарежда в този момент, показва собствената си грешка. **Прието; междутабов протокол не се разработва** (алтернативата — таб А да не праща SKIP_WAITING, докато друг таб е в игра — е извън одобрения обхват). Наличността на старите hashed файлове (G4, предпоставка 1) е това, което ограничава този риск.
  - **Отложеното обновяване чака скрита страница** (както S2А): потребител, който никога не скрива раздела и няма ново `controlling`, остава на стара версия до следващото зареждане. Чист и видим таб, който сам прилага update-а, се презарежда веднага (като досега).
  - **Спрян от loop guard** (`suppressed`) → страницата остава на стар код; подсказките не питат наново 60 s.
  - **`publicInfoPagesLazy.ts`** („Презареди страницата“ на публичните страници) остава на `window.location.reload()` — изричен избор на потребителя на текущия адрес; не е автоматична причина и не е пренасочван.
  - **Без нови броячи в телеметрията** (схемата е сървърна; F4 е само frontend): reload-ите по `pwa_update`/`chunk_failure` не се виждат в `/api/net-diag/summary`; логовете са `console.info('[pwa-safe]', …)` и адресите в nginx лога (без `offlineReload`).
  - **Заварени, не са поправяни:** `checkReconnectBackoffStage3` [B4] и `checkNetRecoveryE2E` [F5] (виж S2А) — не са свързани със S2В; `checkNetRecoveryE2E` не е пускан повторно (не е засегнат).
  - **Широки интеграционни регресии, реални устройства и soak — Е3.**

### Е3 — Интеграция
Реални устройства (§3.5), chaos сценарии, soak, окончателен KPI отчет спрямо baseline, решение за отложените елементи (§9).

## 3. Тестова матрица

Вид: **U** unit/чисти таблици (виртуален часовник, като `checkLobbySoftReconnect`), **I** интеграция (реален сървър, WS клиенти), **E** E2E в реален браузър (CDP: офлайн, троттлинг, видимост), **D** ръчно на реално устройство.

### 3.1 Функционални

| ID | Сценарий → очакване | Вид |
|---|---|---|
| T-BG1 | Back при Ludo мач → отваря потвърждение; **няма** `leave_ludo_match` кадър (WS шпионин) | E |
| T-BG2 | Отказ → играта продължава; guard е вдигнат отново | E |
| T-BG3 | Потвърждение → `leave_ludo_match` със `source=back_confirm` → същият forfeit като сега | I |
| T-BG4 | Бутон „Изход“ → `source=exit_confirm`; end-game OK → `source=end_ack` | E |
| T-BG5 | Двоен/бърз popstate; popstate при отворено потвърждение → един диалог | E |
| T-BG6 | popstate с отворен image viewer/тема → консумира се първо от тях | E |
| T-BG7 | Reload в мач → маркерът в `history.state` пази guard-а, историята не расте | E |
| T-BG8 | Зрител: „Назад“ непроменен | E |
| T-BG9 | Back guard е постоянен: не чете `netFlags`/override (grep + unit); без guard в зрител и извън мач | U |
| T-BG10 | (B14) Back в прозореца на асинхронно монтиране (Ludo chunk задържан) → без `leave_ludo_match`, без служебна победа; след монтирането guard-ът работи | E |
| T-BG11 | (B15, B16) Пропуснат guard — **симулация** на Chrome history intervention: `history.go(-2)` в същия документ → потвърждение, без leave; междудокументно излизане → без доброволно напускане, мачът се възстановява. Не замества реалния Back (T-BG13) | E |
| T-BG12 | (B17) Приключен мач, възстановен след reload: Back показва финалния прозорец без leave; „ОК“ → точно един `end_ack`; изпуснат `end_ack` при затворена връзка → след reload повторният опит работи (защитата срещу двойно изпращане не го блокира) | E |
| T-BG13 | **Реален** Back/жест/хардуерен бутон на Android (Chrome, PWA) и iOS (Safari, PWA) — §3.5; **задължителна преди production deploy на G1; не е изпълнена** | D |
| T-DR1 | Напиши → reload → черновата е възстановена (лично и лоби) | E |
| T-DR2 | Профил A → изход → профил B: A не се вижда; ключове на A изтрити | E |
| T-DR3 | Две еднакви `friendshipId` при различни профили → разделени по профил | U |
| T-DR4 | Изпращане в ход, потребителят пише нов текст, успех → **новият текст остава** (UI и storage) | U/E |
| T-DR5 | Две застъпващи се изпращания; закъснял callback на първото → не трие по-нова чернова | U |
| T-DR6 | Смяна/изход на профил по време на изпращане → callback игнориран, нищо не се пише/трие | U |
| T-DR7 | Неуспех → черновата остава; успех → изчиства само този слот | U |
| T-DR8 | Квота/частен режим/повредена стойност → без грешка, работи като сега | U |
| T-DR9 | TTL 24 ч, лимит 20 записа/4 KB, `pagehide`/`hidden` flush | U |
| T-DR10 | Закъснял debounce след изчистване не „възкресява“ черновата | U |
| T-DR11 | Възстановяване само за разговор на текущия профил (чужд `friendshipId` → нищо) | U |
| T-DR12 | Чернови не зависят от `netFlags`/reconnect механизмите: модулът не ги импортира (grep); работят при всички флагове 0 | U |
| T-NF1 | Липсващ/повреден/невалиден файл → всички 0 (fail-closed) | U/I |
| T-NF2 | Промяна на файла → `net_flags` до свързаните клиенти <1 s; `rev` монотонен | I |
| T-NF3 | `connected.netFlags` при нова връзка; пропуснат при празно | I |
| T-NF4 | `fs.watch` недостъпен → лениво препрочитане при `connected` (≤1/30 s), без таймер | U |
| T-NF5 | Нула нови таймери/интервали в покой | U |
| T-NF6 | Клас A: промяна по време на outage → `pending`, прилага се при следващия цикъл | U |
| T-NF7 | Клас B: промяна важи веднага | U |
| T-NF8 | Промяна на флаг по време на активен reconnect/resync/Retry/wake проба → **един** сокет, без загуба на мач (overlay не се пипа) | I/E |
| T-NF9 | Буря от промени (10/s) → монотонен `rev`, дебаунс, без изтичане на памет | I |
| T-NF10 | Стар клиент/стар сървър → игнорира/деградира (A§13) | I |
| T-NF11 | Атомарна подмяна (`rename` върху файла, нов inode) → засича се; наблюдението на директорията оцелява подмяната; частичен/пресечен файл (не-атомарен писател) → повторно четене преди fail-closed, без мигане 0→стойност | I |
| T-NF12 | Дублирани `fs.watch` събития (няколко за една подмяна; Windows/Linux) и повторно записване на същото съдържание → **най-много един** broadcast на реална промяна; `rev` не расте при непроменени ефективни флагове; препрочитането е single-flight (събитие по време на четене → точно едно допълнително четене) | I |
| T-LD1 | Формат и rate limit на `[ludo-leave]`/`[ludo-finish]`/`[ludo-link]` | U |
| T-LD2 | 4 играча, A напуска рано, B печели естествено → `reason=natural_win`, `leftCount=1` (`leftColors` само по себе си не доказва forfeit) | I |
| T-LD3 | Напускане, след което остава един играч → `forfeit_last_standing`; boot recovery на финален snapshot → `recovered_unknown` | I |
| T-LD4 | `src` не влияе на `leave()`; `src=invalid` и липсващ → `invalid`/`unknown_legacy`; сървърът взема `matchStatus` сам | I |
| T-LD5 | `leave` на приключил/липсващ/чужд мач → `result` е точен | I |
| T-LD6 | `takeover` е от събитието в snapshot-а; логиката на runtime е непроменена (golden) | I |
| T-LD7 | Без лични данни (schema) | U |
| T-LD8 | Правила, финанси, статистика — непроменени (`checkLudoExplicitForfeit`, `checkLudoFinancialGuards` зелени) | I |
| T-RG1 | Golden: всеки път през `forceOfflineLobbyReload` дава същия URL и поведение (+ нови полета) | U |
| T-RG2 | `retry` носи detail | U |
| T-RG3 | Single-flight на ReloadGate | U |
| T-RG4 | Белот/Свара пътищата непроменени (golden на `decide*`) | U |
| T-RG5 | Полетата в URL са изброявания/ограничени числа | U |
| T-RG6 | Липсващ ендпоинт/флаг → no-op | U |
| T-TC1 | `reconnectNow` single-flight: 10 клика/1 s → 1 опит; ≥2 s между опити | U |
| T-TC2 | Висящ `CONNECTING` + Retry → abort + нов сокет | U/E |
| T-TC3 | Abort точно когато сървърът приема връзката → един сокет, без двоен `connected` | I |
| T-TC4 | Epoch: `close`/`message` от стар сокет не променя състоянието | U |
| T-TC5 | Таймер + Retry едновременно → един `new WebSocket` | U |
| T-TC6 | `abortConnecting` е no-op при `OPEN` | U |
| T-TC7 | Белот/Свара не викат новите методи (grep + golden) | U |
| T-TC8 | `online` при висящ сокет → abort и нов опит | E |
| T-TL1 | Само cohort клиентите изпращат; cohort по стабилен `bucket` | U |
| T-TL2 | Изпраща се само при `hidden`/`pagehide`; ≤1/10 мин, ≤6/ден | U |
| T-TL3 | Размер ≤400 B; whitelist на полета; без профил/текст/URL/IP/UA | U |
| T-TL4 | Сървър: тяло ≤1 KB, лимит на IP и общ лимит, обобщаващ ред за пропуснатите | I |
| T-TL5 | Картите за лимити ≤2000 записа, изчистване при достъп | U |
| T-TL6 | Изключвател (`net-diag.off`, флаг `telemetry`) | I |
| T-TL7 | Игровият event loop не се бави (микробенчмарк при 300 заявки/s към ендпоинта) | I |
| T-TL8 | Невалидно/непознато тяло → `4xx`, без ред в лога | I |
| T-TL9 | Нулеви броячи в cohort → записва се (знаменател); извън cohort — не | U |
| T-TL10 | Агрегиране от логовете дава `броячи/видими часове` по `build×ctx×layout×флаг` (RUNBOOK §3) | U |
| T-LC1 | Прекъсване на WS в мач → няма reload; бордът не се размонтира (`checkLudoGameOverlaySingleMount`) | E |
| T-LC2 | Overlay и лента: z-index; входът е заключен; таймерите непроменени | E |
| T-LC3 | health/online/retry/stale/ws от Ludo контекст → нито един reload | U |
| T-LC4 | Резюме: снапшот с по-малка ревизия не връща борда назад (revision gate) | U |
| T-LC5 | Висящ `CONNECTING`; смяна на мрежа; мъртъв сокет → възстановяване без reload | E |
| T-LC6 | Сървърен рестарт на мач → `ludo_game_state` след resync (`checkLudoServerRestartRecovery`) | I |
| T-LC7 | Попъпът за бот остава; **WS шпионин: никакъв `ludo_reclaim_request` без клик** | I |
| T-LC8 | Втори бутон „Презареди“ само след ≥2 неуспешни опита; минава през ReloadGate (`user_confirmed`) | E |
| T-LC9 | Флаг 0 → сегашното поведение (golden) | U |
| T-LC10 | Лобито синхронизира неблокиращо; провал на лоби sync не води до reload при активен Ludo | U |
| T-LC11 | **Изпълнена в S1Б (R4, R5, R5b, R7, R8; виж §2, S1Б).** **Задължителна за S1Б (D14).** (а) Изпуснат `end_ack` при затворен сокет → soft reconnect **без reload** → определено поведение, без залепнал приключен мач; (б) възстановяване на вече приключил мач (reload и reconnect, ≤10 s) → финален прозорец/изход, не само през Back; (в) след retention → `unresolved`/`ended` по A§8, без фалшиво „приключила“ | E/I |
| T-LV1 | RTT 1/3 s с jitter: **няма фалшиво откриване** (нито изоставяне на сокет) | U |
| T-LV2 | Забавен pong 6–10 s: по замисъл изоставяне → възстановяване без reload, без двоен сокет, resync монотонен | U/E |
| T-LV3 | Пакетна загуба 1–3 s, после възобновяване → без изоставяне, ако съобщение пристигне преди срока | U |
| T-LV4 | Background freeze (виртуален часовник скача 30 s/5 мин без тикове) → **няма** фалшиво „мъртъв“; нов ping с пълен срок; при отговор — нищо | U |
| T-LV5 | Събуждане + здрав сокет → без reconnect | U/E |
| T-LV6 | Късен pong след изоставяне се игнорира (epoch) | U |
| T-LV7 | Най-много един висящ ping; `visibilitychange` прави незабавна проверка | U |
| T-LV8 | Мониторът е `start`/`stop` с мача; няма нов постоянен интервал | U |
| T-LV9 | Bot takeover правило и сървър непроменени (golden `ludoMatchRuntime.disconnect`) | I |
| T-ER1 | `ludo_match_not_found` + B3 `active` → пак resync, **не** „приключила“ | U/I |
| T-ER2 | `not_found` + B3 `ended` (от runtime в 10 s) → `ended_confirmed` | I |
| T-ER3 | `not_found` + B3 `ended` (от БД) → `ended_confirmed` | I |
| T-ER4 | `not_found` + B3 `pending` (БД `playing`, runtime няма) → `unresolved` | I |
| T-ER5 | `not_found` + B3 `unknown`/таймаут/мълчание (без профил) → `unresolved`, повторни опити, неутрално съобщение | I |
| T-ER6 | Стар сървър без B3 → fallback `ludo_games_list`; списъкът казва `finished` → `ended_confirmed`; `playing`/липса → `unresolved` | I |
| T-ER7 | B3 от не-участник/чужд `matchId` → еднакъв `unknown` (без оракул); от неудостоверена връзка → `unknown` | I |
| T-ER8 | B3 не променя нищо: `profileToMatch`, таймери, ledger, статистика, `leave()` (snapshot преди/след) | I |
| T-ER9 | Rate limit на B3 → `unknown` без работа; ≤1 PK заявка | I |
| T-ER10 | Грешка в БД → `unknown`, не `ended` | I |
| T-ER11 | `left`: напуснал заявител на още течащ мач | I |
| T-ER12 | Победа никога не се присъжда от проверката; финансовата логика непроменена (`checkLudoAtomicFinish`, `checkLudoFinancialGuards`) | I |
| T-LB1 | Лоби: `stale` не презарежда; reconcile с дълбочина по видимо отсъствие | U |
| T-LB2 | Отсъствие 3 ч (виртуален часовник) → тихо възстановяване, сесия/процес проверени, чатът и черновата живи | E |
| T-LB3 | Смяна на процеса (`serverInstanceId`) → поведение според политика (виж §9) | U |
| T-LB4 | Смяна на сесията → `session` път непроменен | U |
| T-LB5 | Retry → `reconnectNow`, без reload; лента с действие вместо цял екран | E |
| T-LB6 | `online`/`offline`/смяна на мрежа | E |
| T-LB7 | Открит личен чат: gap-closing fetch след reconnect | E — **изпълнена в S1В-2 (R8)** |
| T-LB8 | Белот `active_room` непроменен (`checkActiveRoomSoftReconnect*`) | I |
| T-LB9 | Флаг 0 → сегашното | U |
| T-FC1…5 | Първо свързване: провал → успех без reload; Белот резервен път непроменен; всички комбинации в таблица на решенията | U |
| T-RP1…9 | Dirty блокира/отлага; loop guard; lease между 2 таба; `user_confirmed`; Белот/Свара → reload; чист момент (скрита страница) | U/E — **реализирани в S2А** (покритие — §2, S2А) |
| T-SV1…12 (+ T-SV13) | **Реализирани в S2Б (покритие — §2, S2Б).** Watchdog; backoff; нулиране; офлайн/скрито; coalescing на wake сигнали; `wakeObserve` без действие; няма 1 s таймер; единствен собственик | U/E |
| T-PW1…6 | **Реализирани в S2В (покритие — §2, S2В).** `onNeedReload` през ReloadGate; без apply на всяко съобщение; втори таб не презарежда игра; dirty; без двойни/циклични reload-и; chunk | U/E |

### 3.2 Състезания (race conditions)

| ID | Сценарий → очакване |
|---|---|
| T-RC1 | Закъснели `close`/`message` от стар сокет след отваряне на нов → без промяна |
| T-RC2 | Дублирани опити: `wake` + `online` + `visibilitychange` в рамките на ms → един опит на епоха |
| T-RC3 | Многократен Retry (≥10/1 s) → един опит; бутонът неактивен; ≥2 s между опити |
| T-RC4 | Reconnect по време на sync (generation) — за лоби и Ludo |
| T-RC5 | Снапшоти извън ред; `ludo_match_not_found` срещу паралелен `ludo_game_state` |
| T-RC6 | Няколко отворени таба (един профил/гост): и двата губят WS; без ping-pong от reload-и; lease; чернови не се споделят; `session_displaced` без цикъл |
| T-RC7 | Смяна на флаг по време на cycle/resync/Retry/wake (T-NF8) |
| T-RC8 | Back guard: двоен popstate; popstate + image viewer; reload с маркер |
| T-RC9 | Retry точно при възстановяване → без излишен reload |
| T-RC10 | Закъснял callback на чернова срещу нов текст/смяна на профил (T-DR4/5/6) |

### 3.3 Регресия на Белот и Свара (трябва да остане зелено, без промяна на проверките)
`checkSocketReconnectPolicy`, `checkLobbySoftReconnect`, `checkLobbyReconnectSync`, `checkLobbySoftReconnectE2E`, `checkActiveRoomSoftReconnect`,
`checkActiveRoomSoftReconnectE2E`, `checkActiveRoomWsIdentityResume`, `checkReconnectBackoffStage3`, `checkReconnectAttemptProofs`, `checkSilentResumeAttemptProofsE2E`,
`checkConnectionLivenessMonitor`, `checkGameplayDeadSocketRecovery`, `checkBidSubmitRecovery`, `checkBootstrapRecovery`, `checkPwaAutoUpdate`,
`checkSvaraReconnectRecoveryReal` и останалите `checkSvara*Recovery*`/`*Exit*`, `checkPrivateRoomReconnect*`; за Ludo: `checkLudoMatchNotFoundLifecycle`,
`checkLudoExplicitForfeit`, `checkLudoServerRestartRecovery`, `checkLudoHiddenCatchUp`, `checkLudoGameOverlaySingleMount`, `checkLudoEndGameNavigation*`,
`checkLudoDiagnosticsLog`, `checkLudoAtomicFinish`, `checkLudoFinancialGuards`, `checkLudoProgressionIntegration`.
Плюс `tsc` на клиента и сървъра и `vite build` преди всеки commit.

**Заварени провали (девет; потвърдени на чист `8f79d5d9`, виж §2 S1А-2; извън Ludo/reconnect пакета — `checkAllChatTypingStability`, потвърден на чист `0995111b`, виж §2 S1В-1):** `checkLudoMatchNotFoundLifecycle`, `checkLudoNotYourTurnLifecycle`, `checkLudoForfeitPawnVisibility`,
`checkLudoEndGameNavigation`, `checkLudoHiddenCatchUp`, `checkLudoEndGameNavigationReal`, `checkLudoWaitingRoomLeaveRemount`, `checkSvaraFinishedExitReal`, `checkLudoSpectatorFrontend` `[S9]`.
Те **не** са регресия на програмата и не се поправят в нея; при сравнение с този пакет за регресия се счита само провал **извън** списъка. Част от проверките, изисквани по-горе
(`checkLudoMatchNotFoundLifecycle`, `checkLudoHiddenCatchUp`, `checkLudoEndGameNavigation*`), са в този списък — докато не бъдат поправени отделно, не могат да служат като доказателство за зелено; съответните сценарии се покриват от новите проверки на етапа.

### 3.4 Golden за Белот/Свара
Таблици на всички комбинации на `decideSocketCloseAction`, `decideSocketOpenAction`, `shouldOfflineRecoveryForceLobbyReload`,
`decideSoftReconnectAfterConnected`, `decideSoftReconnectOutcome`, снети **преди** промяната и сравнявани след всеки подетап.

### 3.5 Реални устройства (Е3; смоук по един Android и един iOS и при G1/G2)
Заспиване на екрана ≥5 мин и ≥30 мин; смяна Wi-Fi ↔ мобилна; самолетен режим; тунел/слабо покритие; PWA и браузър, два таба;
Back/жест по време на Ludo мач; писане в личен чат при прекъсване; връщане от друго приложение; рестарт на backend (стейджинг/локален).
Записва се наблюдаваното (`hid`, `conn`, видимо време) — това също валидира H1–H5.

**Задължителни проверки на S1А-2 (T-BG13) — по един реален Android и един реален iOS, ПРЕДИ production deploy на G1 (не са изпълнени):**
- **Android:** Chrome (браузър) **и** инсталирано PWA; **хардуерен/системен бутон Назад и жест Назад**; **iOS:** Safari **и** PWA; **swipe-back от ръба**.
- Във всеки: Back в активен мач → потвърждение и **няма** `leave_ludo_match` (сървърен лог `[ludo-leave]`); „Отказ“ → играта продължава; следващото Back пак пита; потвърждение → forfeit, точно един `[ludo-leave] src=back_confirm`; бързо/многократно Back → един диалог; Back при отворено потвърждение от „Изход“; Back с отворен image viewer/тема → консумира се първо от тях.
- **Chrome history intervention (реален Back, не CDP):** мач, който се отваря **без докосване на страницата** (студен старт/възобновяване на PWA, reload) — браузърът може да прескочи guard записа. Записва се дали Back стига до `popstate` или излиза от приложението/страницата. **Приемане:** при никакъв резултат няма `leave_ludo_match` без потвърждение; излизането от страницата е обичайно изключване (бот takeover по сегашните правила).
- Back веднага след старта на мача (прозорецът на асинхронно монтиране) и след заключване/отключване на екрана; Back при приключил мач (показва финалния прозорец; „ОК“ → `src=end_ack`).
- Записва се: `history.length` преди/след, дали guard записът е прескочен, поведението при Back от първия запис на таба.

## 4. Deploy зависимости (FE/BE) и ред

| Група | Ред | Защо |
|---|---|---|
| G1 | **B1** → проверка → **F1** | F1 праща `source`; стар backend го игнорира, но логовете се появяват едва с B1. **Предпоставка за F1: ръчните проверки на Android/iOS (§3.5, T-BG13) са изпълнени и записани**, и пакетът от §3.3 е пуснат наново след последната корекция на S1А-2 |
| G2 | **B2** → проверка → **F2** | F2 праща телеметрия/B3 заявки; при липса те са no-op/fallback |
| G3 | **F3** | само frontend |
| G4 | **F4** | само frontend |

**Предпоставки преди production deploy на G2** (S1Φ + S1Б; изискват отделно изрично одобрение, както всеки deploy). Не са изпълнени — S1Φ е само push-нат:

1. **Реалната Nginx конфигурация за `X-Forwarded-For`** (не е в repo-то; на VPS: `nginx -T 2>/dev/null | grep -nE "X-Forwarded-For|X-Real-IP|real_ip|CF-Connecting"`). Очаквано: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` или `$remote_addr` за `/api/` (и за `/ws`). Последствия за телеметрията: ключът по клиент е последният валиден запис на хедъра при loopback връзка; ако хедърът липсва или е невалиден, всички клиенти споделят един лимит (10/мин; общо 120/мин) — телеметрията тогава е силно ограничена, но безопасна; зад Cloudflare без `real_ip` клиентите зад един edge споделят лимит. Резултатът се записва в журнала на активациите (RUNBOOK §4).
2. **Linux `fs.watch`/inotify проверка на VPS:** (а) атомична замяна (`mv`) на `net-flags.json` → ред `[net-flags]` и `net_flags` до свързан клиент за < 1 s; (б) директорията `server/database/diagnostics/` съществува при старта (иначе наблюдението се отваря лениво при първа връзка, ≤30 s); (в) поведение при изтрита и създадена наново директория (на Windows не е възпроизведимо); (г) `fs.inotify.max_user_instances/watches` не са изчерпани.
3. **Проверка на jq агрегатора (RUNBOOK §3.2)** върху реален журнал, съдържащ и обобщаващ ред `suppressed`: няма група с `build=null`, броят страници съвпада с броя редове `[net-diag]` с `build`. `jq` не е изпълняван локално.
4. **Ограничения на аварийното изключване** (приети; оператор и дежурен ги знаят преди първото включване на флаг):
   - **Мълчалив отказ на watcher** (без събитие и без грешка): промяната се засича от предпазното препрочитане при **следваща нова връзка**, най-много веднъж на 30 s; ако няма нови връзки, свързаните клиенти не получават `net_flags` до следващата връзка. Незабавна мярка: рестарт на услугата (`connected` е авторитетно) или `net-diag.off` само за телеметрията.
   - **Вече започнал reconnect цикъл:** флаговете от клас A остават латчнати до края на цикъла (най-много 10 мин) — аварийното изключване не прекъсва цикъл в ход и играта; важи при **следващия** цикъл. Клас B (`telemetry`, `reloadPolicy`, `wakeObserve`, `pwaSafe`) се изключват веднага. Клиент с полуотворен сокет получава промяната при следващото `connected`.
5. **Повторно пускане на регресиите** (lobby/Белот/Свара E2E и reconnect unit пакета от §3.3) върху окончателния commit на G2.
6. **Три по-стари проверки, които не преминават след S1Б (непотвърдени регресии, не са разследвани):** `checkLudoMatchNotFoundLifecycle` (patch anchor в `index.ts`; CRLF/`autocrlf` или промяната в S1Б), `checkLudoExplicitForfeit` и `checkLudoServerRestartRecovery` (`ENOENT database/migrations` в корена). Трябва да се установи дали падат и на чист `5a23bcd7`; ако не — да се поправят преди G2. До тогава **T-LC6** (рестарт на сървъра с активен мач) не е потвърден.

**Отделна задача за сигурност (извън програмата, не е поправяна):** `getRequestIp` в `server/src/index.ts` вярва на първия запис на `X-Forwarded-For` — виж `docs/security-tasks.md` (SEC-1). S1Φ не го променя; телеметрията има собствен ключ.

**Предпоставки преди production deploy на G4** (S2А + S2Б + S2В; само frontend; изискват отделно изрично одобрение, както всеки deploy; добавени при одобрението на S2В, 19.12.2026). **Не са изпълнени — G4 е само push-нат.** Нито една от тях не е заместена от автоматичните тестове (те са в Chromium, на изолиран бекенд и със собствен тестов Service Worker):

1. **Наличност на старите hashed JS/CSS файлове след frontend deploy и след rollback.** Отложеното обновяване държи таба на стар build под нов Service Worker, а недостъпният chunk е точно сценарият на `chunk_failure`: старите hashed chunk-ове трябва реално да се сервират. `deployFrontendAtomic.sh` държи споделен кумулативен пул `assets/` (hashed файловете не се трият при deploy и rollback); проверката го доказва върху production сървъра (nginx), а не върху скрипта:
   - **преди deploy** — списък на hashed `assets/*.js|css` от текущия `index.html` и от precache манифеста на текущия `sw.js`;
   - **след deploy** — всеки от тях връща `200` с `Content-Type` на JS/CSS и `immutable` кеширане. Внимание: ако nginx има SPA fallback, липсващ файл може да върне `200` с `index.html` — проверяват се типът и първите байтове, не само кодът;
   - **след `deployFrontendAtomic.sh --rollback`** — същото за hashed файловете и на отхвърления, и на върнатия build (в двете посоки);
   - `--gc-assets` не се пуска, докато проверката не е приключила; критерий: 100% наличност за всички builds, за които още може да има клиенти (поне предишните два releases).
2. **Съвместимост между стар frontend и нов Service Worker (и обратно, при rollback).** Протоколът към Service Worker е непроменен (`SKIP_WAITING`), затова съвместимост се очаква — това е проверка, не предположение. На production-подобна среда с два реални builds (напр. `vite preview` или staging зад същия nginx): (а) страница, заредена със стар build (без `onNeedReload`), получава новия Service Worker → `waiting` → прилагане → презареждане както досега, без цикъл и без бял екран; precache на новия Service Worker не премахва файловете, нужни на старата страница (lazy chunk-ове); (б) rollback — нов клиент със стар Service Worker; (в) и в двата случая с `pwaSafe` = 0 и = 100.
3. **Реални Android и iOS устройства, включително PWA standalone** (PLAN §3.5): Android — Chrome (браузър) и инсталирано PWA; iOS — Safari и PWA от началния екран. Сценарии: PWA със стар build → deploy на нов → връщане на преден план (update се прилага; без reload насред игра, чернова, чакалня, глас); смяна на контролера при паралелно отворени браузър + PWA; офлайн при reload (не води до загуба на страницата); недостъпен chunk (премахнат от пула на тест среда) → един reload, повторен не върти. Поведението на `controllerchange`/`waiting` в Safari и iOS PWA е известно различно от Chromium и досега не е наблюдавано.

Правила: backend първо, винаги **адитивно**, без миграции и без промяна на базата; frontend деградира безшумно при липса на нещо от backend.
Deploy инструменти: `scripts/deploy-production.sh` (оркестрация), `scripts/deploy-backend-production.sh`, `scripts/deploy-frontend-production.sh` /
`npm run deploy:frontend` (`scripts/deployFrontendAtomic.sh`). **Преди всеки deploy:** ревю, `tsc` и `vite build`, всички проверки от §3.3 и новите, изричното одобрение.
**След deploy:** смоук на production (`/health`, един `connected`, файлът с флагове липсва → всичко 0), потвърждение, че поведението е непроменено при флагове 0.

## 5. Старите клиенти

PWA обновяването е блокирано при активен Ludo мач, частна маса, глас и др. (`pwaUpdateCoordinator.ts:69-83`); части от потребителите ще остават на стари builds
дни наред. Затова: всичко се сегментира по `build`; Back guard няма да стигне до играч в мач, докато не излезе; мерките не разчитат на масово обновяване.

## 6. Активиране на флагове (отделно от deploy)

`QA override (локално)` → `5%` → `25%` → `100%` по флаг, **по критерии, не по фиксирано време**:
- достатъчно данни в двете рамена (минимален брой видими часове в cohort-а за флага и без него — определя се с първата телеметрия);
- KPI (§7) не е по-лош в рамото с включен флаг; защитните метрики са в граници;
- няма нови класове проблеми в репортите.
Всяка активация и изключване се записват (RUNBOOK §4). Едновременно се променя най-много един поведенчески флаг.

## 7. KPI и критерии за спиране

**KPI (нормализирани, по `build × ctx × layout`, рамо „флаг включен“ срещу „изключен“ в един build; baseline: INCIDENT §8):**

| KPI | Цел |
|---|---|
| `reloadAuto` на 100 видими часа, ctx `lobby`/`ludo` | към ≈0 при включени `ludoCtx`/`lobbyReconcile` |
| Дял тихи възстановявания `softOk / (softOk + reloadAuto + reloadUser)` | нараства |
| Хистограма на времето до възстановяване | без нова опашка вдясно |
| `retryClick` без `retryOk` | пада; Retry вече не презарежда |
| `unresolved` на Ludo | малък дял; без твърдения „приключила“ без `ended` |
| `[ludo-leave]` с непотвърден popstate | **0** в нови builds (виж `src`) |
| `site_visit_events navigation_type='reload'` | намалява (кръстосана проверка) |

**Защитни метрики и критерии за спиране (веднага изключване на флага):** скорост на `/ws` свързванията на клиент-час >1,5× спрямо рамото без флаг;
нови класове в `[ws-close]` кодовете; рязък ръст на `unresolved`; ръст на `reloadUser`; регресия в която и да е проверка от §3.3; репорти за блокирана игра или чат.

## 8. Rollback

| Равнище | Как | Бележки |
|---|---|---|
| **Флаг (най-бърз; само от G2 нататък)** | Файлът `net-flags.json` → `0` или изтриване; `fs.watch` → `net_flags` до свързаните клиенти <1 s; останалите — при следващо `connected`; Клас A важи от следващия цикъл (A§10.3) | не изисква deploy; не прекъсва цикъл в ход; **не обхваща Back guard и чернови (без флагове)** |
| **Frontend release** | `deployFrontendAtomic.sh --rollback` (атомично; `--list` за наличните) | клиентите получават старата версия бавно (PWA, §5) → за **G1** (Back guard, чернови) това е единственият лост, затова G1 има най-строго приемане и реално-устройствен смоук; за G2+ основният лост е флагът |
| **Backend** | Повторен deploy на предишния commit | всички промени са адитивни; няма миграции; B1/B2 са безвредни при изключени флагове |
| **Телеметрия** | `net-diag.off` + флаг `telemetry` = 0 | без рестарт |
| **Данни** | Няма какво да се връща: без DB записи; черновите са локални с TTL | |

Kill на флаг връща **сегашното (legacy) поведение**, включително reload пътищата за Ludo — затова е аварийна мярка; не се използва за „пауза“ при активни мачове, освен при реален проблем.

## 9. Рискове и решения за одобрение

**Одобрени решения (18.12.2026):**
1. **Няма S1А-0.** `netFlags` остава в S1Φ (G2).
2. **Back guard** е постоянна поправка на доказан дефект (D1) — не може да се изключва чрез reconnect флагове.
3. **Чернови** са независима функционалност — не изискват `netFlags`.
4. **Новите поведенчески reconnect механизми** остават изключени по подразбиране.
5. **`via=restart` остава непроменен** (reload при смяна на `serverInstanceId`; изисква версия на протокола в `connected`, виж A§13). `T-LB3` проверява сегашното поведение; промяната му не е част от тази програма до отделно решение.
6. **`fs.watch` (в S1Φ):** атомарна подмяна на файла, повторно зареждане и защита срещу дублирани broadcast събития (A§10.1; T-NF11, T-NF12).

| Риск | Смекчаване |
|---|---|
| G1 (Back guard, чернови) няма аварийно изключване | малък обхват; T-BG/T-DR/T-RC8/T-RC10; E2E; реално-устройствен смоук преди deploy; frontend `--rollback` (§8); Back guard се добавя само при активен мач на играч (не на зрител) |
| Промяна на общи функции засяга Белот/Свара | default параметри, golden таблици (§3.4), регресионни проверки (§3.3) |
| Мигриране на Ludo от „лоби“ към собствен контекст променя поведение | флагове по цикъл, T-LC9, kill → legacy |
| Back guard блокира изход | бутонът „Изход“ остава; guard не се добавя на зрител; T-BG1…9 |
| Liveness дава фалшиво откриване | T-LV1…9; константите на монитора непроменени; отчита се `liveAbandon` |
| `fs.watch` ненадежден | лениво препрочитане при `connected` (A§10.1) |
| Чернови в sessionStorage — поверителност | ключ с профил, изтриване при изход/boot, TTL, без снимки, без телеметрия |
| Merge конфликти с `feature/domino` в `main.ts` | нови модули в нови директории, минимални блокове в `main.ts` |
| Ефектите върху KPI са малко видими поради стари builds | сегментиране по `build`, cohort А/Б, §5 |
| Watchdog/backoff стойности не са оптимални | начални стойности; настройват се по телеметрия; флагът ги изключва |

## 10. Какво не е част от програмата

Промени в Белот/Свара; правила, таймери, награди, статистика, финанси; Nginx; сървърен `terminate`/ping; автоматично връщане на контрола от бот;
общ WS през SharedWorker; idempotency ключ за чат; протокол/build версия и reload при рестарт без resync; сливане на Белот/Свара в адаптери;
преглед на 120 s правилото за Белот `active_room`; `feature/domino` и `feature/shop-promotions`.
