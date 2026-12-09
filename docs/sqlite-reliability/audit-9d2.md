# Етап 9Д.2 — одит на таймерите и обработчиците (SQLite грешки)

Състояние на кода: HEAD `a577fc1d` + промените от 9Д.2 (некомитнати към момента на одита).

**Метод.** Обхождане на синтактичното дърво на `server/src` (TypeScript AST, без тестовете). Намерени са 146 места:
- `setInterval`, `setTimeout`, `setImmediate`, `queueMicrotask`, `timedSetInterval`, `timedSetTimeout`, `timedTimerCallback`;
- `.on/.once('connection' | 'message' | 'close' | 'error' | 'exit' | …)`.

За всяко място е определено дали тялото на callback-а е изцяло в `try/catch`, ако трябва — едно ниво надолу, в извиканата функция. Всички места без пълна защита са проверени ръчно.

**Основни факти:**
- **Без глобални обработчици.** Сървърът няма `uncaughtException`/`unhandledRejection` handler. Синхронна грешка в таймер или обработчик спира процеса. Отхвърлен promise без наблюдател също спира процеса (Node 24 по подразбиране: `throw`).
- **Обвивките на таймерите прехвърлят грешките.** `timedSetInterval`/`timedSetTimeout` (`mainThreadTimings.timeSyncAndAsync`) и `backgroundJobMetrics.recordSync` пускат синхронните грешки нагоре. Отхвърлените promise-и също се прехвърлят нататък, нарочно.
- **Читателите не получават SQLITE_BUSY.** В WAL режим чужд писач не блокира четенето. Затова при write lock SQLITE_BUSY засяга само записите и `BEGIN IMMEDIATE`. При IOERR/CORRUPT могат да паднат и четенията.

## 1. Коригирани в 9Д.2 (некритични, безопасното продължаване е доказано)

| Място | Интервал | SQLite операция | Транзакция | След грешка |
|---|---|---|---|---|
| WS connect → `expireDuePartnerInvitesAtomicallyLocal` | всяко свързване | `BEGIN IMMEDIATE`, UPDATE на поканите, `resetFormingTeamToSolo`, event | ROLLBACK в store-а; нова проверка за незатворена транзакция (→ фатално) | Списъкът се показва без изтеклите покани (само четене, условието от приемането). Всяка мутация изпълнява изтичането сама в своята транзакция. |
| WS connect → `markPartnerLeftNoticeDelivered` / `markTournamentEconomyNoticeDelivered` | при чакащи известия | един autocommit UPDATE | — | Известието вече е изпратено и ще се изпрати пак при следващото свързване. Сумата вече е потвърдена. |
| WS connect → удостоверяване / бан / pending moderation | всяко свързване | четене (+ лениво обновяване на legacy сесия) | — | Контролиран отказ `1013` преди регистрацията. Никога не се продължава като гост. |
| WS connect → останалият bootstrap | всяко свързване | четене + горните записи | — | Отказ след закачане на close handler-а (`terminate`). Регистрацията се премахва по обичайния път. |
| `monitoringHistory.record` | 60 s | един autocommit INSERT | — | Пробата се губи, следващата идва след 60 s. |
| `monitoringHistory.purge` | 1 h | един autocommit DELETE | — | Идемпотентно. |
| `cpuIncident.purge` | 1 h | три autocommit DELETE | — | Частичното изпълнение е безвредно. |
| `refillCatalogBotWallets` | 5 мин | един autocommit UPDATE с абсолютна стойност | — | Идемпотентно, само каталожни ботове. |
| `missionRotation` | 24 h | BEGIN/COMMIT, ROLLBACK при грешка | да | Изпълнява се от първото `GET /api/missions/daily` (заварено лениво извикване). Таймерът се пренасрочва; досега спираше. |
| `supportCleanup` | 24 h + старт | BEGIN IMMEDIATE, ROLLBACK при грешка | да | Следващият ден. Идемпотентно. |

**Политика.** Толерира се само изричен allowlist от разширени кодове (BUSY, LOCKED, FULL, подбрани IOERR подтипове — виж README т. 5), и то само ако видът е разрешен за операцията. Отказът на WS връзка допуска само BUSY/LOCKED. SQLITE_ERROR, липсващ или непознат код, IOERR_DATA/CORRUPTFS, CORRUPT/NOTADB и не-SQLite грешки продължават нагоре, както досега. Няма повторни опити извън графика. Ротацията на мисиите и почистването на поддръжката проверяват `isTransaction`: отворена транзакция след ROLLBACK → фатална грешка.

## 2. Вече защитени (локален catch преди 9Д.2)

