/**
 * Етап 6Б6Б — regression check за двата режима на абонамента в лобито на Свара
 * (createSvaraLobby, в процеса, временна база през истинските миграции):
 *
 *  [1] Директен абонамент само за брояча: текущият брой веднага, без списък и
 *      без четене на „Приключили“; повторната заявка е идемпотентна.
 *  [2] Само абонати за брояча → 0 четения на finishedList при публикуване;
 *      доставка САМО при промяна на броя (присъединяване без промяна → нищо).
 *  [3] Коректност на брояча: създаване, присъединяване, старт, закриване от
 *      създателя, изтичане на срока, заключена маса — винаги равен на масите
 *      „lobby“ в пълния списък, получен паралелно от абонат за списъка.
 *  [4] Преминаване между режимите: пълен → брояч (текущият брой веднага, без
 *      повече списъци), брояч → пълен (списъкът веднага, без повече броячи).
 *  [5] Стар клиент (само request_svara_tables_list) — същите доставки като преди.
 *  [6] Участник в режим „брояч“ (и без абонамент) получава ВСИЧКИ съобщения на
 *      мача си (svara_table_updated, snapshot, timing, svara_table_left) —
 *      идентично с участник в режим „пълен списък“; reconnect дава snapshot.
 *  [7] Достъп: без право → отказ и без регистрация; отнета сесия/бан (getSession
 *      → null) и отнет достъп → без доставки; възстановена сесия → следващата
 *      промяна носи актуалния брой (без остарял брояч).
 *  [8] disconnect чисти и двата режима (без getSession за затворената връзка).
 *  [9] Рестарт: нов store + лоби върху същата база → броячът на възстановените
 *      чакащи маси е верен.
 *  [10] Възстановен достъп (публичен достъп/роля): resyncSubscribers праща
 *      актуалното състояние според режима — и без промяна на масите, и при
 *      промяна по време на липсата на достъп; само на получилите достъпа / само
 *      на профила; два таба; нищо без достъп или с отнета сесия.
 *
 * Пускане: npx tsx scripts/checkSvaraLobbySubscriptionModes.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import type { SvaraMatchPersistence } from '../src/games/svara/runtime/svaraPersistence.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraLobbyClientMessage, SvaraLobbyServerMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { setSvaraPublicAccessProvider, type SvaraAccessSession } from '../src/games/svara/svaraAccess.js'

const savedEnv = { svara: process.env.SVARA_TEST_ENABLED, node: process.env.NODE_ENV }
process.env.SVARA_TEST_ENABLED = '1'
delete process.env.NODE_ENV

const tempDirs: string[] = []
async function freshDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'svara-sub-modes-'))
  tempDirs.push(dir)
  const path = join(dir, 'db.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: path })
  return path
}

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

type Frame = SvaraLobbyServerMessage
function counted(store: SvaraMatchPersistence) {
  const calls: Record<string, number> = {}
  const persistence: Record<string, unknown> = {}
  for (const key of ['save', 'saveTableAccess', 'load', 'loadActiveMatches', 'findActiveMatchId', 'listActiveMatchCommitments', 'listRecentFinished', 'listRecentFinishedPublic']) {
    const method = (store as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[key]
    if (!method) continue
    persistence[key] = (...a: unknown[]) => { calls[key] = (calls[key] ?? 0) + 1; return method.apply(store, a) }
  }
  return { persistence: persistence as unknown as SvaraMatchPersistence, calls, reset() { for (const k of Object.keys(calls)) delete calls[k] } }
}

function mountLobby(persistence: SvaraMatchPersistence) {
  const frames = new Map<string, Frame[]>()
  const sessions = new Map<string, SvaraAccessSession>()
  const sessionCalls = new Map<string, number>()
  const faults: unknown[] = []
  const clock = new Clock()
  const lobby = createSvaraLobby({ persistence, clock, hasOtherGameCommitment: () => false, onError: (cause) => faults.push(cause) })
  /** connectionId ≠ profileId (абонаментите са по връзка). */
  const attach = (connectionId: string, profileId: string, role = 'admin') => {
    frames.set(connectionId, [])
    sessions.set(connectionId, { account: { role }, profile: { profileId } })
    lobby.attachConnection(connectionId, {
      profileId,
      getSession: () => { sessionCalls.set(connectionId, (sessionCalls.get(connectionId) ?? 0) + 1); return sessions.get(connectionId) ?? null },
      send: (frame) => frames.get(connectionId)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame),
    })
  }
  const send = (id: string, message: Record<string, unknown>) => lobby.handle(id, message as SvaraLobbyClientMessage)
  const of = <T extends Frame['type']>(id: string, type: T) => frames.get(id)!.filter((f): f is Extract<Frame, { type: T }> => f.type === type)
  const lists = (id: string) => of(id, 'svara_tables_list')
  const counts = (id: string) => of(id, 'svara_waiting_tables_count').map((f) => f.count)
  const clear = (...ids: string[]) => { for (const id of ids) frames.set(id, []) }
  const lastTable = (id: string) => [...frames.get(id)!].reverse().find((f) => f.type === 'svara_table_updated') as Extract<Frame, { type: 'svara_table_updated' }> | undefined
  return { lobby, frames, sessions, sessionCalls, faults, clock, attach, send, of, lists, counts, clear, lastTable }
}

