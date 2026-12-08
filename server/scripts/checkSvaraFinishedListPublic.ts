/**
 * Етап 6Б2 — regression check за списъка „Приключили“ в лобито на Свара.
 *
 *  [1] listRecentFinishedPublic ≡ listRecentFinished (съдържание, ред, двучасов
 *      прозорец и граница, филтри/статуси) — вкл. повредени, непълни, „исторически“
 *      и патологични записи (дублирани ключове, прекалено дълбок JSON, JSON5…).
 *  [2] EXPLAIN: публичната заявка ползва индекса по finished_at.
 *  [3] Лоби: 0 четения при publish без получатели, 1 при много получатели,
 *      първоначално състояние на нов абонат, приключване на мач, store без
 *      публичния метод (fallback към listRecentFinished).
 *  [4] Recovery (прогресът при старт ползва непроменения listRecentFinished) и
 *      restore (нов store + лоби върху същата база → същият списък).
 *
 * Само отделни временни бази през истинските миграции; snapshot-ите се създават
 * от реалния runtime (без локални потребителски данни).
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, type SvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraMatchPersistence } from '../src/games/svara/runtime/svaraPersistence.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraLobby, SVARA_FINISHED_VISIBILITY_HOURS } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraLobbyClientMessage, SvaraLobbyServerMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'

const savedEnv = { svara: process.env.SVARA_TEST_ENABLED, node: process.env.NODE_ENV }
process.env.SVARA_TEST_ENABLED = '1'
delete process.env.NODE_ENV

const tempDirs: string[] = []
async function freshDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'svara-finished-public-'))
  tempDirs.push(dir)
  const path = join(dir, 'db.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: path })
  return path
}

const sqlTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19)

/** Реални приключили мачове през runtime-а (вторият играч излиза → победител първият). */
function seedFinished(store: SvaraMatchPersistence, count: number, prefix = 'fin'): string[] {
  const runtime = createSvaraMatchRuntime({ persistence: store, now: () => Date.now() })
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    const a = `${prefix}-a-${i}`, b = `${prefix}-b-${i}`, matchId = randomUUID()
    runtime.registerMatch({ matchId, creator: { playerId: a }, capacity: 2, entryFee: 5000 + i * 10, entryPercent: 1, startMode: 'auto' })
    runtime.executeParticipantCommand(matchId, { playerId: b }, `join-${b}`, { type: 'join-seat' })
    runtime.executeParticipantCommand(matchId, { playerId: b }, `exit-${b}`, { type: 'exit' })
    assert.equal(runtime.getPublicTable(matchId).phase, 'finished')
    ids.push(matchId)
  }
  return ids
}

type Counted = { persistence: SvaraMatchPersistence; calls: Record<string, number>; args: Record<string, unknown[][]>; reset(): void }
function counted(store: SvaraMatchPersistence, omit: string[] = []): Counted {
  const calls: Record<string, number> = {}
  const args: Record<string, unknown[][]> = {}
  const persistence: Record<string, unknown> = {}
  for (const key of ['save', 'saveTableAccess', 'load', 'loadActiveMatches', 'findActiveMatchId', 'listRecentFinished', 'listRecentFinishedPublic']) {
    const method = (store as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[key]
    if (!method || omit.includes(key)) continue
    persistence[key] = (...a: unknown[]) => { calls[key] = (calls[key] ?? 0) + 1; (args[key] ??= []).push(a); return method.apply(store, a) }
  }
  return { persistence: persistence as unknown as SvaraMatchPersistence, calls, args, reset() { for (const k of Object.keys(calls)) delete calls[k]; for (const k of Object.keys(args)) delete args[k] } }
}

/** Контролиран часовник (таймерите на lifecycle се изпълняват само при advance). */
type Job = { at: number; order: number; callback: () => void }
class Clock implements SvaraClock {
  time = Date.now()
  private order = 0
  readonly jobs = new Set<Job>()
  now = () => this.time
  schedule = (callback: () => void, delay: number) => {
    const job = { at: this.time + Math.max(0, delay), order: this.order++, callback }
    this.jobs.add(job)
    return () => { this.jobs.delete(job) }
  }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let n = 0; ; n++) {
      assert(n < 100_000, 'unbounded timer loop')
      let next: Job | null = null
      for (const job of this.jobs) if (job.at <= end && (!next || job.at < next.at || (job.at === next.at && job.order < next.order))) next = job
      if (!next) break
      this.jobs.delete(next)
      this.time = next.at
      next.callback()
    }
    this.time = end
  }
}

