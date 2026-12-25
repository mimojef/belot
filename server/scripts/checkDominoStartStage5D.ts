/**
 * checkDominoStartStage5D — Етап 5Д на Домино: старт на мач от чакалнята върху модула на мачовете (оркестратор + runtime + трайно хранилище + възстановяване + контролирано спиране).
 * РЕАЛНО лоби, РЕАЛНО хранилище на масите, РЕАЛЕН runtime, РЕАЛНО хранилище на мачовете върху ИЗОЛИРАНА SQLite база; фалшиво време; фалшива гласова услуга (състояние извън „процеса“);
 * ТЕСТОВИ финансови ефекти (`test_ledger` в същата транзакция) — без реални удръжки. Реалната гласова услуга е в check:domino-start-voice-stage5d, реалният сървър — в check:domino-start-real-stage5d.
 *
 *   [1]  Старт при пълна маса: автоматичен и ръчен, 2 и 4 играча — един мач, един запис, трайно потвърждение преди премахването на масата, гласът минава към мача
 *   [2]  Точно веднъж: повторена претенция, едновременни източници на старт (лоби, повторение, събуждане), един мач на профил
 *   [3]  Повторна проверка преди старта: достъп, участие в друга игра, баланс/ниво; освобождаване без наказание; недостъпен порт не освобождава никого; преграда
 *   [4]  Неуспешен и неясен COMMIT: незаписан, записан, непроверим; без втори мач; претенцията не се освобождава; изгубено известие; атомарни ефекти
 *   [5]  Срив: между чакалня и мач, в средата на мач, след краен резултат; възстановяване; рестарт на гласа
 *   [6]  Глас: между рундовете остава; край на мача — автоматично освобождаване точно веднъж; неуспешна услуга → повторение; без глас; общ лимит
 *   [7]  Готовност (startup barrier) и игрово време: до готовност няма старт; времето не тече при рестарт и при спиране
 *   [8]  Контролирано спиране: синхронно затваряне, маркери, неясен COMMIT по време на спирането, идемпотентност, много мачове
 *   [9]  Грешка в Домино не блокира другите: повреден модул, хвърлящи получатели, fail-stop без убиване на процеса
 *   [10] Модел-базиран тест: случайни действия, откази и сривове; инварианти
 *   [11] Изолация и документация
 *
 * Пускане: npm run check:domino-start-stage5d (от папка server).
 */
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { E_BUSY, E_IOERR_FSYNC, SNAPSHOT_SELECT, isSql, sqliteError } from './dominoTestFaultDb.js'
import { makeRng } from './dominoTestTable.js'
import { C, P, createStartWorld, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const startedAt = Date.now()

let passedChecks = 0
let failedChecks = 0
let assertions = 0

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void {
  assertions += 1
  assert.ok(condition, message)
}
function eq<T>(actual: T, expected: T, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

const COMMIT = /^COMMIT/
const count = (w: StartWorld, sql: string): number => Number((w.peek.prepare(sql).get() as { n: number }).n)
const snapshots = (w: StartWorld): number => count(w, 'SELECT COUNT(*) AS n FROM domino_match_snapshots')
const matchIds = (w: StartWorld): string[] => (w.peek.prepare('SELECT match_id FROM domino_match_snapshots ORDER BY rowid').all() as Array<{ match_id: string }>).map((row) => row.match_id)
const debitRows = (w: StartWorld, matchId: string): number => w.ledgerRows().filter((row) => row.match_id === matchId && row.kind === 'debit').length
const voiceStates = (w: StartWorld): Array<[string, string, number]> => [...w.voice.tables.entries()].map(([id, table]) => [id, table.status, table.releaseCalls])
const roomOf = (w: StartWorld, i: number) => w.proc.lobby.store.getRoomByProfileId(P(i))
const lastError = (w: StartWorld, i: number): string | undefined => w.framesOf(i, 'domino_error').slice(-1)[0]?.code
const noErrors = (w: StartWorld): void => { eq(w.proc.errors.map(String), [], 'no reported errors') }
const info = (w: StartWorld, matchId: string) => w.matchInfo(matchId)!

// ── [1] ─────────────────────────────────────────────────────────────────────

await check('[1] старт при пълна маса: автоматичен и ръчен, 2 и 4 играча — един мач, трайно потвърждение преди премахването на масата, гласът минава към мача', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    eq(w.readiness(), 'ready')
    ok(w.proc.module.isStartOpen())

    // Автоматичен старт, 2 играча, с глас: стартира в стъпката на последното сядане.
    const roomId = w.fillPair({ voiceEnabled: true })
    const matchId = w.activeMatchOf(1)
    ok(matchId !== null)
    eq(w.activeMatchOf(2), matchId)
    eq(w.proc.lobby.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 })
    for (const i of [1, 2]) eq(w.framesOf(i, 'domino_room_left').map((frame) => [frame.reason, frame.matchId]), [['started', matchId]], 'the participants are told which match they moved to — only after the durable write')
    const table = w.proc.store.getTableRecord(matchId!)
    ok(table.status === 'ok' && table.value !== null)
    if (table.status === 'ok' && table.value !== null) {
      eq([table.value.tableId, table.value.creatorProfileId, table.value.entryFee, table.value.capacity, table.value.turnSeconds, table.value.settings], [roomId, 'p1', 5000, 2, 5, { voiceTableId: 'vt1' }])
    }
    const players = w.proc.store.listParticipants(matchId!)
    ok(players.status === 'ok')
    if (players.status === 'ok') eq(players.value.map((player) => [player.profileId, player.committed]).sort(), [['p1', true], ['p2', true]])
    eq(w.ledgerRows().map((row) => [row.kind, row.profile_id, row.amount]), [['debit', 'p1', -5000], ['debit', 'p2', -5000]], 'the test finance effect ran in the SAME transaction as the match')
    eq(info(w, matchId!).lifecycle, 'active')
    eq(snapshots(w), 1)
    eq([...w.voice.tables.entries()].map(([id, voiceTable]) => [id, voiceTable.status, voiceTable.matchId, voiceTable.reservations, voiceTable.releaseCalls]), [['vt1', 'in_game', matchId, 1, 0]], 'the SAME voice table moved to the match: no second reservation, no release')
    eq(w.voice.seq, 1)
    eq(w.proc.comm.stats().matches, 1)

    // Ръчен старт: само създателят и само при пълна маса.
    const manual = w.fillPair({ startMode: 'manual' }, 3, 4)
    eq(w.activeMatchOf(3), null, 'a full manual table does not start by itself')
    w.start(4, manual)
    eq(lastError(w, 4), 'domino_room_not_host')
    w.start(3, manual)
    const manualMatch = w.activeMatchOf(3)
    ok(manualMatch !== null && manualMatch !== matchId)
    eq(w.activeMatchOf(4), manualMatch)
    const notFull = w.create(5, { startMode: 'manual', capacity: 4 })!
    w.join(6, notFull)
    w.start(5, notFull)
    eq(lastError(w, 5), 'domino_room_not_full')
    eq(w.activeMatchOf(5), null)

    // 4 играча, автоматичен: стартира едва при четвъртото сядане.
    const four = w.create(7, { capacity: 4 })!
    w.join(8, four)
    w.join(9, four)
    eq(w.activeMatchOf(7), null)
    w.join(10, four)
    const fourMatch = w.activeMatchOf(7)
    ok(fourMatch !== null)
    for (const i of [8, 9, 10]) eq(w.activeMatchOf(i), fourMatch)
    eq(debitRows(w, fourMatch!), 4)
    eq(snapshots(w), 3)
    eq(count(w, 'SELECT COUNT(*) AS n FROM test_ledger'), 8, 'exactly one debit per participant per match')
    eq(w.proc.module.describe().orchestrator?.started, 3)
    noErrors(w)
  } finally { w.dispose() }
})

// ── [2] ─────────────────────────────────────────────────────────────────────

