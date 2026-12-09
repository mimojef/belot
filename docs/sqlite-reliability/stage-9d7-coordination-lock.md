# Етап 9Д.7 — координационно заключване за външните SQLite писачи

Състояние: **завършен** (09.12.2026), commit-нат и push-нат, **не е deploy-нат**. Linux остава непроверен — виж „Linux риск“ и безопасната проверка след deploy. База: HEAD `e489f3c0`. Без миграции, без промяна на PRAGMA на основната база, на backup и на deploy механизмите. Не е започнат 9Д.8.

## Проблемът

Административните скриптове пишат директно в основната база. Докато сървърът работи, това води до BUSY при сървърните store-ове (много от тях са с `busy_timeout` 0) и до пропуснати/неуспешни игрови записи (доказано в 9Д.1). Ръчният `sqlite3` е извън обхвата (виж „Ограничения“).

## Решение

Отделна малка SQLite база, само за координация — [databaseCoordinationLock.ts](../../server/src/db/databaseCoordinationLock.ts).

- **Файл:** до основната база, `<каноничната директория>/<файл>.coordination.lock` (напр. `server/database/data/belot-v2.sqlite.coordination.lock`). Ключът е каноничният път на самия DB файл (`realpath`), затова относителен път, `..`, символна връзка/junction и (на Windows/macOS) други главни/малки букви дават същото заключване. Различни DB файлове имат различни заключвания.
- **Протокол:** `BEGIN IMMEDIATE` върху lock базата, придобит **преди** какъвто и да е достъп до основната база и държан до края на процеса. Без освобождаване и повторно придобиване; без инициализация на схема (празният файл се ползва както е — докато е държан, до него стои кратък `-journal`, който следващият процес чисти). ОС освобождава заключването при излизане/срив: няма PID и stale файлове.
- **Основната база не се заключва и не се пипа** (без `locking_mode`, без PRAGMA, без промяна на backup/deploy). Затова скриптовете могат да ползват store-овете си свободно, а `VACUUM INTO` на backup-а и deploy-а не се засяга.
- **Сървър** (`server/src/index.ts`, непосредствено преди `ensureServerDatabaseReady()` — преди миграциите): при BUSY чака **асинхронно до 20 s** (проверка на всеки 100 ms, лог `[db-coordination] … изчаквам`); при изтичане или **каквато и да е друга грешка** старт не се позволява (`process.exit(1)`, лог `СТАРТЪТ СЕ ОТКАЗВА`). Няма fail-open. Заключването не се освобождава при shutdown — държи се до излизането на процеса.
- **Писачи:** отказ веднага (`waitMs=0`), изход **3** и съобщение `ОТКАЗ … coordination_lock_busy`. Без bypass флаг.
- **Грешки:** `coordination_lock_busy` (друг процес държи заключването) и `coordination_lock_error` (всичко останало — напр. липсваща директория, права, lock пътят е директория).
- **Без автоматичен chown/chmod.** Скриптовете се пускат с потребителя на сървъра.
- **Lock файлът не се трие, преименува или подменя при работа.** Няма inode таймер.

## Кой е защитен

| Участник | Защита |
|---|---|
| Сървърът (`src/index.ts`) | държи заключването през целия си живот; чака до 20 s |
| `tournament:beta-enable`, `-disable`, `-password` | заключване (паролата — преди въпроса за парола) |
| `make-admin --confirm` | заключване; без `--confirm` отваря readOnly |
| `backfill:profile-visit-links --execute` | заключване; **вече не се пуска при жив сървър**; dry-run е readOnly |
| `backfillPaymentMethodSnapshot --apply` | заключване; dry-run е readOnly (без `journal_mode`) |
| `renameCatalogBotDisplayNames --apply` | заключване; dry-run е readOnly |
| `reconcileLudoMatchWins --apply` | заключване; прегледът е readOnly |
| `lafcheRetentionCleanup` (apply **и** dry-run) | заключване — и двата режима ползват RW store-ове, които не могат да са readOnly с минимална промяна |
| `reconcile --apply` (`profileDeletionLedgerCli`/`ops:reconcile-profile-deletion-ledger`) | `live_db_refused` (като `migrate`) + заключване на целевата база |

Допълнително: `tournament:beta-status` е вече `readOnly` (нов параметър `{ readOnly: true }` на `createTournamentBetaAccessStore`: без `journal_mode`, без запис) и работи при жив сървър.

**Не се заключват (само четене или не пишат в базата):** `reconcile --verify-only`/report-only, `admin-backfill` (отваря базата readOnly, пише само JSONL регистъра), `release-restore` (пише само регистъра; вътрешната RW връзка на history guard пише в базата само при обвързване на регистър, което командата не прави), `migrate` (има собствен `live_db_refused`), `verify:profile-visit-links`, `belotHandJournalCli`, `backup:db`, `pikabg-db-backup`, `pikabg-restore`, Smart Deploy.

