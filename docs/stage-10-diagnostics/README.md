# Етап 10 — диагностика

Работен клон: `wip/stage10-tournament-optimization` (запазен засега); крайният резултат е в `v2-clean-architecture` (squash от база `406c4b76`).
Състояние (10.12.2026): **10.1, 10.3 и 10.4 са завършени и одобрени; 10.2 и 10.5 са отложени; без deploy.**

## Какво е реализирано (виж пълното описание в `docs/stage-10-tournament-load.md`)

| Точка | Промяна | Файлове |
|---|---|---|
| 10.1 | Индекс за присъствие/заетост на играчите (`isProfileOnline`, `isProfileBusyInOtherBelotMatch`) — валиден по референция на `rooms`/`connections` + епоха на промените „на място“; сокетите се четат живо | `server/src/core/belotPresenceIndex.ts` (нов), `server/src/core/serverConnectionsInPlace.ts` (епоха), `server/src/index.ts` |
| 10.4 | Пропускане на дублиран snapshot commit в рамките на един tick (само при същата референция на стаята + еднакъв подпис на турнирния изглед без `serverNow`/`secondsRemaining`) | `server/src/tournament/tournamentCoordinator.ts`, `server/src/monitoring/activityCounters.ts` (`coordinatorSkippedDuplicateCommits`) |
| 10.3 | Read-only pre-check преди `BEGIN IMMEDIATE` в `expireDuePartnerInvitesAtomically` + повторна проверка в транзакцията | `server/src/db/tournamentEconomyStore.ts` |

Не са пипани: клиент, турнирни правила, финанси, миграции, PRAGMA. Точки 2 (клиентски refetch при `tournament_match_assigned`) и 5 (пакетни записи при масов старт) са **отложени** до production метрики. Ограниченията на индекса и на snapshot записа са в раздел „Ограничения“ на основния документ.

## Резултати от тестовете

| Тест | Резултат | Кога |
|---|---|---|
| `check:belot-presence-index` | 25 / 0 | 09.12 |
| `check:tournament-invite-expiry-precheck` | 15 / 0 | 09.12 |
| `check:sqlite-error-resilience-real` | 19 / 0 (адаптиран + R7b) | 09.12 |
| `tsc` (двете конфигурации) | exit 0 | 09.12 |
| `check:tournament-coordinator-cost` | 77 / 0 | 10.12 (`*.rerun-cd8f6ffb.txt`) |
| `check:sqlite-error-resilience` | 29 / 0 | 10.12 (`*.rerun-cd8f6ffb.txt`) |
| `tsc -p tsconfig.json` (build) | exit 0 | 10.12 |
| Засегнати tournament регресии | сравнени с baseline чрез `git stash`; наблюдаваните неуспехи са заварени | 09.12 |

`.tail.txt` файловете са от по-ранни пускания и не отразяват крайното състояние. Измерванията са само броячи (без benchmark-и).

## Незавършилият финал в `checkLocalTournamentBotFlow` — изяснен

- **Причина:** лимитът на теста, не дефект на Етап 10. В local test режим стаите само с ботове чакат **1500 ms** на действие (`DEFAULT_SIBLING_BOT_ONLY_ROOM_BOT_DELAY_MS`, `b1ef9096`, 25.08), а `BELOT_LOCAL_BOT_ACTION_MIN/MAX_MS` (20–60) не важат за тях. Лимитът от 30 мин е по-стар (`879b335f`, 09.08). **Увеличен е на 45 мин**; игровите таймери са непроменени. Пълният тест не е пускан след промяната.
- **Симулация** (600 мача, реалният runtime, виртуален часовник): мач медиана 14,8 мин (p90 17,2); цял турнир с 4 отбора медиана 30,4 мин (p90 34,0; max 40,0).
- **Целеви тест на финала** (полуфиналите стартират от 150:150 само във временно копие): WIP `cd8f6ffb` — финал 14,4 мин, база `406c4b76` — 13,8 мин; и двата `finished/settled`, 4 `prize_payout`, 0 активни snapshot-а. Артефакти: `final-phase/`.
- **Опит 1 (ECONNREFUSED):** настъпва около 590-ата секунда, колкото е външният лимит — вероятно timeout-ът е спрял сървъра (не е доказано).

## Секции [11]–[27] (10.12.2026, `--skip-full-bot`)

| Секция | WIP | База `406c4b76` | Бележка |
|---|---|---|---|
| [11]–[13] one-human вход | минават | минават | нужен е secret за регистрация |
| [14] човешко действие + край на мача | минава с 60 s чакане; пада с 15 s | пада с 15 s | първото действие идва след 24,2 s |
| [15]–[17] walkover | пада | пада | служебна победа вече няма |
| [17a], [17b], [18] | „минават“ | „минават“ | **не проверяват нищо** без walkover |
| [19]–[20] final walkover + settlement | не се изпълняват | не се изпълняват | недостижими |
| [21], [22], [24] reset | минават | минават | |
| [23] контролен турнир | пада | пада | очаква `finished`; статусът е еднакъв преди и след reset |
| [25]–[27] production safety | минават | минават (оригиналният тест) | |

**Остаряло в самия тест** (заварено; технически дълг в `docs/tech-debt-tournament-tests.md`):

1. Не подава `EMAIL_VERIFICATION_CODE_SECRET`/`PASSWORD_RESET_RATE_LIMIT_SECRET` → оригиналът спира на [11] на двата клона.
2. [14] чака 15 s, а `START_COUNTDOWN_MS` е 20 s от `330ca2f6` (27.08; преди 5 s).
3. Секция D регистрира без `visitorId` и очаква сесия веднага.
4. Секция D очаква walkover, премахнат в `330ca2f6`. Грешка в нея прекъсва и reset проверките.

Артефакти: `sections-11-27/`. `makeBotFlowDiag.mjs` прави временно копие само с настройки на теста (secret идва от env, `visitorId` + direct режим, чакане за [14] от env, секция D в отделен `try`, диагностични редове); assertions и турнирните правила не са променяни. Копието се пуска от папка с junction към `server/node_modules`; junction-ите се махат с `cmd /c rmdir`.

## Ранните опити (09.12)

Папка `docs/stage-10-diagnostics/` (сгъстени логове; без токени, бисквитки и имейли):

- `localflow.condensed.txt` — опит 1: PASS [1]–[5], после `ECONNREFUSED` и FAIL [6]–[10]
- `localflow2.condensed.txt` — опит 2: `exit=124` при 1750 s, финал в `final_in_progress`
- `checkSqliteErrorResilience.tail.txt`, `checkTournamentCoordinatorCost.tail.txt` — последните 25 реда от междинни пускания

## Забележка

Паметта (`stage10_tournament_load_analysis.md`) описва същото състояние. Логовете по-горе са исторически: пътищата и клоновете в тях са от момента на пускането.