await check('[2] точно веднъж: повторена претенция, едновременни източници на старт, един активен мач на профил', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    // Претенция, взета направо от хранилището; оркестраторът я получава няколко пъти.
    const manual = w.fillPair({ startMode: 'manual' })
    const claimed = w.proc.lobby.store.startRoom(C(1))
    ok(claimed.ok)
    if (!claimed.ok) return
    const orchestrator = w.proc.module.parts().orchestrator!
    w.proc.module.onStartClaimed(claimed.start)
    w.proc.module.onStartClaimed(claimed.start)
    w.proc.module.onStartClaimed(claimed.start)
    eq(snapshots(w), 1, 'a repeated claim never creates a second match')
    eq(w.ledgerRows().length, 2)
    eq(orchestrator.stats().duplicateClaims, 2)
    eq(w.proc.lobby.store.getRoomById(manual), null)
    // Повторен ръчен старт на вече стартирала маса: масата я няма.
    w.start(1, manual)
    eq(lastError(w, 1), 'domino_room_not_found')

    // Едновременни източници: докато стартът е задържан (неясен COMMIT), никой друг не получава претенция.
    w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const auto = w.fillPair({ startMode: 'auto' }, 3, 4)
    const held = w.proc.lobby.store.getRoomById(auto)!
    eq(held.startState, 'held')
    const heldMatchId = held.startMatchId!
    eq(orchestrator.kickAutoStarts(), 0, 'the wake-up does not touch a room that already has a claim')
    const retry = w.proc.lobby.store.retryAutoStart(auto)
    ok(!retry.ok && retry.code === 'domino_room_start_pending')
    w.start(3, auto)
    eq(lastError(w, 3), 'domino_room_start_pending')
    w.join(5, auto)
    eq(lastError(w, 5), 'domino_room_full')
    w.leave(4, auto)
    eq(lastError(w, 4), 'domino_room_start_pending', 'nobody leaves a room whose start is unclear')
    eq(snapshots(w), 2, 'the unclear write is durable once; nothing else was created')
    eq(w.proc.module.describe().orchestrator?.held, 1)
    w.proc.fault.clear()
    w.pump(1000)
    eq(w.proc.lobby.store.getRoomById(auto), null)
    eq(w.activeMatchOf(3), heldMatchId, 'the held claim became exactly that match')
    eq(snapshots(w), 2)
    eq(debitRows(w, heldMatchId), 2)

    // 5Е: профил с активен мач не може да създаде нова маса — отказът е още при създаването (собствената проверка в порта за участие), мачът не се засяга.
    const matchOfP1 = w.activeMatchOf(1)
    ok(matchOfP1 !== null, 'p1 is in an active match')
    const refusedCreate = w.create(1, { startMode: 'auto' })
    eq(refusedCreate, null, '5E: the active match has priority — a new table is refused at creation')
    eq(w.activeMatchOf(1), matchOfP1, 'the active match of p1 is untouched by the refused table')
    eq(snapshots(w), 2)
    // Един активен мач на профил (runtime защитата, състезание): p1 е в мач от маса 1; проверката при създаването е минала точно преди мачът му да започне → сяда в нова маса и стартът му е отказан (D1: активният мач има приоритет, без наказание).
    w.ports.skipOwnMatchCheck.add(P(1))
    const second = w.create(1, { startMode: 'auto' })!
    w.join(6, second)
    eq(w.activeMatchOf(6), null)
    ok(snapshots(w) === 2)
    eq(w.proc.lobby.store.getRoomById(second), null, 'the creator was released — the table closed')
    eq(w.framesOf(1, 'domino_room_left').slice(-1).map((frame) => frame.reason), ['released'])
    eq(w.framesOf(6, 'domino_room_left').slice(-1).map((frame) => frame.reason), ['closed'])
    eq(w.ledgerRows().length, 4, 'a refused start leaves no debit behind')
    noErrors(w)
  } finally { w.dispose() }
})


// ── [3] ─────────────────────────────────────────────────────────────────────

await check('[3] повторна проверка преди старта: освобождаване без наказание; недостъпен порт не освобождава никого; преграда; отказан ефект; отказ на порта на ефектите', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const blocked = { ok: false as const, code: 'cross_game_commitment_blocked', message: 'blocked', location: { gameType: 'belot', kind: 'active_match' } }

    // а) Участник е загубил достъпа до Домино между сядането и старта → освобождава се без наказание; масата чака и стартира, когато е пълна пак.
    const room = w.create(1, { capacity: 4 })!
    w.join(2, room)
    w.join(3, room)
    w.ports.denied.add(P(3))
    w.join(4, room)
    eq(w.activeMatchOf(1), null)
    eq(roomOf(w, 3), null)
    eq(w.framesOf(3, 'domino_room_left').map((frame) => frame.reason), ['released'])
    eq(w.proc.lobby.store.getRoomById(room)?.members.map((member) => member.profileId), ['p1', 'p2', 'p4'])
    eq(w.proc.lobby.store.getRoomById(room)?.startState, 'idle')
    eq(w.ledgerRows().length, 0, 'nothing was debited')
    eq(w.proc.failures, [room], 'the remaining participants were told the start did not happen')
    w.ports.denied.clear()
    w.join(3, room)
    ok(w.activeMatchOf(1) !== null, 'the table starts when it is full again')
    eq(w.ledgerRows().length, 4)

    // б) Участие в друга игра, възникнало между сядането и старта: освобождава се създателят → масата се затваря; несъздател → масата остава.
    const pair = w.create(5)!
    w.ports.verdicts.set(P(5), blocked)
    w.join(6, pair)
    eq(w.activeMatchOf(5), null)
    eq([w.framesOf(5, 'domino_room_left').map((frame) => frame.reason), w.framesOf(6, 'domino_room_left').map((frame) => frame.reason)], [['released'], ['closed']])
    eq(w.proc.lobby.store.getRoomById(pair), null)
    w.ports.verdicts.clear()
    const quad = w.create(7, { capacity: 4 })!
    w.join(8, quad)
    w.join(9, quad)
    w.ports.verdicts.set(P(8), blocked)
    w.join(10, quad)
    eq(w.activeMatchOf(7), null)
    eq(w.proc.lobby.store.getRoomById(quad)?.members.map((member) => member.profileId), ['p7', 'p9', 'p10'])
    w.ports.verdicts.clear()
    w.join(8, quad)
    ok(w.activeMatchOf(7) !== null)
    eq(w.ledgerRows().length, 8)

    // в) Недостъпен порт (хвърля или „недостъпно“): НИКОЙ не се освобождава; претенцията пада; автоматичното повторение стартира, когато портът отговори пак.
    w.proc.errors.length = 0
    const unavailable = w.create(11)!
    w.ports.verdicts.set(P(11), 'throw')
    w.join(12, unavailable)
    eq(roomOf(w, 11)?.id, unavailable)
    eq(roomOf(w, 12)?.id, unavailable)
    eq(w.proc.lobby.store.getRoomById(unavailable)?.startState, 'idle')
    eq(w.framesOf(11, 'domino_error').map((frame) => frame.code), ['domino_start_unavailable'])
    eq(w.proc.errors.length, 1, 'the throwing port is reported once')
    w.pump(1000)
    eq(w.proc.errors.length, 2, 'the retry re-asks the port')
    w.ports.verdicts.set(P(11), { ok: false, code: 'cross_game_check_unavailable', message: 'unavailable' })
    w.pump(2000)
    eq(w.activeMatchOf(11), null)
    eq(w.proc.lobby.store.getRoomById(unavailable)?.members.length, 2, 'nobody was released on incomplete information')
    w.ports.verdicts.clear()
    w.pump(5000)
    const recovered = w.activeMatchOf(11)
    ok(recovered !== null && recovered === w.activeMatchOf(12))
    eq(debitRows(w, recovered!), 2)
    eq(snapshots(w), 3)
    w.proc.errors.length = 0

    // г) Преграда за платени мачове (verdict `domino_paid_matches_unavailable`): не се освобождава никого и не се повтаря.
    const gated = w.create(13)!
    w.ports.verdicts.set(P(13), { ok: false, code: 'domino_paid_matches_unavailable', message: 'gate' })
    w.join(14, gated)
    eq(w.proc.lobby.store.getRoomById(gated)?.members.length, 2)
    eq(w.proc.module.describe().orchestrator?.autoRetryTimers, 0, 'no retry timer for a closed gate')
    w.ports.verdicts.clear()
    w.pump(60_000)
    eq(w.activeMatchOf(13), null, 'no hidden retry')
    // създателят може да стартира наново ръчно само при ръчен режим; автоматичната маса чака следващото действие (напр. изход и ново сядане)
    w.leave(14, gated)
    w.join(14, gated)
    ok(w.activeMatchOf(13) !== null)

    // д) Отказан ефект на старта (недостатъчен баланс в бъдещия порт): нищо не е записано, откат на цялата транзакция, не се повтаря сляпо.
    const refusing = w.create(15)!
    w.effects.mode = 'effect-throws'
    w.join(16, refusing)
    eq(w.activeMatchOf(15), null)
    eq(w.ledgerRows().filter((row) => row.profile_id === 'p15').length, 0, 'the effect was rolled back with the match')
    eq(snapshots(w), 5 - 1)
    eq(w.proc.lobby.store.getRoomById(refusing)?.startState, 'idle')
    eq(w.framesOf(15, 'domino_error').slice(-1).map((frame) => frame.code), ['domino_start_unavailable'])
    eq(w.proc.module.describe().orchestrator?.autoRetryTimers, 0, 'a deterministic refusal is not retried blindly')
    w.proc.errors.length = 0
    w.effects.mode = 'ok'
    // ръчно ново действие: излизане и сядане отново → старт
    w.leave(16, refusing)
    w.join(16, refusing)
    ok(w.activeMatchOf(15) !== null)

    // е) Портът на ефектите е недостъпен → старт „недостъпен“ и автоматично повторение.
    const portDown = w.create(17)!
    w.effects.mode = 'port-throws'
    w.join(18, portDown)
    eq(w.activeMatchOf(17), null)
    eq(w.proc.lobby.store.getRoomById(portDown)?.members.length, 2)
    w.effects.mode = 'ok'
    w.proc.errors.length = 0
    w.pump(1000)
    ok(w.activeMatchOf(17) !== null, 'the retry started it')
    eq(count(w, "SELECT COUNT(*) AS n FROM test_ledger WHERE kind = 'debit'"), 2 * 6 + 4, 'exactly one debit set per match: 5 pairs and the 4-player table, none for refused attempts')
    noErrors(w)
  } finally { w.dispose() }
})

