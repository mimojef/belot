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
- **Обхват:** history guard + потвърждение при popstate (по модела на `ensureSvaraBackGuard`); клиентът праща `source`. **Не чете `netFlags` и локален override** — не може да бъде изключен от reconnect флаговете.
- **Приемане:** Back/жест/хардуерен бутон (браузър и PWA) **никога** не праща `leave_ludo_match` без потвърждение; „Отказ“ запазва играта и вдига guard-а наново; потвърждение води до същия forfeit като сега; зрителят е непроменен; редът на popstate (image viewer, теми) е непроменен; reload не увеличава историята.
- **Тестове:** T-BG1…T-BG9.

### S1В-1 — Чернови (независима функционалност; без флаг)
- **Обхват:** `src/app/drafts/draftStore.ts` + свързване на личен и лоби чат (A§9.3). **Не зависи от `netFlags`**; работи независимо от всички reconnect механизми.
- **Приемане:** reload възстановява черновата на същия разговор за същия профил; друг профил не вижда нищо; успешно изпращане я изчиства; **закъснял callback не изтрива по-нова чернова**; смяна/изход на профил по време на изпращане не пише и не трие в чужд профил; квота/частен режим → без грешка и без промяна на сегашното поведение.
- **Тестове:** T-DR1…T-DR12.

### S1Φ — Основи (B2 + F2, без промяна на поведението)
- **Обхват:** **`netFlags`** (сървър + клиент, A§10; въвежда се тук); `ReloadGate-core` (P0, A§3); `client.abortConnecting()`; `TransportControl` (A§4); телеметрия клиент + `POST /api/net-diag/summary`; `ReconnectAdapter` интерфейс и регистър (A§6); полета в reload URL.
- **Приемане:** за **всеки** съществуващ път на `forceOfflineLobbyReload` URL и поведение са идентични на сегашните (плюс новите полета) — golden; Белот и Свара E2E зелени; `reconnectNow` е single-flight и коалесира; `abortConnecting` е адитивен; при всички флагове 0 и липсващ ендпоинт клиентът е no-op; телеметрията спазва лимитите и schema (A§11.3); `netFlags` — T-NF1…T-NF12 (вкл. атомарна подмяна на файла и защита от дублирани broadcast-и, A§10.1).
- **Тестове:** T-NF1…T-NF12, T-RG1…T-RG6, T-TC1…T-TC8, T-TL1…T-TL10.

### S1Б — Ludo контекст (флагове `ludoCtx`, `ludoLiveness`, `ludoEndResolve`) + B3
- **1Б-1 Политика и UI** (A§7.1) · **1Б-2 Liveness** (A§7.2) · **1Б-3 Край на мач / B3** (A§8) · **1Б-4 Retry** (A§7.3).
- **Приемане:** при прекъсване на WS в Ludo мач няма reload; бордът не мига и остава монтиран; снапшотът е авторитетен, ревизията не отива назад;
  `ludo_match_not_found` **никога** не показва „приключила“ без `ended` (B3 или списък); `unresolved` е ясно различим; B3 е read-only, с права по ростера, еднакъв `unknown`, rate limit,
  без изтичане; никакъв `ludo_reclaim_request` не се праща автоматично; ≥2 неуспешни опита → втори бутон „Презареди“; правилата за bot takeover са непроменени.
- **Тестове:** T-LC1…T-LC10, T-LV1…T-LV9, T-ER1…T-ER12.

### S1В-2 — Лоби reconcile и Retry (флагове `lobbyReconcile`, `lobbySoftRetry`)
- **Приемане:** `stale` от лоби контекст не презарежда; `reconcile` с дълбочина по видимо отсъствие (A§9.1); черновата и отвореният чат са запазени; Retry = `reconnectNow`, без reload; блокиращият екран → лента; Белот `active_room` непроменен.
- **Тестове:** T-LB1…T-LB9 (обновява `[S3]` само за `lobby`).

### S1В-3 — Първо свързване (флаг `firstConnectNoReload`)
- **Приемане:** няма `via=ws`/`via=health` след успешно първо свързване; засяга само `lobby-reconnect && !hasGameServerConnectedOnce`; пътят на Белот непроменен.
- **Тестове:** T-FC1…T-FC5.

### S2А — Политика на ReloadGate (флаг `reloadPolicy`)
- **Приемане:** dirty блокира автоматичен reload; loop guard ≤3/10 мин; lease ≤1/мин между табове; отлагане до чисто състояние; `user_confirmed` работи; Белот/Свара (без доставчици) → `reload` както сега.
- **Тестове:** T-RP1…T-RP9.

### S2Б — ConnectionSupervisor (флагове `supervisor`, `wakeObserve`, `wakeAct`)
- **Приемане:** watchdog прекъсва висящ `CONNECTING` (начална стойност 8–10 s); backoff с jitter и нулиране при стабилност; няма опити офлайн/скрито; wake сигнали се коалесират; `wakeObserve` не действа; **няма постоянен 1 s таймер**; единствен собственик на цикъла (I-4).
- **Тестове:** T-SV1…T-SV12.

### S2В — PWA безопасност (флаг `pwaSafe`)
- **Приемане:** `onNeedReload` минава през `ReloadGate`; опитът за прилагане не тръгва на всяко WS съобщение; dirty-aware; без втори таб да презарежда игра (D10).
- **Тестове:** T-PW1…T-PW6 (разширява `checkPwaAutoUpdate`).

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
| T-LB7 | Открит личен чат: gap-closing fetch след reconnect | E |
| T-LB8 | Белот `active_room` непроменен (`checkActiveRoomSoftReconnect*`) | I |
| T-LB9 | Флаг 0 → сегашното | U |
| T-FC1…5 | Първо свързване: провал → успех без reload; Белот резервен път непроменен; всички комбинации в таблица на решенията | U |
| T-RP1…9 | Dirty блокира/отлага; loop guard; lease между 2 таба; `user_confirmed`; Белот/Свара → reload; чист момент (скрита страница) | U/E |
| T-SV1…12 | Watchdog; backoff; нулиране; офлайн/скрито; coalescing на wake сигнали; `wakeObserve` без действие; няма 1 s таймер; единствен собственик | U/E |
| T-PW1…6 | `onNeedReload` през ReloadGate; без apply на всяко съобщение; втори таб не презарежда игра; dirty | U/E |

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

### 3.4 Golden за Белот/Свара
Таблици на всички комбинации на `decideSocketCloseAction`, `decideSocketOpenAction`, `shouldOfflineRecoveryForceLobbyReload`,
`decideSoftReconnectAfterConnected`, `decideSoftReconnectOutcome`, снети **преди** промяната и сравнявани след всеки подетап.

### 3.5 Реални устройства (Е3; смоук по един Android и един iOS и при G1/G2)
Заспиване на екрана ≥5 мин и ≥30 мин; смяна Wi-Fi ↔ мобилна; самолетен режим; тунел/слабо покритие; PWA и браузър, два таба;
Back/жест по време на Ludo мач; писане в личен чат при прекъсване; връщане от друго приложение; рестарт на backend (стейджинг/локален).
Записва се наблюдаваното (`hid`, `conn`, видимо време) — това също валидира H1–H5.

## 4. Deploy зависимости (FE/BE) и ред

| Група | Ред | Защо |
|---|---|---|
| G1 | **B1** → проверка → **F1** | F1 праща `source`; стар backend го игнорира, но логовете се появяват едва с B1 |
| G2 | **B2** → проверка → **F2** | F2 праща телеметрия/B3 заявки; при липса те са no-op/fallback |
| G3 | **F3** | само frontend |
| G4 | **F4** | само frontend |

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
