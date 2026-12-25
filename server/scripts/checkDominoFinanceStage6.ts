/**
 * checkDominoFinanceStage6 — Етап 6 на Домино: финанси (удръжка при старта, награда при края, връщане при анулиране, outbox) върху РЕАЛНОТО лоби,
 * РЕАЛНИЯ модул на мачовете и РЕАЛНОТО хранилище върху ИЗОЛИРАНА SQLite база (портфейли `profile_wallets` и каталог `match_rooms` в нея, ledger на Домино).
 * Целеви проверки на изискванията на собственика; без мутационни тестове и големи симулации.
 *
 *   [1]  Старт: удръжка от всеки участник при действителното създаване; фиксирани условия (награда по първоначалния брой, комисиона от каталога НА СТАРТА)
 *   [2]  Баланс и ниво непосредствено преди старта; атомарност: отказан ефект връща всичко (никой не е удържан), отказ при невалидна комисиона
 *   [3]  Точно веднъж: повторени претенции и ефекти, неясен COMMIT (записан / незаписан), срив и рестарт
 *   [4]  Уреждане: цялата награда след комисионата, победител управляван от бот, човешки победител; запазване на парите
 *   [5]  Доброволно напускане: входът се губи, наградата е фиксирана от старта (4 играча)
 *   [6]  Автоматично анулиране на невъзстановим мач: връщане по ledger-а (R3), точно веднъж и след повторен срив; приключил мач не се анулира
 *   [7]  Отказан краен ефект: мачът не се губи и не се плаща частично; повторение до успех
 *   [8]  Outbox: доставя се само при изпълнени ефекти; неизпълнено/неусетено не е доставено; рестарт; празен списък от обработчици е забранен
 *   [9]  Сверяване и защити на схемата (тригери): всяка непозволена промяна на ledger-а е отказана; разминаванията се откриват
 *   [10] Изтриване на профил: ledger-ът се анонимизира със собствена колона-снимка; недоставен outbox блокира
 *   [11] Безплатен мач: без финансови редове и без пипане на портфейли
 *   [12] Изолация и документация
 *
 * Пускане: npm run check:domino-finance-stage6 (от папка server).
 */
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { GAME_PRIZE_FORMATS } from '../src/economy/entryLevelCatalog.js'
import { createDominoFinancePort } from '../src/games/domino/finance/dominoFinanceEffects.js'
import { createDominoCancelEffect, createDominoFinishEffect, createDominoStartEffect } from '../src/games/domino/finance/dominoFinanceEffects.js'
import { reconcileDominoFinance } from '../src/games/domino/finance/dominoFinanceReconcile.js'
import { createDominoOutboxProcessor } from '../src/games/domino/finance/dominoOutboxProcessor.js'
import { anonymizeDominoProfileHistory, assessDominoProfileParticipation } from '../src/games/domino/integration/dominoProfileDeletion.js'
import type { DominoStoreEffect, DominoStoreEffectContext, DominoStoreTransaction } from '../src/games/domino/store/index.js'
import { E_IOERR_FSYNC, SNAPSHOT_SELECT, isSql, sqliteError } from './dominoTestFaultDb.js'
import { P, createStartWorld, type StartWorld } from './dominoStartTestWorld.js'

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
function refuses(fn: () => unknown, pattern: RegExp, message?: string): void {
  assertions += 1
  assert.throws(fn, pattern, message)
}

const COMMIT = /^COMMIT/
const count = (w: StartWorld, sql: string): number => Number((w.peek.prepare(sql).get() as { n: number }).n)
const snapshots = (w: StartWorld): number => count(w, 'SELECT COUNT(*) AS n FROM domino_match_snapshots')
const ledgerCount = (w: StartWorld): number => count(w, 'SELECT COUNT(*) AS n FROM domino_match_economy_ledger')
const termsCount = (w: StartWorld): number => count(w, 'SELECT COUNT(*) AS n FROM domino_match_financial_terms')
const matchStatus = (w: StartWorld, matchId: string): string => (w.peek.prepare('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { match_status: string }).match_status
const resultOf = (w: StartWorld, matchId: string): { winner_profile_id: string; winner_controlled_by_bot: number; reason: string } | undefined =>
  w.peek.prepare('SELECT winner_profile_id, winner_controlled_by_bot, reason FROM domino_match_results WHERE match_id = ?').get(matchId) as never
const typesOf = (w: StartWorld, matchId: string): string[] => w.dominoLedger(matchId).map((row) => `${row.profile_id}:${row.entry_type}:${row.amount}`).sort()
const outboxState = (w: StartWorld, matchId: string): Array<[string, boolean]> => w.outboxRows().filter((row) => row.match_id === matchId).map((row) => [row.event_type, row.delivered_at_ms !== null])
const funded = (w: StartWorld, ids: readonly number[], balance = 20000): void => { for (const i of ids) w.setBalance(i, balance) }
const noErrors = (w: StartWorld): void => { eq(w.proc.errors.map(String), [], 'no reported errors') }

/** Ефект върху суровата връзка в собствена транзакция (за повторения и непозволени контексти). */
function txOver(database: DatabaseSync): DominoStoreTransaction {
  return {
    run: (sql, ...params) => { const result = database.prepare(sql).run(...params); return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) } },
    get: (sql, ...params) => database.prepare(sql).get(...params) as never,
    all: (sql, ...params) => database.prepare(sql).all(...params) as never,
  }
}
function runEffect(database: DatabaseSync, effect: DominoStoreEffect, context: DominoStoreEffectContext, keep: boolean): { ok: true } | { ok: false; error: unknown } {
  database.exec('BEGIN IMMEDIATE')
  try {
    effect(txOver(database), context)
    database.exec(keep ? 'COMMIT' : 'ROLLBACK')
    return { ok: true }
  } catch (error) {
    database.exec('ROLLBACK')
    return { ok: false, error }
  }
}
const context = (kind: DominoStoreEffectContext['kind'], matchId: string, participants: readonly string[], winnerId: string | null = null): DominoStoreEffectContext => ({
  kind, matchId, revision: 1, participants, result: winnerId === null ? null : { winnerId, reason: 'target', winnerControlledByBot: false }, at: 1_800_000_000_999,
})

