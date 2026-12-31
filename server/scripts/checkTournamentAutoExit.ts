/**
 * checkTournamentAutoExit.ts — Етапи 3 и 4 „приоритет на турнирите“ (само критичните сценарии).
 *
 * Реален изолиран сървър + реални WebSocket клиенти + реалният HTTP за турнири (без макети):
 *   [A] fill турнир за 8 души, който СТАРТИРА реално (последното записване по HTTP). Преди старта участниците са:
 *       T1 — Човече (2 играча, започнал мач), T2 — Свара (платена маса, започнала), T3 — Домино (платен мач),
 *       T4 — Белот (платен обикновен мач, 4 души), T5 — Човече, но ОФЛАЙН (затворена връзка), T6 — чакаща стая в Човече,
 *       T7 — свободен с отворено (непотвърдено) предупреждение, T8 — свободен (последният записан).
 *       Проверява се: извеждане от четирите игри; санкция в Белот точно 1×; награда на оставащия противник точно 1×
 *       (Човече/Свара/Домино); офлайн участник; 20-секундният таймер тръгва едва след освобождаването;
 *       забрана за нови игри (и за предупреждение, потвърдено СЛЕД старта); без дублиране при повторни тикове.
 *   [B] отменен турнир: никой не се извежда, няма забрана.
 *   [C] рестарт на сървъра след старта, но преди тика, който извежда (подравнено с тика на координатора през /health):
 *       преди рестарта няма награда/санкция; извеждането става след рестарта и е еднократно.
 */