// ── [4] ─────────────────────────────────────────────────────────────────────

await check('[4] неуспешен и неясен COMMIT: незаписан, записан, непроверим; без втори мач; претенцията не се освобождава; изгубено известие; атомарни ефекти', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()

    // а) Сигурно незаписан (BUSY преди транзакцията): нищо не е записано; претенцията пада; автоматично повторение → един мач.
    w.proc.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(E_BUSY))
    const busyRoom = w.fillPair({ voiceEnabled: true })
    eq(snapshots(w), 0)
    eq(w.ledgerRows().length, 0)
    eq(w.proc.lobby.store.getRoomById(busyRoom)?.startState, 'idle', 'the table is back to waiting')
    eq(voiceStates(w), [['vt1', 'waiting', 0]], 'the voice table stays with the waiting room')
    eq(w.framesOf(1, 'domino_error').map((frame) => frame.code), ['domino_start_unavailable'])
    w.pump(1000)
    const busyMatch = w.activeMatchOf(1)
    ok(busyMatch !== null)
    eq([snapshots(w), debitRows(w, busyMatch!), voiceStates(w)], [1, 2, [['vt1', 'in_game', 0]]])

    // б) Неясен COMMIT, ЗАПИСАН: масата не се премахва, претенцията се държи, няма втори мач; след доказване — финализация.
    const unreadable = w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const writtenRoom = w.fillPair({ voiceEnabled: true }, 3, 4)
    const held = w.proc.lobby.store.getRoomById(writtenRoom)!
    eq([held.startState, snapshots(w)], ['held', 2], 'durably written, but nobody can prove it yet')
    const heldMatchId = held.startMatchId!
    eq(w.framesOf(3, 'domino_room_left').length, 0, 'the participants are NOT told the match started while it is unproven')
    eq(voiceStates(w).slice(-1), [['vt2', 'waiting', 0]], 'the voice table is not handed over before the proof')
    w.pump(20 * 60_000) // много над срока на масата (15 min): задържаната маса не изтича
    eq(w.proc.lobby.store.getRoomById(writtenRoom)?.startState, 'held')
    eq(snapshots(w), 2, 'no second match, however long the doubt lasts')
    unreadable.remaining = 0
    w.pump(20_000)
    eq(w.proc.lobby.store.getRoomById(writtenRoom), null)
    eq([w.activeMatchOf(3), snapshots(w), debitRows(w, heldMatchId)], [heldMatchId, 2, 2])
    eq(w.framesOf(3, 'domino_room_left').map((frame) => [frame.reason, frame.matchId]), [['started', heldMatchId]])
    eq(voiceStates(w).slice(-1), [['vt2', 'in_game', 0]])

    // в) Неясен COMMIT, НЕЗАПИСАН: доказано незаписан → претенцията се освобождава, нищо не е записано (ефектите са върнати), автоматично повторение с НОВ matchId.
    const unreadableLost = w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    const lostRoom = w.fillPair({}, 5, 6)
    const lostClaim = w.proc.lobby.store.getRoomById(lostRoom)!.startMatchId!
    eq(w.proc.lobby.store.getRoomById(lostRoom)?.startState, 'held')
    eq([snapshots(w), w.ledgerRows().filter((row) => row.match_id === lostClaim).length], [2, 0])
    unreadableLost.remaining = 0
    w.pump(600)
    eq(w.proc.lobby.store.getRoomById(lostRoom)?.startState, 'idle', 'the proof arrived by the runtime notification (0,5 s) — before the 2 s fallback poll could have decided')
    w.pump(5000)
    const afterLoss = w.proc.lobby.store.getRoomById(lostRoom)
    eq(afterLoss === null ? 'started' : afterLoss.startState, 'started' as string, 'the retry already started the table')
    const lostMatch = w.activeMatchOf(5)
    ok(lostMatch !== null && lostMatch !== lostClaim, 'a proven-unwritten start never reuses its matchId')
    eq([snapshots(w), debitRows(w, lostMatch!), w.ledgerRows().filter((row) => row.match_id === lostClaim).length], [3, 2, 0])
    eq(w.framesOf(5, 'domino_error').map((frame) => frame.code), ['domino_start_unavailable'])

    // г) Изгубено известие на runtime: опресът на задържаните претенции решава по състоянието на runtime — записан
    w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const orchestrator = w.proc.module.parts().orchestrator!
    const original = orchestrator.onNotification
    const dropped: string[] = []
    orchestrator.onNotification = (note) => { dropped.push(note.kind) }
    const lostNoteRoom = w.fillPair({}, 7, 8)
    eq(w.proc.lobby.store.getRoomById(lostNoteRoom)?.startState, 'held', JSON.stringify([w.proc.module.describe().orchestrator, w.frames(7).map((frame) => [frame.type, frame.code]), w.proc.errors.map(String)]))
    w.proc.fault.clear()
    w.pump(10_000)
    eq(w.proc.lobby.store.getRoomById(lostNoteRoom), null, 'the poll proved the written match and finalized the claim')
    ok(w.activeMatchOf(7) !== null)
    ok(dropped.includes('match-started'), 'the notification really was lost')
    eq(w.proc.module.describe().orchestrator?.heldStarted, 2)

    // д) Изгубено известие, но мачът е ДОКАЗАНО незаписан → опресът освобождава задържането (след проверка в хранилището).
    orchestrator.onNotification = (note) => { dropped.push(note.kind) }
    const unreadableLost2 = w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    const lostNoteRoom2 = w.fillPair({}, 9, 10)
    eq(w.proc.lobby.store.getRoomById(lostNoteRoom2)?.startState, 'held')
    unreadableLost2.remaining = 0
    w.pump(15_000)
    ok(dropped.includes('match-start-failed'), 'the failure notification was lost too')
    ok(w.activeMatchOf(9) !== null, 'after the release the retry created exactly one match')
    eq(snapshots(w), 5)
    orchestrator.onNotification = original

    // ж) Два старта в ЕДИН цикъл на event loop-а: бюджетът на трайните записи е мек и на цикъл → вторият е `overloaded` (нищо не е записано) и се повтаря със следващия цикъл, не след секунда.
    {
      const limited = createStartWorld({ ledger: true, limits: { runtime: { maxPersistedWorkMsPerTurn: 1, maxPersistedClientWorkMsPerTurn: 1 } } })
      try {
        limited.boot()
        const first = limited.create(21)!
        const second = limited.create(23)!
        limited.connect(22)
        limited.connect(24)
        limited.proc.lobby.handle(C(22), { type: 'join_domino_room', roomId: first } as never, false)
        limited.proc.lobby.handle(C(24), { type: 'join_domino_room', roomId: second } as never, false) // без граница на цикъл между двете
        eq([limited.proc.module.describe().orchestrator?.aborted, limited.proc.module.describe().orchestrator?.autoRetryTimers, limited.activeMatchOf(23)], [1, 1, null], 'the second start of the same turn was overloaded: nothing written, a retry is armed')
        limited.pump(100)
        ok(limited.activeMatchOf(21) !== null && limited.activeMatchOf(23) !== null, 'both tables started; the overloaded one on the next turn')
        eq(snapshots(limited), 2)
        eq(limited.ledgerRows().length, 4)
      } finally { limited.dispose() }
    }

    // е) Всички атомарни: за всеки мач в базата — точно по един дебит на участник; за отхвърлени/изгубени опити — нито един.
    for (const matchId of matchIds(w)) eq(debitRows(w, matchId), 2)
    eq(count(w, "SELECT COUNT(*) AS n FROM test_ledger WHERE kind = 'debit'"), 10)
    eq(w.proc.module.describe().orchestrator?.liveClaims, 0)
    noErrors(w)
  } finally { w.dispose() }
})