/** Двама играчи със заредени портфейли; мачът е стартиран (връща идентификатора). */
function startPair(w: StartWorld, fields: Record<string, unknown> = {}, a = 1, b = 2): string {
  funded(w, [a, b])
  w.fillPair({ entryFee: 5000, ...fields }, a, b)
  const matchId = w.activeMatchOf(a)
  if (matchId === null) throw new Error(`the match did not start: ${JSON.stringify(w.frames(a).slice(-2))} ${JSON.stringify(w.proc.refusals)}`)
  return matchId
}

// ── [1] ──────────────────────────────────────────────────────────────

await check('[1] старт: удръжка при действителното създаване; фиксирани условия (награда по първоначалния брой, комисиона от каталога на старта); 2 и 4 играча', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    funded(w, [1, 2])
    const before = w.totalWallets()
    // Докато масата чака, нищо не се удържа.
    const roomId = w.create(1, { entryFee: 5000, startMode: 'manual' })!
    w.join(2, roomId)
    eq([w.balance(1), w.balance(2), ledgerCount(w), termsCount(w), snapshots(w)], [20000, 20000, 0, 0, 0], 'a waiting table collects nothing')
    w.start(1, roomId)
    const matchId = w.activeMatchOf(1)!
    ok(matchId !== null)
    eq([w.balance(1), w.balance(2)], [15000, 15000], 'each participant paid the entry exactly once')
    eq(typesOf(w, matchId), ['p1:domino_stake_debit:5000', 'p2:domino_stake_debit:5000'])
    eq(w.dominoLedger(matchId).map((row) => row.balance_after), [15000, 15000])
    const terms = w.dominoTerms(matchId)!
    eq([terms.entry_fee, terms.paid_entries, terms.site_commission_bps, terms.pot, terms.prize_amount, terms.site_commission, terms.state, terms.settled_at_ms], [5000, 2, 2000, 10000, 8000, 2000, 'collected', null])
    eq(matchStatus(w, matchId), 'in-progress')
    eq(w.totalWallets(), before - 10000)
    ok(w.reconcile().ok, 'reconciled')

    // 4 играча, комисиона 30% от каталога (8000 → 3000 bps): фонд 32000, награда 22400 (по първоначалния брой платени входове).
    for (const i of [3, 4, 5, 6]) w.levels.set(P(i), 3)
    funded(w, [3, 4, 5, 6])
    const four = w.create(3, { capacity: 4, entryFee: 8000, startMode: 'auto' })!
    for (const i of [4, 5, 6]) w.join(i, four)
    const fourMatch = w.activeMatchOf(3)!
    ok(fourMatch !== null)
    eq([3, 4, 5, 6].map((i) => w.balance(i)), [12000, 12000, 12000, 12000])
    const fourTerms = w.dominoTerms(fourMatch)!
    eq([fourTerms.paid_entries, fourTerms.site_commission_bps, fourTerms.pot, fourTerms.prize_amount, fourTerms.site_commission], [4, 3000, 32000, 22400, 9600])

    // Комисионата се чете НА СТАРТА и се фиксира: по-късна промяна в каталога не променя условията на започналия мач.
    w.peek.exec('UPDATE match_rooms SET site_commission_bps = 1000 WHERE stake_amount = 8000')
    eq(w.dominoTerms(fourMatch)!.site_commission_bps, 3000, 'a later catalog change does not touch a started match')
    funded(w, [7, 8])
    for (const i of [7, 8]) w.levels.set(P(i), 3)
    w.fillPair({ entryFee: 8000 }, 7, 8)
    const later = w.activeMatchOf(7)!
    const laterTerms = w.dominoTerms(later)!
    eq([laterTerms.site_commission_bps, laterTerms.pot, laterTerms.prize_amount, laterTerms.site_commission], [1000, 16000, 14400, 1600], 'the next match uses the catalog at ITS start')
    ok(w.reconcile().ok)
    noErrors(w)
  } finally { w.dispose() }
})

