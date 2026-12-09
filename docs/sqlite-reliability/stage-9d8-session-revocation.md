# Етап 9Д.8 — надеждно отнемане на сесии при блокиран профил

Състояние: **завършен** (09.12.2026), commit-нат (`fix(auth): enforce durable session revocation and fail-closed startup`), **не е deploy-нат**. База: HEAD `f994634e`. С него е завършен целият Етап 9Д (9Д.1–9Д.8). Без миграции, без промяна на PRAGMA, на правилата и сроковете за изтриване и на административните права. Не е започнат Етап 10.

## Установеният риск (потвърден)

`profileDeletionHistoryGuard` определя профили, които регистърът доказва като изтрити, а базата ги има (`blockedProfileIds`). В `refreshProfileDeletionHistory` (`server/src/index.ts`, HEAD `f994634e`) за всеки такъв профил:

1. профилът се добавяше в множеството на блокираните;
2. после се викаше `authStore.revokeAllSessionsForProfile(profileId)` (UPDATE на `account_sessions`).

Потвърдено (целеви тест, части L1–L3 — старата последователност е копирана дословно като `legacyRefresh`, върху реални `authStore`, history guard и регистър, с реален SQLite fault на UPDATE-а):

- **L1.** При неуспешен UPDATE (BUSY/IOERR) профилът е в множеството, но множеството влияеше само на **нов вход** (`login` → `PROFILE_DELETION_SCHEDULED`). Старата сесия оставаше валидна: `authStore.getSession()` (HTTP и нови WS връзки) и `touchSession()` (`/api/auth/me`) я приемаха. В `account_sessions` реда си оставаше активен.
- **L2.** Нов опит нямаше — профилът вече е в множеството (`continue`) — сесията оставаше валидна завинаги (докато процесът живее; рестартът повтаря оценката).
- **L3.** (Свързан втори пробив.) При неясна оценка (`assess_failed:*` — грешка при четене; `ledger_unreadable` — нечетим регистър) `blockedProfileIds` е празен списък по подразбиране, а старият код премахваше **всички** профили от множеството → входът се отваряше за профил, доказан като изтрит.

Къде процесът оцелява: извикванията през `profileDeletionHistoryGate` (worker/координатор) са в асинхронни пътища с `catch`; интервалът на guard-а (60 s) при хвърлена грешка спира процеса (9Д.2: fail-closed). Процес, който пада и се рестартира върху същата заключена база, не е надежден отговор (рестарт-цикъл), а оцелелият процес оставяше достъпа отворен.

Други `revokeAllSessionsForProfile` пътища (бан, насрочено административно изтриване, самоизтриване) не са от този модел: състоянието там е запис в базата, а грешката се връща като HTTP грешка към извикващия или се повтаря от runner-а (`onWaiting`, идемпотентно). Не са пипани.

## Корекция

- **`server/src/core/profileDeletionHistoryEnforcement.ts`** (нов): `createProfileDeletionHistoryEnforcer`. Редът е: (1) блок в паметта (не може да се провали), (2) затваряне на живите WS връзки, (3) отнемане на сесиите като **автоматична, идемпотентна задача** — профилът остава в `pending`, докато UPDATE-ът не успее; всеки цикъл опитва пак. При допустима SQLite грешка (`BUSY/LOCKED/FULL/IOERR` от allowlist-а на 9Д.2) цикълът спира и повтаря в следващия; всичко останало (повреда, не-SQLite) се хвърля нагоре, както досега (fail-closed).
- **Неясна оценка не сваля блока.** Блокът се маха само при пълноценна оценка, която вече не съдържа профила; `assess_failed:*` и `ledger_unreadable` го запазват.
- **`authStore.getSession()` / `touchSession()`** (`toSessionSnapshot`): нова опция `isProfileBlockedByDeletionHistory` — сесията се отказва **веднага**, независимо дали редът в `account_sessions` е отнет. Проверката е само в паметта (без заявка). Покрива HTTP, нови WebSocket връзки и подновяване; живите WS връзки се затварят при блокирането.
- **`server/src/index.ts`:** `refreshProfileDeletionHistory` вика `enforcer.apply(assessment)`; блокът се ползва и от login gate-а (както досега). Интервалът е `PROFILE_DELETION_HISTORY_INTERVAL_MS` (по подразбиране 60 s; само за тестове).
- **`sqliteErrorDiagnostics`:** нова операция `profileDeletionHistory.revokeSessions` (допуска `busy/locked/full/ioerr`; действие `skipped_until_next_cycle`) — само броячи/логове.

## Гаранции