let passed = 0
const ok = (name: string) => { passed++; console.log(`  PASS ${name}`) }
const create = (t: ReturnType<typeof mountLobby>, id: string, requestId: string, extra: Record<string, unknown> = {}) => {
  t.send(id, { type: 'create_svara_table', requestId, capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual', ...extra })
  const table = t.lastTable(id)
  assert(table, `create ${requestId}`)
  return table.table.matchId
}
const lobbyCountOf = (list: Extract<Frame, { type: 'svara_tables_list' }>) => list.tables.filter((table) => table.phase === 'lobby').length

console.log('Svara lobby subscription modes (Етап 6Б6Б)')
try {
  const path = await freshDb()
  const store = await createSvaraMatchSnapshotStore(path)
  const c = counted(store)
  const t = mountLobby(c.persistence)
  assert.equal(t.lobby.initializeRecovery(), 'ready')
  const reads = () => (c.calls.listRecentFinishedPublic ?? 0) + (c.calls.listRecentFinished ?? 0)

  // [1] директен абонамент само за брояча
  for (const [conn, profile] of [['k1', 'p-k1'], ['k2', 'p-k2'], ['k3', 'p-k3'], ['f1', 'p-f1'], ['a', 'p-a'], ['b', 'p-b'], ['old', 'p-old']] as const) t.attach(conn, profile)
  c.reset()
  for (const id of ['k1', 'k2', 'k3']) t.send(id, { type: 'subscribe_svara_waiting_tables_count' })
  assert.deepEqual(['k1', 'k2', 'k3'].map((id) => t.counts(id)), [[0], [0], [0]])
  assert.equal(['k1', 'k2', 'k3'].reduce((n, id) => n + t.lists(id).length, 0), 0, 'no list for count-only subscribers')
  assert.equal(reads(), 0, 'count subscription never reads the finished list')
  t.send('k1', { type: 'subscribe_svara_waiting_tables_count' })
  assert.deepEqual(t.counts('k1'), [0, 0], 'repeat request answers with the current count')
  ok('[1] директен абонамент само за брояча — текущият брой веднага, без списък и без „Приключили“; идемпотентно')

  // [2] само абонати за брояча → 0 четения; доставка само при промяна
  t.clear('k1', 'k2', 'k3')
  c.reset()
  const m1 = create(t, 'a', 'r1')
  assert.equal(reads(), 0, 'no finishedList read with count-only subscribers')
  assert.deepEqual(['k1', 'k2', 'k3'].map((id) => t.counts(id)), [[1], [1], [1]])
  t.clear('k1', 'k2', 'k3')
  t.send('b', { type: 'join_svara_table', requestId: 'r2', matchId: m1 })
  assert.equal(t.lastTable('b')?.table.players.length, 2, 'b joined')
  assert.deepEqual(['k1', 'k2', 'k3'].map((id) => t.counts(id)), [[], [], []], 'unchanged count → nothing delivered')
  assert.equal(reads(), 0)
  // getSession не се вика за абонат на брояча при непроменен брой.
  t.sessionCalls.clear()
  t.send('b', { type: 'leave_svara_table', requestId: 'r3', matchId: m1 })
  assert.equal(t.sessionCalls.get('k1') ?? 0, 0, 'no live-session check without a due delivery')
  assert.deepEqual(['k1', 'k2', 'k3'].map((id) => t.counts(id)), [[], [], []])
  ok('[2] само абонати за брояча — 0 четения на finishedList, без доставки и без проверки на сесията при непроменен брой')

  // [3] коректност на брояча, сверена с пълния списък
  t.send('f1', { type: 'request_svara_tables_list' })
  const check = (label: string) => {
    const list = t.lists('f1').at(-1)!
    const latest = t.counts('k1').at(-1)
    assert.equal(latest, lobbyCountOf(list), `${label}: count ${latest} ≠ list ${lobbyCountOf(list)}`)
  }
  t.clear('k1', 'f1')
  const m2 = create(t, 'b', 'r4', { locked: true })
  assert.deepEqual(t.counts('k1'), [2], 'locked waiting table counts (same as the list)'); check('locked')
  t.attach('e', 'p-e')
  t.send('e', { type: 'join_svara_table', requestId: 'r5', matchId: m1 })
  assert.deepEqual(t.counts('k1'), [2], 'join without a count change → nothing')
  t.attach('g', 'p-g')
  t.send('g', { type: 'join_svara_table', requestId: 'r5b', matchId: m1 }) // ръчният старт изисква пълна маса
  t.send('a', { type: 'start_svara_table', requestId: 'r6', matchId: m1 })
  assert.equal(t.lastTable('a')?.table.phase, 'in-progress', 'started')
  assert.deepEqual(t.counts('k1'), [2, 1], 'start → -1'); check('start')
  t.send('b', { type: 'leave_svara_table', requestId: 'r7', matchId: m2 })
  assert.deepEqual(t.counts('k1'), [2, 1, 0], 'creator leaves waiting table → closed'); check('close')
  t.attach('c', 'p-c')
  create(t, 'c', 'r8', { waitMinutes: 5 })
  assert.deepEqual(t.counts('k1').at(-1), 1); check('waiting')
  t.clock.advance(5 * 60_000 + 1_000)
  assert.deepEqual(t.counts('k1').at(-1), 0, 'waiting expiry → -1'); check('expiry')
  ok('[3] броячът е верен при създаване, заключена маса, присъединяване, старт, закриване и изтичане на срока (= масите „lobby“ в пълния списък)')

  // [4] преминаване между режимите
  t.clear('k2', 'f1')
  t.send('f1', { type: 'subscribe_svara_waiting_tables_count' })
  assert.deepEqual(t.counts('f1'), [0], 'full → count: current count at once')
  const listsBefore = t.lists('f1').length
  const m3 = create(t, 'c', 'r9')
  assert.equal(t.lists('f1').length, listsBefore, 'no more lists after switching to count')
  assert.deepEqual(t.counts('f1'), [0, 1])
  assert.deepEqual(t.counts('k2'), [1], 'still in count mode before the switch')
  t.clear('k2')
  t.send('k2', { type: 'request_svara_tables_list' })
  assert.equal(t.lists('k2').length, 1, 'count → full: list at once')
  t.attach('d', 'p-d')
  t.send('d', { type: 'join_svara_table', requestId: 'r10', matchId: m3 })
  t.send('d', { type: 'leave_svara_table', requestId: 'r11', matchId: m3 })
  t.send('c', { type: 'leave_svara_table', requestId: 'r12', matchId: m3 })
  assert.equal(t.counts('k2').length, 0, 'no counts for a full-list subscriber')
  assert.ok(t.lists('k2').length >= 2, 'full-list subscriber keeps getting lists')
  assert.deepEqual(t.counts('f1').at(-1), 0)
  ok('[4] пълен ↔ брояч: веднага текущото състояние, после само съобщенията на новия режим')

  // [5] стар клиент — както досега
  t.send('old', { type: 'request_svara_tables_list' })
  t.clear('old')
  c.reset()
  const m4 = create(t, 'c', 'r13')
  t.send('d', { type: 'join_svara_table', requestId: 'r14', matchId: m4 })
  t.send('d', { type: 'leave_svara_table', requestId: 'r15', matchId: m4 })
  assert.equal(t.lists('old').length, 3, 'list on every public change (create/join/leave)')
  assert.equal(t.counts('old').length, 0, 'old client never gets the new message')
  assert.equal(reads(), 3, 'old client: finished list as before (one read per publish)')
  t.send('c', { type: 'leave_svara_table', requestId: 'r16', matchId: m4 })
  ok('[5] стар клиент (само request_svara_tables_list) получава същите списъци като преди, без новото съобщение')

  // [6] участник в режим „брояч“ — всички съобщения на мача
  {
    const u = mountLobby(await createSvaraMatchSnapshotStore(await freshDb()))
    assert.equal(u.lobby.initializeRecovery(), 'ready')
    u.attach('cnt', 'p-cnt'); u.attach('full', 'p-full'); u.attach('none', 'p-none'); u.attach('host', 'p-host')
    u.send('cnt', { type: 'subscribe_svara_waiting_tables_count' })
    u.send('full', { type: 'request_svara_tables_list' })
    const types = (id: string) => u.frames.get(id)!.map((f) => f.type).filter((type) => type !== 'svara_tables_list' && type !== 'svara_waiting_tables_count')
    u.send('host', { type: 'create_svara_table', requestId: 'h1', capacity: 4, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    const mid = u.lastTable('host')!.table.matchId
    for (const id of ['cnt', 'full', 'none']) u.send(id, { type: 'join_svara_table', requestId: `j-${id}`, matchId: mid })
    assert.equal(u.lastTable('host')!.table.players.length, 4)
    u.clear('cnt', 'full', 'none')
    u.send('host', { type: 'start_svara_table', requestId: 'h2', matchId: mid })
    u.clock.advance(3_000)
    const tCnt = types('cnt'), tFull = types('full'), tNone = types('none')
    for (const need of ['svara_table_updated', 'svara_match_snapshot', 'svara_match_timing']) assert.ok(tCnt.includes(need), `count-mode participant missing ${need}`)
    // Броят на съобщенията на мача е еднакъв за трите режима (без собствените им заявки за сядане — те са еднакви).
    assert.equal(tCnt.length, tNone.length, `count vs none: ${tCnt.length} vs ${tNone.length}`)
    assert.equal(tCnt.length, tFull.length, `count vs full: ${tCnt.length} vs ${tFull.length}`)
    // reconnect по нова връзка (без абонамент) → snapshot на участника
    u.lobby.disconnect('cnt'); u.attach('cnt2', 'p-cnt')
    u.lobby.reconnect('cnt2')
    assert.ok(u.frames.get('cnt2')!.some((f) => f.type === 'svara_match_snapshot'), 'reconnect delivers the participant snapshot')
    // изход от мача → svara_table_left към участника в режим „брояч“
    u.send('cnt2', { type: 'subscribe_svara_waiting_tables_count' })
    const snap = [...u.frames.get('cnt2')!].reverse().find((f) => f.type === 'svara_match_snapshot') as { revision: number } | undefined
    u.send('cnt2', { type: 'submit_svara_command', matchId: mid, commandId: 'x1', expectedRevision: snap!.revision, command: { type: 'exit' } })
    assert.ok(u.frames.get('cnt2')!.some((f) => f.type === 'svara_command_result'), 'command accepted in count mode')
    assert.ok(u.of('cnt2', 'svara_table_left').some((f) => f.matchId === mid), 'svara_table_left to the count-mode participant')
    u.lobby.shutdown()
  }
  ok('[6] участник в режим „брояч“ получава всички съобщения на мача (= пълен списък = без абонамент); reconnect дава snapshot')

  // [7] достъп, бан, отнета сесия
  {
    t.attach('np', 'p-np', 'player')
    t.send('np', { type: 'subscribe_svara_waiting_tables_count' })
    assert.equal(t.counts('np').length, 0)
    assert.ok(t.of('np', 'svara_lobby_error').some((f) => f.code === 'forbidden_role'), 'no access → rejected')
    t.clear('np')
    create(t, 'c', 'r17')
    assert.equal(t.frames.get('np')!.length, 0, 'rejected connection is not registered')

    t.attach('bn', 'p-bn')
    t.send('bn', { type: 'subscribe_svara_waiting_tables_count' })
    const start = t.counts('bn').at(-1)!
    t.sessions.set('bn', null) // отнета сесия / бан (getSession → null)
    const m5 = create(t, 'd', 'r18')
    assert.equal(t.counts('bn').length, 1, 'no delivery while the session is revoked')
    t.sessions.set('bn', { account: { role: 'player' }, profile: { profileId: 'p-bn' } }) // достъпът е отнет
    t.send('d', { type: 'leave_svara_table', requestId: 'r19', matchId: m5 })
    const m6 = create(t, 'd', 'r20')
    assert.equal(t.counts('bn').length, 1, 'no delivery without access')
    t.sessions.set('bn', { account: { role: 'admin' }, profile: { profileId: 'p-bn' } })
    t.send('d', { type: 'leave_svara_table', requestId: 'r21', matchId: m6 })
    const actual = lobbyCountOf((() => { t.send('f1', { type: 'request_svara_tables_list' }); return t.lists('f1').at(-1)! })())
    assert.equal(t.counts('bn').at(-1), actual, `after restore: ${t.counts('bn').at(-1)} vs ${actual} (start ${start})`)
    // чужда сесия на връзката (друг профил) → нищо
    t.send('f1', { type: 'subscribe_svara_waiting_tables_count' })
    t.sessions.set('bn', { account: { role: 'admin' }, profile: { profileId: 'someone-else' } })
    t.clear('bn')
    create(t, 'd', 'r22')
    assert.equal(t.counts('bn').length, 0, 'session of another profile → nothing')
    // Участник в собствения си мач, загубил достъпа (довършва мача): съобщенията
    // на мача — да; броячът (както списъкът) — не.
    t.attach('pa', 'p-pa'); t.attach('pb', 'p-pb')
    t.send('pa', { type: 'subscribe_svara_waiting_tables_count' })
    t.send('pa', { type: 'create_svara_table', requestId: 'r24', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
    const own = t.lastTable('pa')!.table.matchId
    t.sessions.set('pa', { account: { role: 'player' }, profile: { profileId: 'p-pa' } })
    t.clear('pa')
    t.send('pb', { type: 'join_svara_table', requestId: 'r25', matchId: own })
    assert.equal(t.lastTable('pb')?.table.phase, 'in-progress', 'auto start')
    assert.ok(t.of('pa', 'svara_table_updated').some((f) => f.table.phase === 'in-progress'), 'participant without access still gets its match')
    assert.equal(t.counts('pa').length, 0, 'participant without access gets no count')
  }
  ok('[7] без достъп → отказ без регистрация; отнета сесия/бан/отнет достъп → без доставки; възстановена сесия → актуалният брой')

  // [8] disconnect чисти и двата режима
  {
    t.attach('x1', 'p-x1'); t.attach('x2', 'p-x2')
    t.send('x1', { type: 'subscribe_svara_waiting_tables_count' })
    t.send('x2', { type: 'request_svara_tables_list' })
    t.lobby.disconnect('x1'); t.lobby.disconnect('x2')
    t.sessionCalls.delete('x1'); t.sessionCalls.delete('x2')
    const before = { x1: t.frames.get('x1')!.length, x2: t.frames.get('x2')!.length }
    create(t, 'k3', 'r23')
    assert.equal(t.sessionCalls.get('x1') ?? 0, 0); assert.equal(t.sessionCalls.get('x2') ?? 0, 0)
    assert.deepEqual({ x1: t.frames.get('x1')!.length, x2: t.frames.get('x2')!.length }, before)
  }
  ok('[8] disconnect премахва и двата режима (без проверки на сесията и без доставки)')

  // [9] рестарт: броячът на възстановените чакащи маси
  {
    t.send('f1', { type: 'request_svara_tables_list' })
    const expected = lobbyCountOf(t.lists('f1').at(-1)!)
    assert.ok(expected >= 1, 'there are waiting tables before the restart')
    t.lobby.shutdown()
    const store2 = await createSvaraMatchSnapshotStore(path)
    const r = mountLobby(store2)
    assert.equal(r.lobby.initializeRecovery(), 'ready')
    r.attach('rk', 'p-rk')
    r.send('rk', { type: 'subscribe_svara_waiting_tables_count' })
    assert.deepEqual(r.counts('rk'), [expected], 'restored waiting tables are counted')
    r.lobby.shutdown()
  }
  ok('[9] след рестарт броячът отговаря на възстановените чакащи маси')

  // [10] възстановен достъп (публичен достъп / роля) → resyncSubscribers
  {
    const u = mountLobby(await createSvaraMatchSnapshotStore(await freshDb()))
    assert.equal(u.lobby.initializeRecovery(), 'ready')
    let publicAccess = true
    setSvaraPublicAccessProvider(() => publicAccess)
    try {
      // играчи (без привилегия): брояч, пълен списък, стар клиент, два таба; админ (брояч)
      u.attach('pc', 'p-pc', 'player'); u.attach('pf', 'p-pf', 'player'); u.attach('po', 'p-po', 'player')
      u.attach('tab1', 'p-tab', 'player'); u.attach('tab2', 'p-tab', 'player'); u.attach('ad', 'p-ad', 'admin'); u.attach('host', 'p-host', 'admin')
      u.attach('host2', 'p-host2', 'admin')
      u.send('pc', { type: 'subscribe_svara_waiting_tables_count' }); u.send('pf', { type: 'request_svara_tables_list' }); u.send('po', { type: 'request_svara_tables_list' })
      u.send('tab1', { type: 'subscribe_svara_waiting_tables_count' }); u.send('tab2', { type: 'subscribe_svara_waiting_tables_count' }); u.send('ad', { type: 'subscribe_svara_waiting_tables_count' })
      const ids = ['pc', 'pf', 'po', 'tab1', 'tab2', 'ad']
      const actualCount = () => { u.attach(`probe${Math.random()}`, `probe${Math.random()}`); const id = [...u.frames.keys()].at(-1)!; u.send(id, { type: 'subscribe_svara_waiting_tables_count' }); return u.counts(id).at(-1)! }

      // (а) възстановяване БЕЗ промяна на масите → пак се доставя (според режима), само на получилите достъпа
      publicAccess = false
      u.clear(...ids); u.sessionCalls.clear()
      publicAccess = true
      u.lobby.resyncSubscribers({ gainedByPublicAccess: true })
      assert.deepEqual(['pc', 'tab1', 'tab2'].map((id) => u.counts(id)), [[0], [0], [0]], 'count subscribers get the count even without a change')
      assert.deepEqual(['pf', 'po'].map((id) => u.lists(id).length), [1, 1], 'full-list subscribers (incl. old clients) get the list')
      assert.equal(u.frames.get('ad')!.length, 0, 'privileged role had access all along → nothing')
      assert.equal(u.lists('pc').length + u.counts('pf').length, 0, 'each in its own mode')

      // (б) промяна на броя по време на липсата на достъп, възстановяване без последващо публикуване
      publicAccess = false
      u.clear(...ids)
      const m = create(u, 'host', 'g1')
      assert.deepEqual(['pc', 'pf', 'po', 'tab1', 'tab2'].map((id) => u.frames.get(id)!.length), [0, 0, 0, 0, 0], 'no delivery to profiles without access')
      assert.deepEqual(u.counts('ad'), [1], 'privileged profile keeps getting the count')
      publicAccess = true
      u.lobby.resyncSubscribers({ gainedByPublicAccess: true })
      assert.equal(u.counts('pc').at(-1), actualCount(), 'no stale count after access is restored')
      assert.equal(lobbyCountOf(u.lists('pf').at(-1)!), 1, 'no stale list after access is restored')
      assert.deepEqual([u.counts('tab1'), u.counts('tab2')], [[1], [1]], 'both tabs of the profile')

      // (в) отнета сесия/бан при възстановяването → нищо
      publicAccess = false
      u.send('host', { type: 'leave_svara_table', requestId: 'g2', matchId: m })
      u.clear(...ids)
      u.sessions.set('pc', null)
      publicAccess = true
      u.lobby.resyncSubscribers({ gainedByPublicAccess: true })
      assert.equal(u.frames.get('pc')!.length, 0, 'revoked session → nothing')
      assert.deepEqual(u.counts('tab1'), [0])
      u.sessions.set('pc', { account: { role: 'player' }, profile: { profileId: 'p-pc' } })

      // (г) все още без достъп (публичният е изключен, обикновена роля) → нищо
      publicAccess = false
      u.clear(...ids)
      u.lobby.resyncSubscribers({ gainedByPublicAccess: true })
      u.lobby.resyncSubscribers({ profileIds: new Set(['p-pc', 'p-pf']) })
      assert.deepEqual(ids.map((id) => u.frames.get(id)!.length), [0, 0, 0, 0, 0, 0], 'no protected data without access')

      // (д) роля на отделен профил: само неговите връзки, без getSession за останалите
      create(u, 'host2', 'g3') // броят се променя, докато p-pc няма достъп
      u.clear(...ids); u.sessionCalls.clear()
      u.sessions.set('pc', { account: { role: 'subadmin' }, profile: { profileId: 'p-pc' } })
      u.lobby.resyncSubscribers({ profileIds: new Set(['p-pc']) })
      assert.deepEqual(u.counts('pc'), [1], 'role grant → the current count')
      assert.deepEqual(['pf', 'po', 'tab1', 'tab2', 'ad'].map((id) => u.frames.get(id)!.length), [0, 0, 0, 0, 0], 'other profiles untouched')
      assert.deepEqual(['pf', 'po', 'tab1', 'tab2', 'ad'].map((id) => u.sessionCalls.get(id) ?? 0), [0, 0, 0, 0, 0], 'no session checks for other profiles')
      // неабонирана връзка на профила (напр. стар таб без абонамент) → нищо
      u.attach('pc-none', 'p-pc', 'subadmin')
      u.lobby.resyncSubscribers({ profileIds: new Set(['p-pc']) })
      assert.equal(u.frames.get('pc-none')!.length, 0, 'not subscribed → nothing')
    } finally {
      setSvaraPublicAccessProvider(() => false)
      u.lobby.shutdown()
    }
  }
  ok('[10] възстановен достъп: актуален брояч/списък според режима (и без промяна на масите, и без последващо публикуване); само получилите достъпа / само профилът; два таба; без доставка без достъп или с отнета сесия')

  assert.equal(t.faults.length, 0, `faults: ${t.faults.map(String).join('; ')}`)
  console.log(`Svara lobby subscription modes: ${passed} passed, 0 failed`)
} catch (cause) {
  console.error('  FAIL', cause)
  console.log(`Svara lobby subscription modes: ${passed} passed, 1 failed`)
  process.exitCode = 1
} finally {
  for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: заключен WAL */ } }
  if (savedEnv.svara === undefined) delete process.env.SVARA_TEST_ENABLED; else process.env.SVARA_TEST_ENABLED = savedEnv.svara
  if (savedEnv.node !== undefined) process.env.NODE_ENV = savedEnv.node
}