## Проверено в 9Д.7 (преди реализацията)

- **Dry-run и RW връзки.** Фабриките на `tournamentBetaAccessStore`, `topicMessageStore`, `topicModerationStore` изпълняват при създаване само три PRAGMA (`foreign_keys`, `journal_mode=WAL`, `busy_timeout`); всички INSERT/UPDATE са prepared statements. Измерено: `journal_mode=WAL` върху WAL база с друга отворена връзка не променя файла; върху база извън WAL режим **пише**; върху остатъчен WAL след срив (без друга връзка) отварянето и затварянето на RW връзка прави checkpoint в основния файл. Затова при минимална промяна RW dry-run режимите са преведени на readOnly (`beta-status`, `make-admin` без `--confirm`, `backfillPaymentMethodSnapshot`, `renameCatalogBotDisplayNames`); `lafche` dry-run е защитен със заключването.
- **Restore CLI:** `admin-backfill` и `release-restore` не пишат в базата; само `reconcile --apply` писа и нямаше отказ за живата база (поправено).
- **Import странични ефекти:** до реда на заключването в `index.ts` няма достъп до основната база при import (проверени top-level `await`/`new DatabaseSync`/`create*Store`); единственото top-level отваряне е `siteVisitStatsWorkerThread` (readOnly, само при стартиране на worker). Тестът B9 доказва, че при държано заключване основната база не се създава и не се мигрира.

## Оператор: ред на работа

1. `pm2 stop belot-v2-server` (и потвърждение, че процесът е спрян).
2. Писачът, с **потребителя на сървъра** (същият, с който работи PM2).
3. `pm2 start belot-v2-server`.

Не се пуска по време на deploy. Ако оператор пусне писач при жив сървър, той отказва с изход 3 и не пише нищо.

## Първоначално внедряване

- Lock файлът се създава от първия процес, който придобива заключването — нормално сървърът при първия му старт с новия `dist`. Файлът не е в backup-ите и е в `server/database/data/` (gitignored).
- **Собственик.** Ако lock файлът се създаде от друг потребител (напр. `sudo` скрипт преди първия старт), сървърът няма да може да го отвори и **няма да стартира** (`coordination_lock_error`, без fail-open). Поправка — ръчно от оператора (`chown` на lock файла към потребителя на сървъра); автоматичен chown умишлено няма. Затова: нито един писач не се пуска с `sudo`/root.
- **Разминаване на версии.** Скриптовете се изпълняват от checkout-а (`tsx`), сървърът — от `dist`. След `git pull`, но преди рестарт на сървъра, новите скриптове не са защитени (старият сървър не държи заключване). Писачи не се пускат по време на deploy.
- **Проверка след deploy** (безопасна дори ако заключването не работи): проба САМО върху lock файла — не пуска писач, не отваря основната база и не променя настройки, турнири или данни. От `server/`, със същия потребител като сървъра (без `sudo`):

  ```bash
  node -e '
  const fs = require("fs"), { DatabaseSync } = require("node:sqlite");
  const p = process.argv[1];
  if (!p.endsWith(".coordination.lock")) { console.log("ERROR: подай lock файла (*.coordination.lock), не базата"); process.exit(2); }
  if (!fs.existsSync(p)) { console.log("MISSING: lock файлът не съществува — сървърът не го е създал"); process.exit(2); }
  const db = new DatabaseSync(p);
  try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); console.log("FREE: никой не държи заключването"); process.exit(1); }
  catch (e) { if (e.errcode === 5) { console.log("HELD: заключването се държи"); process.exit(0); } console.log("ERROR: " + e.message); process.exit(2); }
  ' database/data/belot-v2.sqlite.coordination.lock
  ```

  Очаквано **при работещ сървър: `HELD` (изход 0)**. `FREE` (изход 1) при работещ сървър означава, че защитата не работи (напр. неочаквано Linux поведение) — писачи не се пускат, докато не се изясни. `MISSING`/`ERROR` (изход 2) — защита няма или няма достъп (грешен потребител/права). След `pm2 stop` очакваният резултат е `FREE`. Пробата държи заключването само за миг и пише единствено в lock файла (празен файл с кратък `-journal`); отказва, ако ѝ подадеш друг файл (напр. самата база). Проверена на Windows срещу реален процес-притежател (липсва → `MISSING`; държано → `HELD`; след прекратяване → `FREE`); на Linux — първа проверка след deploy.