// ── [5] ─────────────────────────────────────────────────────────────────────

const dueOf = (w: StartWorld, matchId: string): number => {
  const state = w.proc.module.parts().runtime!.getMatchStateCopy(matchId)!
  const timing = state.timing!
  return timing.kind === 'turn' ? timing.deadlineAt : timing.endsAt
}

await check('[5] срив: между доказания COMMIT и финализацията, в средата на мач, след краен резултат, при чакаща маса; възстановяване и рестарт на гласа', () => {
  // а) Срив между трайния запис на мача и финализацията на претенцията (прозорецът „чакалня → мач“).
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
      w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
      const room = w.fillPair({ voiceEnabled: true })
      const claimId = w.proc.lobby.store.getRoomById(room)!.startMatchId!
      eq(voiceStates(w), [['vt1', 'waiting', 0]], 'the voice row is still "waiting": the process dies before the hand-over')
      w.crash()
      w.clock.value += 3_600_000 // час престой
      w.restart()
      eq(w.bootVoice(), { released: [], retained: ['vt1'] }, 'the live match keeps its voice table even though its voice row was still waiting')
      eq(voiceStates(w), [['vt1', 'in_game', 0]])
      w.boot()
      eq(w.readiness(), 'ready')
      eq(w.activeMatchOf(1), claimId)
      eq([info(w, claimId).lifecycle, info(w, claimId).revision], ['active', 2], 'restored with the compensated downtime (revision + 1)')
      eq(w.proc.lobby.store.getRoomById(room), null, 'waiting rooms do not survive a restart')
      eq([w.voice.seq, snapshots(w), debitRows(w, claimId), w.proc.comm.stats().matches], [1, 1, 2, 1], 'no second reservation, one match, one debit set')
      eq(w.proc.comm.resolveVoiceSeat('p1', { voiceTableId: 'vt1', phase: 'in_game', privateRoomId: null, serverRoomId: claimId }).relation, 'player', 'the restored match resolves seats')
      eq(w.proc.module.describe().orchestrator?.recovered, 1)
      noErrors(w)
    } finally { w.dispose() }
  }
  // б) Срив в средата на мач: възстановяване, гласът се пази, рестартът на гласа не го освобождава.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({ voiceEnabled: true })
      const matchId = w.activeMatchOf(1)!
      w.pump(7000)
      w.crash()
      w.clock.value += 600_000
      w.restart()
      eq(w.bootVoice().retained, ['vt1'])
      w.boot()
      eq([info(w, matchId).lifecycle, w.proc.module.describe().recovery?.recovered, voiceStates(w)], ['active', 1, [['vt1', 'in_game', 0]]])
      w.playToEnd(matchId)
      eq(voiceStates(w), [['vt1', 'released', 1]], 'the restored match still releases its voice exactly once at the end')
      noErrors(w)
    } finally { w.dispose() }
  }
  // в) Срив между записания краен резултат и освобождаването на гласа: боот го освобождава, точно веднъж; мачът не се възстановява; резултатът остава.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({ voiceEnabled: true })
      const matchId = w.activeMatchOf(1)!
      const orchestrator = w.proc.module.parts().orchestrator!
      const original = orchestrator.onNotification
      orchestrator.onNotification = (note) => { if (note.kind !== 'match-finished') original(note) } // процесът „умира“, преди да чуе края
      w.playToEnd(matchId)
      eq(voiceStates(w), [['vt1', 'in_game', 0]], 'the final result is durable, the voice is not yet released')
      eq(w.activeMatchOf(1), null, 'the participants are no longer committed')
      const stored = w.proc.store.getMatchResult(matchId)
      ok(stored.status === 'ok' && stored.value !== null)
      w.crash()
      w.restart()
      eq(w.bootVoice(), { released: ['vt1'], retained: [] }, 'a finished match is not restored: the common boot releases its table')
      eq(voiceStates(w), [['vt1', 'released', 1]], 'released exactly once')
      w.boot()
      eq([w.proc.module.describe().recovery?.total, w.proc.comm.stats().matches, w.proc.module.describe().orchestrator?.finished], [0, 0, 0], 'nothing to restore, no repeated end')
      const result = w.proc.store.getMatchResult(matchId)
      eq(result.status === 'ok' ? result.value?.matchId : null, matchId, 'the final result is intact')
      const unseen = w.proc.store.findUnseenResults('p1')
      eq(unseen.status === 'ok' ? unseen.value.length : -1, 1, 'the absent player still has an unseen result for the 5E flow')
      eq(w.ledgerRows().filter((row) => row.kind === 'payout').length, 1, 'the payout effect ran once, in the transaction of the final move')
    } finally { w.dispose() }
  }
  // г) Срив при чакаща маса (без мач): боот освобождава гласа; нищо не е записано.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.create(1, { voiceEnabled: true, capacity: 4 })
      eq(voiceStates(w), [['vt1', 'waiting', 0]])
      w.crash()
      w.restart()
      eq(w.bootVoice(), { released: ['vt1'], retained: [] })
      w.boot()
      eq([snapshots(w), w.ledgerRows().length, voiceStates(w)], [0, 0, [['vt1', 'released', 1]]])
    } finally { w.dispose() }
  }
  // д) Срив при неясен COMMIT, който е доказуемо НЕзаписан: нищо не е останало.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
      w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
      w.fillPair({ voiceEnabled: true })
      w.crash()
      w.restart()
      eq(w.bootVoice().released, ['vt1'])
      w.boot()
      eq([snapshots(w), w.ledgerRows().length, w.activeMatchOf(1)], [0, 0, null])
    } finally { w.dispose() }
  }
})

// ── [6] ─────────────────────────────────────────────────────────────────────

