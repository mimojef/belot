# Етап 9Д.5 — блокиращо SQLite изчакване на главната нишка

Състояние: **завършен** (09.12.2026), комитнат и push-нат във `v2-clean-architecture`; **не е deploy-нат**. База: HEAD `163c059d`. Останалите блокиращи връзки са запазени за евентуален 9Д.5Б след мониторинга.

## Обхват (одобрен)

Само `muteExpirySweep` (`topicModerationStore`). Не са променяни другите `busy_timeout` настройки, нито 0-връзките на игровите и финансовите store-ове (защитите от 9Д.2–9Д.4 разчитат на бърз отказ). Не е започнат 9Д.6.

## Инвентар (по код, без нови измервания)

| Клас | Връзки | Решение |
|---|---|---|
| `muteExpirySweep` (5 s + при старт): безусловен `BEGIN IMMEDIATE`, timeout 5000 | `topicModerationStore` | **поправено в 9Д.5** |
| Записи по заявка (auth `touchSession`, чат/теми, кампании, VIP/монети/подаръци/плащания, профили) | ≈40 файла с `PRAGMA busy_timeout = 5000` | непроменени → евентуален 9Д.5Б (изисква преглед на всяко място) |
| Периодични задачи, пишещи само при работа (`campaignScheduler` 15 s, изтриване на профили 30–60 s, `topicInactivity` 1 h, файлове 5 min, `campaignArchival` 5 min) | 5000 | нисък риск; непроменени (класификация по прочит на кода) |
| Турнирен scheduler/coordinator/economy | timeout 0 (няма PRAGMA, node по подразбиране 0) | не са източник на блокиране (виж „Находка“) |
| Вече кратки | `voiceChatStore` 200 ms, `siteVisitStore` batch 200 ms | без промяна |
| Игрови и финансови връзки (Белот/Човече snapshot, `matchEconomyStore`, `ludoEconomyStore`, `tournamentEconomyStore`, `playerProgressStore`, `tableExitPenaltyStore`…) | timeout 0 | без промяна |

## Реализация

- `db/sqliteBusyTimeout.ts` — `withBusyTimeout(db, ms, restoreMs, context, failStop, fn)`: timeout само за един синхронен блок, възстановяване във `finally`. Провал на възстановяването → `SqliteBusyTimeoutRestoreError` през fail-stop (не се прикрива).
- `db/sqliteSkipBackoff.ts` — неблокиращ backoff: 5 → 10 → 20 → 30 s (таван), нулиране при успех, толеранс 250 ms за неточност на таймера.
- `topicModerationStore.sweepExpiredSectionMutesBounded()` (старият `sweepExpiredSectionMutes` е непроменен — ползва се от `check:mute-end-notices`):
  1. цялата операция е с `busy_timeout = 0` (възстановява се на 5000);
  2. **pre-check** без транзакция (в WAL няма BUSY) → `{status:'idle'}`, write lock не се докосва;
  3. `BEGIN IMMEDIATE`, **повторна проверка** на изтеклите редове вътре в транзакцията, същото тяло като преди (точен `DELETE`, `INSERT OR IGNORE` по `end_key`); срокът на наказанията не се променя;
  4. `rollbackAfterFailure` / `commitTransaction` от `sqliteTransactionGuard` (ROLLBACK само при отворена транзакция; отворена след ROLLBACK → fail-stop);
  5. **неясен COMMIT** (`unknown`): ключовете на създадените известия се пазят в паметта; следващото извикание първо ги проверява по `end_key` — намерени → COMMIT е минал и известията се връщат за онлайн доставка (без изгубени, без дубликат); ненамерени → върнато е, операцията се повтаря. Докато проверката не успее, нов sweep не се изпълнява.
- `index.ts runMuteExpirySweep`: `shouldSkip()` → пропуск; допустима грешка (`isTolerableSqliteErrorFor('topics.muteExpirySweep')`, нова операция в `sqliteErrorDiagnostics`, видове BUSY/LOCKED/FULL/IOERR) → запис в диагностиката + `onFailure()`; **повредена база, `SqliteTransactionStillOpenError`, `SqliteBusyTimeoutRestoreError` → нагоре (фатално)**; всичко друго извън allowlist-а се логва както досега (`[mute-expiry-sweep] failed`). Логването е ограничено от `sqliteErrorDiagnostics` (един ред при начало на серия, обобщение на 60 s, един ред при възстановяване, общ лимит).
- Остава в сила: срокът на мюта се проверява при четене (`isProfileMutedInTopicsSection`) — забавено известие не променя наказанието.

## Тестове

| Скрипт | Резултат |
|---|---|
| `check:mute-sweep-busy` (store ниво, lock от отделен процес, fault injection) | 10/0: T2 (няма изтекли + lock → idle 0,4 ms), T1 (BUSY 0,2 ms, 1 известие след освобождаване, без дубликат, срокът запазен), T3 (timeout възстановен след BUSY и след успех: обикновен запис при lock чака ≈1,5 s), U1–U4 (неясен COMMIT записан/върнат, BUSY при COMMIT, грешка вътре в транзакцията), P (allowlist), H (`withBusyTimeout`), B (backoff) |
| `check:mute-sweep-busy-real` (T4: реален сървър, 6 s външен lock, изтекъл мют) | 2/0: **ping max 95 ms** (9Д.1/run7: 5754 ms); 1 неуспешен опит, 1 `failure` и 1 `recovered` ред; известието е създадено и доставено онлайн ≈2 s след освобождаване; `integrity_check=ok` |
| Мутации | A (без възстановяване на timeout) → T3+H; B (без pre-check) → T2+T1+U1; C (timeout 5000 в sweep) → T1+T3; D (без проверка на неясен COMMIT) → U1 — всички уловени |
| Регресии | `check:sqlite-error-resilience` 29/0; `check:mute-end-notices` 9/0; `tsc` чист; `check:sqlite-error-resilience-real` 18/0 (R1 ping max 39 ms при 6 s lock, R3 249 ms при 35 s lock — без изтекли мютове, не е характеризиран, не е значителен); `check:belot-fail-closed-real` 15/0 |

Бележка по теста: профилите се създават ПРЕДИ lock-а — тестовата `raw` връзка е с 5000 и иначе би чакала.

## Находка: турнирният scheduler не е източник

9Д.4 приписваше блокирането и на турнирния scheduler. Кодът не го потвърждава: връзките на scheduler/coordinator/economy са с timeout 0 и при lock отказват веднага (`[tournament-scheduler] tick failed database is locked`). След поправката на sweep-а ping max при реален 6 s lock е 95 ms, т.е. не остава значително блокиране от друг източник (сценарий без активни турнири). Единственият непряк път — `maybeActivatePendingCoPlayRestrictions` (5000, само при чакащи забрани, ≤ 1 път на 30 s) — не е упражняван; не е променян.

## Ограничения и оставащо

- Записите по заявка през връзки с 5000 (auth, плащания, кампании…) още могат да блокират до 5 s при чужд lock → решение за 9Д.5Б (преглед на всяко място, финансите и auth — отделно).
- Забавеното (при lock) известие за край на мют се доставя най-късно ≈15 s след освобождаването (backoff); офлайн профилите ги получават при свързване, както досега.
- Неясен COMMIT, чиято проверка не успее до рестарт: известията остават `pending` в базата и се доставят при следващо свързване (не се губят).
- Реалният lock в `check:belot-fail-closed-real` може да се ползва за worker пътя; не е променян в тази стъпка.
