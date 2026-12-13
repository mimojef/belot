/**
 * checkSvaraGoldenRunsStage3A.ts — „златна проба“ за съвместимост със старите правила (Етап 3, стъпка 0).
 *
 * Мачове по СТАРИТЕ правила минават през истинския runtime, lifecycle и SQLite с изкуствен часовник и засети
 * случайни числа; след всеки успешен запис се взема отпечатък на пълния записан JSON (с нормализирано
 * пространство на системните команди — то е случаен UUID на всяка инстанция). Така всяка промяна на кода се
 * сравнява байт по байт с базовия commit: същите записи, същите срокове, същите кодове на грешки.
 *
 *   проверка (по подразбиране):  npx tsx scripts/checkSvaraGoldenRunsStage3A.ts
 *       сравнява с вписания в репото файл scripts/fixtures/svaraGoldenRunsOldRules.json (записан от
 *       базовия commit преди новите правила); ЛИПСА, повреда или непълнота на файла е ПРОВАЛ (код 1) —
 *       проверката не може да „мине“ без базови данни.
 *   записване на нова база:      ... --record <файл>      (изрично; файлът се одобрява и вписва в репото)
 *   сравнение с друг файл:       ... --compare <файл>
 *   SVARA_GOLDEN_MATCHES=<брой> (по подразбиране 80; различен брой от вписания се отказва)
 *
 * Скриптът не променя нищо извън временна папка.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, serializeSvaraStoredMatch } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle, type SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraMatchPersistence } from '../src/games/svara/runtime/svaraPersistence.js'

const args = process.argv.slice(2)
const DEFAULT_FIXTURE = fileURLToPath(new URL('./fixtures/svaraGoldenRunsOldRules.json', import.meta.url))
const mode = args[0] === '--record' ? '--record' : '--compare'
const file = args[0] === '--record' || args[0] === '--compare' ? args[1] : args.length === 0 ? DEFAULT_FIXTURE : undefined
// Липсата на базови данни никога не е „успех“: без файл (или с неразбран аргумент) проверката пропада.
if (!file) { console.log('ПРОВАЛ: употреба — без аргументи (вписаният файл) | --record <файл> | --compare <файл>'); process.exit(1) }
const TOTAL = Number(process.env.SVARA_GOLDEN_MATCHES ?? 80)

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class FakeClock implements SvaraClock {
  time = 1_800_000_000_000
  jobs: Array<{ at: number; callback: () => void; active: boolean }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => {
    const job = { at: this.time + delay, callback, active: true }
    this.jobs.push(job)
    return () => { job.active = false }
  }
  defer = (callback: () => void) => this.schedule(callback, 0)
  /** Изпълнява най-ранния активен таймер; false — няма такъв. */
  advanceToNext(): boolean {
    const job = this.jobs.filter((j) => j.active).sort((a, b) => a.at - b.at)[0]
    if (!job) return false
    this.time = Math.max(this.time, job.at)
    job.active = false
    job.callback()
    this.jobs = this.jobs.filter((j) => j.active)
    return true
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const digest = (json: string) => createHash('sha256').update(json.replace(UUID, 'NAMESPACE')).digest('hex').slice(0, 16)

let golden!: { baseCommit?: string; matches: number; results: Record<string, string[]> }
if (mode === '--compare') {
  // Първо базата (бърз отказ): без валиден файл нищо не се пуска и резултатът е ПРОВАЛ.
  try { golden = JSON.parse(readFileSync(file, 'utf8')) } catch (cause) { console.log(`ПРОВАЛ: базовият файл липсва или е повреден (${file}): ${(cause as Error).message}`); process.exit(1) }
  const goldenTotal = Object.values(golden.results ?? {}).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0)
  const incomplete = !golden.results || typeof golden.results !== 'object' || golden.matches !== TOTAL
    || Object.keys(golden.results).length !== TOTAL || !Object.values(golden.results).every((list) => Array.isArray(list) && list.length > 0) || goldenTotal < 1000
  if (incomplete) {
    console.log(`ПРОВАЛ: базовият файл е непълен или за друг брой мачове (в него: ${golden.matches}, пускани сега: ${TOTAL}, отпечатъци: ${goldenTotal}, нужни ≥ 1000 и по един списък за всеки мач)`)
    process.exit(1)
  }
}

const directory = mkdtempSync(join(tmpdir(), 'svara-golden-'))
process.env.SVARA_TEST_ENABLED = '1'
await ensureServerDatabaseReady({ databaseFilePathOverride: join(directory, 'golden.sqlite') })
const store = await createSvaraMatchSnapshotStore(join(directory, 'golden.sqlite'))