await check('[6] глас: между рундовете остава; край на мача — автоматично освобождаване точно веднъж; неуспешна услуга → повторение; без глас; общ лимит', () => {
  // а) Между рундовете гласът остава; краят го освобождава точно веднъж.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({ voiceEnabled: true })
      const matchId = w.activeMatchOf(1)!
      ok(w.playUntilPhase(matchId, 'round-pause'), 'the match passes through a pause between rounds')
      eq(voiceStates(w), [['vt1', 'in_game', 0]], 'between rounds the voice table stays')
      eq(w.voice.log.filter((line) => line.startsWith('matchRemoved')), [])
      eq(w.proc.comm.stats().matches, 1)
      w.playToEnd(matchId)
      eq(voiceStates(w), [['vt1', 'released', 1]])
      eq(w.voice.tables.get('vt1')?.releasedBy, 'matchRemoved')
      eq(w.voice.log.filter((line) => line.startsWith('matchRemoved')), ['matchRemoved:vt1'], 'one release call')
      eq(w.proc.comm.stats(), { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 })
      w.pump(10)
      eq([info(w, matchId).resultDelivery, w.proc.module.describe().orchestrator?.acknowledged], ['confirmed', 1], 'the durable result was acknowledged to the runtime (so the retained-match budget never fills up)')
      // Повторено известие за същия край не освобождава втори път.
      const orchestrator = w.proc.module.parts().orchestrator!
      orchestrator.onNotification({ kind: 'match-finished', matchId, instance: 1, revision: info(w, matchId).revision, result: info(w, matchId).result! })
      eq(w.voice.log.filter((line) => line.startsWith('matchRemoved')), ['matchRemoved:vt1'], 'a repeated end notification does not release twice')
      eq(w.voice.releaseCalls('vt1'), 1)
      noErrors(w)
    } finally { w.dispose() }
  }
  // б) Гласовата услуга е недостъпна в момента на края: освобождаването се повтаря до успех; успешното е едно.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({ voiceEnabled: true })
      const matchId = w.activeMatchOf(1)!
      w.voice.failMatchRemoved = 2
      w.playToEnd(matchId)
      eq(voiceStates(w), [['vt1', 'in_game', 0]], 'the service threw: the table is still active')
      eq([w.proc.comm.stats().pendingReleases, w.proc.module.describe().orchestrator?.voiceRetryArmed], [1, true])
      w.pump(1000)
      eq(voiceStates(w), [['vt1', 'in_game', 0]], 'the second attempt threw as well')
      w.pump(2000)
      eq(voiceStates(w), [['vt1', 'released', 1]], 'the third attempt released it — once')
      eq([w.proc.comm.stats().pendingReleases, w.proc.module.describe().orchestrator?.voiceRetryArmed], [0, false])
      eq(w.voice.log.filter((line) => line.startsWith('matchRemoved')), ['matchRemoved:vt1:threw', 'matchRemoved:vt1:threw', 'matchRemoved:vt1'])
      eq(w.proc.errors.length, 2, 'both failures were reported')
    } finally { w.dispose() }
  }
  // в) Играч напуска по средата на 4-местен мач: губи гласа, останалите го запазват; краят го освобождава веднъж.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const room = w.create(1, { capacity: 4, voiceEnabled: true })!
      for (const i of [2, 3, 4]) w.join(i, room)
      const matchId = w.activeMatchOf(1)!
      const runtime = w.proc.module.parts().runtime!
      const left = runtime.submitClientCommand(matchId, 'p2', { type: 'leave', matchId, playerId: 'p2' })
      eq(left.status, 'accepted')
      eq(w.voice.log.filter((line) => line.startsWith('removed:vt1:p2')), ['removed:vt1:p2:permanently_left'])
      eq(w.proc.comm.resolveVoiceSeat('p2', { voiceTableId: 'vt1', phase: 'in_game', privateRoomId: null, serverRoomId: matchId }), { relation: 'player', permanentlyLeft: true, seatConnectionId: null })
      eq(voiceStates(w), [['vt1', 'in_game', 0]])
      w.playToEnd(matchId)
      eq(voiceStates(w), [['vt1', 'released', 1]])
    } finally { w.dispose() }
  }
  // г) Маса без глас: гласовата услуга не се вика никога.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({ voiceEnabled: false })
      const matchId = w.activeMatchOf(1)!
      w.playToEnd(matchId)
      eq([w.voice.log, w.voice.tables.size, w.proc.comm.stats().matches], [[], 0, 0])
    } finally { w.dispose() }
  }
  // д) Общ лимит: изчерпан капацитет отказва нова гласова маса; мачът пази слота си (без второ резервиране); краят го връща.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.voice.capacity = 1
      w.fillPair({ voiceEnabled: true })
      const matchId = w.activeMatchOf(1)!
      eq([w.voice.active(), w.voice.seq], [1, 1], 'the hand-over did not take a second slot')
      w.create(3, { voiceEnabled: true })
      eq(w.framesOf(3, 'domino_error').map((frame) => [frame.code, frame.voiceCode]), [['domino_room_voice_unavailable', 'voice_chat_capacity_reached']])
      eq([roomOf(w, 3), w.voice.seq], [null, 1], 'no room and no extra table')
      w.playToEnd(matchId)
      eq(w.voice.active(), 0)
      const again = w.create(3, { voiceEnabled: true })
      ok(again !== null, 'the slot is free again after the match')
      eq(w.voice.active(), 1)
    } finally { w.dispose() }
  }
})

// ── [7] ─────────────────────────────────────────────────────────────────────

await check('[7] готовност (startup barrier) и игрово време: до готовност няма старт; времето не тече при рестарт', async () => {
  // а) До готовност: масата се пълни, но не стартира; ръчният старт е „недостъпен“; при готовност стартира точно веднъж.
  {
    const w = createStartWorld({ ledger: true })
    try {
      eq([w.readiness(), w.proc.module.isStartOpen()], ['initialization', false])
      const auto = w.fillPair({ startMode: 'auto' })
      eq([w.proc.lobby.store.getRoomById(auto)?.members.length, w.proc.lobby.store.getRoomById(auto)?.startState, w.proc.module.describe().orchestrator?.claims], [2, 'idle', 0], 'full, but no claim before readiness')
      const manual = w.fillPair({ startMode: 'manual' }, 3, 4)
      w.start(3, manual)
      eq(lastError(w, 3), 'domino_room_unavailable')
      w.proc.module.start()
      eq([w.readiness(), w.proc.module.isStartOpen()], ['recovering', false], 'recovering: still closed')
      w.start(3, manual)
      eq(lastError(w, 3), 'domino_room_unavailable')
      w.pump(250)
      eq(w.readiness(), 'ready')
      eq(snapshots(w), 1, 'the full auto table started when the barrier opened — once')
      eq(w.activeMatchOf(1) !== null, true)
      eq(w.activeMatchOf(3), null, 'a manual table never starts by itself')
      w.start(3, manual)
      ok(w.activeMatchOf(3) !== null)
      eq(snapshots(w), 2)
      noErrors(w)
    } finally { w.dispose() }
  }
  // б) Времето на играта не тече, докато сървърът не може да приема команди: рестарт след дълго прекъсване връща ТОЧНО оставащото време, без заместване с бот.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({})
      const matchId = w.activeMatchOf(1)!
      w.pump(3000)
      const before = { remaining: dueOf(w, matchId) - w.clock.value, control: w.proc.module.parts().runtime!.getMatchStateCopy(matchId)!.control }
      w.crash()
      w.clock.value += 3 * 3_600_000 // 3 часа сървърът е недостъпен
      w.restart()
      w.bootVoice()
      eq(w.proc.module.isStartOpen(), false, 'before start() nothing is registered: no game timer runs')
      eq(w.proc.module.parts().runtime!.getMatchInfo(matchId), null, 'the match is not even in memory before the recovery')
      w.boot()
      const after = { remaining: dueOf(w, matchId) - w.clock.value, control: w.proc.module.parts().runtime!.getMatchStateCopy(matchId)!.control }
      ok(after.remaining >= before.remaining && after.remaining <= 5000, 'after a crash the anchor is the last save: the players never lose time (and never get more than a full turn)')
      eq(after.control, before.control, 'nobody was replaced by a bot during the outage')
      noErrors(w)
    } finally { w.dispose() }
  }
  // б2) Контролирано спиране: котвата е  → оставащото време е ТОЧНО същото след рестарта.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({})
      const matchId = w.activeMatchOf(1)!
      w.pump(3000)
      const remaining = dueOf(w, matchId) - w.clock.value
      await w.stop()
      w.crash()
      w.clock.value += 3 * 3_600_000
      w.restart()
      w.bootVoice()
      w.boot()
      eq(dueOf(w, matchId) - w.clock.value, remaining, 'after a controlled stop the players have EXACTLY the time they had')
      eq(w.proc.module.parts().runtime!.getMatchStateCopy(matchId)!.control, { p1: 'human', p2: 'human' } as never, 'nobody was replaced by a bot')
    } finally { w.dispose() }
  }
  // в) Спиране: приемът се затваря и времето се замразява СИНХРОННО; после времето не тече.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.fillPair({})
      const matchId = w.activeMatchOf(1)!
      const room = w.fillPair({ startMode: 'manual' }, 3, 4)
      w.pump(2000)
      const frozen = JSON.stringify(w.proc.module.parts().runtime!.getMatchStateCopy(matchId))
      const revision = info(w, matchId).revision
      const stopping = w.proc.module.stop() // синхронната първа стъпка; цикли още няма
      eq([['stopping', 'stopped'].includes(w.readiness()), w.proc.module.isStartOpen()], [true, false], 'the start barrier closes in the same step')
      w.start(3, room)
      eq(lastError(w, 3), 'domino_room_unavailable', 'a start during the stop is refused')
      w.clock.value += 2 * 3_600_000
      w.pump(10_000)
      await Promise.resolve(stopping)
      eq(JSON.stringify(w.proc.module.parts().runtime!.getMatchStateCopy(matchId)), frozen, 'no game time passed during/after the stop')
      eq(info(w, matchId).revision, revision)
    } finally { w.dispose() }
  }
})

