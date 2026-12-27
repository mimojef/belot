/**
 * checkTableFourPlayerPaidStage10 — Етап 10 (предпусково): ПЛАТЕН мач на Домино за ЧЕТИРИМА играчи през РЕАЛНИЯ сървър върху ИЗОЛИРАНА база (копие на сървъра във временна папка, реалният runner на миграциите,
 * реални WebSocket клиенти, реалните финанси, статистика и outbox). Платените мачове се отварят САМО през админ настройката (преградата в кода остава затворена); достъпът е по служебни роли.
 * Допълва `check:domino-closed-test-stage10` (2 играча) — тук е само новото: четири платени входа, награда и комисиона за пот от 4 входа, изход при напускане на тримата, статистика за четиримата.
 *
 *   [F1] платена маса за 4: създаване и сядане на тримата — докато чака, нищо не е удържано; 3 от 4 не стартират (старт се отказва)
 *   [F2] старт на пълната маса: ЧЕТИРИ реални удръжки на входа (по една за участник), потът е 4 входа, комисионата е от общия каталог, наградата е равна на НЕЗАВИСИМО изчислената
 *   [F3] напускане на трима, един по един: мачът върви с 3, после с 2 — НИКАКВО връщане и никаква преждевременна награда; накрая последният останал печели (без бот)
 *   [F4] уреждане: ЕДНА награда на победителя, комисионата остава на сайта (парите се запазват: сумата на портфейлите намалява точно с комисионата), напусналите губят входа, без връщане
 *   [F5] статистика (трайният outbox): +1 мач за ВСИЧКИ четирима (и напусналите), +1 победа само за победителя; общият админ отчет брои ЕДИН мач
 *
 * Пускане: npm run check:domino-four-player-paid-stage10 (от папка server; ~2–3 мин — студен старт на реалния сървър).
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
import { computePrizeBreakdown } from '../src/economy/prizeFormula.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nDomino Stage 10 pre-launch — a PAID 4-player match on the real server (isolated database)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-domino-four-paid-'))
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
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'domino-four-paid-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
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
type User = { cookie: string; profileId: string; email: string; role: string }
async function register(role: string): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `dom4-${randomUUID()}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `D4${randomUUID().slice(0, 8)}`, password: 'DominoAdmin1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run(role, email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email, role }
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
function setBalance(profileId: string, amount: number): void {
  db((d) => { d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(profileId, amount) })
}
const balanceOf = (profileId: string): number => db((d) => Number((d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number } | undefined)?.b ?? -1))
const one = <T>(sql: string, ...params: Array<string | number>): T | undefined => db((d) => d.prepare(sql).get(...params) as T | undefined)
const all = <T>(sql: string, ...params: Array<string | number>): T[] => db((d) => d.prepare(sql).all(...params).map((row) => ({ ...row }) as T))

/** НЕЗАВИСИМ оракул на наградата (без кода на играта): фонд × (10000 − bps) / 10000, закръглено до най-близките 100 (от 50 нагоре — нагоре). */
function independentPrize(pot: number, bps: number): number {
  const numerator = BigInt(pot) * BigInt(10_000 - bps)
  const denominator = 10_000n * 100n
  return Number((numerator + denominator / 2n) / denominator) * 100
}