import { DatabaseSync } from 'node:sqlite'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import {
  createLudoE2eTestRegistrationHeaders,
  createLudoE2eTestVisitorId,
  enableDirectRegistrationInIsolatedDb,
  withLudoE2eRegistrationEnv,
} from './ludoE2eTestRegistration.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (err) {
    failed++; console.error(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
function assertEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function assertTrue(value: unknown, what: string): void { if (!value) throw new Error(`${what}: expected truthy, got ${JSON.stringify(value)}`) }
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

async function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer(); srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => { const a = srv.address(); if (a === null || typeof a === 'string') { rej(new Error('no port')); return } const p = a.port; srv.close(() => res(p)) })
  })
}
async function retryRm(path: string): Promise<void> {
  for (let i = 0; i < 4; i++) { try { await rm(path, { recursive: true, force: true }); return } catch { /* retry */ } await sleep(250) }
}
const sourceServerRoot = resolve(process.argv.slice(2).find((a) => a.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd())
async function createIsolatedServerRoot() {
  const root = await mkdtemp(join(tmpdir(), 'belot-tournament-autoexit-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(sourceServerRoot, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(sourceServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(sourceServerRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
  await symlink(join(sourceServerRoot, '..', 'node_modules'), join(root, 'node_modules'), linkType)
  return { serverDir, dbFile: join(serverDir, 'database', 'data', 'belot-v2.sqlite'), cleanup: () => retryRm(root) }
}
type RunningServer = { child: ChildProcessWithoutNullStreams; output(): string }
function startServer(serverDir: string, port: number): RunningServer {
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: serverDir,
    env: withLudoE2eRegistrationEnv({ ...process.env, PORT: String(port), SVARA_TEST_ENABLED: '1', SVARA_PAID_MATCHES_ENABLED: '1', DOMINO_TEST_ENABLED: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c) => chunks.push(c)); child.stderr.on('data', (c) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function waitForHealth(port: number, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`); const h = await r.json()
      if (r.status === 200 && h.ok === true && h.gameWorkerLifecycle?.state === 'ready') return true
    } catch { /* retry */ }
    await sleep(200)
  }
  return false
}
/** Време на последния тик на координатора (от /health; същият ISO низ, който сървърът пази в lastTickAt). */
async function coordinatorLastTickAt(): Promise<string | null> {
  const r = await fetch(`http://127.0.0.1:${port}/health`); const h = await r.json() as any
  return typeof h.tournamentCoordinator?.lastTickAt === 'string' ? h.tournamentCoordinator.lastTickAt : null
}
/** Изчаква нов тик на координатора и връща момента (клиентски часовник), в който е забелязан. Следващият тик е след един пълен интервал (5 s). */
async function waitForCoordinatorTick(timeoutMs = 15_000): Promise<number> {
  const first = await coordinatorLastTickAt()
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const seen = await coordinatorLastTickAt()
    if (seen !== null && seen !== first) return Date.now()
    await sleep(40)
  }
  throw new Error('timeout: no coordinator tick observed in /health')
}
async function killServer(server: RunningServer | null): Promise<void> {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGKILL')
  await new Promise<void>((r) => { const t = setTimeout(() => r(), 8_000); server.child.once('exit', () => { clearTimeout(t); r() }) })
}

type TestClient = { tag: string; profileId: string; cookie: string; ws: WebSocket; frames: any[] }
const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
let port = 0
let dbFile = ''
function db<T>(fn: (d: DatabaseSync) => T): T {
  // След SIGKILL на сървъра Windows за кратко може да връща „disk I/O error“ при отваряне на WAL — кратък повторен опит.
  for (let attempt = 0; ; attempt++) {
    let d: DatabaseSync | null = null
    try {
      d = new DatabaseSync(dbFile, { open: true, enableForeignKeyConstraints: true, timeout: 5000 })
      return fn(d)
    } catch (err) {
      if (attempt >= 20 || !/disk I[/]O error|database is locked/i.test(err instanceof Error ? err.message : String(err))) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
    } finally { try { d?.close() } catch { /* ignore */ } }
  }
}
const one = <T>(sql: string, ...params: Array<string | number>): T | undefined => db((d) => d.prepare(sql).get(...params) as T | undefined)
const count = (sql: string, ...params: Array<string | number>): number => Number(one<{ n: number }>(sql, ...params)?.n ?? 0)
const parseDbTime = (v: string): number => (/Z$|[+-]\d\d:\d\d$/.test(v) ? Date.parse(v) : Date.parse(`${v.replace(' ', 'T')}Z`))

async function http(method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  let parsed: any = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
async function connectWs(tag: string, cookie: string, profileId: string): Promise<TestClient> {
  // Играе ролята на НОВ клиент: заявява протокола „приоритет на турнирите“ (?tp=1) — иначе сървърът връща обичайния отказ
  // вместо tournament_participation_blocked / tournament_start_warning (вж. checkTournamentLegacyClient.ts).
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?tp=1`, { headers: { Cookie: cookie } })
  const frames: any[] = []
  ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())) } catch { /* ignore */ } })
  ws.on('error', () => { /* игнор */ })
  await new Promise<void>((ok, bad) => { ws.once('open', () => ok()); ws.once('error', bad) })
  return { tag, profileId, cookie, ws, frames }
}
async function mkUser(tag: string, opts: { connect?: boolean } = {}): Promise<TestClient> {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...createLudoE2eTestRegistrationHeaders(runId, tag) },
    body: JSON.stringify({ email: `tae-${tag}-${runId}@example.test`, password: 'TourExit1!', displayName: `TE${tag}${runId.slice(-4)}`, gender: 'male', visitorId: createLudoE2eTestVisitorId(runId, tag) }),
  })
  const body = await res.json() as any
  if (res.status !== 200) throw new Error(`register ${tag} failed: ${JSON.stringify(body)}`)
  const cookie = (res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  if (!cookie) throw new Error('no cookie')
  const profileId = body.session.profile.profileId as string
  // admin: заобикаля бета достъпа до турнирите и достъпа до Свара/Домино (изолирана база).
  db((d) => d.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run('admin', profileId))
  setWallet(profileId, 300_000)
  if (opts.connect === false) return { tag, profileId, cookie, ws: null as unknown as WebSocket, frames: [] }
  return connectWs(tag, cookie, profileId)
}
function setWallet(profileId: string, amount: number): void {
  db((d) => d.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance`).run(profileId, amount))
}
const balanceOf = (profileId: string): number => Number(one<{ b: number }>('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?', profileId)?.b ?? -1)
function send(c: TestClient, m: Record<string, unknown>): void { c.ws.send(JSON.stringify(m)) }
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(80) }
  throw new Error(`timeout: ${label}`)
}
const isWarning = (f: any): boolean => f.type === 'tournament_start_warning'
const isBlocked = (f: any): boolean => f.type === 'tournament_participation_blocked'
/** Изпраща заявка; ако fill турнирът още е отворен и дойде предупреждение — потвърждава „Продължи“ (реалният Етап 2 поток). */
async function request(c: TestClient, msg: Record<string, unknown>, pred: (f: any) => boolean, label: string, timeoutMs = 15_000): Promise<any> {
  const from = c.frames.length
  send(c, msg)
  let resolved = false
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const fresh = c.frames.slice(from)
    const hit = fresh.find(pred)
    if (hit) return hit
    const w = fresh.find(isWarning)
    if (w && !resolved) { resolved = true; send(c, { type: 'resolve_tournament_start_warning', warningId: w.warningId, decision: 'continue' }) }
    const err = fresh.find((f) => f.type === 'error' || f.type === 'svara_lobby_error' || f.type === 'domino_error' || f.type === 'ludo_error')
    if (err) throw new Error(`${label}: server error ${JSON.stringify(err)}`)
    await sleep(40)
  }
  throw new Error(`${label}: timeout; last frames=${JSON.stringify(c.frames.slice(from).map((f) => f.type))}`)
}
/** Забраната: изпраща заявка и очаква tournament_participation_blocked, без „успешен“ отговор на играта. */
async function expectBlocked(c: TestClient, msg: Record<string, unknown>, forbidden: (f: any) => boolean, label: string): Promise<void> {
  const from = c.frames.length
  send(c, msg)
  await until(`${label}: blocked frame`, () => c.frames.slice(from).some(isBlocked), 8_000)
  await sleep(700)
  const fresh = c.frames.slice(from)
  if (fresh.some(isWarning)) throw new Error(`${label}: unexpected warning`)
  const bad = fresh.find(forbidden)
  if (bad) throw new Error(`${label}: game reply despite block: ${JSON.stringify(bad).slice(0, 200)}`)
}

// ─── Игри ────────────────────────────────────────────────────────────────
const LUDO_STAKE = 10_000
const BELOT_STAKE = 5_000
const SVARA_FEE = 5_000
async function startLudoMatch(host: TestClient, guest: TestClient): Promise<string> {
  const room = await request(host, { type: 'create_ludo_room', stake: LUDO_STAKE, playerCount: 2, manualStart: false }, (f) => f.type === 'ludo_room_updated', `${host.tag} ludo create`)
  send(guest, { type: 'join_ludo_room', ludoRoomId: room.room.id })
  const started = await until(`${host.tag} ludo started`, () => host.frames.find((f) => f.type === 'ludo_game_started'), 15_000)
  return started.snapshot.matchId as string
}
async function startSvaraMatch(host: TestClient, guest: TestClient): Promise<string> {
  const created = await request(host, { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: SVARA_FEE, entryPercent: 1, startMode: 'manual' }, (f) => f.type === 'svara_table_updated', `${host.tag} svara create`)
  const matchId = created.table.matchId as string
  await request(guest, { type: 'join_svara_table', matchId, requestId: randomUUID() }, (f) => f.type === 'svara_table_updated' && f.table.matchId === matchId, `${guest.tag} svara join`)
  send(host, { type: 'start_svara_table', matchId, requestId: randomUUID() })
  await until(`${host.tag} svara started`, () => host.frames.find((f) => f.type === 'svara_table_updated' && f.table.matchId === matchId && f.table.phase === 'in-progress'), 15_000)
  return matchId
}
async function startDominoMatch(host: TestClient, guest: TestClient, fee: number): Promise<string> {
  const created = await request(host, { type: 'create_domino_room', requestId: randomUUID(), capacity: 2, entryFee: fee, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false }, (f) => f.type === 'domino_room_updated', `${host.tag} domino create`)
  const roomId = created.room.id as string
  await request(guest, { type: 'join_domino_room', roomId, requestId: randomUUID() }, (f) => f.type === 'domino_room_updated' && f.room.id === roomId, `${guest.tag} domino join`)
  const started = await request(host, { type: 'start_domino_room', roomId, requestId: randomUUID() }, (f) => f.type === 'domino_room_left' && f.reason === 'started', `${host.tag} domino start`)
  return started.matchId as string
}