// ── [8] ─────────────────────────────────────────────────────────────────────

await check('[8] контролирано спиране: синхронно затваряне, маркери, неясен COMMIT по време на спирането, идемпотентност, много мачове, рестарт по котва', async () => {
  // а) Маркери за всички активни; идемпотентност; рестарт по котвата stoppedAt.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      for (let i = 0; i < 6; i += 1) w.fillPair({ voiceEnabled: i % 2 === 0 }, 2 * i + 1, 2 * i + 2)
      eq(snapshots(w), 6)
      w.pump(1500)
      const first = w.proc.module.stop()
      const second = w.proc.module.stop()
      ok(first === second, 'a repeated stop returns the same promise')
      const report = await w.stop()
      ok(report !== null)
      eq([report!.status, report!.marked, report!.active, report!.timedOut], ['complete', 6, 6, false])
      for (const matchId of matchIds(w)) {
        const loaded = w.proc.store.loadMatch(matchId)
        ok(loaded.status === 'loaded' && loaded.snapshot.stoppedAt !== null, 'every active match has the stop marker')
      }
      eq(w.proc.module.describe().state, 'stopped')
      w.crash()
      w.restart()
      w.bootVoice()
      w.boot()
      const anchors = (w.proc.module.describe().recovery?.matches ?? []).map((match) => match.anchor)
      eq([anchors.length, [...new Set(anchors)]], [6, ['stopped-at']], 'every match is restored by the graceful-stop anchor')
      eq(w.voice.count('in_game'), 3, 'the three voiced matches kept their tables')
    } finally { w.dispose() }
  }
  // б) Неясен COMMIT на старта по време на спирането: settleForStop го доказва; претенцията се финализира; никакъв втори мач.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1 })
      w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
      const room = w.fillPair({ voiceEnabled: true })
      eq(w.proc.lobby.store.getRoomById(room)?.startState, 'held')
      const report = await w.stop()
      eq([report?.status, snapshots(w), w.proc.lobby.store.getRoomById(room), voiceStates(w)], ['complete', 1, null, [['vt1', 'in_game', 0]]], 'the unclear start was proven while stopping: finalized, handed over, marked')
      eq(debitRows(w, matchIds(w)[0]!), 2)
    } finally { w.dispose() }
  }
  // в) Неясен COMMIT, който не може да се докаже до края на времето: спирането е ограничено, не хвърля; рестартът възстановява записания мач.
  {
    const w = createStartWorld({ ledger: true, limits: { shutdown: { maxStopMs: 400 } } })
    try {
      w.boot()
      w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
      w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
      const room = w.fillPair({ voiceEnabled: true })
      const claimId = w.proc.lobby.store.getRoomById(room)!.startMatchId!
      const report = await w.stop()
      ok(report !== null && report.timedOut === true && report.status === 'partial', 'bounded: partial, no hang')
      w.crash()
      w.restart()
      eq(w.bootVoice().retained, ['vt1'])
      w.boot()
      eq([w.activeMatchOf(1), snapshots(w), debitRows(w, claimId), info(w, claimId).lifecycle], [claimId, 1, 2, 'active'], 'the durable match is recovered by savedAt; no second match; no lost debit')
    } finally { w.dispose() }
  }
  // в2) Спиране ПРЕДИ `listen` (SIGTERM по време на старта): възстановяването вече не се пуска.
  {
    const w = createStartWorld({ ledger: true })
    try {
      const stopping = w.proc.module.stop() // спирането е започнало (синхронната стъпка), но още не е приключило
      w.proc.module.start() // `listen` се случва по средата на спирането
      await stopping
      eq([w.proc.module.parts().recovery!.getReadiness(), w.readiness(), w.proc.module.isStartOpen()], ['initialization', 'stopped', false], 'a stop before listen is final: no recovery starts afterwards')
    } finally { w.dispose() }
  }
  // г) Претенция след спиране се отказва (модулът не стартира мачове след спиране).
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const room = w.fillPair({ startMode: 'manual' })
      const claim = w.proc.lobby.store.startRoom(C(1))
      ok(claim.ok)
      await w.stop()
      if (claim.ok) w.proc.module.onStartClaimed(claim.start)
      eq([snapshots(w), w.proc.lobby.store.getRoomById(room)?.startState], [0, 'idle'], 'the claim was returned, nothing started')
    } finally { w.dispose() }
  }
  // д) Много мачове: спирането е в ограниченото време и маркира всички.
  {
    const w = createStartWorld({ ledger: false })
    try {
      w.boot()
      for (let i = 0; i < 40; i += 1) w.fillPair({}, 2 * i + 1, 2 * i + 2)
      eq(snapshots(w), 40)
      const report = await w.stop()
      eq([report?.status, report?.marked, report?.timedOut], ['complete', 40, false])
    } finally { w.dispose() }
  }
})

// ── [9] ─────────────────────────────────────────────────────────────────────