| Изискване | Как |
|---|---|
| Блокиране на достъпа | блок в паметта веднага; `getSession`/`touchSession`/login; затваряне на WS |
| Надеждно отнемане | `pending` + повторение всеки цикъл до успех |
| Автоматично довършване при грешка | допустима грешка → следващ цикъл; без рестарт |
| Идемпотентност | `UPDATE … WHERE revoked_at IS NULL`; повторните цикли не затварят връзки и не променят нищо |
| Възстановяване след рестарт | множеството се изчислява наново от базата + регистъра при старт (преди `listen`); сесиите се отнемат; допустима грешка при старт вече не срива процеса |
| Без заобикаляне през HTTP/WS | всички пътища за сесия минават през `toSessionSnapshot` |
| Неясен резултат | блокът остава при `assess_failed`/`ledger_unreadable` и при неуспешен UPDATE |

## Тестове

`scripts/checkProfileDeletionSessionRevocationReal.ts` (17 проверки):
- **L0–L3** — възпроизвеждат риска върху старата последователност (потвърден).
- **F1–F7** — enforcer: блок веднага при BUSY, довършване и идемпотентност, неясна оценка, нетолерирана грешка (хвърля, блокът остава), няколко профила, рестарт, не засяга други профили.
- **B1–B6** — реален сървър (fault по IPC): HTTP `/api/auth/me`, нова WS връзка, login (403 `PROFILE_DELETION_SCHEDULED`), живата WS връзка се затваря; довършване без рестарт; `kill -9` по средата на чакащо отнемане → блок от първата заявка след рестарта и отнети сесии; BUSY при четене на оценката не отваря достъпа; не-блокиран профил е непокътнат.
- Мутанти (проверени): без проверката в `toSessionSnapshot` и с „винаги пълноценна оценка“ падат F1, F3–F7, B2, B4, B5.

Ограничение на частта A: старата последователност е възпроизведена като копие на логиката от `index.ts` (самата тя не е импортируема), а реалният сървър е тестван само с новия код.

## Регресии (09.12.2026, след `npm run build`)

Минават: `check:sqlite-error-resilience` (29) и `-real` (18), `checkAuthSessionRollingRenewal` (27), `checkProfileDeletion` DisasterRecovery (16), DurableCancellation (29), CommitmentGuard (17), AdminUnified (30), RecreatedProfile (9), AdminLedger (21), AdminOversight (33), LedgerArchive (20), VisibilityHttp (13), `checkAdminProfileBanAndDeleteHttpAuthorization` (126), `check:database-coordination-lock-real` (23). TypeScript (`tsconfig.json` и `tsconfig.scripts.json`) е чист.

**Две падащи проверки — причина 9Д.7, не 9Д.8:** `checkProfileDeletionCrossProcessCommitments` и секция [M] на `checkProfileDeletionRequestHttp` (40/41) стартират **два сървърни процеса върху една и съща база** („PM2 multi-instance“). От 9Д.7 вторият процес чака 20 s за координационното заключване и отказва старта (`coordination_lock_busy`). Това е умишленото поведение на 9Д.7 (един сървър на база); тестовете не бяха пускани при 9Д.7. **Адаптирани към архитектурата с един процес** (решение на собственика: един сървърен процес на SQLite база; защитата от 9Д.7 не е променяна): секция [M] на `checkProfileDeletionRequestHttp` (51/51) — [M0] втори сървър отказва, [M1–M3] (затваряне на WS, скриване/възстановяване към приятел, 401 на отнетата сесия) върху единствения процес; `checkProfileDeletionCrossProcessCommitments` (13/13) — [X0] втори сървър отказва; състезанието „заявка, приета без проверка на паметта“ се моделира с `profileDeletionRequestStore.createRequest` + отнемане на сесиите (като HTTP handler-а), а сървърът я отменя през durable протокола; добавени проверки: HTTP при чакаща Belot/Ludo маса → 409 без заявка, сесии/WS/място непокътнати. Изведен е [X4c] („A умира, B отменя“ — няма втори процес; трайността на приетата отмяна е в [X4b], която сега рестартира единствения процес). Проверката „приятелят получава hidden“ в X1e е заменена от [M2] (скриването идва от локалното прилагане в HTTP handler-а).

## Fail-closed студен старт (одобрен вариант 1)

**Рискът (възпроизведен преди поправката):** при старт блокиращото множество е празно и се пълни от първата `assess()`. При `assess_failed:*` или `ledger_unreadable` нищо не се блокира, а сървърът слуша → профил, доказан като изтрит, а в базата (restore без reconcile), получава достъп (login 200, стари сесии).