// ── [2] ──────────────────────────────────────────────────────────────

await check('[2] баланс и ниво непосредствено преди старта; отказан ефект връща всичко; невалидна комисиона', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    // а) Балансът на втория падна СЛЕД сядането: новата проверка при старта го освобождава; НИКОЙ не е удържан; няма мач.
    funded(w, [1, 2])
    const roomA = w.create(1, { entryFee: 5000, startMode: 'manual' })!
    w.join(2, roomA)
    w.setBalance(2, 100)
    w.start(1, roomA)
    eq([snapshots(w), ledgerCount(w), termsCount(w), w.balance(1), w.balance(2)], [0, 0, 0, 20000, 100], 'nobody was charged')
    eq(w.proc.lobby.store.getRoomByProfileId(P(2)), null, 'the participant who can no longer pay is released')
    eq(w.proc.lobby.store.getRoomById(roomA)?.members.map((member) => member.profileId), [P(1)], 'the table keeps waiting')
    // б) Нивото падна СЛЕД сядането (вход 8000 изисква ниво 3).
    for (const i of [3, 4]) { w.levels.set(P(i), 3); w.setBalance(i, 20000) }
    const roomB = w.create(3, { entryFee: 8000, startMode: 'manual' })!
    w.join(4, roomB)
    w.levels.set(P(4), 1)
    w.start(3, roomB)
    eq([snapshots(w), ledgerCount(w), w.balance(3), w.balance(4)], [0, 0, 20000, 20000], 'the level is rechecked at the start; nobody was charged')
    eq(w.proc.lobby.store.getRoomByProfileId(P(4)), null)
    // в) Старо решение на порта (балансът се е променил след проверката): последната защита е атомарният ефект — цялата транзакция се връща.
    funded(w, [5, 6])
    const roomC = w.create(5, { entryFee: 5000, startMode: 'manual' })!
    w.join(6, roomC)
    w.setBalance(6, 100)
    w.proc.refusals.length = 0
    w.ports.skipFinanceCheck.add(P(6))
    w.start(5, roomC)
    eq([snapshots(w), ledgerCount(w), termsCount(w), w.balance(5), w.balance(6)], [0, 0, 0, 20000, 100], 'the first participant was NOT charged: all or nothing')
    eq(w.proc.refusals.map((item) => [item.kind, item.code, item.profileId]), [['create', 'insufficient_balance', P(6)]])
    eq(w.proc.lobby.store.getRoomById(roomC)?.members.length, 2, 'the table is intact and waiting')
    w.ports.skipFinanceCheck.delete(P(6))
    w.start(5, roomC)
    eq([snapshots(w), ledgerCount(w), w.balance(5)], [0, 0, 20000], 'a fresh check releases the participant, still nothing is charged')
    eq(w.proc.lobby.store.getRoomByProfileId(P(6)), null)
    // г) Невалидна комисиона в каталога (20000 → 99999 bps): отказ при старта, никой не е удържан.
    funded(w, [7, 8], 50000)
    w.proc.refusals.length = 0
    w.fillPair({ entryFee: 20000 }, 7, 8)
    eq([snapshots(w), ledgerCount(w), w.balance(7), w.balance(8)], [0, 0, 50000, 50000])
    eq(w.proc.refusals.map((item) => item.code), ['invalid_commission'])
    noErrors(w)
  } finally { w.dispose() }
})

// ── [3] ──────────────────────────────────────────────────────────────

