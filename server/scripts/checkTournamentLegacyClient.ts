/**
 * checkTournamentLegacyClient.ts — съвместимост на „приоритет на турнирите“ със СТАР и НОВ клиент.
 *
 * Новият клиент заявява протокола в URL на WS (?tp=1) и получава tournament_start_warning / tournament_participation_blocked.
 * Стар (кеширан) клиент не го заявява и ТРЯБВА да получи обичайния отказ на играта с текст на български (който той
 * вече обработва и който освобождава бутоните му) — заявката не се задържа и не се изпълнява (ограниченията са същите).
 *
 * Част 1 (чисто): разпознаване на параметъра, форма на отказа за ВСИЧКИ охранявани заявки, текстове, клиентският URL.
 * Част 2 (реален сървър + суров WebSocket, изолирана база): и двата пътя — предупреждение (насрочен турнир <20 мин, fill) и
 *   забрана (започнал турнир) — за четирите игри и всичките 13 вида заявки, в режим „стар“ и „нов“ клиент; без промяна за
 *   неучастници, далечен/отменен турнир; reconnect (resume_room) не се засяга; връзката остава отворена, без друг трафик.
 */
import { DatabaseSync } from 'node:sqlite'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'
import {
  createLudoE2eTestRegistrationHeaders,
  createLudoE2eTestVisitorId,
  enableDirectRegistrationInIsolatedDb,
  withLudoE2eRegistrationEnv,
} from './ludoE2eTestRegistration.js'
import {
  buildLegacyTournamentRefusalMessages,
  buildTournamentStartWarningLegacyText,
  clientSupportsTournamentPriorityProtocol,
  TOURNAMENT_PARTICIPATION_BLOCKED_MESSAGE,
  TOURNAMENT_PRIORITY_PROTOCOL_PARAM,
  TOURNAMENT_PRIORITY_PROTOCOL_VERSION,
  TOURNAMENT_START_WARNING_GUARDED_TYPES,
} from '../src/tournament/tournamentStartWarning.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (err) {
    failed++; console.error(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
function assertEqual(actual: unknown, expected: unknown, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function assertTrue(value: unknown, what: string): void { if (!value) throw new Error(`${what}: expected truthy, got ${JSON.stringify(value)}`) }
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }
const CYRILLIC = /[А-Яа-я]/
// Текстът на забраната е договорен дословно (еднакъв за стар и нов клиент) — фиксиран тук, не взет от константата.
const BLOCKED_TEXT = 'Участвате в турнир, който вече е започнал. Не можете да започвате други игри, докато не отпаднете или не приключи участието ви.'
const WARNING_LEGACY_TEXT = /^Турнир, в който сте записани, (започва след около \d+ мин\.|може да започне всеки момент\.) За да започнете нова игра, обновете страницата \(F5\) и потвърдете предупреждението\.$/

// ─── Част 1: чисти правила ──────────────────────────────────────────────
console.log('\ncheckTournamentLegacyClient\n\n=== Част 1: правила ===')
const GUARDED = [...TOURNAMENT_START_WARNING_GUARDED_TYPES]
await check('разпознаване на протокола: само ?tp≥1; стар/липсващ/невалиден параметър → стар клиент', () => {
  const table: Array<[string | undefined, boolean]> = [
    ['/ws?tp=1', true], ['/ws?tp=2', true], ['/ws?x=1&tp=1', true], ['/ws?tp=1&x=1', true],
    ['/ws', false], ['/ws?tp=0', false], ['/ws?tp=', false], ['/ws?tp=abc', false], ['/ws?tp=-1', false], ['/ws?tp=1.5', false],
    ['/ws?TP=1', false], ['/ws?tpx=1', false], [undefined, false], ['', false],
  ]
  for (const [url, expected] of table) assertEqual(clientSupportsTournamentPriorityProtocol(url), expected, `url ${JSON.stringify(url)}`)
})
await check('параметърът и версията на сървъра са тези, които праща клиентският код (чете се от изходния код)', async () => {
  const client = (await readFile(resolve(process.cwd(), '..', 'src', 'app', 'network', 'createGameServerClient.ts'), 'utf8')).split('\r\n').join('\n')
  assertEqual(/export const TOURNAMENT_PRIORITY_PROTOCOL_PARAM = '([^']+)'/.exec(client)?.[1], TOURNAMENT_PRIORITY_PROTOCOL_PARAM, 'param')
  assertEqual(Number(/export const TOURNAMENT_PRIORITY_PROTOCOL_VERSION = (\d+)/.exec(client)?.[1]), TOURNAMENT_PRIORITY_PROTOCOL_VERSION, 'version')
  assertTrue(client.includes('const url = withTournamentPriorityProtocol(options.url ?? getDefaultServerUrl())'), 'клиентът заявява протокола във URL на сокета')
  assertTrue(client.includes('new WebSocket(url)'), 'сокетът се създава със същия url')
})
await check('отказ към стар клиент за ВСЯКА от охранявани заявки: само съществуващи съобщения, текст на български, requestId се връща', () => {
  assertEqual(GUARDED.length, 13, 'брой охранявани заявки (4 игри + реванш + покана)')
  const NEW_PROTOCOL = new Set(['tournament_start_warning', 'tournament_participation_blocked', 'tournament_auto_exit_notice'])
  for (const type of GUARDED) {
    const out = buildLegacyTournamentRefusalMessages({ type, requestId: 'req-1' }, 'Текст за тест')
    assertTrue(out.length >= 1, `${type}: има отказ`)
    for (const m of out) assertTrue(!NEW_PROTOCOL.has(m.type), `${type}: не праща ${m.type}`)
    const last = out[out.length - 1] as { type: string; message?: string; requestId?: string; code?: string }
    assertTrue(typeof last.message === 'string' && CYRILLIC.test(last.message), `${type}: текстът е на български`)
    if (type === 'join_matchmaking') assertEqual(out.map((m) => m.type), ['matchmaking_left', 'error'], `${type}: първо обратно от екрана за търсене`)
    else if (type.includes('svara')) { assertEqual(out.map((m) => m.type), ['svara_lobby_error'], type); assertEqual(last.requestId, 'req-1', `${type}: requestId`) }
    else if (type.includes('domino')) { assertEqual(out.map((m) => m.type), ['domino_error'], type); assertEqual(last.requestId, 'req-1', `${type}: requestId`) }
    else if (type === 'request_replay') { assertEqual(out.map((m) => m.type), ['error'], type); assertEqual(last.code, 'room_action_unavailable', `${type}: код`) }
    else assertEqual(out.map((m) => m.type), ['error'], type)
  }
  const noId = buildLegacyTournamentRefusalMessages({ type: 'create_svara_table' }, 'Т')[0] as { requestId?: string }
  assertEqual('requestId' in noId, false, 'без requestId в заявката не се измисля такъв')
})
await check('текст към стар клиент вместо предупреждението: минути / „всеки момент“ (fill, изтекъл старт)', () => {
  const now = Date.parse('2026-12-31T12:00:00.000Z')
  const mk = (startMode: 'fill' | 'scheduled', startsAt: string | null) => ({ tournamentId: 't', tournamentName: 'Т', startMode, startsAt })
  assertTrue(buildTournamentStartWarningLegacyText(mk('scheduled', new Date(now + 12 * 60_000).toISOString()), now).includes('след около 12 мин.'), '12 мин')
  assertTrue(buildTournamentStartWarningLegacyText(mk('scheduled', new Date(now + 30_000).toISOString()), now).includes('след около 1 мин.'), '30 s → 1 мин')
  assertTrue(buildTournamentStartWarningLegacyText(mk('scheduled', new Date(now - 1000).toISOString()), now).includes('всеки момент'), 'изтекъл')
  assertTrue(buildTournamentStartWarningLegacyText(mk('fill', null), now).includes('всеки момент'), 'fill')
  for (const w of [mk('scheduled', new Date(now + 5 * 60_000).toISOString()), mk('fill', null)]) assertTrue(WARNING_LEGACY_TEXT.test(buildTournamentStartWarningLegacyText(w, now)), 'формат на текста')
  assertEqual(TOURNAMENT_PARTICIPATION_BLOCKED_MESSAGE, BLOCKED_TEXT, 'текстът на забраната е непроменен')
})

