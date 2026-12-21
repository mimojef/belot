# Оптимизация на стартовия reconcile на queue залозите

Състояние: реализирано и одитирано (21.12.2026), без deploy. Базова версия: production `d666871d`.

## 1. Проблемът

След deploy на `d666871d` backend-ът приемаше заявки чак ~11 s след `pm2 restart` (nginx отчиташе
„Connection refused“). От production лога: `reconcileOrphanedQueueStakesOnBoot` 4 584 ms,
`svaraLobby.initializeRecovery` 571 ms; `[db] SQLite ready applied=0 skipped=219` — миграциите **не** са причина.

Причини (доказани върху изолирана синтетична база с production обеми — consumed 12 582,
pre-tracking 75 973, изтрит профил 1 348):

* Queue входът се дебитира под `queue:<id>`, а изплащането/връщането е под `<roomId>:vN`. Условието
  „няма refund/payout под същия scope“ никога не изключва използван вход → всички ~90 хил. исторически
  входа се сканират при всеки старт. 86% са замръзнали (pre-tracking + изтрит профил); consumed расте
  ~443/ден.
* Цената е в SQLite, не в JS: случайни четения на редове от таблицата (ред по uuid) при page cache от ~2 MB.
* Втора пълна история на boot, извън startup-timeline: `registerMissingPayoutsFromCompletionLedger`
  (линейно по броя на мачовете).

## 2. Какво е променено

| Част | Промяна |
|---|---|
| `matchEconomyStore.reconcileOrphanedQueueStakes` | Стратегия `auto` (бърз път след epoch) и `full-scan` (fallback и еталон). Докладът има `counts` (точни броячи) и `timings`. |
| Бърз път | Пълна класификация със същия код само за редове с `created_at > epoch` (единствените, за които е възможен refund). Редовете преди/на epoch се класифицират по индекси: изтрит профил, с връзка и активни ключове поотделно (с детайли), останалите се броят като `всички без връзка − пост-epoch − изключенията`. |
| `startupSqliteCache.ts` | Временен page cache 64 MiB (твърда граница 256 MiB) само за reconcile; връща се и при грешка; `PRAGMA shrink_memory`. |
| `startupTimeline.ts` | +9 стъпки (`moduleLoadAndImports`, `acquireDatabaseCoordinationLock`, `ensureServerDatabaseReady`, `initializeStoresAndGuards`, `profileDeletionHistoryStartupGate`, `reconcileLegacySoloTournamentEntriesOnBoot`, `loadPersistedServerState`, `registerHeldPayoutsForRestoredRoomsOnBoot`, `registerMissingPayoutsFromCompletionLedger`) и полета `uptimeAtSeedEndMs`, `uptimeAtListenMs`, `preSeedMeasuredMs`, `preSeedUnattributedMs`. |
| `index.ts` | Лог редът `[queue-stake-reconcile]` пази префикса и реда на старите полета; накрая е допълнен със `strategy`, `activeRooms`, `bindBackfillMs`, `queryMs`, `refundMs`, `detailedRows`, `cacheKiB` (и `fallback=` при отказ на бързия път). Нов ред `[startup-listen] uptimeAtListenMs=…` при `listen`. |

**Не е променено:** финансовата логика на рефънда (`refundParticipantScopedStake`, редът на проверките в
класификацията), обработката на consumed записите, `registerMissingPayoutsFromCompletionLedger`, мястото на
reconcile (преди `listen`).

### Промяна в `report.ambiguous`

Историческите `pre-tracking-debit` вече не са поединични елементи — само `report.counts.preTracking` (при
стратегия `full-scan` са и в списъка). Всички случаи, изискващи преглед (`deleted-profile`,
`bound-room-missing-without-completion`, `no-tracking-epoch`), са винаги пълни с детайли, а `NEEDS REVIEW`
в лога е непроменен. Единственият потребител в production код е `index.ts`.

### Формати на лога

* `[startup-timeline] {…}` — винаги валиден JSON, един ред (непроменен формат; добавени са полета).
* `[startup-listen] uptimeAtListenMs=<ms>` — отделен префикс, не е JSON.

## 3. Доказателство за финансова еквивалентност

`npm run check:queue-stake-reconcile-equivalence` — 41 проверки. Еталонът е **замразено копие на
оригиналния `matchEconomyStore.ts` от `d666871d`** (`server/scripts/fixtures/referenceMatchEconomyStore.d666871d.ts`,
sha256 на оригинала пинната в теста), без общ код с новия бърз път. Всеки сценарий се изпълнява върху три
идентични бази: еталон, вътрешния `full-scan` и `auto`. Сравняват се 9-те брояча, списъците
(`refunded`, `refundFailed`, `inActiveRoom`, `consumed`, случаите за преглед), крайното състояние на ledger-а
(вкл. `balance_after`) и портфейлите, и повторен старт.