await check('[3] точно веднъж: повторени претенции и ефекти; неясен COMMIT (записан / незаписан); срив и рестарт', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const matchId = startPair(w)
    const claim = w.proc.claims[0]!
    // Повторено известие за същата претенция (след края на старта и повторно): нищо не се удържа повторно.
    w.proc.module.onStartClaimed(claim)
    w.proc.module.onStartClaimed(claim)
    w.pump(5000)
    eq([snapshots(w), ledgerCount(w), w.balance(1), w.balance(2)], [1, 2, 15000, 15000])

    // Повторено изпълнение на САМИЯ ефект върху започнал мач (срив/повторен опит): идемпотентно — нищо не се променя; чужд състав на участниците се отказва.
    const writer = w.db.connect()
    const effect = createDominoStartEffect({ matchId, entryFee: 5000, profileIds: [P(1), P(2)] })
    eq(runEffect(writer, effect, context('create', matchId, [P(1), P(2)]), true), { ok: true })
    eq([ledgerCount(w), w.balance(1), w.balance(2)], [2, 15000, 15000], 'a replayed start effect charges nothing again')
    const mismatch = runEffect(writer, effect, context('create', matchId, [P(1), 'ghost']), true)
    ok(!mismatch.ok && (mismatch.error as { code?: string }).code === 'participants_mismatch')
    eq([ledgerCount(w), w.balance(1)], [2, 15000])

    // Неясен COMMIT, ЗАПИСАН: до доказване масата е „задържана“ без втора удръжка; след доказване — точно една удръжка на играч.
    funded(w, [3, 4])
    const unreadable = w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(5), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const writtenRoom = w.fillPair({ entryFee: 5000 }, 3, 4)
    const heldMatch = w.proc.lobby.store.getRoomById(writtenRoom)!.startMatchId!
    w.pump(60_000)
    eq(w.dominoLedger(heldMatch).length, 2, 'durably written once, however long the doubt lasts')
    unreadable.remaining = 0
    w.pump(20_000)
    eq([w.activeMatchOf(3), w.dominoLedger(heldMatch).length, w.balance(3), w.balance(4)], [heldMatch, 2, 15000, 15000], 'proven written: exactly one entry per player')

    // Неясен COMMIT, НЕЗАПИСАН: нищо не е удържано; след доказването стартът се повтаря и удържа ТОЧНО веднъж.
    funded(w, [5, 6])
    const lostUnreadable = w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(5), { times: 1_000_000 })
    w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    const lostRoom = w.fillPair({ entryFee: 5000 }, 5, 6)
    const lostMatch = w.proc.lobby.store.getRoomById(lostRoom)!.startMatchId!
    eq([w.dominoLedger(lostMatch).length, w.balance(5), w.balance(6)], [0, 20000, 20000], 'the rolled-back start charged nobody')
    lostUnreadable.remaining = 0
    w.pump(30_000)
    const retried = w.activeMatchOf(5)
    ok(retried !== null, 'the automatic retry started the match')
    eq([w.dominoLedger(retried!).length, w.balance(5), w.balance(6)], [2, 15000, 15000], 'charged exactly once after the retry')
    ok(w.reconcile().ok)

    // Срив и рестарт: удръжките остават, нищо не се удържа повторно.
    const snapshotBefore = [w.balance(1), w.balance(2), w.balance(3), w.balance(4), ledgerCount(w), snapshots(w)]
    w.crash()
    w.restart()
    w.boot()
    w.bootVoice()
    eq([w.balance(1), w.balance(2), w.balance(3), w.balance(4), ledgerCount(w), snapshots(w)], snapshotBefore, 'a restart changes no money')
    ok(['in-progress', 'finished'].includes(matchStatus(w, matchId)), 'the match is recovered or already finished — never cancelled')
    ok(w.reconcile().ok)
  } finally { w.dispose() }
})

// ── [4] ──────────────────────────────────────────────────────────────

await check('[4] уреждане: цялата награда след комисионата — и при победител, управляван от бот, и при човешки победител; запазване на парите', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const before = (): number => w.totalWallets()
    funded(w, [1, 2])
    const total0 = before()
    const matchId = startPair(w)
    w.playToEnd(matchId)
    const result = resultOf(w, matchId)!
    ok(result !== undefined && (result.winner_profile_id === P(1) || result.winner_profile_id === P(2)))
    eq(result.winner_controlled_by_bot, 1, 'every seat timed out: the winner was controlled by a bot when it won')
    const winner = result.winner_profile_id
    const loser = winner === P(1) ? P(2) : P(1)
    eq([w.balanceOfProfile(winner), w.balanceOfProfile(loser)], [23000, 15000], 'the real profile receives the WHOLE prize (8000 after the 20% commission), even with a bot at the win')
    eq(typesOf(w, matchId), [`${winner}:domino_stake_debit:5000`, `${winner}:domino_winner_payout:8000`, `${loser}:domino_stake_debit:5000`].sort())
    eq(w.dominoTerms(matchId)!.state, 'paid')
    ok(w.dominoTerms(matchId)!.settled_at_ms !== null)
    eq(before(), total0 - 2000, 'money is conserved: debits = prize + site commission')
    eq(matchStatus(w, matchId), 'finished')
    ok(w.reconcile().ok, JSON.stringify(w.reconcile().problems))
    w.pump(10_000)
    eq(outboxState(w, matchId), [['match-finished', true]], 'the outbox event is delivered once the settlement is proven')

    // Човешки победител: вторият напуска доброволно; първият печели като последен останал и взема цялата награда; напусналият губи входа.
    funded(w, [3, 4])
    const second = startPair(w, {}, 3, 4)
    w.pump(1500)
    const c3 = w.openConnection(3)
    const c4 = w.openConnection(4)
    w.channelSend(c4, { type: 'submit_domino_command', matchId: second, requestId: 'leave-4', command: { type: 'leave' } })
    void c3
    w.playToEnd(second)
    const secondResult = resultOf(w, second)!
    eq([secondResult.winner_profile_id, secondResult.reason], [P(3), 'last-remaining'])
    eq([w.balance(3), w.balance(4)], [23000, 15000], 'the leaver lost the entry, the winner took the whole prize')
    eq(w.dominoLedger(second).filter((row) => row.entry_type === 'domino_stake_refund').length, 0, 'a voluntary leave never refunds')
    ok(w.reconcile().ok)
    noErrors(w)
  } finally { w.dispose() }
})

// ── [5] ──────────────────────────────────────────────────────────────

