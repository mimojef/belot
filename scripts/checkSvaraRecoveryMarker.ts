/**
 * checkSvaraRecoveryMarker.ts — маркерът „този браузър е виждал мача като започнат“ и диагностиката `[svara-recovery]`
 * (чисти модули, без браузър). Целта е да не се отваря резултат при обикновен вход, чужд профил, друг мач, изтекъл срок
 * или след изрично затваряне.
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraRecoveryMarker.ts
 */
import assert from 'node:assert/strict'
import {
  SVARA_RECOVERY_MARKER_KEY, SVARA_RECOVERY_MARKER_REFRESH_MS, SVARA_RECOVERY_MARKER_TTL_MS,
  createSvaraRecoveryDiagnostics, createSvaraRecoveryMarker, decideRecoveredFinishedOpen, type SvaraRecoveryStorage,
} from '../src/app/games/svara/svaraRecovery'

let passed = 0, failed = 0
function check(label: string, run: () => void) {
  try { run(); passed++; console.log(`  PASS  ${label}`) } catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function memoryStorage() {
  const map = new Map<string, string>()
  let writes = 0
  const storage: SvaraRecoveryStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { writes++; map.set(key, value) },
    removeItem: (key) => { map.delete(key) },
  }
  return { storage, map, writes: () => writes }
}

console.log('\ncheckSvaraRecoveryMarker\n')

check('без маркер (обикновен вход) нищо не съвпада', () => {
  const { storage } = memoryStorage()
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage })
  assert.equal(marker.matches('m1', 'p1'), false)
})

check('запомнен мач съвпада само за същия профил и същия мач', () => {
  const { storage } = memoryStorage()
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage })
  marker.remember('m1', 'p1')
  assert.equal(marker.matches('m1', 'p1'), true)
  assert.equal(marker.matches('m2', 'p1'), false, 'different match')
  assert.equal(marker.matches('m1', 'p2'), false, 'different profile')
})

check('чужд профил изхвърля маркера (не остава за следващия)', () => {
  const { storage, map } = memoryStorage()
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage })
  marker.remember('m1', 'p1')
  assert.equal(marker.matches('m1', 'p2'), false)
  assert.equal(map.has(SVARA_RECOVERY_MARKER_KEY), false)
  assert.equal(marker.matches('m1', 'p1'), false)
})

check('изрично затваряне трие маркера; чужд matchId не го трие', () => {
  const { storage } = memoryStorage()
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage })
  marker.remember('m1', 'p1')
  marker.clear('m2')
  assert.equal(marker.matches('m1', 'p1'), true, 'cleared by another match id')
  marker.clear('m1')
  assert.equal(marker.matches('m1', 'p1'), false)
  marker.remember('m3', 'p1')
  marker.clear()
  assert.equal(marker.matches('m3', 'p1'), false)
})

check('изтича след срока и се изхвърля; точно в срока още важи', () => {
  const { storage, map } = memoryStorage()
  let now = 1_000_000
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage, now: () => now })
  marker.remember('m1', 'p1')
  now += SVARA_RECOVERY_MARKER_TTL_MS
  assert.equal(marker.matches('m1', 'p1'), true)
  now += 1
  assert.equal(marker.matches('m1', 'p1'), false)
  assert.equal(map.has(SVARA_RECOVERY_MARKER_KEY), false)
})

check('подновяването не пише на всеки ход (най-много веднъж на минута), а след минута подновява срока', () => {
  const { storage, writes } = memoryStorage()
  let now = 5_000_000
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage, now: () => now })
  marker.remember('m1', 'p1')
  for (let index = 0; index < 20; index++) { now += 1_000; marker.remember('m1', 'p1') }
  assert.equal(writes(), 1, 'written on every action')
  now += SVARA_RECOVERY_MARKER_REFRESH_MS
  marker.remember('m1', 'p1')
  assert.equal(writes(), 2)
  marker.remember('m2', 'p1')
  assert.equal(writes(), 3, 'a new match must be written at once')
})

check('дълъг мач (3 ч): горещият път не чете и не пише хранилището; записи най-много на 10 мин; маркерът остава валиден', () => {
  const map = new Map<string, string>()
  let reads = 0, writes = 0
  const storage: SvaraRecoveryStorage = { getItem: (k) => { reads++; return map.get(k) ?? null }, setItem: (k, v) => { writes++; map.set(k, v) }, removeItem: (k) => { map.delete(k) } }
  let now = 9_000_000
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage, now: () => now })
  marker.remember('long', 'p1')
  const readsAfterFirst = reads
  // ход на всеки 20 s в продължение на 3 часа
  for (let t = 0; t < 3 * 3_600_000; t += 20_000) { now += 20_000; marker.remember('long', 'p1') }
  assert.equal(reads - readsAfterFirst, Math.floor(3 * 3_600_000 / SVARA_RECOVERY_MARKER_REFRESH_MS), 'четене само при подновяване (на 10 мин), не на всеки ход')
  assert.ok(writes <= 19, 'записи: ' + writes)
  assert.equal(marker.matches('long', 'p1'), true)
})

