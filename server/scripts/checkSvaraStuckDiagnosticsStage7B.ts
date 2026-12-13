/**
 * checkSvaraStuckDiagnosticsStage7B.ts — Етап 7Б: диагностика при траен технически отказ на бот (ред `[svara-stuck]`, защита от
 * спам, админ изглед само за четене, без карти). Не добавя игрови или финансови правила и не прекратява мачове.
 *
 *  [1] запис: един ред при първия неуспех; само идентификатори и броячи; без карти и семе (и в самото съобщение на грешката)
 *  [2] защита от спам: редове на 1-ия, 5-ия и на всеки 20-и неуспех; обща горна граница на прозорец и брояч на пропуснатите;
 *      едно „resolved“ при възстановяване; нищо не остава след освобождаване
 *  [3] играта: поведението на lifecycle-а не е променено (същият брой опити, един retry, блок)
 *  [4] админ изглед през реалното лоби: само идентификатори и публични факти; не променя нищо; без карти и чипове
 *  [5] връзки: index.ts — само за админ, само GET
 *
 * Пускане: npx tsx scripts/checkSvaraStuckDiagnosticsStage7B.ts
 */

import { readFileSync } from 'node:fs'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { SvaraMatchError, type SvaraMatchState } from '../src/games/svara/engine/svaraMatch.js'
import { createSvaraLifecycle, SVARA_STUCK_REPORT_MAX_PER_WINDOW, svaraStuckShouldReport, type SvaraClock, type SvaraStuckEvent } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import type { SvaraDeadline } from '../src/games/svara/runtime/svaraDeadlines.js'
import { createSvaraMatchRuntime, type SvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { formatSvaraStuckLine } from '../src/games/svara/svaraTakeoverDiagnostics.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { FakeClock } from './lib/svaraLifecycleHarness.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 700)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}

// Чувствителни стойности, които никога не бива да стигнат до реда/изгледа.
const SECRET_CARDS = ['AS', 'KH', 'QD']
const SECRET_SEED = 'deadbeefcafe0123'
const T = 1_800_000_000_000
const dl = (generation: number, extra: Partial<SvaraDeadline> = {}): SvaraDeadline =>
  ({ kind: 'bot-action', key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]), generation, phase: 'in-progress', baseRevision: 0, deadlineAt: T, playerId: 'p1', roundId: 'r1', actionVersion: 0, ...extra })

/** Подменен runtime само за lifecycle-а: бот, чиито ходове (и резервният) се отказват; изгледът на бота съдържа „карти“ и семе. */
function stub(rejectAll: { value: boolean }) {
  const deadlines = [dl(1)]
  const calls: string[] = []
  const runtime = {
    hasMatch: () => true, isMatchFinished: () => false, getMatchRevision: () => 1, getPublicTable: () => ({ players: [] }),
    getDeadlinesForServer: () => structuredClone(deadlines),
    getDeadlineGeneration: (_m: string, kind: string) => deadlines.find((d) => d.kind === kind)?.generation ?? null,
    getRulesFacts: () => ({ botRules: true, paused: false }), getAutomaticCommand: () => null,
    getLifecycleView: () => ({ pause: null, botTurn: { playerId: 'p1', roundId: 'r1', actionVersion: 0, botMoves: 0, resumed: false }, botJoinPlayerIds: [], roundId: 'r1', revision: 1 }),
    getBotChoices: (_m: string, request: Record<string, unknown>) => ({ ...request, matchId: 'm', revision: 1, strategy: 'aggressive', seed: SECRET_SEED, looked: true, canLook: false,
      view: { ownCards: SECRET_CARDS, note: 'own hand' },
      options: { canAct: true, fold: true, noBet: false, call: 10, bet: null, blindBet: null, allIn: null, lookRequired: false, stayBlind: false } }),
    executeSystemCommand: (_m: string, _id: string, command: { type: string }) => {
      calls.push(command.type)
      if (rejectAll.value) throw new SvaraMatchError('not-allowed', 'rejected by the stub')
      deadlines.length = 0
      return { status: 'applied', type: command.type, completedRounds: [], phase: 'in-progress' }
    },
  } as unknown as SvaraMatchRuntime
  return { runtime, calls, deadlines }
}
const attempt = (lifecycle: { sync(id: string): void }, id = 'm1'): unknown => { try { lifecycle.sync(id); return null } catch (error) { return error } }