// ─── Прочитане на ефектите ────────────────────────────────────────────────
const ludoPayouts = (profileId: string) => count(`SELECT COUNT(*) AS n FROM ludo_match_economy_ledger WHERE profile_id = ? AND entry_type = 'ludo_winner_payout'`, profileId)
const ludoDebits = (profileId: string) => count(`SELECT COUNT(*) AS n FROM ludo_match_economy_ledger WHERE profile_id = ? AND entry_type = 'ludo_stake_debit'`, profileId)
const svaraPayouts = (profileId: string) => count(`SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE profile_id = ? AND entry_type = 'svara_winner_payout'`, profileId)
const dominoPayouts = (profileId: string) => count(`SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE profile_id = ? AND entry_type = 'domino_winner_payout'`, profileId)
const penalties = (profileId: string) => count('SELECT COUNT(*) AS n FROM table_exit_penalties WHERE profile_id = ?', profileId)
const ledgerTime = (table: string, profileId: string, entryType: string): number => {
  if (table === 'domino_match_economy_ledger') {
    return Number(one<{ t: number }>(`SELECT created_at_ms AS t FROM ${table} WHERE profile_id = ? AND entry_type = ? ORDER BY created_at_ms DESC LIMIT 1`, profileId, entryType)!.t)
  }
  return parseDbTime(one<{ t: string }>(`SELECT created_at AS t FROM ${table} WHERE profile_id = ? AND entry_type = ? ORDER BY created_at DESC LIMIT 1`, profileId, entryType)!.t)
}

const isolated = await createIsolatedServerRoot()
dbFile = isolated.dbFile
let server: RunningServer | null = null
console.log('\ncheckTournamentAutoExit\n')