// ─── Част 2: реален сървър ─────────────────────────────────────────────
console.log('\n=== Част 2: реален сървър ===')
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
  const root = await mkdtemp(join(tmpdir(), 'belot-tournament-legacy-'))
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
    cwd: serverDir, env: withLudoE2eRegistrationEnv({ ...process.env, PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'],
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
async function killServer(server: RunningServer | null): Promise<void> {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGKILL')
  await new Promise<void>((r) => { const t = setTimeout(() => r(), 8_000); server.child.once('exit', () => { clearTimeout(t); r() }) })
}

type Frame = { type: string; [key: string]: any }
type TestClient = { profileId: string; cookie: string; ws: WebSocket; frames: Frame[] }
const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
async function registerAndLogin(port: number, tag: string) {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...createLudoE2eTestRegistrationHeaders(runId, tag) },
    body: JSON.stringify({ email: `tlc-${tag}-${runId}@example.test`, password: 'TourLegacy1!', displayName: `TL${tag}${runId.slice(-5)}`, gender: 'male', visitorId: createLudoE2eTestVisitorId(runId, tag) }),
  })
  const body = await res.json() as any
  if (res.status !== 200) throw new Error(`register ${tag} failed: ${JSON.stringify(body)}`)
  const cookie = (res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  if (!cookie) throw new Error('no cookie')
  return { cookie, profileId: body.session.profile.profileId as string }
}
/** query: низът след „?“ (без него) — '' = стар клиент без параметър; 'tp=1' = нов клиент. */
async function connectWs(port: number, cookie: string, profileId: string, query: string): Promise<TestClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query === '' ? '' : `?${query}`}`, { headers: { Cookie: cookie } })
  const frames: Frame[] = []
  ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())) } catch { /* ignore */ } })
  await new Promise<void>((ok, bad) => { ws.once('open', () => ok()); ws.once('error', bad) })
  await sleep(500) // началните съобщения при свързване
  frames.length = 0
  return { profileId, cookie, ws, frames }
}
function send(c: TestClient, m: Record<string, unknown>): void { c.ws.send(JSON.stringify(m)) }
async function closeClient(c: TestClient): Promise<void> {
  if (c.ws.readyState === WebSocket.OPEN) c.ws.close()
  await sleep(150)
}
/** Само кадри, които имат отношение към игрите/турнира (изключва периодичните/фоновите). */
const RELEVANT = /^(error|matchmaking_|tournament_|svara_|domino_|ludo_room|ludo_game|private_room|room_|cross_game|session_in_game|guest_trial)/
/** Изпраща заявка и връща относимите кадри: изчаква първия, после още малко за закъснели. */
async function probe(c: TestClient, msg: Record<string, unknown>, settleMs = 450): Promise<Frame[]> {
  c.frames.length = 0
  send(c, msg)
  const deadline = Date.now() + 6_000
  while (Date.now() < deadline && !c.frames.some((f) => RELEVANT.test(f.type))) await sleep(40)
  await sleep(settleMs)
  return c.frames.filter((f) => RELEVANT.test(f.type))
}

let dbFile = ''
function db<T>(fn: (d: DatabaseSync) => T): T {
  const d = new DatabaseSync(dbFile, { open: true, enableForeignKeyConstraints: true, timeout: 5000 })
  try { return fn(d) } finally { d.close() }
}
const dbTime = (ms: number): string => new Date(ms).toISOString().replace('Z', '')
function insertTournament(id: string, creator: string, o: { status: string; startMode: 'fill' | 'scheduled'; startsAt?: number; fillExpiresAt?: number }): void {
  db((d) => d.prepare(`INSERT INTO tournaments (tournament_id, name, creator_profile_id, entry_fee, start_mode, scheduled_start_at, status, fill_expires_at)
    VALUES (?, ?, ?, 1000, ?, ?, ?, ?)`).run(id, `Турнир ${id}`, creator, o.startMode,
    o.startMode === 'scheduled' ? dbTime(o.startsAt!) : null, o.status, o.startMode === 'fill' ? dbTime(o.fillExpiresAt!) : null))
}
function enter(tournamentId: string, profileId: string): void {
  db((d) => d.prepare(`INSERT INTO tournament_entries (entry_id, tournament_id, profile_id, joined_as, status) VALUES (?, ?, ?, 'solo', 'confirmed')`)
    .run(`e-${tournamentId}-${profileId}`, tournamentId, profileId))
}
function setWallet(profileId: string, amount: number): void {
  db((d) => d.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance`).run(profileId, amount))
}