**Игрови цикли, турнири, плащания:**
- `matchmakingTick` — `processMatchmaking` има catch-all;
- `gameRuntimeTick` — `.catch` и лог;
- `tournamentScheduler.runTick`, `tournamentCoordinator.runTick`, `campaignScheduler.runTick` — catch и `logError`;
- `campaignCreditReconciliation` — catch и `lastError`;
- `heldPayoutRegistrationRetry` — `tryRecord` има catch.

**Модерация и изтриване на профили:**
- `muteExpirySweep` — catch; 5-секундното синхронно чакане е премахнато в 9Д.5 (`stage-9d5-busy-timeout.md`);
- `profileDeletionWorker`, `adminProfileDeletionRunner`, `profileDeletionCancellationFinalizer`, `profileDeletionCommitmentReconcile`.

**Почистване и пазене на данни:** чат, теми, поддръжка, прикачени файлове, приятелства, подаръци, посещения.

**Мониторинг и други:**
- `cpuForensicBucket → persistIncident` — catch;
- `spectatorVip` revalidate;
- поддръжка и проверка на мястото в журнала на Белот (async с вътрешен try).

**Обработчици:**
- WS `message` — `try/catch` → кадър `error`;
- WS `close` — `try/catch` около игровата част;
- HTTP — `.catch` → 500.

**Worker-и:** worker нишките имат собствени обработчици на `message`. Неуловена грешка в worker не спира главния процес (`worker.on('error')` → `onWorkerFailure`).

## 3. Остават необработени — рискове за следващите подетапи

| Място | Риск | Вид | Подетап |
|---|---|---|---|
| Белот, директни действия (`persistRoomSnapshot`) | fail-open | критично, игрово | 9Д.4 |
| Белот, `botReplayVote` таймер | Записът на стаята е fail-open. Четенето на баланса е извън catch. | критично, игрово | 9Д.4 |
| `processMatchmaking` (ранно удържане на залога) | Catch-all логва и продължава. Не е проверено дали всеки път на удържането затваря транзакцията си при изключение по средата. | финансово | бъдещо разследване (одит), преди или в 9Д.4 |
| Човече, `runDeadline` / `runFinishedCleanup` | `try/finally` без catch; записът е fail-open | критично, игрово, финансово | 9Д.3 |
| Свара, таймер след неуспешна системна команда | ~~не се пренасрочва~~ **потвърдено и поправено в 9Д.6** (retry с backoff, `stage-9d6-svara-timers.md`) | игрово | 9Д.6 (готово) |
| `muteExpirySweep` (`busy_timeout 5000`) | ~~Синхронно чакане до 5 s на всеки 5 s при чужд lock (ping до 5,5 s).~~ **Решено в 9Д.5:** ping 95 ms при 6 s lock. | наличност | 9Д.5 (готово) |
| `profileDeletionHistoryGuard` (60 s) → `authStore.revokeAllSessionsForProfile` | Записът е извън catch. Профилът се добавя в множеството преди отнемането на сесиите, затова при оцелял процес няма нов опит. Сега грешката спира процеса, а рестартът изпълнява проверката отново. | сигурност | **поправено в 9Д.8** (`stage-9d8-session-revocation.md`) |
| `lobbyChatPoll` / `topicMessagePoll` (1 s) | `try/finally` без catch, само четене. SQLITE_BUSY не е приложим; IOERR/CORRUPT спират процеса. | непроверено (не е доказано некритично) | бъдещо разследване |
| `runDeletedGiftItemImageReconciliation` (старт), `runCampaignArchivalJobTick` (1 h) | Четене извън catch в async функция → unhandled rejection при IOERR. | непроверено (не е доказано некритично) | бъдещо разследване |
| Fire-and-forget `void` извиквания в обработчиците (18 места: файлови операции, финализиране на изображения) | Повечето имат вътрешен catch. Не всички са доказани поотделно. | непроверено (не е доказано некритично) | бъдещо разследване |
| Админ CLI скриптове като чужди писачи | Причина за lock-а, не за срива. | операционно | 9Д.7 |

## 4. Ограничение при отказано ново свързване (Свара, Човече)

`displaceProfileConnections` се изпълнява в началото на bootstrap-а, преди SQLite операциите. Изключение има само за профил в активна игра на Белот: тогава `sendSessionInGameIfNeeded` изпраща `session_in_game` и не измества връзките.

Ако новото свързване бъде отказано заради допустима SQLite грешка (BUSY/LOCKED) в bootstrap-а, другите връзки на профила вече са затворени със `session_displaced`. Това включва Човече, Свара (местото е прехвърлено към отказаната връзка) и наблюдение. Играчът трябва да се свърже отново.

При отказ в удостоверяването (`1013`) изместване няма. При реален SQLITE_BUSY lock bootstrap-ът не отказва — минава на списък само за четене.

Поведението при изместване е заварено. Преди 9Д.2 същата грешка спираше целия процес. Reconnect и displacement архитектурата не са променяни.
