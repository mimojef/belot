/**
 * checkDominoWinnerPrize — прозорецът „Победа!“ на Домино показва РЕАЛНО изплатената награда на победителя (от финансовия леджър, след комисионата). Само четене и показване: финансовата логика не е променена.
 * РЕАЛНОТО лоби, РЕАЛНИЯТ модул, РЕАЛНОТО хранилище и РЕАЛНИЯТ канал върху ИЗОЛИРАНА SQLite база (както checkDominoFinanceStage6). Целеви проверки.
 *
 *   [1] 2 играча, вход 5 000 (комисиона 20 %): във финалното състояние на победителя `prizeAmount` е точно реалният ред `domino_winner_payout` (8 000), не фондът (10 000); загубилият няма поле
 *   [2] 4 играча, вход 8 000 (комисиона 30 %): наградата е 22 400 (след комисионата), равна на изплатеното и на фиксираните условия; фондът е 32 000
 *   [3] Непоказан резултат (`domino_results`): победителят получава същата сума, загубилият — null; сумата е от леджъра на профила
 *   [4] Повторно искано финално състояние (reconnect): същата сума, от леджъра; никога от клиента
 *   [5] Мач без финансов ред (без изплащане): няма `prizeAmount` — клиентът не показва награда
 *   [6] Финансите не са пипани: леджърът и сверяването са същите (един ред за изплащане, сверяването е чисто, парите се запазват)
 *
 * Пускане: npm run check:domino-winner-prize (от папка server).
 */
import { strict as assert } from 'node:assert'
import { P, createStartWorld, type StartWorld, type Frame } from './dominoStartTestWorld.js'

let passedChecks = 0
let failedChecks = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passedChecks += 1; console.log(`  PASS  ${label}`) } catch (error) { failedChecks += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) }
}
const ok = (condition: unknown, message = 'assertion'): void => assert.ok(condition, message)
function eq<T>(actual: T, expected: T, message?: string): void { assert.deepStrictEqual(actual, expected, message) }

const funded = (w: StartWorld, ids: readonly number[], balance: number): void => { for (const i of ids) w.setBalance(i, balance) }
const winnerOf = (w: StartWorld, matchId: string): string => (w.peek.prepare('SELECT winner_profile_id FROM domino_match_results WHERE match_id = ?').get(matchId) as { winner_profile_id: string }).winner_profile_id
const indexOf = (profileId: string): number => Number(profileId.slice(1))
const finalState = (frames: readonly Frame[]): Frame | undefined => [...frames].reverse().find((frame) => frame.type === 'domino_match_state' && frame.view?.phase === 'finished')
const payoutRows = (w: StartWorld, matchId: string) => w.dominoLedger(matchId).filter((row) => row.entry_type === 'domino_winner_payout')

/** Играе мача до край с отворени връзки на всички участници (регистрирани като живи със заявка за състояние). */
function playWithConnections(w: StartWorld, matchId: string, seats: readonly number[]): Map<number, string> {
  const connections = new Map<number, string>()
  for (const i of seats) {
    const connection = w.openConnection(i)
    w.channelSend(connection, { type: 'request_domino_match_state', matchId })
    connections.set(i, connection)
  }
  w.playToEnd(matchId)
  w.pump(1000)
  return connections
}

await check('[1] 2 играча, вход 5 000 (комисиона 20 %): победителят получава `prizeAmount` = реалния ред за изплащане (8 000), не фонда (10 000); загубилият — без поле', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    funded(w, [1, 2], 20000)
    w.fillPair({ entryFee: 5000 })
    const matchId = w.activeMatchOf(1)!
    ok(matchId !== null, 'the match started')
    const connections = playWithConnections(w, matchId, [1, 2])
    const winner = winnerOf(w, matchId)
    const loser = winner === P(1) ? P(2) : P(1)
    const payouts = payoutRows(w, matchId)
    eq(payouts.map((row) => [row.profile_id, row.amount]), [[winner, 8000]], 'one real payout of the prize after the commission')
    const winnerFrame = finalState(w.framesOfConnection(connections.get(indexOf(winner))!, 'domino_match_state'))
    ok(winnerFrame !== undefined, 'the winner received the final state')
    eq(winnerFrame!.prizeAmount, 8000, 'the final state carries the real payout')
    ok(winnerFrame!.prizeAmount !== w.dominoTerms(matchId)!.pot, 'not the pot')
    const loserFrame = finalState(w.framesOfConnection(connections.get(indexOf(loser))!, 'domino_match_state'))
    ok(loserFrame !== undefined, 'the loser received the final state')
    ok(!('prizeAmount' in loserFrame!), 'the loser gets no prize field')
    // Сумата се праща само във финалното състояние, не по време на играта.
    const live = w.framesOfConnection(connections.get(indexOf(winner))!, 'domino_match_state').filter((frame) => frame.view?.phase !== 'finished')
    ok(live.length > 0 && live.every((frame) => !('prizeAmount' in frame)), 'no prize field before the end')
  } finally { w.dispose() }
})