const results: Record<string, string[]> = {}
for (let seed = 1; seed <= TOTAL; seed++) {
  const rnd = mulberry32(seed * 9973)
  const digests: string[] = []
  const players = 2 + (seed % 3)
  const ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
  const matchId = `g-${seed}`
  const clock = new FakeClock()
  const persistence: SvaraMatchPersistence = { ...store,
    save(candidate, expected, options) {
      store.save(candidate, expected, options)
      digests.push(digest(serializeSvaraStoredMatch(candidate)))
    } }
  const dealRandom = mulberry32(seed)
  const orderRandom = mulberry32(seed + 77)
  const runtime = createSvaraMatchRuntime({ persistence, now: clock.now,
    random: { nextInt: (max: number) => Math.floor(dealRandom() * max) }, seatOrder: { nextInt: (max: number) => Math.floor(orderRandom() * max) } })
  // tickBudgetMs: 0 — златната проба сравнява с поведението отпреди бюджета на Етап 3Г: бюджетът при бавен запис (≥ 20 ms) отлага срок и променя реда на стъпките на теста (не данните на играта).
  const lifecycle = createSvaraLifecycle(runtime, { clock, tickBudgetMs: 0, onChange: () => {}, onError: (cause) => digests.push(`L:${(cause as { code?: string })?.code ?? String(cause).slice(0, 40)}`) })
  let serial = 0
  const run = (playerId: string, command: Record<string, unknown>): void => {
    try { lifecycle.sync(matchId) } catch (cause) { digests.push(`S:${(cause as { code?: string })?.code ?? 'x'}`) }
    try { runtime.executeParticipantCommand(matchId, { playerId }, `c${++serial}`, command) } catch (cause) { digests.push(`E:${(cause as { code?: string })?.code ?? String(cause).slice(0, 40)}`) }
    try { lifecycle.refresh(matchId); lifecycle.sync(matchId) } catch (cause) { digests.push(`S:${(cause as { code?: string })?.code ?? 'x'}`) }
  }
  runtime.registerMatch({ matchId, creator: { playerId: 'p1' }, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', turnSeconds: ([15, 20, 30] as const)[seed % 3] })
  for (const id of ids.slice(1)) run(id, { type: 'join-seat' })
  run('p1', { type: 'start-match' })
  for (let step = 0; step < 4000 && runtime.hasMatch(matchId) && !runtime.isMatchFinished(matchId); step++) {
    const view = runtime.getLifecycleView(matchId)
    const actor = view.actorId
    const roll = rnd()
    const seat = ids[Math.floor(rnd() * ids.length)]!
    if (actor && roll < 0.55) {
      const playerView = runtime.getPlayerView(matchId, { playerId: actor })
      const o = playerView.options
      if (!playerView.view.ownLooked && rnd() < 0.5) { run(actor, { type: 'look' }); continue }
      const actions: Array<Record<string, unknown>> = []
      if (o) {
        if (o.noBet) actions.push({ kind: 'no-bet' })
        if (o.stayBlind) actions.push({ kind: 'stay-blind' })
        if (o.call !== null) actions.push({ kind: 'call' }, { kind: 'call' })
        if (o.bet) actions.push({ kind: 'bet', total: o.bet.min + Math.floor(rnd() * (o.bet.max - o.bet.min + 1) * 0.15) })
        if (o.blindBet) actions.push({ kind: 'blind-bet', total: o.blindBet.min })
        if (o.allIn !== null && rnd() < 0.3) actions.push({ kind: 'all-in' })
        if (o.fold && rnd() < 0.5) actions.push({ kind: 'fold' })
      }
      run(actor, { type: 'act', action: actions.length ? actions[Math.floor(rnd() * actions.length)]! : { kind: 'fold' } })
    } else if (roll < 0.555) run(seat, { type: 'exit' })
    else if (roll < 0.62) run(seat, { type: 'request-return' })
    else if (view.roundKind === 'svara-joining' && roll < 0.82) run(seat, { type: rnd() < 0.6 ? 'svara-join' : 'svara-decline' })
    else if (view.roundKind === 'reveal-choice' && roll < 0.88) run(view.revealChoice!.winnerId, { type: rnd() < 0.5 ? 'reveal-cards' : 'hide-cards' })
    else if (!clock.advanceToNext()) break
  }
  lifecycle.shutdown()
  results[String(seed)] = digests
}
store.close()
try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка */ }

const total = Object.values(results).reduce((sum, list) => sum + list.length, 0)
const finished = Object.values(results).filter((list) => list.length > 0).length
if (mode === '--record') {
  writeFileSync(file, JSON.stringify({ baseCommit: process.env.SVARA_GOLDEN_BASE_COMMIT ?? null, matches: TOTAL, results }))
  console.log(`записани ${total} отпечатъка от ${finished} мача в ${file}`)
  process.exit(0)
}
let differences = 0
for (const seed of Object.keys(golden.results)) {
  const a = golden.results[seed]!, b = results[seed] ?? []
  const limit = Math.max(a.length, b.length)
  for (let i = 0; i < limit; i++) {
    if (a[i] !== b[i]) { differences++; console.log(`  РАЗЛИКА: мач ${seed}, стъпка ${i}: ${a[i]} ≠ ${b[i]}`); break }
  }
}
console.log(`сравнени ${total} отпечатъка от ${finished} мача (база ${golden.baseCommit ?? 'неизвестна'}): ${differences === 0 ? 'ИДЕНТИЧНИ' : `${differences} мача с разлика`}`)
process.exit(differences === 0 ? 0 : 1)