await check('[9] грешка в Домино не блокира другите: изключен/повреден модул, хвърлящи получатели, fail-stop без убиване на процеса', async () => {
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown): void => { uncaught.push(error) }
  process.on('uncaughtException', onUncaught)
  try {
    // а) Повреден модул: лобито работи (създаване/сядане/напускане), стартът е „недостъпен“, нищо не хвърля.
    {
      const w = createStartWorld({ ledger: true })
      try {
        w.boot()
        let thrown: unknown = null
        try { w.proc.module.failStop(new Error('transaction still open')) } catch (error) { thrown = error }
        ok(thrown instanceof Error && thrown.message === 'transaction still open', 'the fail-stop error is thrown only into the failing write')
        eq([w.readiness(), w.proc.module.isStartOpen(), w.proc.module.describe().failure], ['failed', false, 'store-fail-stop'])
        let storeClosed = false
        try { w.proc.store.listActiveMatchIds() } catch { storeClosed = true }
        ok(storeClosed, 'the connection of Domino was closed (an open transaction cannot keep the shared file locked)')
        // 5Ж (решение на собственика): след fail-stop собствената връзка на Домино е затворена, но ангажиментът се доказва от НЕЗАВИСИМ четец на споделената база. ДВОЙНА повреда (и четецът е недостъпен) →
        // „недостъпно“ за ВСИЧКИ профили (fail-closed, без изключение по роля — загубилият достъп участник не се освобождава); щом четецът оздравее, профилите без мач са свободни и масите се създават.
        w.ports.readerFails = true
        eq(w.proc.commitments.find(P(1)), { status: 'unavailable' }, '5J: both sources down → unavailable')
        w.ports.noRole.add(P(9))
        eq(w.proc.commitments.find(P(9)), { status: 'unavailable' }, '5J: a profile without Domino access is NOT released while nothing can be proven')
        w.ports.noRole.delete(P(9))
        eq(w.create(1), null, '5J: a table is not opened while the check is unavailable')
        eq(lastError(w, 1), 'cross_game_check_unavailable')
        w.ports.readerFails = false
        eq([w.proc.commitments.find(P(1)), w.proc.commitments.find(P(9))], [{ status: 'free' }, { status: 'free' }], '5J: the independent reader proves that there is no match')
        ok(w.ports.readersOpened >= 1, 'the independent reader was opened on demand')
        const room = w.fillPair({ startMode: 'auto' })
        eq([w.proc.lobby.store.getRoomById(room)?.members.length, w.proc.lobby.store.getRoomById(room)?.startState], [2, 'idle'], 'the waiting-room machinery is untouched')
        const manual = w.fillPair({ startMode: 'manual' }, 3, 4)
        w.start(3, manual)
        eq(lastError(w, 3), 'domino_room_unavailable')
        w.leave(4, manual)
        eq(w.proc.lobby.store.getRoomById(manual)?.members.length, 1)
        eq(w.proc.module.restoreVoiceFromStore(), [])
        eq(await w.stop(), null)
      } finally { w.dispose() }
    }
    // б) Изключен модул (флагът): базата не се отваря.
    {
      const { createDominoMatchModule } = await import('../src/games/domino/integration/dominoMatchModule.js')
      let opened = 0
      const module = createDominoMatchModule({
        enabled: () => false,
        openStore: () => { opened += 1; throw new Error('must not open') },
        rooms: () => { throw new Error('must not be asked') },
        communication: {} as never,
        checkParticipation: () => ({ ok: true }),
        canProfileAccess: () => true,
        notifyStartFailure: () => undefined,
        scheduler: { setTimer: () => null, clearTimer: () => undefined },
        onError: () => undefined,
      })
      module.start()
      eq([module.readiness(), opened, module.isStartOpen(), module.restoreVoiceFromStore()], ['disabled', 0, false, []])
      eq(await module.stop(), null)
    }
    // в) Липсваща схема (production без миграция): модулът е „повреден“, не хвърля, процесът живее.
    {
      const { createDominoMatchStore } = await import('../src/games/domino/store/dominoMatchStore.js')
      const { createIsolatedDominoTestDb } = await import('./dominoTestDb.js')
      const { createDominoMatchModule } = await import('../src/games/domino/integration/dominoMatchModule.js')
      const empty = createIsolatedDominoTestDb({ applySchema: false })
      try {
        const errors: unknown[] = []
        let opening: unknown = null
        try { await createDominoMatchStore(empty.file, { failStop: (error) => { throw error } }) } catch (error) { opening = error }
        ok(opening !== null && (opening as { code?: string }).code === 'schema-missing', 'the real opener refuses a database without the Domino schema')
        const module = createDominoMatchModule({
          enabled: () => true,
          openStore: () => { throw opening },
          rooms: () => { throw new Error('unused') },
          communication: {} as never,
          checkParticipation: () => ({ ok: true }),
          canProfileAccess: () => true,
          notifyStartFailure: () => undefined,
          scheduler: { setTimer: () => null, clearTimer: () => undefined },
          onError: (cause) => { errors.push(cause) },
        })
        module.start()
        eq([module.readiness(), module.describe().failure, module.isStartOpen(), module.restoreVoiceFromStore(), errors.length], ['failed', 'open-schema-missing', false, [], 1])
        eq(await module.stop(), null)
      } finally { empty.dispose() }
    }
    // г) Хвърлящи получатели: нито един не стига до извикващия и мачът/гласът продължават.
    {
      const w = createStartWorld({ ledger: true })
      try {
        w.boot()
        w.proc.lobby.notifyStartFailure = () => { throw new Error('lobby notification exploded') }
        w.proc.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(E_BUSY))
        const room = w.fillPair({ voiceEnabled: true })
        eq(w.proc.lobby.store.getRoomById(room)?.startState, 'idle', 'the claim was returned even though the notification threw')
        ok(w.proc.errors.some((error) => String((error as Error).message).includes('lobby notification exploded')))
        w.pump(1000)
        const matchId = w.activeMatchOf(1)!
        ok(matchId !== null)
        w.voice.failMatchRemoved = 1
        w.playToEnd(matchId)
        w.pump(1000)
        eq(voiceStates(w), [['vt1', 'released', 1]])
      } finally { w.dispose() }
    }
    await new Promise<void>((resolveTick) => setImmediate(resolveTick))
    eq(uncaught.length, 0, 'nothing escaped to the process')
  } finally {
    process.off('uncaughtException', onUncaught)
  }
})

// ── [10] ────────────────────────────────────────────────────────────────────

await check('[10] модел-базиран тест: случайни действия, откази и сривове; инварианти', () => {
  const EXPECTED = /participation port exploded|effects port|voice service unavailable|insufficient funds|lobby notification/
  let totalSteps = 0
  let totalMatches = 0
  let totalVoiceEnds = 0
  let totalFinished = 0
  const coverage = new Set<string>()
  for (const seed of [11, 23, 37, 41, 59]) {
    const rng = makeRng(seed)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
    const w = createStartWorld({ ledger: true, seed })
    try {
      w.boot()
      const profiles = Array.from({ length: 10 }, (_, index) => index + 1)
      const invariants = (): void => {
        // най-много един активен мач на профил
        eq(count(w, 'SELECT COUNT(*) AS n FROM (SELECT profile_id FROM domino_match_players WHERE commitment = 1 GROUP BY profile_id HAVING COUNT(*) > 1)'), 0, 'at most one active match per profile')
        // атомарни ефекти: по един дебит на участник на мач; нито един за мач, който го няма
        const matchesNow = new Set(matchIds(w))
        for (const matchId of matchesNow) {
          const players = Number((w.peek.prepare('SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ?').get(matchId) as { n: number }).n)
          eq(debitRows(w, matchId), players, `debits of ${matchId}`)
        }
        for (const row of w.ledgerRows()) ok(row.kind !== 'debit' || matchesNow.has(row.match_id), 'a debit without its match')
        // гласът: нито една маса не е освободена повече от веднъж; чакащите гласови маси съответстват на чакащи маси с глас
        for (const table of w.voice.tables.values()) ok(table.releaseCalls <= 1, 'a voice table was released more than once')
        const waitingVoiced = w.proc.lobby.store.listRooms().filter((room) => room.voiceTableId !== null).length
        eq(w.voice.count('waiting') + w.voice.count('reserved'), waitingVoiced, 'every waiting voice table belongs to a waiting room')
        // претенциите: толкова живи, колкото маси с жив старт
        const claimedRooms = w.proc.lobby.store.listRooms().filter((room) => room.startState !== 'idle').length
        eq(w.proc.module.describe().orchestrator?.liveClaims ?? 0, claimedRooms, 'live claims = rooms with a start in progress')
        for (const error of w.proc.errors) ok(EXPECTED.test(String((error as Error)?.message ?? error)), `unexpected error: ${String((error as Error)?.message ?? error)}`)
      }
      for (let step = 0; step < 120; step += 1) {
        totalSteps += 1
        if (rng() < 0.12) {
          // „Оздравяване“: всички повреди изчезват и пълните автоматични маси се събуждат (като при отворена стартова бариера).
          coverage.add('heal')
          w.proc.fault.clear(); w.ports.verdicts.clear(); w.ports.denied.clear(); w.effects.mode = 'ok'; w.voice.failMatchRemoved = 0
          w.proc.module.parts().orchestrator?.kickAutoStarts()
        }
        const i = pick(profiles)
        const action = rng()
        const room = roomOf(w, i)
        if (action < 0.25) {
          if (room === null && w.activeMatchOf(i) === null) { coverage.add('create'); w.create(i, { capacity: rng() < 0.75 ? 2 : 4, startMode: rng() < 0.7 ? 'auto' : 'manual', voiceEnabled: rng() < 0.5 }) }
        } else if (action < 0.55) {
          const rooms = w.proc.lobby.store.listRooms()
          if (room === null && rooms.length > 0) { coverage.add('join'); w.join(i, pick(rooms).id) }
        } else if (action < 0.60) {
          if (room !== null) { coverage.add('start'); w.start(i, room.id) }
        } else if (action < 0.63) {
          if (room !== null) { coverage.add('leave'); w.leave(i, room.id) }
        } else if (action < 0.72) {
          w.pump(Math.floor(rng() * 4000)); coverage.add('time')
        } else if (action < 0.82) {
          w.pump(600_000); coverage.add('play')
        } else if (action < 0.86) {
          coverage.add('unclear-commit')
          w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: rng() < 0.5 ? 'run-then-throw' : 'rollback-then-throw' })
        } else if (action < 0.89) {
          coverage.add('busy')
          w.proc.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(E_BUSY))
        } else if (action < 0.92) {
          coverage.add('port')
          const target = P(pick(profiles))
          if (w.ports.verdicts.has(target)) w.ports.verdicts.delete(target)
          else w.ports.verdicts.set(target, rng() < 0.5 ? 'throw' : { ok: false, code: 'cross_game_check_unavailable', message: 'unavailable' })
        } else if (action < 0.94) {
          coverage.add('effects')
          w.effects.mode = pick(['ok', 'ok', 'effect-throws', 'port-throws'] as const)
        } else if (action < 0.95) {
          coverage.add('voice-flap')
          w.voice.failMatchRemoved = Math.floor(rng() * 3)
        } else if (action < 0.97) {
          coverage.add('denied')
          const target = P(pick(profiles))
          if (w.ports.denied.has(target)) w.ports.denied.delete(target)
          else w.ports.denied.add(target)
        } else {
          coverage.add('crash')
          w.crash()
          w.clock.value += Math.floor(rng() * 600_000)
          w.restart()
          w.proc.errors.length = 0
          w.bootVoice()
          w.boot()
        }
        invariants()
      }
      // Край: всичко се нормализира → нищо не остава висящо.
      w.proc.fault.clear()
      w.ports.verdicts.clear()
      w.ports.denied.clear()
      w.effects.mode = 'ok'
      w.voice.failMatchRemoved = 0
      w.pump(30_000)
      for (let guard = 0; guard < 400; guard += 1) {
        const pending = w.proc.lobby.store.listRooms().some((room) => room.startState !== 'idle') || (w.proc.module.describe().orchestrator?.heldClaims ?? 0) > 0
        if (!pending) break
        w.pump(5000)
      }
      for (const matchId of matchIds(w)) { const state = info(w, matchId); if (state !== null && state.lifecycle === 'active') w.playToEnd(matchId) }
      w.pump(31 * 60_000) // чакащите маси изтичат
      w.pump(20_000)
      totalMatches += matchIds(w).length
      totalVoiceEnds += [...w.voice.tables.values()].filter((table) => table.releasedBy === 'matchRemoved').length
      totalFinished += count(w, 'SELECT COUNT(*) AS n FROM domino_match_results')
      eq(w.proc.lobby.store.stats().rooms, 0, 'every waiting room ended')
      eq(w.voice.active(), 0, 'every voice table was released')
      eq(w.proc.comm.stats(), { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 })
      eq(w.proc.module.describe().orchestrator?.liveClaims, 0)
      const audit = w.proc.store.auditStore()
      ok(audit.status === 'ok' && audit.value.ok, 'the store audit is clean')
      invariants()
    } finally { w.dispose() }
  }
  for (const needed of ['create', 'join', 'start', 'leave', 'time', 'play', 'unclear-commit', 'busy', 'port', 'effects', 'voice-flap', 'denied', 'crash', 'heal']) ok(coverage.has(needed), `the model exercised: ${needed}`)
  ok(totalSteps >= 500)
  ok(totalMatches >= 15 && totalFinished >= 8 && totalVoiceEnds >= 3, `the model really started and finished matches: started ${totalMatches}, finished ${totalFinished}, voice ends ${totalVoiceEnds}`)
})