check('играчът е офлайн 45 мин при мач над 30 мин (последно виждане отпреди прекъсването): маркерът още е валиден', () => {
  const { storage } = memoryStorage()
  let now = 1_000_000
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage, now: () => now })
  marker.remember('m1', 'p1')
  now += 45 * 60_000
  assert.equal(marker.matches('m1', 'p1'), true)
  now += 24 * 3_600_000
  assert.equal(marker.matches('m1', 'p1'), false, 'предпазният таван (24 ч) все пак изтича')
})

check('решение за отваряне: само при маркер; не при изрично затворен/вече обработен; на екрана „Свара“ — без навигация; чужда активност (друга игра/друг мач) — без отваряне', () => {
  const base = { marked: true, dismissedOrHandled: false, onSvaraScreen: false, otherActivity: false }
  assert.equal(decideRecoveredFinishedOpen(base), 'open')
  assert.equal(decideRecoveredFinishedOpen({ ...base, marked: false }), 'skip', 'обикновен вход')
  assert.equal(decideRecoveredFinishedOpen({ ...base, dismissedOrHandled: true }), 'skip', 'изрично затворен / вече отворен')
  assert.equal(decideRecoveredFinishedOpen({ ...base, onSvaraScreen: true }), 'handled')
  assert.equal(decideRecoveredFinishedOpen({ ...base, otherActivity: true }), 'skip', 'не прекъсва друг мач/игра')
  assert.equal(decideRecoveredFinishedOpen({ ...base, marked: false, onSvaraScreen: true }), 'skip')
})

check('нов мач заменя маркера: резултатът на стария мач не се отваря повече; изрично затваряне на стария не пипа новия', () => {
  const { storage } = memoryStorage()
  const marker = createSvaraRecoveryMarker({ getStorage: () => storage })
  marker.remember('old', 'p1')
  marker.remember('new', 'p1')
  assert.equal(marker.matches('old', 'p1'), false)
  assert.equal(marker.matches('new', 'p1'), true)
  marker.clear('old')
  assert.equal(marker.matches('new', 'p1'), true)
})

check('повреден/чужд запис и време от бъдещето не дават съвпадение', () => {
  for (const raw of ['', '{', 'null', '[]', '{"matchId":1,"profileId":"p","at":1}', '{"matchId":"m","profileId":"p"}', JSON.stringify({ matchId: 'm', profileId: 'p', at: Date.now() + 3_600_000 })]) {
    const { storage, map } = memoryStorage()
    map.set(SVARA_RECOVERY_MARKER_KEY, raw)
    const marker = createSvaraRecoveryMarker({ getStorage: () => storage })
    assert.equal(marker.matches('m', 'p'), false, `matched: ${raw}`)
  }
})

check('недостъпно/хвърлящо хранилище: работи в паметта на страницата, без изключение', () => {
  const broken: SvaraRecoveryStorage = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }
  const marker = createSvaraRecoveryMarker({ getStorage: () => broken })
  marker.remember('m1', 'p1')
  assert.equal(marker.matches('m1', 'p1'), true)
  marker.clear('m1')
  const none = createSvaraRecoveryMarker({ getStorage: () => null })
  none.remember('m1', 'p1')
  assert.equal(none.matches('m1', 'p1'), true)
  none.clear()
  assert.equal(none.matches('m1', 'p1'), false)
})

check('диагностика: ред с JSON, ограничени стойности, лимит 40/мин + един обобщаващ ред', () => {
  const lines: string[] = []
  let now = 0
  const diag = createSvaraRecoveryDiagnostics({ now: () => now, write: (line) => lines.push(line) })
  diag.record('outage_begin', { cause: 'abandon', reason: 'x'.repeat(200) })
  assert.match(lines[0]!, /^\[svara-recovery\] \{"evt":"outage_begin","cause":"abandon","reason":"x{60}"\}$/)
  for (let index = 0; index < 100; index++) diag.record('resync_begin', { attempt: index })
  assert.equal(lines.length, 40, 'rate limit')
  now = 61_000
  diag.record('resolved', { outageMs: 5, attempts: 1 })
  assert.equal(lines.length, 42)
  assert.match(lines[40]!, /"suppressed":61/)
})

check('диагностика: хвърлящ приемник никога не стига до извикващия', () => {
  const diag = createSvaraRecoveryDiagnostics({ write: () => { throw new Error('sink') } })
  assert.doesNotThrow(() => diag.record('resolved'))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
