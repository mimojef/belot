/**
 * Етап 6Б6Б — regression check с РЕАЛЕН сървър (изолирано копие, временна
 * база) и реални WS връзки за двата режима на абонамента в лобито на Свара.
 *
 *  [1] connected обявява възможността (svaraWaitingTablesCount: true).
 *  [2] Брояч: текущият брой веднага; създаване → нов брой; присъединяване без
 *      промяна → нищо; закриване → нов брой. Без svara_tables_list и без SQL
 *      заявка към „Приключили“ при публикуване само към броячи.
 *  [3] Стар клиент (само request_svara_tables_list) — списък при всяка публична
 *      промяна, никога новото съобщение; непознатото съобщение не стига до него.
 *  [4] Пълен → брояч → пълен по една и съща връзка.
 *  [5] Участник в режим „брояч“: съобщенията на мача, поканата за заключена маса
 *      и известието за създадена маса — същите като за стар клиент.
 *  [6] Два таба на същата сесия: новата връзка измества старата; новата има
 *      брояч, а старата не получава нищо повече.
 *  [7] Изход (logout) → връзката е затворена; след това нищо.
 *  [8] Масово повторно свързване (30 връзки): всяка — само броячът (без
 *      „Приключили“), едно съобщение на връзка.
 *  [9] Публичен достъп (admin PATCH): изключен → без доставки; включен →
 *      актуален брояч/списък веднага (и без промяна, и без последващо публикуване).
 *  [10] Роля (admin subadmin): даване → актуален брояч само на профила; отнемане → нищо.
 *
 * Употреба: npm run check:svara-lobby-subscription-modes-real
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) }
  catch (error) { failed++; console.error(`  FAIL ${label}:`, error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

console.log('\nSvara lobby subscription modes — real server (Етап 6Б6Б)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-svara-sub-modes-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
await symlink(join(serverRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
await symlink(join(serverRoot, '../node_modules'), join(root, 'node_modules'), linkType)
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
const counterFile = join(root, 'finished-reads.txt')
const preloadFile = join(root, 'count-finished-reads.mjs')
// Брои изпълненията на SQL-а за „Приключили“ (listRecentFinishedPublic/listRecentFinished) в сървърния процес.
await writeFile(preloadFile, `import { StatementSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
let reads = 0
for (const method of ['all', 'iterate']) {
  const original = StatementSync.prototype[method]
  StatementSync.prototype[method] = function (...args) {
    if (/FROM svara_match_snapshots/.test(this.sourceSQL) && /finished_at/.test(this.sourceSQL)) writeFileSync(${JSON.stringify(counterFile)}, String(++reads))
    return original.apply(this, args)
  }
}
`)
const finishedReads = () => existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0
function db<T>(fn: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(dbFile)
  try { database.exec('PRAGMA busy_timeout = 5000'); return fn(database) } finally { database.close() }
}
const port = await new Promise<number>((done, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const a = server.address(); assert(a && typeof a !== 'string'); server.close(() => done(a.port)) })
})
let child: ChildProcess | null = null
let serverOutput = ''
async function start() {
  child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), SVARA_TEST_ENABLED: '1', NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preloadFile).href}`.trim(),
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'svara-sub-modes-secret-2026-1234567890', BELOT_GAME_WORKER_COUNT: '1', BELOT_GAME_WORKER_TICK_MODE: 'worker-candidate' },
  })
  child.stdout!.on('data', (c) => { serverOutput += c.toString() })
  child.stderr!.on('data', (c) => { serverOutput += c.toString() })
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${serverOutput}`)
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any
      if (health.ok && health.gameWorkerPool?.state === 'ready') return
    } catch { /* starting */ }
    await sleep(100)
  }
  throw new Error(`server startup timeout: ${serverOutput}`)
}
async function stop() {
  if (!child || child.exitCode !== null) return
  const running = child
  const exited = new Promise<void>((done) => running.once('exit', () => done()))
  running.kill('SIGTERM')
  const timer = setTimeout(() => running.kill('SIGKILL'), 5000)
  await exited; clearTimeout(timer)
}
type Client = { profileId: string; cookie: string; ws: WebSocket; frames: any[]; all: any[]; closed: boolean }
const clients: Client[] = []
async function connect(cookie: string, profileId: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const client: Client = { profileId, cookie, ws, frames: [], all: [], closed: false }
  ws.on('message', (raw) => { const f = JSON.parse(raw.toString()); client.frames.push(f); client.all.push(f) })
  ws.on('close', () => { client.closed = true })
  await new Promise<void>((done, reject) => { ws.once('open', () => done()); ws.once('error', reject) })
  clients.push(client)
  await frame(client, (f) => f.type === 'connected', false)
  return client
}
async function register(admin = true): Promise<{ cookie: string; profileId: string }> {
  db((database) => database.exec('DELETE FROM registration_rate_limit_events'))
  const email = `svara-sub-${randomUUID()}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `SS${randomUUID().slice(0, 8)}`, password: 'SvaraSubCheck1!', gender: 'male', visitorId: randomUUID() }),
  })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (admin) db((database) => database.prepare('UPDATE accounts SET role = ? WHERE email = ?').run('admin', email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
}
const user = async (admin = true) => { const u = await register(admin); return connect(u.cookie, u.profileId) }
const send = (client: Client, payload: unknown) => client.ws.send(JSON.stringify(payload))
async function frame(client: Client, predicate: (value: any) => boolean, consume = true) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const index = client.frames.findIndex(predicate)
    if (index !== -1) return consume ? client.frames.splice(index, 1)[0] : client.frames[index]
    await sleep(20)
  }
  throw new Error(`frame timeout: ${JSON.stringify(client.frames.map((f) => f.type)).slice(-800)}`)
}
async function barrier(...list: Client[]) { for (const c of list) { send(c, { type: 'ping' }); await frame(c, (f) => f.type === 'pong') } }
const types = (c: Client) => c.frames.map((f) => f.type as string)
const ofType = (c: Client, type: string) => c.frames.filter((f) => f.type === type)
/** Отговорите се свързват по requestId (по-старите кадри на връзката не се бъркат). */
const request = async (c: Client, payload: Record<string, unknown>, type: string) => {
  const requestId = randomUUID()
  send(c, { ...payload, requestId })
  return frame(c, (f) => (f.type === type || f.type === 'svara_lobby_error') && f.requestId === requestId).then((f) => {
    if (f.type === 'svara_lobby_error') throw new Error(`${String(payload.type)} → ${f.code}`)
    return f
  })
}
const createTable = async (c: Client, extra: Record<string, unknown> = {}) =>
  (await request(c, { type: 'create_svara_table', capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual', ...extra }, 'svara_table_updated')).table.matchId as string
const joinTable = (c: Client, matchId: string) => request(c, { type: 'join_svara_table', matchId }, 'svara_table_updated')
const leaveTable = (c: Client, matchId: string) => request(c, { type: 'leave_svara_table', matchId }, 'svara_table_left')

try {
  await start()
  db((database) => database.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const host = await user(), counter = await user(), legacy = await user(), joiner = await user()
  const creator = await user() // [6]–[8]: host и joiner са в мача от [5]

  await check('[1] connected обявява svaraWaitingTablesCount: true', () => {
    assert.equal(host.all.find((f) => f.type === 'connected')?.svaraWaitingTablesCount, true)
  })

  await check('[2] брояч: веднага; създаване → 1; присъединяване → нищо; закриване → 0; без списъци и без „Приключили“', async () => {
    send(counter, { type: 'subscribe_svara_waiting_tables_count' })
    assert.equal((await frame(counter, (f) => f.type === 'svara_waiting_tables_count')).count, 0)
    const reads0 = finishedReads()
    const matchId = await createTable(host)
    assert.equal((await frame(counter, (f) => f.type === 'svara_waiting_tables_count')).count, 1)
    await joinTable(joiner, matchId)
    await barrier(host, counter, joiner)
    assert.equal(ofType(counter, 'svara_waiting_tables_count').length, 0, 'join without a count change → nothing')
    await leaveTable(joiner, matchId)
    await leaveTable(host, matchId)
    assert.equal((await frame(counter, (f) => f.type === 'svara_waiting_tables_count')).count, 0)
    await barrier(counter)
    assert.equal(counter.all.filter((f) => f.type === 'svara_tables_list').length, 0, 'count-only connection never gets a list')
    assert.equal(finishedReads() - reads0, 0, 'no finished-list SQL with count-only subscribers')
  })

  await check('[3] стар клиент: списък при всяка публична промяна, без новото съобщение', async () => {
    send(legacy, { type: 'request_svara_tables_list' })
    await frame(legacy, (f) => f.type === 'svara_tables_list')
    const reads0 = finishedReads()
    const matchId = await createTable(host)
    await joinTable(joiner, matchId)
    await leaveTable(joiner, matchId)
    await leaveTable(host, matchId)
    await barrier(legacy)
    assert.equal(ofType(legacy, 'svara_tables_list').length, 4, JSON.stringify(types(legacy)))
    assert.equal(legacy.all.filter((f) => f.type === 'svara_waiting_tables_count').length, 0)
    assert.equal(finishedReads() - reads0, 4, 'one finished read per publish (as before)')
    legacy.frames.length = 0
  })

  await check('[4] пълен → брояч → пълен по същата връзка', async () => {
    const c = await user()
    send(c, { type: 'request_svara_tables_list' }); await frame(c, (f) => f.type === 'svara_tables_list')
    send(c, { type: 'subscribe_svara_waiting_tables_count' })
    assert.equal((await frame(c, (f) => f.type === 'svara_waiting_tables_count')).count, 0)
    const matchId = await createTable(host)
    assert.equal((await frame(c, (f) => f.type === 'svara_waiting_tables_count')).count, 1)
    await barrier(c); assert.equal(ofType(c, 'svara_tables_list').length, 0)
    send(c, { type: 'request_svara_tables_list' })
    const list = await frame(c, (f) => f.type === 'svara_tables_list')
    assert.equal(list.tables.filter((t: any) => t.phase === 'lobby').length, 1)
    await leaveTable(host, matchId)
    await frame(c, (f) => f.type === 'svara_tables_list')
    await barrier(c); assert.equal(ofType(c, 'svara_waiting_tables_count').length, 0)
  })

  await check('[5] участник в режим „брояч“: мачът, поканата и известието — както за стар клиент', async () => {
    // Приятелство (условие за покана) директно в базата.
    db((database) => {
      const [low, high] = [host.profileId, counter.profileId].sort()
      database.prepare("INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status) VALUES (?, ?, ?, ?, ?, 'accepted')").run(randomUUID(), host.profileId, counter.profileId, low, high)
    })
    counter.frames.length = 0; legacy.frames.length = 0
    const matchId = await createTable(host, { locked: true })
    await barrier(counter, legacy)
    for (const c of [counter, legacy]) assert.ok(ofType(c, 'private_room_created_notice').length === ofType(legacy, 'private_room_created_notice').length, 'same notices')
    send(host, { type: 'invite_to_table', gameId: 'svara', tableId: matchId, toProfileIds: [counter.profileId] })
    const result = await frame(host, (f) => f.type === 'table_invite_result' || f.type === 'table_invite_error')
    assert.equal(result.sent.length, 1, JSON.stringify(result))
    const invite = await frame(counter, (f) => f.type === 'table_invite_received')
    send(counter, { type: 'respond_table_invite', gameId: 'svara', inviteId: invite.inviteId, accept: true })
    await frame(counter, (f) => f.type === 'table_invite_accept_confirmed')
    await joinTable(counter, matchId)
    // трети играч → ръчен старт
    send(joiner, { type: 'subscribe_svara_waiting_tables_count' }); await frame(joiner, (f) => f.type === 'svara_waiting_tables_count')
    db((database) => {
      const [low, high] = [host.profileId, joiner.profileId].sort()
      database.prepare("INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status) VALUES (?, ?, ?, ?, ?, 'accepted')").run(randomUUID(), host.profileId, joiner.profileId, low, high)
    })
    send(host, { type: 'invite_to_table', gameId: 'svara', tableId: matchId, toProfileIds: [joiner.profileId] })
    const inv2 = await frame(joiner, (f) => f.type === 'table_invite_received')
    send(joiner, { type: 'respond_table_invite', gameId: 'svara', inviteId: inv2.inviteId, accept: true })
    await frame(joiner, (f) => f.type === 'table_invite_accept_confirmed')
    await joinTable(joiner, matchId)
    counter.frames.length = 0
    host.frames.length = 0
    send(host, { type: 'start_svara_table', requestId: randomUUID(), matchId })
    await frame(counter, (f) => f.type === 'svara_table_updated' && f.table.phase === 'in-progress')
    await frame(counter, (f) => f.type === 'svara_match_snapshot')
    await frame(counter, (f) => f.type === 'svara_match_timing')
    assert.equal((await frame(counter, (f) => f.type === 'svara_waiting_tables_count')).count, 0, 'own table started → count changes too')
    // изход на участника в режим „брояч“ → svara_table_left
    send(counter, { type: 'request_svara_table_state', matchId })
    const snap = await frame(counter, (f) => f.type === 'svara_match_snapshot')
    send(counter, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: snap.revision, command: { type: 'exit' } })
    await frame(counter, (f) => f.type === 'svara_table_left' && f.matchId === matchId)
  })

  await check('[6] два таба (същата сесия): новият измества стария; новият има брояч, старият — нищо повече', async () => {
    const u = await register()
    const tab1 = await connect(u.cookie, u.profileId)
    send(tab1, { type: 'subscribe_svara_waiting_tables_count' }); await frame(tab1, (f) => f.type === 'svara_waiting_tables_count')
    const tab2 = await connect(u.cookie, u.profileId)
    await frame(tab1, (f) => f.type === 'session_displaced')
    for (let i = 0; i < 50 && !tab1.closed; i++) await sleep(20)
    send(tab2, { type: 'subscribe_svara_waiting_tables_count' })
    const initial = (await frame(tab2, (f) => f.type === 'svara_waiting_tables_count')).count
    const before = tab1.all.length
    const matchId = await createTable(creator)
    assert.equal((await frame(tab2, (f) => f.type === 'svara_waiting_tables_count')).count, initial + 1)
    await sleep(200)
    assert.equal(tab1.all.length, before, 'displaced tab gets nothing')
    await leaveTable(creator, matchId)
  })

  await check('[7] изход (logout) → връзката се затваря; след това нищо', async () => {
    const u = await register()
    const c = await connect(u.cookie, u.profileId)
    send(c, { type: 'subscribe_svara_waiting_tables_count' }); await frame(c, (f) => f.type === 'svara_waiting_tables_count')
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, { method: 'POST', headers: { Cookie: u.cookie } })
    assert.ok(res.status < 400, `logout ${res.status}`)
    for (let i = 0; i < 100 && !c.closed; i++) await sleep(20)
    assert.ok(c.closed, 'socket closed by the server')
    const before = c.all.length
    const matchId = await createTable(creator)
    await sleep(200)
    assert.equal(c.all.length, before)
    await leaveTable(creator, matchId)
  })

  await check('[8] масово повторно свързване (30): всяка връзка — само броячът, без „Приключили“', async () => {
    const users = [] as Array<{ cookie: string; profileId: string }>
    for (let i = 0; i < 30; i++) users.push(await register())
    const reads0 = finishedReads()
    const conns = await Promise.all(users.map((u) => connect(u.cookie, u.profileId)))
    for (const c of conns) send(c, { type: 'subscribe_svara_waiting_tables_count' })
    for (const c of conns) await frame(c, (f) => f.type === 'svara_waiting_tables_count')
    await barrier(...conns)
    assert.equal(finishedReads() - reads0, 0)
    for (const c of conns) assert.equal(c.all.filter((f) => f.type === 'svara_tables_list').length, 0)
  })

  // Възстановен достъп — съществуващите admin пътища (публичен достъп, роля).
  const setPublicAccess = async (on: boolean) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: host.cookie }, body: JSON.stringify({ svaraPublicAccessEnabled: on }) })
    assert.equal(res.status, 200, await res.text())
  }
  const setSubadmin = async (profileId: string, grant: boolean) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/profiles/${encodeURIComponent(profileId)}/subadmin`, { method: grant ? 'POST' : 'DELETE', headers: { Cookie: host.cookie } })
    assert.equal(res.status, 200, await res.text())
  }
  const quiet = async (c: Client, ms = 300) => { await sleep(ms); return c.frames.filter((f) => f.type === 'svara_tables_list' || f.type === 'svara_waiting_tables_count') }

  await check('[9] публичен достъп: изключване → без доставки; масите се променят; включване → актуален брояч/списък без последващо публикуване', async () => {
    await setPublicAccess(true)
    const pc = await user(false), pf = await user(false)
    send(pc, { type: 'subscribe_svara_waiting_tables_count' }); const c0 = (await frame(pc, (f) => f.type === 'svara_waiting_tables_count')).count
    send(pf, { type: 'request_svara_tables_list' }); await frame(pf, (f) => f.type === 'svara_tables_list')
    // възстановяване без промяна на масите → пак се доставя
    await setPublicAccess(false); await setPublicAccess(true)
    assert.equal((await frame(pc, (f) => f.type === 'svara_waiting_tables_count')).count, c0, 'delivered even without a change')
    await frame(pf, (f) => f.type === 'svara_tables_list')
    await barrier(counter); counter.frames.length = 0
    // промяна по време на липсата на достъп
    await setPublicAccess(false)
    const matchId = await createTable(creator)
    assert.deepEqual(await quiet(pc), [], 'no count without access'); assert.deepEqual(await quiet(pf, 0), [], 'no list without access')
    assert.equal((await frame(counter, (f) => f.type === 'svara_waiting_tables_count')).count, c0 + 1, 'privileged subscriber unaffected')
    await setPublicAccess(true)
    assert.equal((await frame(pc, (f) => f.type === 'svara_waiting_tables_count')).count, c0 + 1, 'current count right after access is restored')
    const list = await frame(pf, (f) => f.type === 'svara_tables_list')
    assert.equal(list.tables.filter((t: any) => t.phase === 'lobby').length, c0 + 1)
    await barrier(counter)
    assert.equal(counter.frames.filter((f) => f.type === 'svara_waiting_tables_count').length, 0, 'privileged subscriber is not resynced needlessly')
    await leaveTable(creator, matchId)
    await setPublicAccess(false)
  })

  await check('[10] роля: даване → актуален брояч само на този профил; отнемане → нищо; другите профили без доставка', async () => {
    await setPublicAccess(true)
    const target = await user(false), other = await user(false)
    for (const c of [target, other]) { send(c, { type: 'subscribe_svara_waiting_tables_count' }); await frame(c, (f) => f.type === 'svara_waiting_tables_count') }
    await setPublicAccess(false)
    for (const c of [target, other]) c.frames.length = 0
    const matchId = await createTable(creator)
    await setSubadmin(target.profileId, true)
    const got = await frame(target, (f) => f.type === 'svara_waiting_tables_count')
    counter.frames.length = 0
    send(counter, { type: 'subscribe_svara_waiting_tables_count' })
    assert.equal(got.count, (await frame(counter, (f) => f.type === 'svara_waiting_tables_count')).count, 'current count for the profile')
    assert.deepEqual(await quiet(other), [], 'other profile without access gets nothing')
    await setSubadmin(target.profileId, false)
    assert.deepEqual(await quiet(target), [], 'revocation sends nothing')
    await leaveTable(creator, matchId)
    assert.deepEqual(await quiet(target), [], 'no delivery after revocation')
  })
} finally {
  for (const client of clients) client.ws.terminate()
  await stop()
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) }
  }
}
console.log(`\nSvara lobby subscription modes (real): ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