// Всичките 13 вида охранявани заявки, групирани по игра (валидни по форма — предпазителят е ПРЕДИ маршрутизацията по игри).
type GuardedRequest = { game: 'belot' | 'ludo' | 'svara' | 'domino'; msg: Record<string, unknown>; shape: 'matchmaking' | 'replay' | 'svara' | 'domino' | 'error' }
const REQUESTS: GuardedRequest[] = [
  { game: 'belot', shape: 'matchmaking', msg: { type: 'join_matchmaking', stake: 5000 } },
  { game: 'belot', shape: 'error', msg: { type: 'create_room' } },
  { game: 'belot', shape: 'error', msg: { type: 'join_room', roomId: 'missing-room' } },
  { game: 'belot', shape: 'error', msg: { type: 'create_private_room', stake: 5000, isLocked: false, manualStart: false } },
  { game: 'belot', shape: 'error', msg: { type: 'join_private_room', privateRoomId: 'missing-private', team: 'A', slotIndex: 0 } },
  { game: 'belot', shape: 'error', msg: { type: 'respond_private_room_invite', inviteId: 'missing-invite', accept: true } },
  { game: 'belot', shape: 'replay', msg: { type: 'request_replay', roomId: 'missing-room' } },
  { game: 'ludo', shape: 'error', msg: { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false } },
  { game: 'ludo', shape: 'error', msg: { type: 'join_ludo_room', ludoRoomId: 'missing-ludo' } },
  { game: 'svara', shape: 'svara', msg: { type: 'create_svara_table', requestId: 'rq-svara-create', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'manual' } },
  { game: 'svara', shape: 'svara', msg: { type: 'join_svara_table', matchId: 'missing-table', requestId: 'rq-svara-join' } },
  { game: 'domino', shape: 'domino', msg: { type: 'create_domino_room', requestId: 'rq-domino-create', capacity: 2, entryFee: 1000, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false } },
  { game: 'domino', shape: 'domino', msg: { type: 'join_domino_room', roomId: 'missing-room', requestId: 'rq-domino-join' } },
]