try {
  await start({ DOMINO_TEST_ENABLED: '1' })
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  // Входът е от ОБЩИЯ каталог (match_rooms): най-ниското активно ниво, достъпно за ниво 1; комисионата е от същия ред.
  const level = db((d) => d.prepare('SELECT stake_amount, site_commission_bps FROM match_rooms WHERE is_enabled = 1 AND min_level <= 1 ORDER BY stake_amount LIMIT 1').get()) as { stake_amount: number; site_commission_bps: number } | undefined
  assert.ok(level !== undefined, 'the shared catalog has an entry open to level 1')
  const FEE = Number(level.stake_amount)
  const BPS = Number(level.site_commission_bps)
  const START_BALANCE = FEE * 20
  const CREATE = { type: 'create_domino_room', capacity: 4, entryFee: FEE, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false }
  console.log(`  catalog level: entry ${FEE}, commission ${BPS} bps → expected pot ${FEE * 4}, prize ${independentPrize(FEE * 4, BPS)}`)

  const admin = await register('admin')
  const players = [admin, await register('marketing'), await register('pika_team'), await register('subadmin')]
  for (const user of players) setBalance(user.profileId, START_BALANCE)
  const overview = () => http('GET', '/api/admin/domino/overview', admin.cookie)
  let state = ''
  for (let attempt = 0; attempt < 100 && state !== 'ready'; attempt++) { state = (await overview()).body?.module?.state ?? ''; if (state !== 'ready') await sleep(100) }
  assert.equal(state, 'ready', out.slice(-1500))
  // Платените мачове се отварят САМО през админ настройката (преградата в кода е затворена); публичният достъп остава изключен.
  assert.equal((await overview()).body.settings.paidMatchesOpen, false, 'closed by default')
  assert.equal((await http('PATCH', '/api/admin/settings', admin.cookie, { dominoPaidMatchesEnabled: true })).status, 200)
  assert.equal((await overview()).body.settings.paidMatchesOpen, true)
  assert.equal((await overview()).body.settings.publicAccessEnabled, false)
  assert.equal((await overview()).body.settings.targetScore4Players, 100, 'the 4-player target comes from the setting (default 100)')

  const clients = await Promise.all(players.map((user) => connect(user)))
  const walletTotal = () => players.reduce((sum, user) => sum + balanceOf(user.profileId), 0)
  const totalBefore = walletTotal()
  let roomId = ''
  let matchId = ''

  await check('[F1] платена маса за 4: създаване и сядане на тримата — докато чака, нищо не е удържано; непълна маса не стартира', async () => {
    const created = await ask(clients[0]!, { ...CREATE, requestId: 'c1' }, ['domino_room_updated', 'domino_error'])
    assert.equal(created.type, 'domino_room_updated', JSON.stringify(created))
    assert.equal(created.room.capacity, 4)
    roomId = created.room.id
    for (let index = 1; index < 4; index++) {
      const joined = await ask(clients[index]!, { type: 'join_domino_room', roomId, requestId: `j${index}` }, ['domino_room_updated', 'domino_error'])
      assert.equal(joined.type, 'domino_room_updated', JSON.stringify(joined))
      if (index === 2) {
        const early = await ask(clients[0]!, { type: 'start_domino_room', roomId, requestId: 'early' }, ['domino_room_left', 'domino_error'])
        assert.equal(early.type, 'domino_error', '3 of 4 seated: the start is refused')
      }
    }
    for (const user of players) assert.equal(balanceOf(user.profileId), START_BALANCE, 'nothing is held while the table only waits')
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE entry_type = 'domino_stake_debit'")?.n, 0)
  })

  await check('[F2] старт: ЧЕТИРИ реални удръжки на входа; пот = 4 входа; комисионата е от каталога; наградата = независимо изчислената', async () => {
    const started = await ask(clients[0]!, { type: 'start_domino_room', roomId, requestId: 's1' }, ['domino_room_left', 'domino_error'])
    assert.equal(started.type, 'domino_room_left', JSON.stringify(started))
    assert.equal(started.reason, 'started')
    matchId = started.matchId
    assert.ok(matchId)
    await until('all four are debited', () => players.every((user) => balanceOf(user.profileId) === START_BALANCE - FEE))
    const expectedPrize = independentPrize(FEE * 4, BPS)
    const formula = computePrizeBreakdown({ entryFee: FEE, paidEntries: 4, winners: 1, siteCommissionBps: BPS })
    assert.ok(formula.ok, 'the shared formula accepts the input')
    assert.equal(formula.breakdown.prizePerWinner, expectedPrize, 'the shared formula equals the independent oracle')
    const terms = one<{ entry_fee: number; paid_entries: number; site_commission_bps: number; pot: number; prize_amount: number; site_commission: number; state: string }>('SELECT entry_fee, paid_entries, site_commission_bps, pot, prize_amount, site_commission, state FROM domino_match_financial_terms WHERE match_id = ?', matchId)
    assert.deepEqual({ ...terms }, { entry_fee: FEE, paid_entries: 4, site_commission_bps: BPS, pot: FEE * 4, prize_amount: expectedPrize, site_commission: FEE * 4 - expectedPrize, state: 'collected' })
    assert.ok(expectedPrize > 0 && expectedPrize < FEE * 4, 'the prize is below the pot (the site commission is kept)')
    const debits = all<{ profile_id: string; amount: number }>("SELECT profile_id, amount FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_debit' ORDER BY profile_id", matchId)
    assert.deepEqual(debits, players.map((user) => user.profileId).sort().map((profileId) => ({ profile_id: profileId, amount: FEE })), 'exactly one real debit per participant')
    assert.equal(one<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)?.match_status, 'in-progress')
    assert.equal((await overview()).body.matches.matches.length, 1, 'the admin overview lists the active match')
  })

  await check('[F3] напускане на трима, един по един: без връщане и без преждевременна награда; накрая последният останал печели (без бот)', async () => {
    for (let index = 1; index < 4; index++) {
      const left = await ask(clients[index]!, { type: 'submit_domino_command', matchId, requestId: `l${index}`, command: { type: 'leave' } }, ['domino_command_result', 'domino_match_error'])
      assert.equal(left.type, 'domino_command_result', JSON.stringify(left))
      assert.equal(left.status, 'accepted', JSON.stringify(left))
      if (index < 3) {
        // Мачът още върви (с 3, после с 2): нищо не е върнато, нищо не е изплатено.
        assert.equal(one<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)?.match_status, 'in-progress', `still in progress after ${index} left`)
        assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type IN ('domino_winner_payout','domino_stake_refund')", matchId)?.n, 0, 'no payout and no refund before the end')
        for (const user of players) assert.equal(balanceOf(user.profileId), START_BALANCE - FEE, 'no money moved while the match continues')
      }
    }
    await until('the match is settled', () => one<{ state: string }>('SELECT state FROM domino_match_financial_terms WHERE match_id = ?', matchId)?.state === 'paid', 30_000)
    const result = one<{ winner_profile_id: string; reason: string; winner_controlled_by_bot: number }>('SELECT winner_profile_id, reason, winner_controlled_by_bot FROM domino_match_results WHERE match_id = ?', matchId)
    assert.deepEqual({ ...result }, { winner_profile_id: admin.profileId, reason: 'last-remaining', winner_controlled_by_bot: 0 })
  })

  await check('[F4] уреждане: ЕДНА награда на победителя; комисионата остава на сайта (парите се запазват); напусналите губят входа, без връщане', async () => {
    const terms = one<{ prize_amount: number; site_commission: number; pot: number; state: string }>('SELECT prize_amount, site_commission, pot, state FROM domino_match_financial_terms WHERE match_id = ?', matchId)!
    const expectedPrize = independentPrize(FEE * 4, BPS)
    assert.equal(Number(terms.prize_amount), expectedPrize)
    assert.equal(Number(terms.prize_amount) + Number(terms.site_commission), FEE * 4, 'prize + commission = pot')
    assert.equal(balanceOf(admin.profileId), START_BALANCE - FEE + expectedPrize, 'the winner received the prize')
    for (const loser of players.slice(1)) assert.equal(balanceOf(loser.profileId), START_BALANCE - FEE, 'a leaver lost the entry and got nothing back')
    assert.equal(totalBefore - walletTotal(), terms.site_commission, 'money conservation: the wallets lost exactly the site commission')
    const payouts = all<{ profile_id: string; amount: number }>("SELECT profile_id, amount FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_winner_payout'", matchId)
    assert.deepEqual(payouts, [{ profile_id: admin.profileId, amount: expectedPrize }], 'exactly one payout')
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_refund'", matchId)?.n, 0, 'no refunds')
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE match_id = ?', matchId)?.n, 5, '4 debits + 1 payout, nothing else')
  })

  await check('[F5] статистика: +1 мач за ВСИЧКИ четирима (и напусналите), +1 победа само за победителя; админ отчетът брои ЕДИН мач', async () => {
    await until('the statistics are recorded', () => one<{ n: number }>('SELECT COUNT(*) AS n FROM profile_completed_game_ledger WHERE scope_id = ?', matchId)?.n === 4, 30_000)
    const ledger = all<{ profile_id: string; did_win: number; source: string }>('SELECT profile_id, did_win, source FROM profile_completed_game_ledger WHERE scope_id = ? ORDER BY profile_id', matchId)
    assert.deepEqual(ledger, players.map((user) => user.profileId).sort().map((profileId) => ({ profile_id: profileId, did_win: profileId === admin.profileId ? 1 : 0, source: 'domino_match' })))
    const progress = (profileId: string) => one<{ c: number; w: number; dc: number; dw: number }>('SELECT completed_games_count AS c, won_games_count AS w, domino_completed_games_count AS dc, domino_won_games_count AS dw FROM profile_progress WHERE profile_id = ?', profileId)
    assert.deepEqual({ ...progress(admin.profileId) }, { c: 1, w: 1, dc: 1, dw: 1 }, 'the winner: +1 match, +1 win')
    for (const other of players.slice(1)) assert.deepEqual({ ...progress(other.profileId) }, { c: 1, w: 0, dc: 1, dw: 0 }, 'a leaver: +1 match, no win')
    const delivered = one<{ delivered_at_ms: number | null }>("SELECT delivered_at_ms FROM domino_outbox WHERE match_id = ? AND event_type = 'match-finished'", matchId)
    assert.ok(delivered?.delivered_at_ms !== null && delivered?.delivered_at_ms !== undefined, 'the finish event is delivered only after every handler is done')
    const stats = await http('GET', '/api/admin/stats', admin.cookie)
    assert.equal(stats.status, 200)
    assert.equal(Number(stats.body.stats.gamesPlayed.dominoGamesToday), 1, 'the shared admin report counts the match once')
    assert.equal((await overview()).body.matches.matches.length, 0, 'no active matches remain')
  })

  for (const client of clients) client.ws.close()
} finally {
  await kill()
  for (const junction of junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(300) } }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