Покрити: преди/равно/след epoch; липсващ binding; binding на друг профил; изтрити профили преди и след epoch;
активни маси по binding и по ключ; върнати и изплатени входове; граници на scope-а; провал на рефънд; 250
случайни сценария; 30 000 scope-а; fallback при грешка; кешът (връщане при грешка, невалидни лимити).
Мутационна проверка: 6 от 7 умишлени повреди чупят теста (седмата е безвредна — класификацията е обща и строга).

## 4. Одит (Opus, 21.12.2026) — констатации и действия

Финансово становище: **безопасно**. Наборът от върнати залози е идентичен с `d666871d`; няма пропуснати и
няма двойно върнати. 0 CRITICAL, 0 HIGH.

| # | Ниво | Констатация | Действие |
|---|---|---|---|
| M1 | MEDIUM | Тестовете върху компилирания сървър (`checkOrphanedQueueStakesBootStage3B1`, част [C] на `checkHeldPayoutsCrashRecoveryStage3B2`) ползват `server/dist`, който беше остарял и не съдържаше новия код. | Направен е актуален `npm run build`; двата теста са пуснати върху него: 15/15 и 29/29. **Преди deploy: build + тези два теста.** |
| M2 | MEDIUM | Еталонът `full-scan` споделяше класификацията с бързия път. | Постоянен независим еталон от `d666871d` (fixture + пинната sha256); вътрешният `full-scan` също се сверява с него. |
| L1 | LOW | Редът `listening` имаше префикса на JSON реда. | Нов префикс `[startup-listen]`. |
| L2 | LOW | `report.ambiguous` не съдържа pre-tracking елементи. | Прието; документирано (т. 2). |
| L3 | LOW | Заявките не са в обща read транзакция. | Прието: решенията за рефънд идват от една заявка; останалите влияят само на диагностичните броячи; няма конкурентни писачи при boot (9Д.7). |
| L4 | LOW | +64 MiB памет по време на reconcile; при неуспешно връщане остава. | Прието (само памет, не коректност). |
| L5 | LOW | Бързината зависи от избора на план без `sqlite_stat1`. | Прието; плановете се проверяват от теста, коректността не зависи от плана. |
| L6 | LOW | Заварено: проверката „има ли refund“ е извън транзакцията в `refundParticipantScopedStake`. | Прието; двойно кредитиране е невъзможно (`UNIQUE(room_id, profile_id, entry_type)`, rollback при грешка). |

## 5. Измервания (локално, синтетична база с production обеми)

* reconcile (медиана, `npm run measure:queue-stake-reconcile`): 1 815 ms → 680 ms (2,7×), еднакви броячи.
* Пълен старт до `listen` (warm): ~5,7 s → ~4,1 s.
* Разбивка (локално): модули 1 210 ms, store-ове 718, reconcile 529, `registerHeldPayoutsForRestoredRoomsOnBoot`
  1 200 (от които 1 193 е сканирането на completion ledger-а), неизмерено преди seed 219.
* Production е ~×2,3 по-бавен (reconcile 4 584 vs 1 981 ms локално) — очакваният production ефект е около 1,5 s
  вместо 4,6 s; това е оценка.

## 6. Условия за deploy и наблюдение

1. `npm run build`, после `check:startup-timeline`, `check:queue-stake-reconcile-equivalence` и двата теста върху
   компилирания сървър (виж M1).
2. След deploy от лога: `[queue-stake-reconcile] … strategy=fast-path … queryMs=… cacheKiB=65536` и
   `[startup-timeline] {…}` с `registerMissingPayoutsFromCompletionLedger`, `moduleLoadAndImports`,
   `initializeStoresAndGuards`. `strategy=full-scan` + `fallback=…` означава, че бързият път е отказал
   (финансово безопасно, но бавно) — да се разследва.
3. Следваща най-голяма фаза: `registerMissingPayoutsFromCompletionLedger` (расте с историята на мачовете) и
   consumed записите (~443/ден) — отделни задачи, не са включени тук.

## 7. Инструменти

* `npm run check:queue-stake-reconcile-equivalence` — доказателството (EQUIV_RANDOM_SCENARIOS, EQUIV_BIG_SCOPES).
* `npm run measure:queue-stake-reconcile` — измерване преди/след върху изолирана база.
* `scripts/explainQueueStakeReconcileQuery.mjs` — read-only EXPLAIN върху production (непроменен).