await scenario('1. Запис при траен отказ: само идентификатори и броячи, без карти и семе', () => {
  const rejecting = { value: true }
  const s = stub(rejecting)
  const clock = new FakeClock(); clock.time = T + 5
  const events: SvaraStuckEvent[] = []
  const lifecycle = createSvaraLifecycle(s.runtime, { clock, onChange: () => {}, onError: () => {}, onStuck: (e) => events.push(e) })
  lifecycle.refresh('m1')
  const error = attempt(lifecycle) as { code?: string; message?: string }
  check('първият неуспех хвърля както преди (bot-decision-failed)', error?.code === 'bot-decision-failed')
  check('съобщението на грешката е без карти и семе (стига до журнала на сървъра)', !SECRET_CARDS.some((c) => error.message!.includes(`"${c}"`)) && !error.message!.includes(SECRET_SEED) && !error.message!.includes('own hand') && error.message!.includes('allowed'), error.message)
  check('точно един запис „stuck“ при първия неуспех', events.length === 1 && events[0]!.kind === 'stuck' && events[0]!.info.failures === 1, events.length)
  const info = events[0]!.info
  check('идентификаторите са верни: мач, вид срок, играч, рунд, действие', info.matchId === 'm1' && info.code === 'bot-decision-failed' && info.deadlineKind === 'bot-action' && info.playerId === 'p1' && info.roundId === 'r1' && info.actionVersion === 0, info)
  const line = formatSvaraStuckLine(events[0]!, clock.time + 42_000)
  check('форматът на реда [svara-stuck]', /^\[svara-stuck\] state=stuck match=m1 code=bot-decision-failed kind=bot-action player=p1 round=r1 action=0 failures=1 since=42s suppressed=0 detail="/.test(line), line)
  check('редът е на един ред и без карти, семе и изглед на бота', !line.includes('\n') && !SECRET_CARDS.some((c) => line.includes(c)) && !line.includes(SECRET_SEED) && !line.includes('ownCards'), line)
  check('stuckMatches() го показва (копие)', lifecycle.stuckMatches().length === 1 && lifecycle.stuckMatches()[0] !== info)
  lifecycle.shutdown()
  check('след shutdown няма остатък', lifecycle.stuckMatches().length === 0)
})

await scenario('2. Защита от спам и възстановяване', () => {
  check('кога се записва: 1, 5, 20, 40, 60 … (не 2–4, 6–19)', [1, 5, 20, 40, 60].every((n) => svaraStuckShouldReport(n)) && [0, 2, 3, 4, 6, 19, 21, 39].every((n) => !svaraStuckShouldReport(n)))
  const rejecting = { value: true }
  const s = stub(rejecting)
  const clock = new FakeClock(); clock.time = T + 5
  const events: SvaraStuckEvent[] = []
  const lifecycle = createSvaraLifecycle(s.runtime, { clock, onChange: () => {}, onError: () => {}, onStuck: (e) => events.push(e) })
  lifecycle.refresh('m1')
  attempt(lifecycle)
  for (let i = 0; i < 400; i++) { try { clock.advanceBy(15_000) } catch { /* retry-ят хвърля към onError */ } }
  const reportedAt = events.filter((e) => e.kind === 'stuck').map((e) => e.info.failures)
  check('при 400 backoff стъпки (~100 мин) редовете са малко и по графика', reportedAt.join() === '1,5,20,40,60,80,100,120,140,160,180,200,220,240,260,280,300,320,340,360,380,400'.split(',').slice(0, reportedAt.length).join(',') && reportedAt.length >= 8 && reportedAt.length <= 25, reportedAt)
  check('няма нито един ред извън графика', reportedAt.every((n) => svaraStuckShouldReport(n)))
  check('един мач остава заседнал в изгледа (без дубликати)', lifecycle.stuckMatches().length === 1 && lifecycle.stuckMatches()[0]!.failures >= 400 - 5)
  // възстановяване
  rejecting.value = false
  for (let i = 0; i < 5 && lifecycle.stuckMatches().length > 0; i++) { try { clock.advanceBy(15_000) } catch { /* retry */ } }
  const resolved = events.filter((e) => e.kind === 'resolved')
  check('при възстановяване — точно един ред „resolved“ със същата серия', resolved.length === 1 && resolved[0]!.info.matchId === 'm1' && resolved[0]!.info.failures > 100, resolved.length)
  check('след възстановяване мачът не е в изгледа и редове повече не идват', lifecycle.stuckMatches().length === 0 && events.at(-1)!.kind === 'resolved')
  check('„resolved“ редът е без карти/семе', !SECRET_CARDS.some((c) => formatSvaraStuckLine(resolved[0]!, clock.time).includes(c)))
  lifecycle.shutdown()

  // Много мачове едновременно: обща горна граница и брояч на пропуснатите.
  const many = stub({ value: true })
  const clock2 = new FakeClock(); clock2.time = T + 5
  const events2: SvaraStuckEvent[] = []
  const lifecycle2 = createSvaraLifecycle(many.runtime, { clock: clock2, onChange: () => {}, onError: () => {}, onStuck: (e) => events2.push(e) })
  for (let i = 0; i < 40; i++) { lifecycle2.refresh(`x${i}`); attempt(lifecycle2, `x${i}`) }
  check(`40 мача отказват в един и същ миг: най-много ${SVARA_STUCK_REPORT_MAX_PER_WINDOW} реда, но всички са в изгледа`, events2.length === SVARA_STUCK_REPORT_MAX_PER_WINDOW && lifecycle2.stuckMatches().length === 40, { reported: events2.length, listed: lifecycle2.stuckMatches().length })
  clock2.time += 61_000
  const probe = stub({ value: true })
  void probe
  for (let i = 0; i < 40; i++) { try { clock2.advanceBy(15_000) } catch { /* retry */ } }
  const suppressedSeen = events2.some((e) => e.suppressed > 0)
  check('пропуснатите се отчитат в следващия записан ред (suppressed > 0)', suppressedSeen, events2.map((e) => e.suppressed).filter(Boolean))
  lifecycle2.shutdown()
})

await scenario('3. Поведението на lifecycle-а е непроменено (същите опити, един retry, без странични ефекти)', () => {
  const s = stub({ value: true })
  const clock = new FakeClock(); clock.time = T + 5
  const lifecycle = createSvaraLifecycle(s.runtime, { clock, onChange: () => {}, onError: () => {}, onStuck: () => { throw new Error('диагностиката не бива да влияе на играта') } })
  lifecycle.refresh('m1')
  const first = attempt(lifecycle) as { code?: string }
  check('грешка в обработчика на диагностиката не се разпространява и не променя изхода', first?.code === 'bot-decision-failed' && s.calls.length >= 1, s.calls)
  const callsAfterFirst = s.calls.length
  for (let i = 0; i < 25; i++) lifecycle.sync('m1')
  const d = lifecycle.diagnostics()
  check('входящи sync в рамките на backoff — без нови опити; точно един retry и един блок', s.calls.length === callsAfterFirst && d.retries === 1 && d.blocks === 1, { calls: s.calls.length, d })
  lifecycle.shutdown()
})

await scenario('4. Админ изглед през реалното лоби: само идентификатори и публични факти', () => {
  const clock = new (class implements SvaraClock {
    time = T; jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
    now = () => this.time
    schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
    defer = (callback: () => void) => this.schedule(callback, 0)
    advance(ms: number) { const end = this.time + ms; for (let n = 0; n < 50_000; n++) { const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]; if (!job) break; this.time = Math.max(this.time, job.at); job.active = false; try { job.callback() } catch { /* retry */ } } this.time = end }
  })()
  const runtime = createSvaraMatchRuntime({ now: clock.now, botRulesForTests: {} })
  const events: SvaraStuckEvent[] = []
  const lobby = createSvaraLobby({ runtime, clock, hasOtherGameCommitment: () => false, onError: () => {}, onStuck: (e) => events.push(e) })
  const frames = new Map<string, unknown[]>()
  for (const id of ['u1', 'u2']) {
    const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (frame: unknown) => frames.get(id)!.push(frame) } as never)
  }
  lobby.initializeRecovery?.()
  lobby.handle('u1', { type: 'create_svara_table', requestId: 'c', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' } as never)
  const matchId = [...frames.get('u1')!].map((f) => (typeof f === 'string' ? JSON.parse(f) : f) as { type: string; table?: { matchId: string } }).filter((f) => f.type === 'svara_table_updated').pop()!.table!.matchId
  lobby.handle('u2', { type: 'join_svara_table', matchId, requestId: 'j' } as never)
  // Ботът не може да изпълни нито един ход (и резервният е отказан) — както при дефект в двигателя.
  const original = runtime.executeSystemCommand.bind(runtime)
  ;(runtime as { executeSystemCommand: unknown }).executeSystemCommand = (id: string, commandId: string, command: { type: string }) => {
    if (command.type === 'bot-act') throw new SvaraMatchError('not-allowed', 'rejected for the test')
    return (original as (...a: unknown[]) => unknown)(id, commandId, command)
  }
  clock.advance(30_000) // изтича първият ход → заместване → планиран ход на бота → отказ
  const view = lobby.getStuckMatches()
  check('мачът е в админ изгледа', view.length === 1 && view[0]!.matchId === matchId, view.map((v) => v.matchId))
  const v = view[0]!
  check('публични факти: фаза, версия на правилата, ред на ход, заместен, срокове', v.phase === 'in-progress' && v.rulesVersion === 2 && v.botControlled.length === 1 && v.botControlled[0] === v.playerId && v.toActId === v.playerId && v.deadlines.length >= 1 && typeof v.revision === 'number', v)
  const json = JSON.stringify(view)
  check('изгледът е без карти, чипове, семе, стратегия и записа на мача', !/"(cards|hands|stacks|deck|botSeed|seed|botStrategy|processedCommands|ledger|view|ownCards)"/.test(json) && !/\b[2-9TJQKA][CDHS]\b/.test(json.replace(/"(matchId|roundId)":"[^"]*"/g, '')), json.slice(0, 300))
  const lines = events.map((e) => formatSvaraStuckLine(e, clock.time))
  check('редовете [svara-stuck] от лобито са без карти и семе', lines.length >= 1 && lines.every((l) => l.startsWith('[svara-stuck] state=stuck') && !/\b[2-9TJQKA][CDHS]\b/.test(l.replace(/match=\S+|round=\S+/g, ''))), lines[0])
  const before = JSON.stringify(runtime.exportInternalStateForServer(matchId))
  lobby.getStuckMatches(); lobby.getStuckMatches()
  check('прегледът е само за четене: състоянието на мача не се променя', JSON.stringify(runtime.exportInternalStateForServer(matchId)) === before)
  // връщане на действащия runtime: мачът излиза от изгледа
  ;(runtime as { executeSystemCommand: unknown }).executeSystemCommand = original
  clock.advance(60_000)
  check('след отстраняване на причината мачът излиза от изгледа и идва „resolved“', lobby.getStuckMatches().length === 0 && events.some((e) => e.kind === 'resolved'), { left: lobby.getStuckMatches().length, kinds: events.map((e) => e.kind) })
  lobby.shutdown()
})

await scenario('5. Връзки: само за админ, само GET', () => {
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const handler = index.slice(index.indexOf('async function handleAdminSvaraStuckMatchesRequest'), index.indexOf('async function handleAdminSvaraHeldPayoutsRequest'))
  check('маршрутът е /api/admin/svara/stuck-matches и проверява пълен админ', handler.includes("'/api/admin/svara/stuck-matches'") && handler.includes('isFullAdminSession(session)') && handler.includes('403'))
  check('отказва всичко освен GET (405) и не извиква нищо, което променя', handler.includes("req.method !== 'GET'") && handler.includes('405') && !/settle|release|close|exit|execute|abort/i.test(handler))
  check('обработчикът е свързан в рутера и редът [svara-stuck] се пише през общия форматьор', index.includes('handleAdminSvaraStuckMatchesRequest(req, res, requestUrl.pathname)') && index.includes('formatSvaraStuckLine(event, Date.now())'))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