// ── [11] ────────────────────────────────────────────────────────────────────

await check('[11] изолация и документация', () => {
  const read = (path: string): string => readFileSync(resolve(serverRoot, path), 'utf8')
  const index = read('src/index.ts')
  // Свързване в index.ts: старт СЛЕД listen, спиране ПЪРВО, без шев за платени мачове, без ефекти на Етап 6, без fail-stop на процеса.
  const listenAt = index.indexOf('httpServer.listen(PORT, HOST')
  const startAt = index.indexOf('dominoMatchModule.start()')
  ok(listenAt > 0 && startAt > listenAt, 'recovery starts only after the server listens')
  const shutdownAt = index.indexOf('function shutdownServer')
  const stopAt = index.indexOf('dominoMatchModule.stop()', shutdownAt)
  const wsCloseAt = index.indexOf('wsServer.close(', shutdownAt)
  ok(shutdownAt > 0 && stopAt > shutdownAt && stopAt < wsCloseAt, 'the Domino stop is the first thing in the shutdown: before any connection is closed')
  const awaitAt = index.indexOf('await dominoStopPromise')
  ok(awaitAt > wsCloseAt && awaitAt < index.indexOf('closeActiveRoomSnapshotStore()', awaitAt), 'the markers are awaited before the stores close')
  const wiring = index.slice(index.indexOf('Домино (Етап 5Д): модулът на мачовете'), index.indexOf('Общи покани за заключени маси'))
  // Етап 6: финансовите ефекти се свързват САМО през порта `dominoFinancePort` (ефекти в транзакцията на store-а); преградата за платени мачове и излизането от процеса остават забранени тук.
  ok(wiring.includes('dominoFinancePort.startEffects') && wiring.includes('dominoFinancePort.finishEffects') && wiring.includes('dominoFinancePort.recoveryEffectsForCancel'), 'Stage 6: the effects come only from the finance port')
  for (const forbidden of ['paidMatchesAvailable', 'process.exit']) ok(!wiring.includes(forbidden), `the production wiring does not mention ${forbidden}`)
  ok(wiring.includes('failStop:') && wiring.includes('dominoMatchModuleRef.failStop(error)'), 'fail-stop goes to the module, not to the process')
  ok(wiring.includes('enabled: () => dominoModuleEnabled') && wiring.includes('startsAllowed: () => isDominoTestFeatureEnabled()'), '5Z: the module runs while the flag is on OR the schema exists; the flag closes only new matches (disabled only with the flag off and no schema)')
  ok(index.includes('listRestoredTables: () => dominoMatchModule.restoreVoiceFromStore()'), 'the voice adapter restores from the durable store')
  ok(index.includes('onStartClaimed: (claim) => dominoMatchModule.onStartClaimed(claim)') && index.includes('isStartOpen: () => dominoMatchModule.isStartOpen()'), 'the lobby claims go to the orchestrator and the start barrier is the module’s')
  ok(wiring.includes('maxStopMs: 1200'), 'the bounded stop is under the default PM2 kill timeout (1600 ms)')
  ok(index.includes('closeStore(\'dominoMatchesDatabase\''), 'the Domino connection is closed with the other stores')
  ok(!/paidMatchesAvailable\s*[:=]/.test(index.replace(/\/\/.*$/gm, '')), 'the paid-match gate is still never opened in index.ts')
  // Оркестраторът и модулът не знаят общите услуги (само портове); нищо не ползва реално време.
  for (const file of ['src/games/domino/integration/dominoMatchOrchestrator.ts', 'src/games/domino/integration/dominoMatchModule.ts']) {
    const text = read(file)
    ok(!/from '\.\.\/\.\.\/\.\.\/(voice|economy|db|tables|notifications)\//.test(text), `${file} does not import the shared services`)
    ok(!/Date\.now\(|setTimeout\(|setInterval\(|Math\.random\(/.test(text.replace(/\/\/.*$/gm, '')), `${file} has no real clock, timer or randomness`)
  }
  // Новите проверки са в package.json; документацията знае 5Д.
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts
  for (const name of ['check:domino-start-stage5d', 'check:domino-start-voice-stage5d', 'check:domino-start-real-stage5d']) ok(typeof scripts[name] === 'string', `package.json has ${name}`)
  const docs = readFileSync(resolve(serverRoot, '..', 'docs', 'domino-architecture.md'), 'utf8')
  ok(docs.includes('## 43. Етап 5Д'), 'docs/domino-architecture.md has the 5D section')
  ok(readdirSync(resolve(serverRoot, 'src/games/domino/integration')).includes('dominoMatchModule.ts') && existsSync(join(serverRoot, 'src/games/domino/integration/dominoMatchOrchestrator.ts')))
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
if (failedChecks > 0) process.exit(1)