await check('[5] доброволно напускане при 4 играча: входът се губи, наградата е фиксирана от старта (по първоначалния брой)', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    for (const i of [1, 2, 3, 4]) { w.levels.set(P(i), 3); w.setBalance(i, 20000) }
    const total0 = w.totalWallets()
    const room = w.create(1, { capacity: 4, entryFee: 8000, startMode: 'auto' })!
    for (const i of [2, 3, 4]) w.join(i, room)
    const matchId = w.activeMatchOf(1)!
    ok(matchId !== null)
    eq(w.dominoTerms(matchId)!.prize_amount, 22400)
    w.pump(1500)
    const c2 = w.openConnection(2)
    w.channelSend(c2, { type: 'submit_domino_command', matchId, requestId: 'leave-2', command: { type: 'leave' } })
    w.playToEnd(matchId)
    const result = resultOf(w, matchId)!
    ok(result.winner_profile_id !== P(2), 'the leaver cannot win')
    eq(w.balance(2), 12000, 'the leaver paid and got nothing back')
    eq(w.balanceOfProfile(result.winner_profile_id), 12000 + 22400, 'the prize is the one fixed at the start for FOUR entries, not reduced by the leave')
    eq(w.dominoLedger(matchId).filter((row) => row.entry_type !== 'domino_stake_debit').map((row) => [row.profile_id, row.entry_type, row.amount]), [[result.winner_profile_id, 'domino_winner_payout', 22400]])
    eq(w.totalWallets(), total0 - 9600, 'the site commission is the pot minus the prize')
    ok(w.reconcile().ok)
    noErrors(w)
  } finally { w.dispose() }
})

// ── [6] ──────────────────────────────────────────────────────────────

await check('[6] автоматично анулиране на доказано невъзстановим мач: връщане по ledger-а (R3), точно веднъж, и след повторен срив; приключил мач не се анулира', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const match = startPair(w)
    const zeros = '0'.repeat(64)
    // R3 върху ефекта: контекст със „странични“ участници (като от повреден snapshot) — връща се САМО реално удържаното, по профили на ledger-а; транзакцията се връща (мачът остава).
    const writer = w.db.connect()
    const cancelEffect = createDominoCancelEffect()
    const probe = runEffect(writer, (tx, ctx) => {
      cancelEffect(tx, ctx)
      const refunds = tx.all("SELECT profile_id, amount FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_refund' ORDER BY profile_id", match).map((row) => [row.profile_id, row.amount])
      eq(refunds, [[P(1), 5000], [P(2), 5000]], 'refunds follow the ledger, not the context participants')
    }, context('cancel', match, ['ghost', 'phantom']), false)
    eq(probe, { ok: true })
    eq([ledgerCount(w), w.balance(1), w.balance(2)], [2, 15000, 15000], 'the probe was rolled back')

    // Повреден snapshot (контролната сума не съвпада) → доказано невъзстановим → автоматично анулиране при рестарта.
    w.peek.prepare('UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?').run(zeros, match)
    w.crash()
    w.restart()
    w.boot()
    eq(matchStatus(w, match), 'cancelled')
    eq([w.balance(1), w.balance(2)], [20000, 20000], 'every really-collected entry was returned')
    eq(typesOf(w, match), ['p1:domino_stake_debit:5000', 'p1:domino_stake_refund:5000', 'p2:domino_stake_debit:5000', 'p2:domino_stake_refund:5000'])
    eq(w.dominoTerms(match)!.state, 'refunded')
    ok(w.reconcile().ok, JSON.stringify(w.reconcile().problems))
    w.pump(10_000)
    eq(outboxState(w, match), [['match-cancelled', true]])
    // Още един рестарт: нищо не се връща повторно.
    w.crash(); w.restart(); w.boot()
    eq([w.balance(1), w.balance(2), ledgerCount(w)], [20000, 20000, 4], 'no second refund')

    // Повторен срив по време на анулирането (неясен COMMIT и незаписан COMMIT): пак точно едно връщане на играч.
    const second = startPair(w, {}, 3, 4)
    w.peek.prepare('UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?').run(zeros, second)
    w.crash()
    const proc = w.restart()
    proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw', times: 2 })
    proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    w.boot(300_000)
    w.pump(120_000)
    eq(matchStatus(w, second), 'cancelled')
    eq([w.balance(3), w.balance(4)], [20000, 20000])
    eq(w.dominoLedger(second).filter((row) => row.entry_type === 'domino_stake_refund').length, 2, 'exactly one refund per player after repeated crashes')
    ok(w.reconcile().ok, JSON.stringify(w.reconcile().problems))

    // Приключил мач никога не се анулира: ефектът на анулирането се отказва, а парите не се връщат.
    const third = startPair(w, {}, 5, 6)
    w.playToEnd(third)
    const refused = runEffect(writer, createDominoCancelEffect(), context('cancel', third, [P(5), P(6)]), true)
    ok(!refused.ok && (refused.error as { code?: string }).code === 'already_settled', 'a paid match is never cancelled')
    eq(w.dominoLedger(third).filter((row) => row.entry_type === 'domino_stake_refund').length, 0)
  } finally { w.dispose() }
})

// ── [7] ──────────────────────────────────────────────────────────────