const isolated = await createIsolatedServerRoot()
dbFile = isolated.dbFile
let server: RunningServer | null = null
try {
  const port = await findFreePort()
  server = startServer(isolated.serverDir, port)
  if (!(await waitForHealth(port))) { console.error(server.output().slice(-3000)); throw new Error('server did not become ready') }
  await enableDirectRegistrationInIsolatedDb(isolated.dbFile)

  const mkUser = async (tag: string) => { const u = await registerAndLogin(port, tag); setWallet(u.profileId, 100_000); return u }
  const players = { belot: await mkUser('b'), ludo: await mkUser('l'), svara: await mkUser('s'), domino: await mkUser('d') }
  const uFree = await mkUser('free'), uFar = await mkUser('far'), uCanc = await mkUser('canc'), uFill = await mkUser('fill'), uCap = await mkUser('cap')
  const now = Date.now()
  insertTournament('TW', players.belot.profileId, { status: 'open', startMode: 'scheduled', startsAt: now + 10 * 60_000 })
  insertTournament('TFAR', uFar.profileId, { status: 'open', startMode: 'scheduled', startsAt: now + 25 * 60_000 })
  insertTournament('TCANC', uCanc.profileId, { status: 'cancelled', startMode: 'scheduled', startsAt: now + 5 * 60_000 })
  insertTournament('TFILL', uFill.profileId, { status: 'open', startMode: 'fill', fillExpiresAt: now + 50 * 60_000 })
  insertTournament('TCAP', uCap.profileId, { status: 'open', startMode: 'scheduled', startsAt: now + 8 * 60_000 })
  for (const u of Object.values(players)) enter('TW', u.profileId)
  enter('TFAR', uFar.profileId); enter('TCANC', uCanc.profileId); enter('TFILL', uFill.profileId); enter('TCAP', uCap.profileId)

  // ── Пътят на ПРЕДУПРЕЖДЕНИЕТО (насрочен турнир след 10 мин) и на ЗАБРАНАТА (същият турнир вече е започнал) ──
  for (const phase of ['warning', 'blocked'] as const) {
    if (phase === 'blocked') db((d) => d.prepare(`UPDATE tournaments SET status = 'starting' WHERE tournament_id = 'TW'`).run())
    const title = phase === 'warning' ? 'насрочен турнир след 10 мин (предупреждение)' : 'започнал турнир (забрана)'
    console.log(`\n--- ${title} ---`)

    // СТАР клиент (без ?tp): обичайният отказ на играта; заявката не се изпълнява и не се задържа.
    for (const game of ['belot', 'ludo', 'svara', 'domino'] as const) {
      const user = players[game]
      const c = await connectWs(port, user.cookie, user.profileId, '')
      for (const req of REQUESTS.filter((r) => r.game === game)) {
        const label = `${req.msg.type}`
        const frames = await probe(c, req.msg)
        const expectedTypes = req.shape === 'matchmaking' ? ['matchmaking_left', 'error']
          : req.shape === 'svara' ? ['svara_lobby_error'] : req.shape === 'domino' ? ['domino_error'] : ['error']
        const types = frames.map((f) => f.type)
        const last = frames[frames.length - 1] as Frame | undefined
        let problem: string | null = null
        if (JSON.stringify(types) !== JSON.stringify(expectedTypes)) problem = `кадри ${JSON.stringify(types)} вместо ${JSON.stringify(expectedTypes)}`
        else if (frames.some((f) => f.type === 'tournament_start_warning' || f.type === 'tournament_participation_blocked')) problem = 'стар клиент получи нов протокол'
        else if (phase === 'blocked' ? last?.message !== BLOCKED_TEXT : !WARNING_LEGACY_TEXT.test(String(last?.message))) problem = `текст: ${JSON.stringify(last?.message)}`
        else if (!CYRILLIC.test(String(last?.message))) problem = 'текстът не е на български'
        else if (req.shape === 'replay' && last?.code !== 'room_action_unavailable') problem = `код ${last?.code}`
        else if ((req.shape === 'svara' || req.shape === 'domino') && (last?.requestId !== req.msg.requestId || last?.code !== 'not_allowed')) problem = `requestId/code ${last?.requestId}/${last?.code}`
        else if (last?.type === 'error' && last.requestType !== req.msg.type) problem = `requestType ${last.requestType} вместо ${String(req.msg.type)} (по него старият клиент насочва грешката към игра)`
        await check(`стар клиент · ${phase === 'warning' ? 'предупреждение' : 'забрана'} · ${game} · ${label}: обичайният отказ (${expectedTypes.join('+')}), на български, без нов протокол`, () => { if (problem !== null) throw new Error(problem) })
      }
      // Ограниченията остават: нищо не е задържано (resolve няма какво да изпълни) и няма създадена игра/маса.
      c.frames.length = 0
      send(c, { type: 'resolve_tournament_start_warning', warningId: 'any-id', decision: 'continue' })
      await sleep(700)
      await check(`стар клиент · ${phase} · ${game}: нищо не е задържано; връзката е отворена и няма друг трафик (без презареждане/напускане)`, () => {
        assertEqual(c.frames.filter((f) => RELEVANT.test(f.type)).map((f) => f.type), [], 'нищо след resolve')
        assertEqual(c.ws.readyState, WebSocket.OPEN, 'сокетът е отворен')
      })
      await closeClient(c)
    }

    // НОВ клиент (?tp=1): непроменено — предупреждение / забрана, без отказните съобщения.
    for (const game of ['belot', 'ludo', 'svara', 'domino'] as const) {
      const user = players[game]
      const c = await connectWs(port, user.cookie, user.profileId, 'tp=1')
      for (const req of REQUESTS.filter((r) => r.game === game)) {
        const label = `${req.msg.type}`
        const frames = await probe(c, req.msg)
        const types = frames.map((f) => f.type)
        const expected = phase === 'warning' ? ['tournament_start_warning']
          : req.shape === 'matchmaking' ? ['matchmaking_left', 'tournament_participation_blocked'] : ['tournament_participation_blocked']
        await check(`нов клиент · ${phase === 'warning' ? 'предупреждение' : 'забрана'} · ${game} · ${label}: ${expected.join('+')} (непроменено), без отказ`, () => {
          assertEqual(types, expected, 'кадри')
          const last = frames[frames.length - 1]!
          if (phase === 'warning') { assertEqual(last.requestType, req.msg.type, 'requestType'); assertEqual(last.startMode, 'scheduled', 'startMode') }
          else assertEqual(last.message, BLOCKED_TEXT, 'текст на забраната')
        })
        const w = frames.find((f) => f.type === 'tournament_start_warning')
        if (w) { send(c, { type: 'resolve_tournament_start_warning', warningId: w.warningId, decision: 'cancel' }); await sleep(120) }
      }
      await closeClient(c)
    }

    // Reconnect/resume не се засяга от стария режим: обичайният отговор, не отказ.
    {
      const user = players.ludo
      const c = await connectWs(port, user.cookie, user.profileId, '')
      const frames = await probe(c, { type: 'resume_room', roomId: 'missing-room', reconnectToken: 'x' })
      await check(`стар клиент · ${phase}: resume_room (възстановяване) НЕ е охранявано — обичайният му отговор, без отказ`, () => {
        assertTrue(frames.length >= 1, 'има отговор')
        assertEqual(frames.some((f) => f.type === 'error' && (f.message === BLOCKED_TEXT || WARNING_LEGACY_TEXT.test(String(f.message)))), false, 'не е отказът')
        assertEqual(frames.some((f) => f.type === 'tournament_start_warning' || f.type === 'tournament_participation_blocked'), false, 'без нов протокол')
      })
      await closeClient(c)
    }
  }

  // ── Fill турнир: стар клиент → отказ „може да започне всеки момент“ (без таймер) ──
  console.log('\n--- fill турнир, далечен, отменен, неучастник, варианти на параметъра ---')
  {
    const c = await connectWs(port, uFill.cookie, uFill.profileId, '')
    const frames = await probe(c, REQUESTS.find((r) => r.msg.type === 'create_ludo_room')!.msg)
    await check('стар клиент · fill турнир: отказ „може да започне всеки момент“ (без минути)', () => {
      assertEqual(frames.map((f) => f.type), ['error'], 'кадри')
      assertTrue(String(frames[0]!.message).includes('може да започне всеки момент.') && WARNING_LEGACY_TEXT.test(String(frames[0]!.message)), `текст ${frames[0]!.message}`)
    })
    await closeClient(c)
  }
  // Без ограничение за стар клиент, който не участва в близък/започнал турнир — същото като преди.
  for (const [label, user] of [['неучастник в турнир', uFree], ['участник в далечен турнир (+25 мин)', uFar], ['участник в отменен турнир', uCanc]] as const) {
    const c = await connectWs(port, user.cookie, user.profileId, '')
    const frames = await probe(c, { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false })
    await check(`стар клиент · ${label}: заявката се изпълнява както преди (стая се създава), без отказ`, () => {
      assertEqual(frames.some((f) => f.type === 'ludo_room_updated'), true, 'стаята е създадена')
      assertEqual(frames.some((f) => f.type === 'error' || f.type.startsWith('tournament_')), false, 'без отказ/нов протокол')
    })
    await closeClient(c)
  }
  // Варианти на параметъра (един и същ потребител в насрочен турнир след 8 мин): tp≥1 → нов клиент; иначе → стар.
  for (const [query, modern] of [['tp=1', true], ['tp=2', true], ['x=1&tp=1', true], ['tp=0', false], ['tp=abc', false], ['tp=', false], ['TP=1', false]] as const) {
    const c = await connectWs(port, uCap.cookie, uCap.profileId, query)
    const frames = await probe(c, { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false })
    await check(`параметър „?${query}“ → ${modern ? 'нов клиент (предупреждение)' : 'стар клиент (отказ)'}`, () => {
      assertEqual(frames.map((f) => f.type), modern ? ['tournament_start_warning'] : ['error'], 'кадри')
    })
    const w = frames.find((f) => f.type === 'tournament_start_warning')
    if (w) { send(c, { type: 'resolve_tournament_start_warning', warningId: w.warningId, decision: 'cancel' }); await sleep(120) }
    await closeClient(c)
  }
  await check('сървърът е здрав след всичко (без срив)', async () => {
    assertEqual((await fetch(`http://127.0.0.1:${port}/health`)).status, 200, 'health')
    assertEqual(/Unhandled|TypeError|ReferenceError/.test(server!.output()), false, 'няма необработени грешки в лога')
  })
} catch (err) {
  failed++
  console.error('FATAL', err instanceof Error ? err.message : err)
  if (server) console.error(server.output().slice(-2500))
} finally {
  await killServer(server)
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
