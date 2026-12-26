/**
 * checkTableClosedTestStage10 — Етап 10 (подготовка): безопасното активиране на платени мачове за ЗАТВОРЕНО тестване върху РЕАЛНИЯ сървър (изолирано копие, реалният runner на миграциите, реални WebSocket клиенти, реалните
 * финанси, статистика и outbox). Платените мачове се отварят САМО през админ настройката „Домино — платени мачове“ (по подразбиране изключена); публичният достъп остава изключен. Целеви проверки (без повторение на вече
 * успешните: преградата по подразбиране, „нови мачове“, достъпът по роли и общият каталог са в checkTableAdminRealStage9A / checkTableStartRealStage5D).
 *
 *   [S1] настройката: само admin; невалидна стойност → 400 и нищо не се записва; по подразбиране затворена
 *   [S2] отваряне за затворено тестване: важи веднага; публичният достъп остава изключен; профил БЕЗ роля още няма достъп; дневникът записва кой и какво
 *   [S3] реален платен мач: създаване, сядане, старт → РЕАЛНА удръжка на входа от двамата, трайни условия и журнал, активен мач
 *   [S4] спиране на нови мачове (и затваряне на платените) БЕЗ да се прекъсне започналият мач: нови маси се отказват, започналият продължава, нищо не се удържа допълнително
 *   [S5] край на мача (напускане → последен останал): РЕАЛНА награда на победителя, комисионата на сайта, журнал, статистика (+1 мач за двамата, +1 победа за победителя), общият админ отчет
 *   [S6] рестарт: настройката е трайна (отварянето и затварянето); започнал мач се възстановява (отделен от крайния резултат)
 *
 * Пускане: npm run check:domino-closed-test-stage10 (от папка server; ~3–4 мин — студени стартирания на реалния сървър).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, rmdir, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nDomino Stage 10 preparation — real server (closed testing: paid matches opened by the admin setting)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-domino-stage10-real-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const junctions = [join(serverDir, 'node_modules'), join(root, 'node_modules')]
await symlink(join(serverRoot, 'node_modules'), junctions[0]!, linkType)
await symlink(join(serverRoot, '../node_modules'), junctions[1]!, linkType)
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
function db<T>(fn: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(dbFile)
  try { database.exec('PRAGMA busy_timeout = 5000'); return fn(database) } finally { database.close() }
}
const port = await new Promise<number>((done, reject) => {
  const server = createServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const a = server.address(); assert(a && typeof a !== 'string'); server.close(() => done(a.port)) })
})

let child: ChildProcess | null = null
let out = ''
let exitCode: number | null | 'running' = 'running'
async function start(env: Record<string, string>) {
  exitCode = 'running'
  out = ''
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'domino-stage10-real-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
  })
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  child.once('exit', (code) => { exitCode = code })
  for (let attempt = 0; attempt < 1200; attempt++) {
    if (exitCode !== 'running') throw new Error(`server exited: ${out.slice(-3000)}`)
    try { const h = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any; if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return } catch { /* още не слуша */ }
    await sleep(100)
  }
  throw new Error(`startup timeout: ${out.slice(-3000)}`)
}
async function kill() {
  if (!child || exitCode !== 'running') return
  const c = child; const exited = new Promise<void>((done) => c.once('exit', () => done()))
  c.kill('SIGKILL'); await exited
}
type User = { cookie: string; profileId: string; email: string }
async function register(role: string): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `dom-${randomUUID()}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `DM${randomUUID().slice(0, 8)}`, password: 'DominoAdmin1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run(role, email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
async function http(method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
type Client = { ws: WebSocket; frames: any[] }
async function connect(u: User): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { ws, frames: [] }
  ws.on('message', (raw) => { c.frames.push(JSON.parse(raw.toString())) })
  ws.on('error', () => {})
  await new Promise<void>((done, reject) => { ws.once('open', () => done()); ws.once('error', reject) })
  await until('connected', () => c.frames.some((f) => f.type === 'connected'))
  return c
}
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(25) }
  throw new Error(`timeout: ${label}`)
}
async function ask(c: Client, message: unknown, types: string[]): Promise<any> {
  const from = c.frames.length
  c.ws.send(JSON.stringify(message))
  return until(`reply to ${(message as { type: string }).type}`, () => c.frames.slice(from).find((f) => types.includes(f.type)))
}

// Входът е от ОБЩИЯ каталог (match_rooms) — чете се след първото стартиране (миграциите са приложени от runner-а).
let FEE = 0
let CREATE: Record<string, unknown> = {}
let START_BALANCE = 0

function setBalance(profileId: string, amount: number): void {
  db((d) => { d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(profileId, amount) })
}
const balanceOf = (profileId: string): number => db((d) => Number((d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number } | undefined)?.b ?? -1))
const one = <T>(sql: string, ...params: Array<string | number>): T | undefined => db((d) => d.prepare(sql).get(...params) as T | undefined)

try {
  await start({ DOMINO_TEST_ENABLED: '1' })
  const catalog = db((d) => d.prepare('SELECT stake_amount FROM match_rooms WHERE is_enabled = 1 AND min_level <= 1 ORDER BY stake_amount LIMIT 1').get()) as { stake_amount: number } | undefined
  assert.ok(catalog !== undefined, 'the shared catalog has an entry open to level 1')
  FEE = Number(catalog.stake_amount)
  CREATE = { type: 'create_domino_room', capacity: 2, entryFee: FEE, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false }
  START_BALANCE = FEE * 20
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const admin = await register('admin')
  const tester = await register('marketing') // одобрена служебна роля
  const outsider = await register('user') // без роля
  for (const user of [admin, tester]) setBalance(user.profileId, START_BALANCE)
  const overview = (cookie: string | null = admin.cookie) => http('GET', '/api/admin/domino/overview', cookie)
  const patch = (body: unknown, cookie: string | null = admin.cookie) => http('PATCH', '/api/admin/settings', cookie, body)
  let state = ''
  for (let attempt = 0; attempt < 100 && state !== 'ready'; attempt++) { state = (await overview()).body?.module?.state ?? ''; if (state !== 'ready') await sleep(100) }
  assert.equal(state, 'ready', out.slice(-1500))

  await check('[S1] настройката: само admin; невалидна стойност → 400 и нищо не се записва; по подразбиране затворена', async () => {
    assert.equal((await overview()).body.settings.paidMatchesOpen, false, 'closed by default')
    assert.equal((await patch({ dominoPaidMatchesEnabled: true }, outsider.cookie)).status, 403)
    assert.equal((await patch({ dominoPaidMatchesEnabled: true }, tester.cookie)).status, 403, 'a service role is not an administrator of the settings')
    assert.equal((await patch({ dominoPaidMatchesEnabled: true }, null)).status, 403)
    for (const bad of ['yes', 1, null, {}]) assert.equal((await patch({ dominoTargetScore2Players: 61, dominoPaidMatchesEnabled: bad })).status, 400, JSON.stringify(bad))
    assert.equal((await overview()).body.settings.paidMatchesOpen, false, 'nothing was written by the refused requests')
    assert.equal((await overview()).body.settings.targetScore2Players, 50, 'not even the valid field of a refused request')
  })

  await check('[S2] отваряне за затворено тестване: важи веднага; публичният достъп остава изключен; профил без роля още няма достъп; дневникът записва кой и какво', async () => {
    const on = await patch({ dominoPaidMatchesEnabled: true })
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.equal(on.body.settings.dominoPaidMatchesEnabled, true)
    const settings = (await overview()).body.settings
    assert.equal(settings.paidMatchesOpen, true, 'the gate is open at once (no restart)')
    assert.equal(settings.publicAccessEnabled, false, 'public access stays OFF')
    assert.equal(settings.newMatchesEnabled, true)
    assert.equal((await http('GET', '/api/games/domino/access', outsider.cookie)).status, 403, 'a profile without a role has no access')
    assert.equal((await http('GET', '/api/games/domino/access', tester.cookie)).status, 200, 'the approved service role has access')
    const outsiderClient = await connect(outsider)
    const refused = await ask(outsiderClient, { ...CREATE, requestId: 'x1' }, ['domino_room_updated', 'domino_error'])
    assert.equal(refused.code, 'domino_not_available', 'paid matches do not open Domino for a profile without a role')
    outsiderClient.ws.close()
    assert.match(out, /\[domino-admin\] admin profile=\S+ set paid matches ON \(new paid tables, seats and starts are allowed for profiles with access; started matches are not interrupted\)/)
    assert.ok(!/WARNING paid matches and public access are both ON/.test(out), 'the closed-testing configuration raises no public-paid warning')
  })

  let matchId = ''
  let roomId = ''
  await check('[S3] реален платен мач: създаване, сядане, старт → реална удръжка на входа от двамата, трайни условия и журнал, активен мач', async () => {
    const adminClient = await connect(admin)
    const testerClient = await connect(tester)
    const created = await ask(adminClient, { ...CREATE, requestId: 'c1' }, ['domino_room_updated', 'domino_error'])
    assert.equal(created.type, 'domino_room_updated', JSON.stringify(created))
    roomId = created.room.id
    const joined = await ask(testerClient, { type: 'join_domino_room', roomId, requestId: 'j1' }, ['domino_room_updated', 'domino_error'])
    assert.equal(joined.type, 'domino_room_updated', JSON.stringify(joined))
    assert.equal(balanceOf(admin.profileId), START_BALANCE, 'nothing is held while the table only waits')
    const started = await ask(adminClient, { type: 'start_domino_room', roomId, requestId: 's1' }, ['domino_room_left', 'domino_error'])
    assert.equal(started.type, 'domino_room_left', JSON.stringify(started))
    assert.equal(started.reason, 'started')
    matchId = started.matchId
    assert.ok(matchId, 'the match id is delivered')
    await until('both are debited', () => balanceOf(admin.profileId) === START_BALANCE - FEE && balanceOf(tester.profileId) === START_BALANCE - FEE)
    const terms = one<{ entry_fee: number; paid_entries: number; pot: number; prize_amount: number; site_commission: number; state: string }>('SELECT entry_fee, paid_entries, pot, prize_amount, site_commission, state FROM domino_match_financial_terms WHERE match_id = ?', matchId)
    assert.deepEqual({ ...terms }, { entry_fee: FEE, paid_entries: 2, pot: FEE * 2, prize_amount: Number(terms!.prize_amount), site_commission: FEE * 2 - Number(terms!.prize_amount), state: 'collected' })
    assert.ok(Number(terms!.prize_amount) > 0 && Number(terms!.prize_amount) < FEE * 2, 'the prize is below the pot (the site commission is kept)')
    const debits = db((d) => d.prepare("SELECT profile_id, amount FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_debit' ORDER BY profile_id").all(matchId)).map((row) => ({ ...row }))
    assert.deepEqual(debits, [admin.profileId, tester.profileId].sort().map((profileId) => ({ profile_id: profileId, amount: FEE })), 'one real debit per participant')
    assert.equal(one<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)?.match_status, 'in-progress')
    const listed = (await overview()).body.matches
    assert.equal(listed.available, true)
    assert.equal(listed.matches.length, 1, 'the admin overview lists the active match')
    adminClient.ws.close()
    testerClient.ws.close()
  })

  await check('[S4] спиране на нови мачове БЕЗ да се прекъсне започналият: нови маси се отказват, започналият продължава, нищо не се удържа допълнително', async () => {
    const adminClient = await connect(admin)
    const before = { admin: balanceOf(admin.profileId), tester: balanceOf(tester.profileId) }
    assert.equal((await patch({ dominoNewMatchesEnabled: false })).status, 200)
    const stopped = await ask(adminClient, { ...CREATE, requestId: 'c2' }, ['domino_room_updated', 'domino_error'])
    assert.equal(stopped.code, 'domino_room_unavailable', 'new tables are refused')
    // Започналият мач е жив: състоянието му се чете, статусът е „в ход“, нищо не е удържано допълнително или върнато.
    const stateReply = await ask(adminClient, { type: 'request_domino_match_state', matchId }, ['domino_match_state', 'domino_match_none', 'domino_match_error'])
    assert.equal(stateReply.type, 'domino_match_state', 'the started match is not interrupted')
    assert.equal(one<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)?.match_status, 'in-progress')
    assert.deepEqual({ admin: balanceOf(admin.profileId), tester: balanceOf(tester.profileId) }, before, 'no extra money movement')
    assert.match(out, /set new matches OFF — waiting tables closed=0 deferred=0/)
    // Затваряне на платените (при върнати „нови мачове“): нови платени маси се отказват от преградата; започналият още е жив.
    assert.equal((await patch({ dominoNewMatchesEnabled: true, dominoPaidMatchesEnabled: false })).status, 200)
    assert.equal((await overview()).body.settings.paidMatchesOpen, false)
    const closedAgain = await ask(adminClient, { ...CREATE, requestId: 'c3' }, ['domino_room_updated', 'domino_error'])
    assert.equal(closedAgain.code, 'domino_paid_matches_unavailable', 'paid tables are refused again')
    assert.equal((await ask(adminClient, { type: 'request_domino_match_state', matchId }, ['domino_match_state', 'domino_match_none', 'domino_match_error'])).type, 'domino_match_state', 'the started match survives closing the paid gate')
    assert.match(out, /set paid matches OFF \(new paid tables, seats and starts are refused; started matches are not interrupted\)/)
    adminClient.ws.close()
  })

  await check('[S5] край на мача при ЗАТВОРЕНА преграда: реална награда на победителя, комисионата на сайта, журнал, статистика и общият админ отчет', async () => {
    assert.equal((await overview()).body.settings.paidMatchesOpen, false, 'the gate is closed while the started match finishes')
    const testerClient = await connect(tester)
    const left = await ask(testerClient, { type: 'submit_domino_command', matchId, requestId: 'l1', command: { type: 'leave' } }, ['domino_command_result', 'domino_match_error'])
    assert.ok(['accepted', 'duplicate'].includes(left.status) || left.type === 'domino_command_result', JSON.stringify(left))
    const terms = await until('the match is settled', () => {
      const row = one<{ state: string; prize_amount: number; site_commission: number; pot: number }>('SELECT state, prize_amount, site_commission, pot FROM domino_match_financial_terms WHERE match_id = ?', matchId)
      return row?.state === 'paid' ? row : undefined
    }, 30_000)
    const result = one<{ winner_profile_id: string; reason: string; winner_controlled_by_bot: number }>('SELECT winner_profile_id, reason, winner_controlled_by_bot FROM domino_match_results WHERE match_id = ?', matchId)
    assert.deepEqual({ ...result }, { winner_profile_id: admin.profileId, reason: 'last-remaining', winner_controlled_by_bot: 0 })
    assert.equal(balanceOf(admin.profileId), START_BALANCE - FEE + Number(terms.prize_amount), 'the winner received the prize')
    assert.equal(balanceOf(tester.profileId), START_BALANCE - FEE, 'the loser lost the entry')
    assert.equal(Number(terms.prize_amount) + Number(terms.site_commission), Number(terms.pot), 'prize + commission = pot')
    const payouts = db((d) => d.prepare("SELECT profile_id, amount FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_winner_payout'").all(matchId)).map((row) => ({ ...row }))
    assert.deepEqual(payouts, [{ profile_id: admin.profileId, amount: Number(terms.prize_amount) }], 'exactly one payout')
    // Статистика (през трайния outbox): +1 мач за двамата, +1 победа за победителя; един ред в журнала на мач и участник.
    await until('the statistics are recorded', () => one<{ n: number }>("SELECT COUNT(*) AS n FROM profile_completed_game_ledger WHERE scope_id = ?", matchId)?.n === 2, 30_000)
    const progress = (profileId: string) => one<{ c: number; w: number; dc: number; dw: number }>('SELECT completed_games_count AS c, won_games_count AS w, domino_completed_games_count AS dc, domino_won_games_count AS dw FROM profile_progress WHERE profile_id = ?', profileId)
    assert.deepEqual({ ...progress(admin.profileId) }, { c: 1, w: 1, dc: 1, dw: 1 }, 'the winner: +1 match, +1 win')
    assert.deepEqual({ ...progress(tester.profileId) }, { c: 1, w: 0, dc: 1, dw: 0 }, 'the other participant: +1 match only')
    const delivered = one<{ delivered_at_ms: number | null }>("SELECT delivered_at_ms FROM domino_outbox WHERE match_id = ? AND event_type = 'match-finished'", matchId)
    assert.ok(delivered?.delivered_at_ms !== null && delivered?.delivered_at_ms !== undefined, 'the finish event is delivered only after every handler is done')
    // Общият админ отчет „Изиграни игри“ брои мача.
    const stats = await http('GET', '/api/admin/stats', admin.cookie)
    assert.equal(stats.status, 200)
    assert.ok(Number(stats.body.stats.gamesPlayed.dominoGamesToday) >= 1, 'the shared admin report counts the match')
    assert.equal((await overview()).body.matches.matches.length, 0, 'no active matches remain')
    testerClient.ws.close()
  })

  await check('[S6] рестарт: настройката е трайна (отварянето и затварянето)', async () => {
    assert.equal((await patch({ dominoPaidMatchesEnabled: true })).status, 200)
    await kill()
    await start({ DOMINO_TEST_ENABLED: '1' })
    let after = ''
    for (let attempt = 0; attempt < 100 && after !== 'ready'; attempt++) { after = (await overview()).body?.module?.state ?? ''; if (after !== 'ready') await sleep(100) }
    assert.equal(after, 'ready')
    assert.equal((await overview()).body.settings.paidMatchesOpen, true, 'open survived the restart')
    assert.equal((await overview()).body.settings.publicAccessEnabled, false, 'public access is still OFF')
    assert.equal((await patch({ dominoPaidMatchesEnabled: false })).status, 200)
    await kill()
    await start({ DOMINO_TEST_ENABLED: '1' })
    after = ''
    for (let attempt = 0; attempt < 100 && after !== 'ready'; attempt++) { after = (await overview()).body?.module?.state ?? ''; if (after !== 'ready') await sleep(100) }
    assert.equal((await overview()).body.settings.paidMatchesOpen, false, 'closed survived the restart')
  })
} finally {
  await kill()
  for (const junction of junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(300) } }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