/** shuffleEnabled: „с разбъркване“ → турнирът стартира синхронно в заявката на последното записване (иначе го вдига тикът на планировчика). */
async function createFillTournament(creator: TestClient, name: string, shuffleEnabled = false): Promise<string> {
  const r = await http('POST', '/api/tournaments', creator.cookie, { name, entryFee: 5000, teamCapacity: 4, visibility: 'public', startMode: 'fill', ...(shuffleEnabled ? { shuffleEnabled: true } : {}) })
  if (r.status !== 200 || !r.body?.ok) throw new Error(`create tournament ${name}: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body.tournament.tournamentId as string
}
async function joinTournament(c: TestClient, tournamentId: string): Promise<void> {
  const r = await http('POST', `/api/tournaments/${tournamentId}/join`, c.cookie, {})
  if (r.status !== 200 || !r.body?.ok) throw new Error(`join ${c.tag}: ${r.status} ${JSON.stringify(r.body)}`)
}
const tournamentStatus = (tournamentId: string): string => one<{ s: string }>('SELECT status AS s FROM tournaments WHERE tournament_id = ?', tournamentId)?.s ?? '?'

// ─── [D] --race: едновременно ръчно и автоматично напускане на платен мач ─────────────────────────
const raceMode = process.argv.includes('--race')
async function startBelotMatch(player: TestClient, others: TestClient[]): Promise<string> {
  for (const other of others) send(other, { type: 'join_matchmaking', stake: BELOT_STAKE })
  const found = await request(player, { type: 'join_matchmaking', stake: BELOT_STAKE }, (f) => f.type === 'match_found', `${player.tag} belot match`)
  return found.roomId as string
}
const ledgerRows = (table: string, matchId: string): number => count(`SELECT COUNT(*) AS n FROM ${table} WHERE match_id LIKE ?`, `${matchId}%`)
const ledgerAmount = (table: string, profileId: string, entryType: string): number =>
  Number(one<{ a: number }>(`SELECT amount AS a FROM ${table} WHERE profile_id = ? AND entry_type = ?`, profileId, entryType)?.a ?? -1)

async function runRace(): Promise<void> {
  console.log('=== [D] едновременно ръчно и автоматично напускане на платен мач ===')
  const dominoFee = Number(one<{ s: number }>('SELECT stake_amount AS s FROM match_rooms WHERE is_enabled = 1 AND min_level <= 1 ORDER BY stake_amount LIMIT 1')?.s ?? 0)
  assertTrue(dominoFee > 0, 'domino entry fee from the shared catalog')
  const d: TestClient[] = []
  for (let i = 1; i <= 8; i++) d.push(await mkUser(`d${i}`))
  const [d1, d2, d3, d4, d5, d6, d7, d8] = d as [TestClient, TestClient, TestClient, TestClient, TestClient, TestClient, TestClient, TestClient]
  const opp = { ludoM: await mkUser('dl1'), svaraM: await mkUser('ds1'), dominoM: await mkUser('dd1'), ludoA: await mkUser('dl2'), svaraA: await mkUser('ds2'),
    belotM: [await mkUser('dbm1'), await mkUser('dbm2'), await mkUser('dbm3')], belotA: [await mkUser('dba1'), await mkUser('dba2'), await mkUser('dba3')] }
  for (let i = 0; i < 100; i++) { if ((await http('GET', '/api/admin/domino/overview', d1.cookie)).body?.module?.state === 'ready') break; await sleep(150) }
  assertEqual((await http('PATCH', '/api/admin/settings', d1.cookie, { dominoPaidMatchesEnabled: true })).status, 200, 'enable paid domino')

  const tournamentId = await createFillTournament(d1, 'AutoExit Race')
  for (const p of [d1, d2, d3, d4, d5, d6, d7]) await joinTournament(p, tournamentId)
  const ludoM = await startLudoMatch(d1, opp.ludoM)
  const svaraM = await startSvaraMatch(d2, opp.svaraM)
  const dominoM = await startDominoMatch(d3, opp.dominoM, dominoFee)
  const belotMRoom = await startBelotMatch(d4, opp.belotM)
  const belotARoom = await startBelotMatch(d5, opp.belotA)
  const ludoA = await startLudoMatch(d6, opp.ludoA)
  const svaraA = await startSvaraMatch(d7, opp.svaraA)
  const watched = [d1, d2, d3, d4, d5, d6, d7, opp.ludoM, opp.svaraM, opp.dominoM, opp.ludoA, opp.svaraA]
  const before = new Map(watched.map((c) => [c.profileId, balanceOf(c.profileId)]))
  assertEqual(penalties(d4.profileId) + penalties(d5.profileId), 0, 'no penalty before the start')

  // Група M: ръчният „Изход“ тръгва в мига на старта и се повтаря на всеки 40 ms (застъпва се с първия тик на координатора);
  // Група A: ръчният „Изход“ тръгва ЕДВА СЛЕД като автоматичното извеждане вече е изпълнено (авто първо, ръчно после).
  const manualM = (): void => {
    send(d1, { type: 'leave_ludo_match', matchId: ludoM })
    send(d2, { type: 'leave_svara_table', requestId: randomUUID(), matchId: svaraM })
    send(d3, { type: 'submit_domino_command', matchId: dominoM, requestId: randomUUID(), command: { type: 'leave' } })
    send(d4, { type: 'leave_active_room', roomId: belotMRoom, acceptPenalty: true })
  }
  const manualA = (): void => {
    send(d5, { type: 'leave_active_room', roomId: belotARoom, acceptPenalty: true })
    send(d6, { type: 'leave_ludo_match', matchId: ludoA })
    send(d7, { type: 'leave_svara_table', requestId: randomUUID(), matchId: svaraA })
  }
  await joinTournament(d8, tournamentId)
  const joinedAt = Date.now()
  while (tournamentStatus(tournamentId) === 'open' && Date.now() - joinedAt < 30_000) await sleep(10)
  const flippedAt = Date.now()
  assertTrue(tournamentStatus(tournamentId) !== 'open', 'tournament started')
  let autoDoneAt: number | null = null
  let manualAStartedAt: number | null = null
  while (Date.now() - flippedAt < 60_000) {
    manualM()
    if (autoDoneAt === null && penalties(d5.profileId) === 1 && ludoPayouts(opp.ludoA.profileId) === 1 && svaraPayouts(opp.svaraA.profileId) === 1) autoDoneAt = Date.now()
    if (autoDoneAt !== null) { manualAStartedAt ??= Date.now(); manualA() }
    if (manualAStartedAt !== null && Date.now() - manualAStartedAt > 6_000 && Date.now() - flippedAt > 12_000) break
    await sleep(40)
  }
  console.log(`  (старт +${flippedAt - joinedAt} ms; автоматичното извеждане на група A изпълнено +${autoDoneAt === null ? 'НЕ' : autoDoneAt - flippedAt} ms; ръчният спам на M: ${Date.now() - flippedAt} ms)`)
  await sleep(8_000) // отложеното изплащане в Свара (~5 s) + още тик

  const delta = (c: TestClient): number => balanceOf(c.profileId) - before.get(c.profileId)!
  await check('Белот (M, ръчно + авто в застъпване): санкция точно 1×; портфейлът е намален точно с една санкция', () => {
    assertEqual(penalties(d4.profileId), 1, 'penalties')
    const row = one<{ room_id: string; charged_amount: number }>('SELECT room_id, charged_amount FROM table_exit_penalties WHERE profile_id = ?', d4.profileId)!
    assertEqual(row.room_id, belotMRoom, 'room'); assertTrue(row.charged_amount > 0, 'charged > 0')
    assertEqual(delta(d4), -row.charged_amount, 'wallet delta = −one penalty')
  })
  await check('Белот (A, първо авто, после ръчно): санкция точно 1×; портфейлът е намален точно с една санкция', () => {
    assertEqual(penalties(d5.profileId), 1, 'penalties')
    const row = one<{ room_id: string; charged_amount: number }>('SELECT room_id, charged_amount FROM table_exit_penalties WHERE profile_id = ?', d5.profileId)!
    assertEqual(row.room_id, belotARoom, 'room'); assertEqual(delta(d5), -row.charged_amount, 'wallet delta = −one penalty')
  })
  await check('Човече (M и A): 1 награда на противника, 2 дебита, общо 3 реда на мач; портфейлите се променят точно веднъж', () => {
    for (const [leaver, opponent, matchId] of [[d1, opp.ludoM, ludoM], [d6, opp.ludoA, ludoA]] as const) {
      assertEqual(ludoPayouts(opponent.profileId), 1, `${opponent.tag} payouts`); assertEqual(ludoPayouts(leaver.profileId), 0, `${leaver.tag} payouts`)
      assertEqual(ledgerRows('ludo_match_economy_ledger', matchId), 3, `${matchId} ledger rows`)
      assertEqual(delta(opponent), ledgerAmount('ludo_match_economy_ledger', opponent.profileId, 'ludo_winner_payout'), `${opponent.tag} wallet delta = one payout`)
      assertEqual(delta(leaver), 0, `${leaver.tag} wallet unchanged after the stake`)
    }
  })
  await check('Свара (M и A): 1 награда на противника, общо 3 реда на мач; портфейлите се променят точно веднъж', () => {
    for (const [leaver, opponent, matchId] of [[d2, opp.svaraM, svaraM], [d7, opp.svaraA, svaraA]] as const) {
      assertEqual(svaraPayouts(opponent.profileId), 1, `${opponent.tag} payouts`); assertEqual(svaraPayouts(leaver.profileId), 0, `${leaver.tag} payouts`)
      assertEqual(ledgerRows('svara_match_economy_ledger', matchId), 3, `${matchId} ledger rows`)
      assertEqual(delta(opponent), ledgerAmount('svara_match_economy_ledger', opponent.profileId, 'svara_winner_payout'), `${opponent.tag} wallet delta = one payout`)
      assertEqual(delta(leaver), 0, `${leaver.tag} wallet unchanged after the entry`)
    }
  })
  await check('Домино (M): 1 награда на противника, общо 3 реда на мач; портфейлите се променят точно веднъж', () => {
    assertEqual(dominoPayouts(opp.dominoM.profileId), 1, 'payouts'); assertEqual(dominoPayouts(d3.profileId), 0, 'leaver payouts')
    assertEqual(count('SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE match_id = ?', dominoM), 3, 'ledger rows')
    assertEqual(delta(opp.dominoM), ledgerAmount('domino_match_economy_ledger', opp.dominoM.profileId, 'domino_winner_payout'), 'wallet delta = one payout')
    assertEqual(delta(d3), 0, 'leaver wallet unchanged after the entry')
  })
  const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.status).catch(() => 0)
  await check('Сървърът е здрав след спама от ръчни напускания (без срив)', () => assertEqual(health, 200, 'health'))
}

try {
  port = await findFreePort()
  server = startServer(isolated.serverDir, port)
  if (!(await waitForHealth(port))) { console.error(server.output().slice(-3000)); throw new Error('server did not become ready') }
  await enableDirectRegistrationInIsolatedDb(isolated.dbFile)

  const dominoFee = Number(one<{ s: number }>('SELECT stake_amount AS s FROM match_rooms WHERE is_enabled = 1 AND min_level <= 1 ORDER BY stake_amount LIMIT 1')?.s ?? 0)
  assertTrue(dominoFee > 0, 'domino entry fee from the shared catalog')

  if (raceMode) {
    await runRace()
  } else {
  // ═══ [A] Основният турнир ═══
  console.log('=== [A] fill турнир за 8: реално стартиране, извеждане от четирите игри ===')
  const [t1, t2, t3, t4, t5, t6, t7, t8] = [await mkUser('t1'), await mkUser('t2'), await mkUser('t3'), await mkUser('t4'), await mkUser('t5'), await mkUser('t6'), await mkUser('t7'), await mkUser('t8')]
  const [o1, o2, o3, o4a, o4b, o4c, o5] = [await mkUser('o1'), await mkUser('o2'), await mkUser('o3'), await mkUser('o4a'), await mkUser('o4b'), await mkUser('o4c'), await mkUser('o5')]
  const players = [t1, t2, t3, t4, t5, t6, t7, t8]

  const overview = (): Promise<{ status: number; body: any }> => http('GET', '/api/admin/domino/overview', t1.cookie)
  for (let i = 0; i < 100; i++) { if ((await overview()).body?.module?.state === 'ready') break; await sleep(150) }
  assertEqual((await http('PATCH', '/api/admin/settings', t1.cookie, { dominoPaidMatchesEnabled: true })).status, 200, 'enable paid domino')

  const tournamentId = await createFillTournament(t1, 'AutoExit A')
  for (const p of [t1, t2, t3, t4, t5, t6, t7]) await joinTournament(p, tournamentId)
  assertEqual(tournamentStatus(tournamentId), 'open', 'still open with 7/8')

  // Подготовка на заетостта (с реалните предупреждения на Етап 2, „Продължи“).
  const ludoMatch1 = await startLudoMatch(t1, o1)
  const svaraMatch = await startSvaraMatch(t2, o2)
  const dominoMatch = await startDominoMatch(t3, o3, dominoFee)
  send(o4a, { type: 'join_matchmaking', stake: BELOT_STAKE }); send(o4b, { type: 'join_matchmaking', stake: BELOT_STAKE }); send(o4c, { type: 'join_matchmaking', stake: BELOT_STAKE })
  await request(t4, { type: 'join_matchmaking', stake: BELOT_STAKE }, (f) => f.type === 'match_found', 't4 belot match')
  const belotRoomId = t4.frames.find((f) => f.type === 'match_found').roomId as string
  const ludoMatch5 = await startLudoMatch(t5, o5)
  await request(t6, { type: 'create_ludo_room', stake: LUDO_STAKE, playerCount: 4, manualStart: false }, (f) => f.type === 'ludo_room_updated', 't6 waiting ludo room')
  send(t7, { type: 'create_ludo_room', stake: LUDO_STAKE, playerCount: 4, manualStart: false })
  const pendingWarning = await until('t7 pending warning', () => t7.frames.find(isWarning), 8_000)

  t5.ws.close()
  await sleep(600)
  const t4Wallet = balanceOf(t4.profileId)
  assertEqual(ludoPayouts(o1.profileId) + ludoPayouts(o5.profileId) + svaraPayouts(o2.profileId) + dominoPayouts(o3.profileId) + penalties(t4.profileId), 0, 'nothing released before the start')
  console.log('  (подготовката е готова: 5 играчи в игри, 1 офлайн, 1 в чакаща стая, 1 с отворено предупреждение)')

  // Старт: последното записване (T8) по HTTP стартира турнира.
  await joinTournament(t8, tournamentId)
  const startedAt = Date.now()
  // Стартът на fill турнира е асинхронен (планировчикът го вдига до няколко секунди след последното записване).
  await check('турнирът реално стартира (status ≠ open) след запълването', async () => {
    await until('tournament started', () => tournamentStatus(tournamentId) !== 'open', 30_000)
  })

  // Извеждане (до няколко тика); T5 е още офлайн.
  await until('releases', () => ludoPayouts(o1.profileId) === 1 && svaraPayouts(o2.profileId) === 1 && dominoPayouts(o3.profileId) === 1 && penalties(t4.profileId) === 1 && ludoPayouts(o5.profileId) === 1, 45_000)
    .catch((e) => { console.error(`  release wait: ${e.message}; o1=${ludoPayouts(o1.profileId)} o2=${svaraPayouts(o2.profileId)} o3=${dominoPayouts(o3.profileId)} t4pen=${penalties(t4.profileId)} o5=${ludoPayouts(o5.profileId)}`) })
  const releasedAt = Date.now()
  console.log(`  (извеждането завърши ${Math.round((releasedAt - startedAt) / 1000)} s след старта)`)

  await check('Човече (T1): мач напуснат; точно 1 награда за оставащия противник, залогът на T1 удържан само веднъж', () => {
    assertTrue(t1.frames.some((f) => f.type === 'ludo_match_left' && f.matchId === ludoMatch1), 't1 ludo_match_left')
    assertEqual(ludoPayouts(o1.profileId), 1, 'o1 payouts'); assertEqual(ludoPayouts(t1.profileId), 0, 't1 payouts')
    assertEqual(ludoDebits(t1.profileId), 1, 't1 debits'); assertEqual(ludoDebits(o1.profileId), 1, 'o1 debits')
  })
  await check('Свара (T2): масата напусната; точно 1 награда за оставащия противник', () => {
    assertEqual(svaraPayouts(o2.profileId), 1, 'o2 payouts'); assertEqual(svaraPayouts(t2.profileId), 0, 't2 payouts')
    assertEqual(count(`SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id LIKE ? AND entry_type = 'svara_entry_debit'`, `${svaraMatch}%`), 2, 'svara debits')
  })
  await check('Домино (T3): мачът напуснат; точно 1 награда за оставащия противник', () => {
    assertEqual(dominoPayouts(o3.profileId), 1, 'o3 payouts'); assertEqual(dominoPayouts(t3.profileId), 0, 't3 payouts')
    assertEqual(count(`SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_debit'`, dominoMatch), 2, 'domino debits')
  })
  await check('Белот (T4): платеният обикновен мач напуснат; санкцията е начислена точно 1×', () => {
    assertEqual(penalties(t4.profileId), 1, 'penalties')
    const row = one<{ room_id: string; charged_amount: number; penalty_amount: number }>('SELECT room_id, charged_amount, penalty_amount FROM table_exit_penalties WHERE profile_id = ?', t4.profileId)!
    assertEqual(row.room_id, belotRoomId, 'penalty room'); assertTrue(row.charged_amount > 0 && row.charged_amount === row.penalty_amount, `charged ${row.charged_amount}/${row.penalty_amount}`)
    assertEqual(t4Wallet - balanceOf(t4.profileId), row.charged_amount, 'wallet decreased by exactly the penalty')
  })
  await check('Офлайн участник (T5): изведен от Човече, докато връзката му е затворена; награда за противника точно 1×', () => {
    assertEqual(ludoPayouts(o5.profileId), 1, 'o5 payouts'); assertEqual(ludoPayouts(t5.profileId), 0, 't5 payouts')
    assertEqual(one<{ s: string }>(`SELECT status AS s FROM tournament_entries WHERE tournament_id = ? AND profile_id = ?`, tournamentId, t5.profileId)?.s, 'confirmed', 't5 stays a participant')
  })
  await check('Чакаща стая (T6): излязъл от стаята без парични последици', () => {
    assertTrue(t6.frames.some((f) => f.type === 'ludo_room_left'), 't6 ludo_room_left')
    assertEqual(ludoDebits(t6.profileId), 0, 't6 debits')
  })

  // Прехвърляне в турнира + таймер.
  const t5Back = await mkReconnect(t5)
  const reconnectedAt = Date.now()
  const memberRows = (): Array<{ match_id: string; status: string; kind: string | null; resolved: string | null; start: string | null; members: string }> => db((d) => d.prepare(`
    SELECT m.match_id, m.status, m.attendance_resolution_kind AS kind, m.attendance_resolved_at AS resolved, m.game_start_at AS start,
      (SELECT group_concat(e.profile_id) FROM tournament_entries e WHERE e.tournament_id = m.tournament_id AND e.team_id IN (m.team_a_id, m.team_b_id)) AS members
    FROM tournament_matches m WHERE m.tournament_id = ?`).all(tournamentId) as never)
  await until('all first-round matches resolved', () => memberRows().length >= 2 && memberRows().every((m) => m.kind !== null), 60_000)
    .catch((e) => console.error(`  match wait: ${e.message}; rows=${JSON.stringify(memberRows())}`))
  await check('прехвърляне: всеки участник е получил tournament_match_assigned', () => {
    for (const p of [t1, t2, t3, t4, t5Back, t6, t7, t8]) assertTrue(p.frames.some((f) => f.type === 'tournament_match_assigned'), `${p.tag} assigned`)
  })
  await check('20-секунден таймер: всеки мач е all_present, решен СЛЕД освобождаването (и след завръщането на офлайн играча), старт = +20 s', () => {
    const rows = memberRows()
    assertEqual(rows.length, 2, 'first-round matches')
    const releaseOf = new Map<string, { tag: string; time: number; proxy: boolean }>([
      [t1.profileId, { tag: 't1/ludo', proxy: true, time: ledgerTime('ludo_match_economy_ledger', o1.profileId, 'ludo_winner_payout') }],
      [t2.profileId, { tag: 't2/svara(отложено изплащане на противника)', proxy: false, time: ledgerTime('svara_match_economy_ledger', o2.profileId, 'svara_winner_payout') }],
      [t3.profileId, { tag: 't3/domino', proxy: true, time: ledgerTime('domino_match_economy_ledger', o3.profileId, 'domino_winner_payout') }],
      [t4.profileId, { tag: 't4/belot', proxy: true, time: parseDbTime(one<{ t: string }>('SELECT created_at AS t FROM table_exit_penalties WHERE profile_id = ?', t4.profileId)!.t) }],
      [t5.profileId, { tag: 't5/ludo-offline', proxy: true, time: ledgerTime('ludo_match_economy_ledger', o5.profileId, 'ludo_winner_payout') }],
    ])
    const base = startedAt
    console.log('  [диагностика] време от старта (ms): ' + [...releaseOf.values()].map((v) => `${v.tag}=${v.time - base}`).join(', ') + ', reconnect=' + (reconnectedAt - base) + '; мачове: ' +
      rows.map((r) => `${r.status}/${r.kind} resolved=${r.resolved === null ? 'null' : parseDbTime(r.resolved) - base} members=${r.members.split(',').map((m) => releaseOf.get(m)?.tag ?? 'other').join('+')}`).join(' | '))
    for (const line of server!.output().split(/\r?\n/).filter((l) => l.includes('[tournament-priority]'))) console.log('  [сървър] ' + line.slice(0, 220))
    for (const row of rows) {
      assertEqual(row.kind, 'all_present', `match ${row.match_id} kind`)
      const resolved = parseDbTime(row.resolved!)
      const members = row.members.split(',')
      for (const [profileId, release] of releaseOf) {
        // Ledger/penalty времената са със секундна точност (закръглени надолу) — допускаме 1 s разлика.
        if (release.proxy && members.includes(profileId)) assertTrue(resolved >= release.time - 1_000, `resolved ${resolved - base} before the release ${release.time - base} of ${release.tag}`)
      }
      if (members.includes(t5.profileId)) assertTrue(resolved >= reconnectedAt - 1_000, 'the match with the offline player is not resolved before they return')
      assertEqual(parseDbTime(row.start!) - resolved, 20_000, `match ${row.match_id}: game_start_at − attendance_resolved_at`)
    }
  })

  // Забрана за нови игри.
  console.log('--- Етап 4: забрана ---')
  await check('Човече: create_ludo_room → забрана, няма стая', () => expectBlocked(t1, { type: 'create_ludo_room', stake: LUDO_STAKE, playerCount: 2, manualStart: false }, (f) => f.type === 'ludo_room_updated', 'ludo'))
  await check('Свара: join_svara_table → забрана, без отговор от Свара', () => expectBlocked(t2, { type: 'join_svara_table', matchId: 'missing', requestId: randomUUID() }, (f) => String(f.type).startsWith('svara_'), 'svara'))
  await check('Домино: join_domino_room → забрана, без отговор от Домино', () => expectBlocked(t3, { type: 'join_domino_room', roomId: 'missing', requestId: randomUUID() }, (f) => String(f.type).startsWith('domino_'), 'domino'))
  await check('Белот: join_matchmaking → matchmaking_left + забрана, без опашка', async () => {
    await expectBlocked(t4, { type: 'join_matchmaking', stake: BELOT_STAKE }, (f) => f.type === 'matchmaking_joined' || f.type === 'matchmaking_status', 'belot')
    assertTrue(t4.frames.some((f) => f.type === 'matchmaking_left' && f.removed === false), 'matchmaking_left')
  })
  await check('Предупреждение, отворено ПРЕДИ старта и потвърдено СЛЕД него → забрана, няма стая', async () => {
    const from = t7.frames.length
    send(t7, { type: 'resolve_tournament_start_warning', warningId: pendingWarning.warningId, decision: 'continue' })
    await until('blocked after late continue', () => t7.frames.slice(from).some(isBlocked), 8_000)
    await sleep(500)
    assertTrue(!t7.frames.slice(from).some((f) => f.type === 'ludo_room_updated'), 'no room created')
  })

  // Еднократност: още тикове + нищо ново.
  const snapshot = () => JSON.stringify([ludoPayouts(o1.profileId), ludoPayouts(o5.profileId), svaraPayouts(o2.profileId), dominoPayouts(o3.profileId), penalties(t4.profileId), ludoDebits(t1.profileId), balanceOf(t4.profileId), balanceOf(o1.profileId), balanceOf(o2.profileId), balanceOf(o3.profileId), balanceOf(o5.profileId)])
  const before = snapshot()
  await sleep(13_000)
  await check('Еднократност: след още тикове няма втора санкция, втора награда или нов дебит (еднакви записи и баланси)', () => assertEqual(snapshot(), before, 'ledger/penalty/wallet snapshot'))

  // ═══ [B] Отменен турнир ═══
  console.log('\n=== [B] отменен турнир: никой не се извежда, няма забрана ===')
  const [c1, c2, c3, o6] = [await mkUser('c1'), await mkUser('c2'), await mkUser('c3'), await mkUser('o6')]
  const cancelId = await createFillTournament(c1, 'AutoExit Cancelled')
  for (const p of [c1, c2, c3]) await joinTournament(p, cancelId)
  const cancelledLudo = await startLudoMatch(c2, o6)
  const cancel = await http('POST', `/api/tournaments/${cancelId}/cancel`, c1.cookie, {})
  assertEqual(cancel.status, 200, `cancel: ${JSON.stringify(cancel.body)}`)
  await sleep(13_000)
  await check('Отменен турнир: участникът остава в играта си (без напускане, без награда, без санкция)', () => {
    assertTrue(!c2.frames.some((f) => f.type === 'ludo_match_left'), 'no ludo_match_left')
    assertEqual(ludoPayouts(o6.profileId), 0, 'o6 payouts'); assertEqual(ludoDebits(c2.profileId), 1, 'c2 debits'); assertEqual(penalties(c2.profileId), 0, 'no penalty')
    assertEqual(one<{ s: string }>('SELECT status AS s FROM tournaments WHERE tournament_id = ?', cancelId)?.s, 'cancelled', 'status')
    void cancelledLudo
  })
  await check('Отменен турнир: участник без игра може свободно да започне нова (без забрана, без предупреждение)', async () => {
    const from = c3.frames.length
    send(c3, { type: 'create_ludo_room', stake: LUDO_STAKE, playerCount: 4, manualStart: false })
    await until('room created', () => c3.frames.slice(from).find((f) => f.type === 'ludo_room_updated'), 8_000)
    assertTrue(!c3.frames.slice(from).some((f) => isBlocked(f) || isWarning(f)), 'no block/warning')
  })

  // ═══ [C] Рестарт след старта (преди извеждането) ═══
  console.log('\n=== [C] рестарт на сървъра веднага след старта: извеждане след рестарта, еднократно ===')
  const rs = []
  for (let i = 1; i <= 8; i++) rs.push(await mkUser(`r${i}`))
  const rOpp = await mkUser('ro')
  // Детерминизъм: извеждането е работа на тика на координатора (интервал 5 s). Турнир „при запълване“ БЕЗ разбъркване
  // стартира в тика на планировчика, който е с същия интервал и само десетки ms преди тика на координатора — прозорецът
  // „стартирал, но още не изведен“ тогава е по-тесен от латентността на проверка + убиване. Затова тук турнирът е „с
  // разбъркване“: стартира синхронно В заявката на последното записване (ПРЕДИ тя да върне отговор), а записването
  // подравняваме с тик на координатора, наблюдаван през /health — следващият тик е след цял интервал (≈5 s).
  const restartId = await createFillTournament(rs[0]!, 'AutoExit Restart', true)
  for (const p of rs.slice(0, 7)) await joinTournament(p, restartId)
  await startLudoMatch(rs[0]!, rOpp)
  assertEqual(tournamentStatus(restartId), 'open', 'still open with 7/8')
  const tickSeenAt = await waitForCoordinatorTick()
  await joinTournament(rs[7]!, restartId)
  await killServer(server)
  const killedAfterTickMs = Date.now() - tickSeenAt
  const preKill = {
    payouts: ludoPayouts(rOpp.profileId), leaverPayouts: ludoPayouts(rs[0]!.profileId), debits: ludoDebits(rs[0]!.profileId),
    penalties: penalties(rs[0]!.profileId), status: tournamentStatus(restartId),
  }
  console.log(`  (сървърът е спрян ${killedAfterTickMs} ms след последния тик на координатора; статус=${preKill.status}, награди=${preKill.payouts}, санкции=${preKill.penalties})`)
  server = startServer(isolated.serverDir, port)
  if (!(await waitForHealth(port))) { console.error(server.output().slice(-3000)); throw new Error('server did not restart') }
  await check('рестарт: турнирът е стартиран, а преди освобождаването няма награда/санкция (играчът още е в играта)', () => {
    assertTrue(killedAfterTickMs < 2_500, `kill came ${killedAfterTickMs} ms after the last coordinator tick (the next tick is due ≈5 s after it) — the precondition is not guaranteed`)
    assertTrue(preKill.status !== 'open', `status ${preKill.status}`)
    assertEqual(preKill.payouts, 0, 'payouts before restart'); assertEqual(preKill.leaverPayouts, 0, 'leaver payouts before restart')
    assertEqual(preKill.penalties, 0, 'penalties before restart'); assertEqual(preKill.debits, 1, 'debit')
  })
  await until('released after restart', () => ludoPayouts(rOpp.profileId) === 1, 60_000)
    .catch((e) => console.error(`  restart release wait: ${e.message}`))
  await check('след рестарта: играчът е изведен и наградата на противника е точно 1×', () => { assertEqual(ludoPayouts(rOpp.profileId), 1, 'payout'); assertEqual(ludoPayouts(rs[0]!.profileId), 0, 'leaver payout') })
  const restartSnapshot = () => JSON.stringify([ludoPayouts(rOpp.profileId), ludoDebits(rs[0]!.profileId), penalties(rs[0]!.profileId), balanceOf(rOpp.profileId), balanceOf(rs[0]!.profileId)])
  const afterRestart = restartSnapshot()
  await sleep(13_000)
  await check('след рестарта и още тикове: няма повторна награда/дебит/санкция (еднократност)', () => assertEqual(restartSnapshot(), afterRestart, 'snapshot'))

  void players
  }
} catch (err) {
  failed++
  console.error('FATAL', err instanceof Error ? err.stack ?? err.message : err)
  if (server) console.error(server.output().slice(-3000))
} finally {
  await killServer(server)
  await isolated.cleanup()
}

async function mkReconnect(c: TestClient): Promise<TestClient> {
  const next = await connectWs(c.tag, c.cookie, c.profileId)
  return next
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