**Поправка:** `awaitReliableProfileDeletionHistoryAssessment` (`core/profileDeletionHistoryEnforcement.ts`), викана в `index.ts` преди слушането (след `initializeProfileDeletionHistory`, преди интервала):
- **Надеждна оценка** = `isAssessmentAuthoritativeForBlockedProfiles` (без `assess_failed:*`/`ledger_unreadable`). Оценка с установени блокирани профили (`verified=false`, `restoreHold`, `unreconciled_*`, `ledger_missing`…) **е надеждна**: блокът се прилага и стартът продължава **без забавяне**. Нормален старт — първият опит успява, без sleep.
- При ненадеждна оценка: асинхронно повторение с ограничен backoff 100/200/400/800/1600/2000 ms (ограничен и до остатъка), общо **до 20 s** (`PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS`, само за тестове, ≤ 20 s); преди всеки опит — повторно обвързване на регистъра, ако е `refused` (като интервалът).
- Лог на всеки опит: `[profile-deletion-history] първата оценка не е надеждна (…) — опит N, повтарям след X ms`.
- При изтичане: `[profile-deletion-history] СТАРТЪТ СЕ ОТКАЗВА: profile_deletion_history_unreliable: … (последна причина: …)` + пътят на регистъра и подсказка (reconcile преди старт) → `process.exit(1)`. Сървърът никога не слуша.
- Нетолерирана грешка от `assess`/`apply` не се маскира (фатална, както досега).
- Не се променят: restoreHold правилата, конфигурацията (`PROFILE_DELETION_LEDGER_*`), поведението на интервала/защитата при вече работещ сървър.

**Тестове** `check:profile-deletion-history-cold-start-real` (10/10): U1–U4 (функцията с фалшив часовник: надеждна оценка с блок без забавяне; backoff и възстановяване; изчерпване на 20 s и точно общо изчакване 20 s; нетолерирана грешка) и реален сървър C1–C6 — assess_failed без възстановяване (отказ, не слуша), ledger_unreadable без поправка (отказ), assess_failed с възстановяване (SQLITE_FAULT_INITIAL_RULES; блок преди слушане), ledger_unreadable с поправка по време на чакането, нормален старт с блокиран профил (без повторения), нормален старт без блок. Тестов помощник: `SQLITE_FAULT_INITIAL_RULES` във `fixtures/sqliteFaultInjection.mjs`.

**Цена:** повреден/нечетим регистър или недостъпна база при старт спира старта след 20 s (по-рано сървърът стартираше с отворен достъп). Оператор: поправи регистъра/базата; при restore — reconcile преди старт.

## Ограничения

- Отнемането по време на BUSY е синхронно до `busy_timeout` на auth връзката (5000 ms, 9Д.5Б) — при дълго заключване един цикъл може да блокира до 5 s; цикълът спира след първата допустима грешка, за да не се повтаря за всеки профил.
- Блокът е в паметта; при старт сървърът не слуша, докато няма първа надеждна оценка (виж „Fail-closed студен старт“).
- Не е deploy-нато; Linux/VPS не е проверен (не се отнася до тази промяна). Условията за deploy — по-горе.

## Условия за deploy

1. **Един сървърен процес на SQLite база** (9Д.7). PM2 cluster/multi-instance върху същата база е недопустим — вторият процес отказва старта (`coordination_lock_busy`). Старият процес трябва да е спрян преди новият да стартира (виж „първоначално внедряване“ и rollback в `stage-9d7-coordination-lock.md`).
2. **Linux не е проверен** за координационното заключване (`fcntl`) — безопасната проба на `*.coordination.lock` след deploy е описана в `stage-9d7-coordination-lock.md`; не се пуска нищо друго върху основната база.
3. **Fail-closed студен старт:** регистърът на изтриванията (`PROFILE_DELETION_LEDGER_*`) трябва да е четим при старт. Нечетим регистър или недостъпна база → отказ след 20 s (изход 1, `СТАРТЪТ СЕ ОТКАЗВА`). След restore — reconcile преди старт. PM2/Smart Deploy: очаквай ≤ 20 s забавяне само при такава повреда; нормалният старт не се забавя.
4. `PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS`, `PROFILE_DELETION_HISTORY_INTERVAL_MS` и `SQLITE_FAULT_INITIAL_RULES` са само за тестове — не се задават в production.
5. Без миграции и PRAGMA промени; rollback към стария dist е безопасен (блокът е само в паметта, няма нова схема).
6. Ръчният `sqlite3` върху основната база остава оперативен риск (не се покрива от заключването).

## Променени файлове

- нов `server/src/core/profileDeletionHistoryEnforcement.ts`;
- `server/src/db/authStore.ts` (опция + проверка в `toSessionSnapshot`);
- `server/src/index.ts` (enforcer, интервал през env);
- `server/src/diagnostics/sqliteErrorDiagnostics.ts` (нова операция);
- тест `server/scripts/checkProfileDeletionSessionRevocationReal.ts` и npm script `check:profile-deletion-session-revocation-real`.
