/**
 * checkLudoMatchStatus.ts — S1Б (net-recovery): B3 `ludo_match_status` — чиста логика, лимит и парсер.
 * (Реалният backend — T-ER8 без промяна на състоянието, T-ER12 — е в scripts/checkLudoReconnectE2E.ts.)
 *
 *  [S1]  T-ER2/3  runtime `finished` (10 s) и БД `finished` → `ended` + победител/finishedAt само към участник
 *  [S2]  T-ER4    runtime няма мача, БД казва `playing` → `pending` (не „приключил“)
 *  [S3]  T-ER1    runtime `in_progress` → `active`
 *  [S4]  T-ER11   runtime `in_progress`, цветът на заявителя е в leftColors → `left`
 *  [S5]  T-ER7    не-участник, липсващ мач, без профил → ЕДНАКЪВ `unknown` (един и същ обект/сериализация)
 *  [S6]  T-ER10   грешка при четене на БД → `unknown`, не `ended`
 *  [S7]           ростерът е официалният (БД): напусналият остава участник (получава `left`/`ended`, не `unknown`)
 *  [S8]           отговорът без изтичане: само state (+ winnerProfileId/finishedAt при ended)
 *  [L1]  T-ER9    лимит: 3 burst, после отказ; 6/мин възстановяване; по връзка; forget; ограничена карта
 *  [P1]           парсер: валиден → { type, matchId }; празен/дълъг/чужд тип → null
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs server/scripts/checkLudoMatchStatus.ts
 */
import assert from 'node:assert/strict'
import {
  LUDO_MATCH_STATUS_BURST,
  LUDO_MATCH_STATUS_LIMITER_MAX_ENTRIES,
  createLudoMatchStatusRateLimiter,
  resolveLudoMatchStatus,
  type LudoMatchStatusInput,
  type LudoMatchStatusRecordView,
} from '../src/game/ludoMatchStatus.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'