await check('[7] отказан краен ефект: мачът не се губи и не се плаща частично; повторение до успех, награда точно веднъж', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const matchId = startPair(w)
    // Портфейлът на първия е „замразен“: изплащането към него се отказва в САМАТА транзакция на края.
    w.peek.exec("CREATE TRIGGER test_freeze BEFORE UPDATE ON profile_wallets WHEN NEW.profile_id IN ('p1', 'p2') AND NEW.yellow_coins_balance > OLD.yellow_coins_balance BEGIN SELECT RAISE(ABORT, 'wallet frozen'); END")
    let finished = true
    try { w.playToEnd(matchId, 30 * 60 * 1000) } catch { finished = false }
    ok(!finished, 'the match cannot finish while the payout is refused')
    eq(matchStatus(w, matchId), 'in-progress', 'the end is not recorded without its payout (one transaction)')
    eq([w.dominoLedger(matchId).filter((row) => row.entry_type === 'domino_winner_payout').length, w.dominoTerms(matchId)!.state, w.balance(1), w.balance(2), w.outboxRows().length], [0, 'collected', 15000, 15000, 0])
    eq(resultOf(w, matchId), undefined, 'no result row either')
    w.peek.exec('DROP TRIGGER test_freeze')
    w.playToEnd(matchId, 30 * 60 * 1000)
    w.pump(70_000)
    eq(matchStatus(w, matchId), 'finished')
    eq(w.dominoLedger(matchId).filter((row) => row.entry_type === 'domino_winner_payout').length, 1, 'paid exactly once')
    eq(w.balance(1) + w.balance(2), 40000 - 10000 + 8000)
    ok(w.reconcile().ok)
    eq(outboxState(w, matchId), [['match-finished', true]])
  } finally { w.dispose() }
})

// ── [8] ──────────────────────────────────────────────────────────────

await check('[8] outbox: доставя се само при изпълнени ефекти; неизпълнено/неусетено не е доставено; рестарт; празен списък от обработчици е забранен', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    // а) Допълнителен обработчик, който не е изпълнил ефекта си: събитието остава НЕДОСТАВЕНО (повтаря се със закъснение).
    w.outboxExtra.mode = 'retry'
    const matchId = startPair(w)
    w.playToEnd(matchId)
    w.pump(120_000)
    eq(outboxState(w, matchId), [['match-finished', false]], 'a retry verdict leaves the event pending')
    ok(w.outboxExtra.calls >= 3, `the handler was retried (${w.outboxExtra.calls})`)
    eq(w.proc.unsettled, [], 'the finance proof itself is fine')
    // Обработчик, който хвърля: пак недоставено, грешката се докладва.
    w.outboxExtra.mode = 'throw'
    const errorsBefore = w.proc.errors.length
    w.pump(120_000)
    eq(outboxState(w, matchId), [['match-finished', false]])
    ok(w.proc.errors.length > errorsBefore, 'the handler failure is reported')
    w.proc.errors.length = 0
    // Рестарт с недоставено събитие: чете се отново от трайния ред; едва когато ефектът е изпълнен — доставя се.
    w.crash(); w.restart(); w.boot(); w.bootVoice()
    eq(outboxState(w, matchId), [['match-finished', false]])
    w.outboxExtra.mode = 'done'
    w.pump(120_000)
    eq(outboxState(w, matchId), [['match-finished', true]], 'delivered only after every handler is done')

    // б) Несверен финансов край: състоянието на условията не отговаря на края на мача → НЕ се доставя, сигнал за разминаването.
    w.outboxExtra.mode = 'retry'
    const second = startPair(w, {}, 3, 4)
    w.playToEnd(second)
    w.pump(10_000)
    w.peek.exec('DROP TRIGGER trg_domino_terms_state_machine')
    w.peek.prepare("UPDATE domino_match_financial_terms SET state = 'collected', settled_at_ms = NULL WHERE match_id = ?").run(second)
    w.outboxExtra.mode = 'done'
    w.pump(120_000)
    eq(outboxState(w, second), [['match-finished', false]], 'an unproven settlement is never marked delivered')
    ok(w.proc.unsettled.length === 1 && w.proc.unsettled[0]!.codes.includes('state_mismatch'), JSON.stringify(w.proc.unsettled))
    w.peek.prepare("UPDATE domino_match_financial_terms SET state = 'paid', settled_at_ms = 1 WHERE match_id = ?").run(second)
    w.pump(120_000)
    eq(outboxState(w, second), [['match-finished', true]], 'delivered once the settlement is proven')

    // в) Празен списък от обработчици би маркирал всичко като доставено без изпълнен ефект — забранено.
    refuses(() => createDominoOutboxProcessor({ store: () => null, handlers: [], scheduler: { setTimer: () => 0, clearTimer: () => undefined }, now: () => 0, onError: () => undefined }), /at least one handler/)
    ok(w.proc.module.describe().outbox !== null, 'the module exposes the processor counters')
  } finally { w.dispose() }
})

// ── [9] ──────────────────────────────────────────────────────────────