await check('[2] 4 играча, вход 8 000 (комисиона 30 %): наградата 22 400 (след комисионата) = изплатеното = фиксираните условия; фондът е 32 000', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    for (const i of [3, 4, 5, 6]) w.levels.set(P(i), 3)
    funded(w, [3, 4, 5, 6], 20000)
    const roomId = w.create(3, { capacity: 4, entryFee: 8000, startMode: 'auto' })!
    for (const i of [4, 5, 6]) w.join(i, roomId)
    const matchId = w.activeMatchOf(3)!
    ok(matchId !== null, 'the 4-player match started')
    const terms = w.dominoTerms(matchId)!
    eq([terms.pot, terms.prize_amount, terms.site_commission], [32000, 22400, 9600])
    const connections = playWithConnections(w, matchId, [3, 4, 5, 6])
    const winner = winnerOf(w, matchId)
    const frame = finalState(w.framesOfConnection(connections.get(indexOf(winner))!, 'domino_match_state'))
    ok(frame !== undefined, 'the winner received the final state')
    eq(frame!.prizeAmount, 22400, 'the prize after the 30 % commission')
    eq(payoutRows(w, matchId).map((row) => row.amount), [22400])
    for (const [i, connection] of connections) {
      if (P(i) === winner) continue
      const other = finalState(w.framesOfConnection(connection, 'domino_match_state'))
      ok(other === undefined || !('prizeAmount' in other), `p${i} (not the winner) gets no prize`)
    }
  } finally { w.dispose() }
})

await check('[3] непоказан резултат (domino_results): победителят получава сумата от леджъра, загубилият — null', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    funded(w, [1, 2], 20000)
    w.fillPair({ entryFee: 5000 })
    const matchId = w.activeMatchOf(1)!
    w.playToEnd(matchId)
    w.pump(1000)
    const winner = winnerOf(w, matchId)
    const loser = winner === P(1) ? P(2) : P(1)
    const results = (profileId: string): Array<Record<string, unknown>> => {
      const connection = w.openConnection(indexOf(profileId), `res-${profileId}`)
      w.channelSend(connection, { type: 'request_domino_results', requestId: `r-${profileId}` })
      const frame = [...w.framesOfConnection(connection, 'domino_results')].pop()
      return (frame?.results ?? []) as Array<Record<string, unknown>>
    }
    const forWinner = results(winner)
    ok(forWinner.length === 1 && forWinner[0]!.matchId === matchId, 'the winner has the unseen result')
    eq(forWinner[0]!.prizeAmount, 8000, 'the real payout')
    const forLoser = results(loser)
    ok(forLoser.length === 1, 'the loser has the unseen result')
    eq(forLoser[0]!.prizeAmount, null, 'no prize for the loser')
  } finally { w.dispose() }
})

await check('[4] повторно искано финално състояние (reconnect): същата сума от леджъра', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    funded(w, [1, 2], 20000)
    w.fillPair({ entryFee: 5000 })
    const matchId = w.activeMatchOf(1)!
    const connections = playWithConnections(w, matchId, [1, 2])
    const winner = winnerOf(w, matchId)
    const connection = connections.get(indexOf(winner))!
    const before = w.framesOfConnection(connection, 'domino_match_state').length
    w.channelSend(connection, { type: 'request_domino_match_state', matchId, requestId: 'again' })
    const again = w.framesOfConnection(connection, 'domino_match_state').slice(before)
    // Мачът вече не е в runtime след края: ако сървърът още праща финално състояние, то носи същата сума; иначе клиентът го получава от domino_results (проверено в [3]).
    for (const frame of again) if (frame.view?.phase === 'finished') eq(frame.prizeAmount, 8000)
  } finally { w.dispose() }
})

await check('[5] мач без финансов ред (без изплащане): няма `prizeAmount` — клиентът не показва награда', () => {
  const w = createStartWorld({ finance: false, ledger: true })
  try {
    w.boot()
    w.fillPair({ entryFee: 5000 })
    const matchId = w.activeMatchOf(1)!
    ok(matchId !== null, 'the match started without a finance effect')
    const connections = playWithConnections(w, matchId, [1, 2])
    const winner = winnerOf(w, matchId)
    const frame = finalState(w.framesOfConnection(connections.get(indexOf(winner))!, 'domino_match_state'))
    ok(frame !== undefined && !('prizeAmount' in frame), 'no payout row, no prize field')
    eq(payoutRows(w, matchId).length, 0)
  } finally { w.dispose() }
})

await check('[6] финансите не са пипани: един ред за изплащане, сверяването е чисто, парите се запазват', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    funded(w, [1, 2], 20000)
    const total = w.totalWallets()
    w.fillPair({ entryFee: 5000 })
    const matchId = w.activeMatchOf(1)!
    playWithConnections(w, matchId, [1, 2])
    const winner = winnerOf(w, matchId)
    eq(payoutRows(w, matchId).length, 1)
    eq(w.balanceOfProfile(winner), 23000)
    ok(w.reconcile().ok, JSON.stringify(w.reconcile().problems))
    eq(w.totalWallets(), total - 2000, 'debits = prize + site commission')
  } finally { w.dispose() }
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed\n`)
process.exit(failedChecks === 0 ? 0 : 1)