function mountLobby(persistence: SvaraMatchPersistence, extra: Partial<Parameters<typeof createSvaraLobby>[0]> = {}) {
  const frames = new Map<string, SvaraLobbyServerMessage[]>()
  const faults: unknown[] = []
  const clock = new Clock()
  const lobby = createSvaraLobby({ persistence, clock, hasOtherGameCommitment: () => false, onError: (cause) => faults.push(cause), ...extra })
  const attach = (id: string) => {
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => ({ account: { role: 'admin' }, profile: { profileId: id } }),
      send: (frame) => frames.get(id)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) })
  }
  const send = (id: string, message: Record<string, unknown>) => lobby.handle(id, message as SvaraLobbyClientMessage)
  const lists = (id: string) => frames.get(id)!.filter((f): f is Extract<SvaraLobbyServerMessage, { type: 'svara_tables_list' }> => f.type === 'svara_tables_list')
  return { lobby, frames, faults, attach, send, lists, clock }
}

const results: string[] = []
const ok = (name: string) => { results.push(name); console.log(`  PASS ${name}`) }

console.log('Svara finished list (Етап 6Б2)')
const realNow = Date.now
try {
  // [1] идентичност: стар и нов метод върху реални и патологични записи
  {
    const path = await freshDb()
    const store = await createSvaraMatchSnapshotStore(path)
    const seededIds = seedFinished(store, 6)
    const db = new DatabaseSync(path)
    const template = JSON.parse((db.prepare("SELECT snapshot_json FROM svara_match_snapshots WHERE match_status = 'finished' LIMIT 1").get() as { snapshot_json: string }).snapshot_json)
    // Фиксирано „сега“ за двата метода → детерминирана граница на прозореца.
    const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)
    Date.now = () => NOW
    const cutoffMs = NOW - SVARA_FINISHED_VISIBILITY_HOURS * 3_600_000
    db.exec('PRAGMA ignore_check_constraints = ON')
    // Реалните мачове (шаблонът) получават finished_at = CURRENT_TIMESTAMP — закрепват
    // се спрямо NOW (вътре в прозореца), за да не зависи тестът от датата на изпълнение.
    const pin = db.prepare('UPDATE svara_match_snapshots SET finished_at = ? WHERE match_id = ?')
    seededIds.forEach((id, i) => pin.run(sqlTime(NOW - 90 * 60_000 + i * 1000), id))
    const insert = db.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 9, ?, ?, ?)`)
    let n = 0
    const at = (offsetSeconds: number) => sqlTime(NOW - 30 * 60_000 + offsetSeconds * 1000)
    const add = (label: string, mutate: (s: any, id: string) => unknown, opts: { status?: string; finishedAt?: string | null; raw?: (id: string) => string } = {}) => {
      const id = `${String(++n).padStart(3, '0')}-${label}`
      const json = opts.raw ? opts.raw(id) : (() => { const s = structuredClone(template); s.matchId = id; const r = mutate(s, id); return JSON.stringify(r === undefined ? s : r) })()
      insert.run(id, opts.status ?? 'finished', json, opts.finishedAt === undefined ? at(n) : opts.finishedAt)
      return id
    }
    const shownIds: string[] = [...seededIds]
    shownIds.push(add('valid', () => undefined))
    shownIds.push(add('capacity-4', (s) => { s.state.config.capacity = 4 }))
    shownIds.push(add('unicode', (s) => { s.state.seats = ['Иван', '😀 emoji', 'esc\ud800lone']; s.state.winnerId = 'Иван'; s.state.config.capacity = 3 }))
    shownIds.push(add('winner-not-seated', (s) => { s.state.winnerId = 'ghost' }))
    shownIds.push(add('winner-number', (s) => { s.state.winnerId = 7 }))
    shownIds.push(add('winner-missing', (s) => { delete s.state.winnerId }))
    shownIds.push(add('entry-zero', (s) => { s.state.config.entryFee = 0 }))
    add('not-json', () => undefined, { raw: () => 'PRIVATE-CARDS not json' })
    add('json5', () => undefined, { raw: (id) => `{matchId:'${id}',state:{phase:'finished'}}` })
    add('trailing-comma', () => undefined, { raw: (id) => `{"matchId":"${id}",}` })
    add('null-top', () => null)
    add('array-top', () => [1, 2])
    add('state-missing', (s) => { delete s.state })
    add('state-null', (s) => { s.state = null })
    add('state-string', (s) => { s.state = 'finished' })
    add('config-missing', (s) => { delete s.state.config })
    add('phase-other', (s) => { s.state.phase = 'in-progress' })
    add('match-id-mismatch', (s) => { s.matchId = 'someone-else' })
    add('capacity-string', (s) => { s.state.config.capacity = '2' })
    add('capacity-5', (s) => { s.state.config.capacity = 5 })
    add('entry-float', (s) => { s.state.config.entryFee = 1.5 })
    add('entry-string', (s) => { s.state.config.entryFee = '5000' })
    add('entry-unsafe', () => undefined, { raw: (id) => { const s = structuredClone(template); s.matchId = id; s.state.config.entryFee = 123456789; return JSON.stringify(s).replace('"entryFee":123456789', '"entryFee":9007199254740993') } })
    add('seats-empty', (s) => { s.state.seats = [] })
    add('seats-five', (s) => { s.state.seats = ['a', 'b', 'c', 'd', 'e'] })
    add('seats-blank', (s) => { s.state.seats = ['a', '  '] })
    add('seats-number', (s) => { s.state.seats = ['a', 1] })
    add('seats-object', (s) => { s.state.seats = { 0: 'a' } })
    // Патологични (само при външна намеса) — проекцията би се разминала; старият път ги решава еднакво.
    shownIds.push(add('dup-top-matchid', () => undefined, { raw: (id) => { const s = structuredClone(template); s.matchId = id; return JSON.stringify(s).replace('{', `{"matchId":"stale-first",`) } }))
    shownIds.push(add('dup-state-phase', () => undefined, { raw: (id) => { const s = structuredClone(template); s.matchId = id; return JSON.stringify(s).replace('"state":{', '"state":{"phase":"lobby",') } }))
    shownIds.push(add('dup-config-capacity', () => undefined, { raw: (id) => { const s = structuredClone(template); s.matchId = id; return JSON.stringify(s).replace('"config":{', '"config":{"capacity":"x",') } }))
    shownIds.push(add('too-deep-for-sqlite', (s) => { s.deep = JSON.parse('['.repeat(1200) + ']'.repeat(1200)) }))
    // Статуси и прозорец
    add('status-closed', () => undefined, { status: 'closed' })
    add('finished-at-null', () => undefined, { finishedAt: null })
    shownIds.push(add('boundary-included', () => undefined, { finishedAt: sqlTime(cutoffMs) }))
    add('boundary-excluded', () => undefined, { finishedAt: sqlTime(cutoffMs - 1000) })
    add('old-3h', () => undefined, { finishedAt: sqlTime(NOW - 3 * 3_600_000) })
    shownIds.push(add('tie-a', () => undefined, { finishedAt: sqlTime(NOW - 60_000) }))
    shownIds.push(add('tie-b', () => undefined, { finishedAt: sqlTime(NOW - 60_000) }))
    db.close()

    for (const hours of [SVARA_FINISHED_VISIBILITY_HOURS, 24]) {
      const before = store.listRecentFinished!(hours)
      const after = store.listRecentFinishedPublic!(hours)
      assert.deepEqual(after, before, `identical list for ${hours} h`)
    }
    const list = store.listRecentFinishedPublic!(SVARA_FINISHED_VISIBILITY_HOURS)
    const shown = new Set(list.map((m) => m.matchId))
    for (const id of shownIds) assert(shown.has(id), `${id} is shown (as before)`)
    for (const id of [...shown]) if (!shownIds.includes(id)) assert.fail(`unexpected ${id}`)
    // Ред: finished_at DESC, match_id DESC (вкл. равенства)
    const order = list.map((m) => m.finishedAt)
    assert.deepEqual(order, [...order].sort((a, b) => b - a))
    const ties = list.filter((m) => m.matchId.endsWith('tie-a') || m.matchId.endsWith('tie-b')).map((m) => m.matchId)
    assert.deepEqual(ties, [...ties].sort().reverse())
    assert.equal(list.find((m) => m.matchId.endsWith('dup-top-matchid'))?.matchId.endsWith('dup-top-matchid'), true, 'duplicate keys use the JSON.parse (last) value')
    assert.equal(list.find((m) => m.matchId.endsWith('unicode'))?.playerIds[2], 'esc\ud800lone', 'escaped lone surrogate survives the projection')
    Date.now = realNow
    store.close()
    ok(`identity: listRecentFinishedPublic ≡ listRecentFinished (2 h and 24 h) over ${n + 6} rows — valid, corrupt, incomplete, pathological, statuses, window boundary, ties`)
  }

  // [2] EXPLAIN
  {
    const path = await freshDb()
    const db = new DatabaseSync(path, { readOnly: true })
    // Точно SQL-ът от store-а (извлечен от източника — без разминаване между теста и кода).
    const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/db/svaraMatchSnapshotStore.ts'), 'utf8')
    const storeSql = /const recentFinishedPublic = database\.prepare\(`([\s\S]*?)`\)/.exec(source)?.[1]
    assert(storeSql, 'public summary SQL found in the store')
    const detail = (db.prepare(`EXPLAIN QUERY PLAN ${storeSql}`).all('2026-01-01 00:00:00') as Array<{ detail: string }>)
      .map((r) => r.detail).join(' | ')
    assert.match(detail, /SEARCH svara_match_snapshots USING INDEX idx_svara_match_snapshots_finished_at/, detail)
    assert.doesNotMatch(detail, /SCAN svara_match_snapshots/, detail)
    assert.doesNotMatch(detail, /TEMP B-TREE FOR ORDER BY/, detail) // редът идва от индекса (count(DISTINCT) е върху ключовете на едно ниво)
    // Към JS се връщат само тези колони — не целият snapshot_json.
    assert.deepEqual(db.prepare(storeSql).columns().map((c) => c.name), ['match_id', 'finished_at', 'projection', 'duplicate_keys'])
    db.close()
    ok('EXPLAIN: the public summary query searches idx_svara_match_snapshots_finished_at (no table scan, no sort)')
  }

  // [3] лоби: брой четения според получателите
  {
    const path = await freshDb()
    const store = await createSvaraMatchSnapshotStore(path)
    seedFinished(store, 4, 'seed')
    const c = counted(store)
    const t = mountLobby(c.persistence)
    assert.equal(t.lobby.initializeRecovery(), 'ready')
    const reads = () => (c.calls.listRecentFinishedPublic ?? 0) + (c.calls.listRecentFinished ?? 0)
    for (const id of ['a', 'b', 's1', 's2', 's3', 's4']) t.attach(id)

    c.reset()
    t.send('a', { type: 'create_svara_table', requestId: 'r1', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
    const matchA = [...t.frames.get('a')!].reverse().find((f) => f.type === 'svara_table_updated')
    assert(matchA && matchA.type === 'svara_table_updated')
    assert.equal(reads(), 0, 'publish without list recipients reads nothing')

    c.reset()
    for (const id of ['s1', 's2', 's3']) t.send(id, { type: 'request_svara_tables_list' })
    assert.equal(c.calls.listRecentFinishedPublic, 3, 'each new subscriber gets its initial state (one read each)')
    assert.equal(c.calls.listRecentFinished ?? 0, 0, 'the public list never uses the full-parse method')
    const initial = t.lists('s1').at(-1)!
    assert.deepEqual(initial.finished!.map((m) => m.matchId), store.listRecentFinished!(SVARA_FINISHED_VISIBILITY_HOURS).map((m) => m.matchId))
    assert.equal(initial.finished!.length, 4)

    c.reset()
    for (const id of ['s1', 's2', 's3']) t.frames.set(id, [])
    t.send('b', { type: 'create_svara_table', requestId: 'r2', capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    assert.equal(reads(), 1, 'one read for one publish with three list recipients')
    const delivered = ['s1', 's2', 's3'].map((id) => t.lists(id))
    for (const l of delivered) assert.equal(l.length, 1)
    assert.deepEqual(delivered[1]![0]!.finished, delivered[0]![0]!.finished)
    assert.deepEqual(delivered[2]![0]!.finished, delivered[0]![0]!.finished)
    const bTable = [...t.frames.get('b')!].reverse().find((f) => f.type === 'svara_table_updated')
    assert(bTable && bTable.type === 'svara_table_updated')
    t.send('b', { type: 'leave_svara_table', requestId: 'r3', matchId: bTable.table.matchId })

    // Приключване на мач → абонатите получават новия приключил мач
    t.send('s4', { type: 'join_svara_table', requestId: 'r4', matchId: matchA.table.matchId })
    for (const id of ['s1', 's2', 's3']) t.frames.set(id, [])
    c.reset()
    t.send('s4', { type: 'leave_svara_table', requestId: 'r5', matchId: matchA.table.matchId })
    t.clock.advance(10 * 60_000) // срокът за отсъствие/изход изтича → мачът приключва
    const latest = t.lists('s1').at(-1)!
    // finished_at е със секундна точност: при равенство редът е match_id DESC (както и преди).
    const justFinished = latest.finished!.find((m) => m.matchId === matchA.table.matchId)
    assert(justFinished, 'the just-finished match appears in „Приключили“')
    assert.equal(justFinished.winnerId, 'a')
    assert.deepEqual(latest.finished!.map((m) => m.matchId), store.listRecentFinished!(SVARA_FINISHED_VISIBILITY_HOURS).map((m) => m.matchId))
    assert.equal(latest.finished!.length, 5)
    // Точно едно четене за всяко публикуване с получатели (s1 получава по един списък на публикуване).
    assert(reads() >= 1)
    assert.equal(reads(), t.lists('s1').length, 'one read per publish, not per recipient')
    assert.deepEqual(t.faults, [])
    store.close()

    // Store без публичния метод (напр. in-memory порт в тестове) → досегашният listRecentFinished
    const path2 = await freshDb()
    const store2 = await createSvaraMatchSnapshotStore(path2)
    seedFinished(store2, 2, 'legacy')
    const legacy = counted(store2, ['listRecentFinishedPublic'])
    const t2 = mountLobby(legacy.persistence)
    assert.equal(t2.lobby.initializeRecovery(), 'ready')
    t2.attach('x')
    t2.send('x', { type: 'request_svara_tables_list' })
    assert.equal(legacy.calls.listRecentFinished, 1)
    assert.equal(t2.lists('x').at(-1)!.finished!.length, 2)
    store2.close()
    ok('lobby: 0 reads without list recipients, 1 read for many recipients, initial state per new subscriber, finished match appears, legacy port fallback')
  }

  // [4] recovery (прогрес при старт) и restore
  {
    const path = await freshDb()
    const store = await createSvaraMatchSnapshotStore(path)
    seedFinished(store, 3, 'rec')
    const c = counted(store)
    const recorded: string[] = []
    const t = mountLobby(c.persistence, { progression: { liveSince: () => 0, recordedCount: () => 0, record: (matchId: string, profileId: string) => { recorded.push(`${matchId}:${profileId}`); return true } } })
    assert.equal(t.lobby.initializeRecovery(), 'ready')
    assert.equal(c.calls.listRecentFinished, 1, 'progression recovery still uses listRecentFinished')
    assert.deepEqual(c.args.listRecentFinished![0], [24])
    assert.equal(c.calls.listRecentFinishedPublic ?? 0, 0, 'recovery never uses the public summary')
    assert.equal(recorded.length, 6, 'every participant of every recent finished match is recorded once')
    t.attach('v')
    t.send('v', { type: 'request_svara_tables_list' })
    const beforeRestart = t.lists('v').at(-1)!.finished
    store.close()

    const restored = await createSvaraMatchSnapshotStore(path)
    const t2 = mountLobby(restored)
    assert.equal(t2.lobby.initializeRecovery(), 'ready')
    t2.attach('v')
    t2.send('v', { type: 'request_svara_tables_list' })
    assert.deepEqual(t2.lists('v').at(-1)!.finished, beforeRestart, 'the same list after restart/restore')
    restored.close()
    ok('recovery uses the unchanged listRecentFinished(24) and records progression; restore yields the identical list')
  }
} finally {
  Date.now = realNow
  for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: WAL файлът може да е още заключен */ } }
  if (savedEnv.svara === undefined) delete process.env.SVARA_TEST_ENABLED; else process.env.SVARA_TEST_ENABLED = savedEnv.svara
  if (savedEnv.node !== undefined) process.env.NODE_ENV = savedEnv.node
}
console.log(`\nSvara finished list: ${results.length} passed, 0 failed`)