await check('[9] сверяване и защити на схемата: непозволените промени на ledger-а са отказани; разминаванията се откриват', () => {
  const w = createStartWorld({ finance: true, ledger: true })
  try {
    w.boot()
    const matchId = startPair(w)
    const db = w.peek
    // В ход: още една удръжка (над платените входове), удръжка с чужда сума, награда/връщане преди края — всичко е отказано от тригерите.
    refuses(() => db.prepare("INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES ('x1', ?, 'p9', 'domino_stake_debit', 5000, 1, 1)").run(matchId), /violates the financial rules/)
    refuses(() => db.prepare("INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES ('x2', ?, 'p1', 'domino_winner_payout', 9999, 1, 1)").run(matchId), /violates the financial rules/)
    refuses(() => db.prepare("INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES ('x3', ?, 'p9', 'domino_winner_payout', 8000, 1, 1)").run(matchId), /violates the financial rules/, 'a payout to someone who did not pay in')
    refuses(() => db.prepare("INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES ('x4', ?, 'p1', 'domino_stake_refund', 4000, 1, 1)").run(matchId), /violates the financial rules/, 'a refund must equal the debit')
    refuses(() => db.prepare("INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES ('x5', ?, 'p1', 'domino_stake_debit', 5000, 1, 1)").run(matchId), /UNIQUE|violates/, 'the same debit twice')
    refuses(() => db.prepare('UPDATE domino_match_economy_ledger SET amount = 1 WHERE match_id = ?').run(matchId), /immutable/)
    refuses(() => db.prepare('DELETE FROM domino_match_economy_ledger WHERE match_id = ?').run(matchId), /never deleted/)
    refuses(() => db.prepare('DELETE FROM domino_match_financial_terms WHERE match_id = ?').run(matchId), /never deleted/)
    refuses(() => db.prepare('UPDATE domino_match_financial_terms SET prize_amount = 9000, site_commission = 1000 WHERE match_id = ?').run(matchId), /fixed at the start/)
    eq(ledgerCount(w), 2)

    // След края: втора награда, връщане след награда, връщане на състоянието — отказани.
    w.playToEnd(matchId)
    refuses(() => db.prepare("INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES ('y1', ?, 'p1', 'domino_stake_refund', 5000, 1, 1)").run(matchId), /violates the financial rules/, 'a refund after the payout')
    refuses(() => db.prepare("UPDATE domino_match_financial_terms SET state = 'collected', settled_at_ms = NULL WHERE match_id = ?").run(matchId), /fixed at the start/)
    refuses(() => db.prepare("UPDATE domino_match_financial_terms SET state = 'refunded' WHERE match_id = ?").run(matchId), /fixed at the start/)
    ok(w.reconcile().ok)

    // Разминаване 1 (тригерите свалени като при външно подправяне): сума на наградата.
    db.exec('DROP TRIGGER trg_domino_ledger_immutable')
    db.prepare("UPDATE domino_match_economy_ledger SET amount = 7000 WHERE match_id = ? AND entry_type = 'domino_winner_payout'").run(matchId)
    ok(w.reconcile(matchId).problems.some((item) => item.code === 'payout_amount'), JSON.stringify(w.reconcile(matchId).problems))
    // Разминаване 2: платен мач без условия (старт без финансов ефект — моделът на тестовия ledger от Етап 5Д).
    const w2 = createStartWorld({ finance: false, ledger: true })
    try {
      w2.boot()
      w2.fillPair({ entryFee: 5000 })
      ok(w2.activeMatchOf(1) !== null)
      const report = reconcileDominoFinance(w2.peek as never)
      eq([report.ok, report.paidWithoutTerms, report.problems.map((item) => item.code)], [false, 1, ['paid_match_without_terms']], 'a paid match without financial terms is a discrepancy, never silently accepted')
    } finally { w2.dispose() }
  } finally { w.dispose() }
})

// ── [10] ─────────────────────────────────────────────────────────────

await check('[10] изтриване на профил: ledger-ът се анонимизира със собствена колона-снимка; недоставен outbox блокира; сумите и сверката остават', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    w.outboxExtra.mode = 'retry'
    const matchId = startPair(w)
    w.playToEnd(matchId)
    w.pump(10_000)
    eq(outboxState(w, matchId), [['match-finished', false]])
    eq(assessDominoProfileParticipation(w.peek as never, P(1)), 'unknown', 'an undelivered terminal event blocks the deletion')
    w.outboxExtra.mode = 'done'
    w.pump(120_000)
    eq(outboxState(w, matchId), [['match-finished', true]])
    eq(assessDominoProfileParticipation(w.peek as never, P(1)), 'absent', 'delivered: the deletion may proceed')
    const rowsBefore = w.dominoLedger(matchId).map((row) => [row.entry_type, row.amount, row.balance_after]).sort()
    const writer = w.db.connect()
    writer.exec('BEGIN IMMEDIATE')
    const alias = `deleted-${'a'.repeat(32)}`
    const anonymized = anonymizeDominoProfileHistory(writer as never, P(1), () => alias)
    writer.exec('COMMIT')
    eq(anonymized.matches, 1)
    const after = w.dominoLedger(matchId)
    ok(after.filter((row) => row.profile_id === P(1)).length === 0, 'no ledger row keeps the original profile')
    const aliased = after.filter((row) => row.profile_id === alias)
    ok(aliased.length >= 1 && aliased.every((row) => row.deleted_profile_id_snapshot === P(1)), 'the register carries its own deleted_profile_id_snapshot')
    eq(after.map((row) => [row.entry_type, row.amount, row.balance_after]).sort(), rowsBefore, 'amounts and order are untouched')
    ok(w.reconcile().ok, JSON.stringify(w.reconcile().problems))
    // Само анонимизация е позволена върху реда (друга промяна на профила — не).
    refuses(() => w.peek.prepare("UPDATE domino_match_economy_ledger SET profile_id = 'someone-else' WHERE profile_id = ?").run(alias), /immutable/)
  } finally { w.dispose() }
})

