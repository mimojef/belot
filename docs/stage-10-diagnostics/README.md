# Етап 10 — WIP handoff (преместване на друг компютър)

Клон: `wip/stage10-tournament-optimization` (временен; `v2-clean-architecture` остава на `406c4b76`).
Състояние: **WIP, не е финален, не е одобрен за merge, без deploy.**

## Какво е реализирано (виж пълното описание в `docs/stage-10-tournament-load.md`)

| Точка | Промяна | Файлове |
|---|---|---|
| 10.1 | Индекс за присъствие/заетост на играчите (`isProfileOnline`, `isProfileBusyInOtherBelotMatch`) — валиден по референция на `rooms`/`connections` + епоха на промените „на място“; сокетите се четат живо | `server/src/core/belotPresenceIndex.ts` (нов), `server/src/core/serverConnectionsInPlace.ts` (епоха), `server/src/index.ts` |
| 10.4 | Пропускане на дублиран snapshot commit в рамките на един tick (само при същата референция на стаята + еднакъв подпис на турнирния изглед без `serverNow`/`secondsRemaining`) | `server/src/tournament/tournamentCoordinator.ts`, `server/src/monitoring/activityCounters.ts` (`coordinatorSkippedDuplicateCommits`) |
| 10.3 | Read-only pre-check преди `BEGIN IMMEDIATE` в `expireDuePartnerInvitesAtomically` + повторна проверка в транзакцията | `server/src/db/tournamentEconomyStore.ts` |

Не са пипани: клиент, турнирни правила, финанси, миграции, PRAGMA. Точки 2 (клиентски refetch при `tournament_match_assigned`) и 5 (пакетни записи при масов старт) са **отложени** до production метрики.

## Резултати от тестовете (изпълнени преди прекъсването)

| Тест | Резултат |
|---|---|
| `check:belot-presence-index` | 25 / 0 неуспешни |
| `check:tournament-invite-expiry-precheck` | 15 / 0 |
| `check:tournament-coordinator-cost` (секция [10]) | 77 / 0 |
| `check:sqlite-error-resilience` | 29 / 0 (адаптиран: засява изтекла покана, иначе транзакция не се отваря) |
| `check:sqlite-error-resilience-real` | 19 / 0 (адаптиран + R7b) |
| `tsc` (двете конфигурации) | exit 0 |
| Засегнати tournament регресии | сравнени с baseline чрез `git stash`; наблюдаваните неуспехи са съществували и преди промените |

Измерено (само броячи, без benchmark-и): виж таблицата „Измерено“ в `docs/stage-10-tournament-load.md`.

## Проблем: незавършил финал в `checkLocalTournamentBotFlow`

Тестът `scripts/checkLocalTournamentBotFlow.ts --server-root=.` (реален сървър + координатор, full-bot турнир с 8 бота) **не стига до „finished+settled“**.

- **Опит 1** (лимит ~590 s): PASS [1]–[5]; турнирът стои в `semifinal_in_progress` (36 poll-а с `in_progress/in_progress`); след това `connect ECONNREFUSED 127.0.0.1:<port>` и FAIL на [6]–[10] (`expected 4 prize_payout rows, got 0`). **Причината за ECONNREFUSED не е установена** — вероятно сървърът е бил спрян от външния timeout на командата, но това не е проверено.
- **Опит 2** (лимит 1750 s, `exit=124`): PASS [1]–[5]; двата полуфинала `completed/played_with_bots`, турнирът влиза във `final_in_progress` (52 poll-а с `final:in_progress`) и до таймаута не завършва. В лога няма `tick failed`, `Unexpected`, `ECONNREFUSED`.
- **Не е установено:** дали бавният край на игрите с ботове е регресия от Етап 10 или е нормален. Скоростта на чистия HEAD **не е измерена** (около 30 мин). Затова резултатът е неубедителен — нито доказан провал, нито доказан успех.

### Как да продължиш на другия компютър

1. `git fetch && git checkout wip/stage10-tournament-optimization`; `cd server && npm ci` (ако липсва `node_modules`).
2. Пусни `npx tsx scripts/checkLocalTournamentBotFlow.ts --server-root=.` на този клон със **значително по-голям timeout** (≥ 40 мин) и запиши изхода.
3. Пусни същия тест на чист `406c4b76` (напр. `git worktree add ../belot-baseline 406c4b76`) със същия timeout — сравни времето до „finished+settled“ и дали финалът завършва.
4. Ако финалът не завършва и на двата — проблемът е предшестващ (ботовете/финалът), не от Етап 10. Ако завършва само на baseline — разгледай `tournamentCoordinator.ts` (`commitSnapshotUnlessDuplicateInTick`, особено `resolveAttendance` и `startResolvedMatchIfDue`) и индекса за присъствие (`isProfileOnline` за ботове/участници във финала).
5. Едва след това — решение за commit в `v2-clean-architecture`.

## Диагностични логове

Папка `docs/stage-10-diagnostics/` (сгъстени — еднаквите последователни редове са обединени с брояч; без чувствителни данни: няма токени, бисквитки, имейли; пътят `d:\Project\belot-v2\server` е само локален път):

- `localflow.condensed.txt` — опит 1 (вкл. ECONNREFUSED)
- `localflow2.condensed.txt` — опит 2 (`exit=124`, финал в `final_in_progress`)
- `checkSqliteErrorResilience.tail.txt`, `checkTournamentCoordinatorCost.tail.txt` — последните 25 реда от съответните тестове

## Забележка

Работното дърво на Етап 10 е само в този WIP клон. Паметта (`stage10_tournament_load_analysis.md`) описва същото състояние.