- **Откат към стар `dist`.** Старият сървър не държи заключване → писачите **не са защитени**, докато не се върне новият `dist`. Lock файлът остава и е безвреден. Не се пускат писачи при стар `dist`.
- PM2: при `pm2 restart` старият процес държи заключването до излизането си; новият изчаква до 20 s. Настройките на pm2 за този app (`min_uptime`, `max_restarts`) не са проверени (няма достъп до VPS) — чакането е 20 s, т.е. много над типичния `min_uptime`, така че неуспешен старт не трябва да води до бързи рестарти.

## Linux риск

Докладът е за Windows (Node 24.22.3): BUSY, освобождаване при `SIGKILL`, единствен победител при едновременен старт, `EBUSY` при триене на държан файл. **Linux/VPS не е проверен** — няма WSL/`sqlite3` локално, няма достъп до production.

- Очаква се същото поведение (SQLite ползва `fcntl`; в repo-то има работещ прецедент — `withProfileDeletionLedgerLock`, но кратковременен).
- POSIX особеност: затварянето на **който и да е** файлов дескриптор към същия файл в същия процес сваля `fcntl` заключванията. SQLite го пази за собствените си връзки; кодът никога не отваря lock файла през `fs`.
- На Linux изтриване/преименуване на държан файл успява тихо и би разцепило взаимното изключване — затова файлът не се пипа при работа (няма inode таймер по решение).
- Мрежови файлови системи не са подходящи.
- Потвърждението на Linux е първата проверка след deploy (виж по-горе).

## Ограничения

- **Ръчният `sqlite3` остава оперативен риск** — не участва в протокола. Правило: само `sqlite3 -readonly` за справки; писане само при спрян сървър. Файлови права не се променят.
- Защитени са участниците в протокола; други писачи (ръчни, непознати) не са.
- **Един сървърен процес на база.** PM2 multi-instance (два процеса върху една база) вече не стартира: вторият чака 20 s и отказва. Две по-стари проверки моделират точно това и вече падат: `checkProfileDeletionCrossProcessCommitments` и секция [M] на `checkProfileDeletionRequestHttp` (открито в 9Д.8; адаптирани към архитектурата с един процес — виж `stage-9d8-session-revocation.md`).
- `lafcheRetentionCleanup` dry-run вече изисква спрян сървър.
- `backfill:profile-visit-links --execute` вече не може да се пусне при жив сървър (без bypass).

## Тестове

`npm run check:database-coordination-lock-real` — `scripts/checkDatabaseCoordinationLockReal.ts` (23 проверки, реални процеси; помощник `scripts/fixtures/coordinationLockHolder.ts`):
- **A1–A11 (модул):** уникален ключ, BUSY между процеси, каноничен път (относителен/`..`/junction/регистър), различни DB файлове, основната база е свободна за четене и запис, `SIGKILL`, повторно придобиване в същия процес, асинхронно чакане (event loop не се блокира), изтичане на чакането, грешка при придобиване, липсваща директория.
- **B1–B12 (реален сървър в изолирано копие):** сървърът държи заключването; всичките 10 писачески режима отказват с изход 3; `reconcile --apply` (`live_db_refused`, BUSY на копие, минаване на guard-а); read-only режимите и backup (`VACUUM INTO` и `backupDatabase.ts`) работят при жив сървър; `SIGKILL` на сървъра → писач успява веднага; dry-run режимите не променят основния файл; рестарт; втори сървър при работещ първи; сървър срещу държащ писач — чака и отказва **преди** създаване/миграция на базата; освобождаване по време на чакането; грешка при придобиване (отказ на старта); едновременен старт на два сървъра (точно един е готов).
- **Тестова променлива:** `DATABASE_COORDINATION_WAIT_MS` (0–20000) само скъсява чакането на сървъра; невалидна стойност → 20000. Не удължава и не заобикаля защитата.

Всички тестове са върху Windows; Linux не е проверен.

## Променени файлове

- нов `server/src/db/databaseCoordinationLock.ts`;
- `server/src/index.ts` (придобиване преди `ensureServerDatabaseReady`);
- `server/src/db/tournamentBetaAccessStore.ts` (опция `readOnly`);
- `server/src/ops/profileDeletionRestoredDbMigrations.ts` (`assertNotLiveDatabase`), `server/src/ops/profileDeletionLedgerReconcile.ts` (guard при `--apply`);
- скриптове: `tournamentBeta{Status,Enable,Disable,Password}`, `make-admin`, `backfillProfileVisitLinks`, `backfillPaymentMethodSnapshot`, `renameCatalogBotDisplayNames`, `reconcileLudoMatchWins`, `lafcheRetentionCleanup`;
- тест, fixture и npm script `check:database-coordination-lock-real`.