// ── [11] ─────────────────────────────────────────────────────────────

await check('[11] безплатен мач (вход 0): без финансови ефекти; мач без удържани входове никога не води до изплащане или връщане (R3)', () => {
  const w = createStartWorld({ finance: false, ledger: true })
  try {
    w.boot()
    const port = createDominoFinancePort()
    eq(port.startEffects({ matchId: 'm', entryFee: 0, profileIds: [P(1), P(2)] }), undefined, 'a free match gets no start effect')
    // Мач с вход, започнал БЕЗ финансов ефект (старият тестов модел): никой не е удържан → ефектите на края и на анулирането не плащат и не връщат нищо.
    w.fillPair({ entryFee: 5000 })
    const matchId = w.activeMatchOf(1)!
    ok(matchId !== null)
    const writer = w.db.connect()
    eq(runEffect(writer, createDominoFinishEffect(), context('finish', matchId, [P(1), P(2)], P(1)), true), { ok: true })
    eq(runEffect(writer, createDominoCancelEffect(), context('cancel', matchId, [P(1), P(2)]), true), { ok: true })
    eq([ledgerCount(w), termsCount(w)], [0, 0], 'no money was collected, so none is created or returned')
    const report = w.reconcile()
    eq([report.ok, report.paidWithoutTerms], [false, 1], 'the unsettled paid match is visible to the reconciliation, never silently accepted')
  } finally { w.dispose() }
})

// ── [12] ─────────────────────────────────────────────────────────────

await check('[12] изолация и документация: платен мач остава затворен; без чужди транзакции и реално време във финансовия слой; документацията знае Етап 6', () => {
  const read = (file: string): string => readFileSync(resolve(serverRoot, file), 'utf8')
  const strip = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const index = read('src/index.ts')
  const wiring = index.slice(index.indexOf('Домино (Етап 5Д): модулът на мачовете'), index.indexOf('Общи покани за заключени маси'))
  ok(wiring.includes('createDominoFinancePort') && wiring.includes('startEffects: dominoFinancePort.startEffects') && wiring.includes('finishEffects: dominoFinancePort.finishEffects'), 'the finance port is wired')
  ok(wiring.includes('recoveryEffectsForCancel: dominoFinancePort.recoveryEffectsForCancel') && wiring.includes('recoveryEffectsForFinish: dominoFinancePort.recoveryEffectsForFinish'))
  ok(wiring.includes('outbox: {'), 'the outbox consumer is wired')
  ok(!/paidMatchesAvailable\s*[:=]/.test(strip(index)), 'the paid-match gate is still never opened in index.ts')
  const gate = read('src/games/domino/tables/dominoPaidMatchGate.ts')
  ok(/DOMINO_PAID_MATCHES_AVAILABLE\s*=\s*false\s+as\s+boolean/.test(gate), 'paid matches stay unavailable in production')
  for (const file of ['dominoFinanceEffects', 'dominoFinanceReconcile', 'dominoOutboxProcessor']) {
    const source = strip(read(`src/games/domino/finance/${file}.ts`))
    ok(!/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|ATTACH|PRAGMA)\b/.test(source), `${file} never controls the transaction`)
    ok(!/Date\.now\(|setTimeout\(|setInterval\(|Math\.random\(|process\.exit/.test(source), `${file} has no real clock, timer or randomness`)
    ok(!/from '\.\.\/\.\.\/\.\.\/(db|game|voice|tables|notifications)\//.test(source), `${file} calls no other store`)
  }
  ok(!GAME_PRIZE_FORMATS.some((format) => String(format.gameKey).includes('domino')), 'Domino is not added to the public GAME_PRIZE_FORMATS')
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts
  ok(typeof scripts['check:domino-finance-stage6'] === 'string', 'package.json has the Stage 6 check')
  const docs = readFileSync(resolve(serverRoot, '..', 'docs', 'domino-architecture.md'), 'utf8')
  ok(docs.includes('## 47. Етап 6'), 'docs/domino-architecture.md has the Stage 6 section')
  ok(existsSync(join(serverRoot, 'src/games/domino/finance/dominoFinanceEffects.ts')))
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
if (failedChecks > 0) process.exit(1)