let passed = 0
let failed = 0
function check(label: string, run: () => void): void {
  try { run(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 600) : String(error)}`) }
}

console.log('\ncheckLudoMatchStatus\n')

const ME = 'profile-me'
const OTHER = 'profile-other'
const record = (patch: Partial<LudoMatchStatusRecordView> = {}): LudoMatchStatusRecordView => ({
  status: 'playing',
  players: [{ profileId: ME, color: 'red' }, { profileId: OTHER, color: 'blue' }],
  winnerProfileId: null,
  finishedAtMs: null,
  ...patch,
})
const input = (patch: Partial<LudoMatchStatusInput>): LudoMatchStatusInput => ({ profileId: ME, runtime: null, record: record(), ...patch })

check('[S1] T-ER2/3 runtime finished → ended (победител по цвят); БД finished без runtime → ended', () => {
  const fromRuntime = resolveLudoMatchStatus(input({
    runtime: { status: 'finished', leftColors: [], winnerColor: 'blue' },
    record: record({ finishedAtMs: 1_700_000_000_000 }),
  }))
  assert.deepEqual(fromRuntime, { state: 'ended', winnerProfileId: OTHER, finishedAt: 1_700_000_000_000 })
  const fromDb = resolveLudoMatchStatus(input({ record: record({ status: 'finished', winnerProfileId: ME, finishedAtMs: 1_700_000_001_000 }) }))
  assert.deepEqual(fromDb, { state: 'ended', winnerProfileId: ME, finishedAt: 1_700_000_001_000 })
  const noWinner = resolveLudoMatchStatus(input({ runtime: { status: 'finished', leftColors: [], winnerColor: null }, record: record() }))
  assert.equal(noWinner.state, 'ended')
  assert.equal(noWinner.winnerProfileId, null, 'без победител → null (не се измисля)')
})

check('[S2] T-ER4 runtime няма мача, БД playing → pending (не ended)', () => {
  assert.deepEqual(resolveLudoMatchStatus(input({})), { state: 'pending' })
})

check('[S3] T-ER1 runtime in_progress → active', () => {
  assert.deepEqual(resolveLudoMatchStatus(input({ runtime: { status: 'in_progress', leftColors: [], winnerColor: null } })), { state: 'active' })
  assert.deepEqual(resolveLudoMatchStatus(input({ runtime: { status: 'in_progress', leftColors: ['blue'], winnerColor: null } })), { state: 'active' }, 'напуснал е друг играч')
})

check('[S4] T-ER11 цветът на заявителя е в leftColors на още течащ мач → left', () => {
  assert.deepEqual(resolveLudoMatchStatus(input({ runtime: { status: 'in_progress', leftColors: ['red'], winnerColor: null } })), { state: 'left' })
})

check('[S5] T-ER7 не-участник / липсващ мач / без профил → ЕДНАКЪВ unknown', () => {
  const nonParticipant = resolveLudoMatchStatus(input({ profileId: 'stranger', runtime: { status: 'in_progress', leftColors: [], winnerColor: null } }))
  const missingMatch = resolveLudoMatchStatus(input({ record: null }))
  const noProfile = resolveLudoMatchStatus(input({ profileId: null }))
  const emptyProfile = resolveLudoMatchStatus(input({ profileId: '' }))
  const nonParticipantFinished = resolveLudoMatchStatus(input({ profileId: 'stranger', record: record({ status: 'finished', winnerProfileId: OTHER }) }))
  for (const result of [nonParticipant, missingMatch, noProfile, emptyProfile, nonParticipantFinished]) {
    assert.equal(JSON.stringify(result), JSON.stringify({ state: 'unknown' }))
  }
})

check('[S6] T-ER10 грешка при четене на БД → unknown (не ended), дори ако runtime има приключил мач', () => {
  assert.deepEqual(resolveLudoMatchStatus(input({ record: 'error' })), { state: 'unknown' })
  assert.deepEqual(resolveLudoMatchStatus(input({ record: 'error', runtime: { status: 'finished', leftColors: [], winnerColor: 'red' } })), { state: 'unknown' })
})

check('[S7] ростерът е официалният (БД): напусналият (изпаднал от match.players) остава участник', () => {
  // match.players би го няма; решението ползва само БД ростера → получава left/ended, не unknown.
  assert.equal(resolveLudoMatchStatus(input({ runtime: { status: 'in_progress', leftColors: ['red'], winnerColor: null } })).state, 'left')
  assert.equal(resolveLudoMatchStatus(input({ runtime: { status: 'finished', leftColors: ['red'], winnerColor: 'blue' } })).state, 'ended')
})

check('[S8] без изтичане: active/left/pending/unknown носят само state; ended — само winnerProfileId/finishedAt', () => {
  for (const result of [
    resolveLudoMatchStatus(input({ runtime: { status: 'in_progress', leftColors: [], winnerColor: null } })),
    resolveLudoMatchStatus(input({ runtime: { status: 'in_progress', leftColors: ['red'], winnerColor: null } })),
    resolveLudoMatchStatus(input({})),
    resolveLudoMatchStatus(input({ profileId: null })),
  ]) assert.deepEqual(Object.keys(result), ['state'])
  const ended = resolveLudoMatchStatus(input({ record: record({ status: 'finished', winnerProfileId: OTHER, finishedAtMs: 5 }) }))
  assert.deepEqual(Object.keys(ended).sort(), ['finishedAt', 'state', 'winnerProfileId'])
  assert.ok(!JSON.stringify(ended).includes('red') && !JSON.stringify(ended).includes('blue'), 'без цветове/ростер')
})

check('[L1] T-ER9 лимит: burst 3, после отказ; 6/мин; по връзка; forget; ограничена карта', () => {
  let clock = 1_000_000
  const limiter = createLudoMatchStatusRateLimiter({ now: () => clock })
  assert.equal(LUDO_MATCH_STATUS_BURST, 3)
  assert.deepEqual([1, 2, 3, 4, 5].map(() => limiter.tryTake('c1')), [true, true, true, false, false], '3 burst')
  assert.equal(limiter.tryTake('c2'), true, 'друга връзка има собствена кофа')
  clock += 9_000 // < 10 s (6/мин = 1 жетон на 10 s)
  assert.equal(limiter.tryTake('c1'), false, 'още няма жетон')
  clock += 1_500 // общо 10,5 s
  assert.equal(limiter.tryTake('c1'), true, 'един жетон се е върнал')
  assert.equal(limiter.tryTake('c1'), false)
  clock += 10 * 60_000
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.tryTake('c1')), [true, true, true, false], 'кофата се пълни най-много до burst')
  limiter.forget('c1')
  assert.equal(limiter.tryTake('c1'), true, 'след forget — нова кофа')
  const small = createLudoMatchStatusRateLimiter({ now: () => clock, maxEntries: 8 })
  for (let i = 0; i < 100; i++) small.tryTake(`x${i}`)
  assert.ok(small.size() <= 8, `картата е ограничена (${small.size()})`)
  assert.equal(LUDO_MATCH_STATUS_LIMITER_MAX_ENTRIES, 4096)
})

check('[P1] парсер: валидно; празно/дълго/чужд тип → null', () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'ludo_match_status_request', matchId: ' m-1 ' })), { type: 'ludo_match_status_request', matchId: 'm-1' })
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ludo_match_status_request' })), null)
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ludo_match_status_request', matchId: '   ' })), null)
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ludo_match_status_request', matchId: 'x'.repeat(129) })), null)
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ludo_match_status_request', matchId: 7 })), null)
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'ludo_game_state_request' })), { type: 'ludo_game_state_request' }, 'ludo_game_state_request е непроменен')
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
