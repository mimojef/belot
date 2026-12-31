/**
 * checkTournamentStartWarning.ts — Етап 2 „приоритет на турнирите“ (кратка проверка).
 *
 * Част 1 (чисто): границата от 20 минути, fill без таймер, неотворени турнири, видове заявки.
 * Част 2 (реален сървър + WebSocket, изолирана база): предупреждение за Белот/Човече/Свара/Домино,
 *   Отказ, Продължи (еднократно), reconnect без предупреждение, отменен/далечен турнир, fill без таймер.
 */
import { DatabaseSync } from 'node:sqlite'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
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
  isGuardedNewGameRequest,
  pickTournamentStartWarning,
  TOURNAMENT_START_WARNING_WINDOW_MS,
  type UpcomingTournamentRow,
} from '../src/tournament/tournamentStartWarning.js'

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
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

// ─── Част 1: чисти правила ──────────────────────────────────────────────
console.log('\ncheckTournamentStartWarning\n\n=== Част 1: правила ===')
const NOW = Date.parse('2026-12-31T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()
const scheduled = (startMs: number, extra: Partial<UpcomingTournamentRow> = {}): UpcomingTournamentRow => ({
  tournamentId: 't1', tournamentName: 'Т1', startMode: 'scheduled', scheduledStartAt: iso(startMs), fillExpiresAt: null, ...extra,
})
await check('20:00 минути точно → без предупреждение', () => {
  assertEqual(pickTournamentStartWarning([scheduled(NOW + TOURNAMENT_START_WARNING_WINDOW_MS)], NOW), null, 'at 20:00')
})
await check('19:59.999 → предупреждение с реалното начало', () => {
  const w = pickTournamentStartWarning([scheduled(NOW + TOURNAMENT_START_WARNING_WINDOW_MS - 1)], NOW)
  assertEqual(w?.startMode, 'scheduled', 'mode'); assertEqual(w?.startsAt, iso(NOW + TOURNAMENT_START_WARNING_WINDOW_MS - 1), 'startsAt')
})
await check('20:00.001 → без предупреждение; 5 мин → предупреждение; изтекъл старт (още open) → предупреждение', () => {
  assertEqual(pickTournamentStartWarning([scheduled(NOW + TOURNAMENT_START_WARNING_WINDOW_MS + 1)], NOW), null, '20:00.001')
  assertEqual(pickTournamentStartWarning([scheduled(NOW + 5 * 60_000)], NOW) !== null, true, '5 min')
  assertEqual(pickTournamentStartWarning([scheduled(NOW - 1000)], NOW) !== null, true, 'past')
})
await check('форматът „YYYY-MM-DD HH:MM:SS“ (без Z) се чете като UTC', () => {
  const d = new Date(NOW + 10 * 60_000).toISOString().slice(0, 19).replace('T', ' ')
  assertEqual(pickTournamentStartWarning([scheduled(0, { scheduledStartAt: d })], NOW)?.startsAt, iso(NOW + 10 * 60_000), 'startsAt')
})
await check('fill: предупреждение БЕЗ таймер; изтекъл срок за запълване → без предупреждение', () => {
  const fill: UpcomingTournamentRow = { tournamentId: 'f', tournamentName: 'F', startMode: 'fill', scheduledStartAt: null, fillExpiresAt: iso(NOW + 3_600_000) }
  const w = pickTournamentStartWarning([fill], NOW)
  assertEqual(w?.startMode, 'fill', 'mode'); assertEqual(w?.startsAt, null, 'startsAt')
  assertEqual(pickTournamentStartWarning([{ ...fill, fillExpiresAt: iso(NOW - 1) }], NOW), null, 'expired fill')
})
await check('няколко турнира: избира се най-близкият насрочен; без редове → без предупреждение', () => {
  const w = pickTournamentStartWarning([scheduled(NOW + 15 * 60_000, { tournamentId: 'far' }), scheduled(NOW + 5 * 60_000, { tournamentId: 'near' })], NOW)
  assertEqual(w?.tournamentId, 'near', 'nearest'); assertEqual(pickTournamentStartWarning([], NOW), null, 'empty')
})
await check('обхват на заявките: 4 игри, покана за частна маса (само приемане), реванш; без reconnect/resume и без приемане на покана за маса', () => {
  for (const type of ['join_matchmaking', 'create_room', 'join_room', 'create_private_room', 'join_private_room', 'request_replay',
    'create_ludo_room', 'join_ludo_room', 'create_svara_table', 'join_svara_table', 'create_domino_room', 'join_domino_room']) {
    assertEqual(isGuardedNewGameRequest({ type }), true, type)
  }
  assertEqual(isGuardedNewGameRequest({ type: 'respond_private_room_invite', accept: true }), true, 'private invite accept')
  assertEqual(isGuardedNewGameRequest({ type: 'respond_private_room_invite', accept: false }), false, 'private invite decline')
  // Корекция 1: приемането на покана за маса само дава право за сядане — предупреждава се при следващото join_*.
  assertEqual(isGuardedNewGameRequest({ type: 'respond_table_invite', accept: true }), false, 'table invite accept')
  assertEqual(isGuardedNewGameRequest({ type: 'respond_table_invite', accept: false }), false, 'table invite decline')
  for (const type of ['resume_room', 'ludo_game_state_request', 'ludo_match_status_request', 'request_domino_match_state', 'request_svara_table_state', 'leave_matchmaking', 'ping']) {
    assertEqual(isGuardedNewGameRequest({ type }), false, type)
  }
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
  const root = await mkdtemp(join(tmpdir(), 'belot-tournament-warning-'))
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
async function waitForHealth(port: number, timeoutMs = 40_000): Promise<boolean> {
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

type TestClient = { profileId: string; cookie: string; ws: WebSocket; frames: any[] }
const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
async function registerAndLogin(port: number, tag: string) {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...createLudoE2eTestRegistrationHeaders(runId, tag) },
    body: JSON.stringify({ email: `tsw-${tag}-${runId}@example.test`, password: 'TourWarn1!', displayName: `TW${tag}${runId.slice(-5)}`, gender: 'male', visitorId: createLudoE2eTestVisitorId(runId, tag) }),
  })
  const body = await res.json()
  if (res.status !== 200) throw new Error(`register ${tag} failed: ${JSON.stringify(body)}`)
  const cookie = (res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  if (!cookie) throw new Error('no cookie')
  return { cookie, profileId: body.session.profile.profileId as string }
}
async function connectWs(port: number, cookie: string, profileId: string): Promise<TestClient> {
  // Играе ролята на НОВ клиент: заявява протокола „приоритет на турнирите“ (?tp=1). Без параметъра сървърът го третира
  // като стар клиент и връща обичайния отказ вместо предупреждение — това се проверява в checkTournamentLegacyClient.ts.
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?tp=1`, { headers: { Cookie: cookie } })
  const frames: any[] = []
  ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())) } catch { /* ignore */ } })
  await new Promise<void>((ok, bad) => { ws.once('open', () => ok()); ws.once('error', bad) })
  return { profileId, cookie, ws, frames }
}
function send(c: TestClient, m: Record<string, unknown>): void { c.ws.send(JSON.stringify(m)) }
async function waitFor(c: TestClient, pred: (f: any) => boolean, timeoutMs = 8_000, label = 'frame'): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { const f = c.frames.find(pred); if (f) return f; await sleep(60) }
  throw new Error(`Timeout waiting for ${label}; frames=${JSON.stringify(c.frames.map((f) => f.type))}`)
}
async function expectNone(c: TestClient, pred: (f: any) => boolean, ms = 1_500): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (c.frames.some(pred)) return false; await sleep(60) }
  return true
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

const isolated = await createIsolatedServerRoot()
dbFile = isolated.dbFile
let server: RunningServer | null = null
const isWarning = (f: any): boolean => f.type === 'tournament_start_warning'
const onlyInvite = process.argv.includes('--only-invite')
try {
  const port = await findFreePort()
  server = startServer(isolated.serverDir, port)
  if (!(await waitForHealth(port))) { console.error(server.output().slice(-3000)); throw new Error('server did not become ready') }
  await enableDirectRegistrationInIsolatedDb(isolated.dbFile)

  const mk = async (tag: string): Promise<TestClient> => {
    const { cookie, profileId } = await registerAndLogin(port, tag)
    setWallet(profileId, 100_000)
    return connectWs(port, cookie, profileId)
  }
  const uLudo = await mk('l'), uBelot = await mk('b'), uSvara = await mk('s'), uDomino = await mk('d')
  const uFill = await mk('f'), uOther = await mk('o'), uCanc = await mk('c')
  const now = Date.now()
  insertTournament('T19', uLudo.profileId, { status: 'open', startMode: 'scheduled', startsAt: now + 19 * 60_000 })
  insertTournament('TFILL', uFill.profileId, { status: 'open', startMode: 'fill', fillExpiresAt: now + 50 * 60_000 })
  insertTournament('TCANC', uBelot.profileId, { status: 'cancelled', startMode: 'scheduled', startsAt: now + 5 * 60_000 })
  insertTournament('TFAR', uOther.profileId, { status: 'open', startMode: 'scheduled', startsAt: now + 21 * 60_000 })
  for (const u of [uLudo, uBelot, uSvara, uDomino]) enter('T19', u.profileId)
  enter('TFILL', uFill.profileId)
  enter('TCANC', uCanc.profileId); enter('TFAR', uOther.profileId)

  if (!onlyInvite) {
  // ── Човече: Отказ, Продължи (еднократно) ──
  const ludoCreate = { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false }
  send(uLudo, ludoCreate)
  const w1 = await waitFor(uLudo, isWarning, 8_000, 'ludo warning')
  await check('Човече: предупреждение със сървърния старт; заявката е спряна (няма стая)', async () => {
    assertEqual(w1.startMode, 'scheduled', 'mode'); assertEqual(w1.tournamentId, 'T19', 'tournament')
    const left = Date.parse(w1.startsAt) - Date.now()
    if (left < 18 * 60_000 || left > 19 * 60_000 + 5_000) throw new Error(`startsAt off: ${left}`)
    assertEqual(await expectNone(uLudo, (f) => f.type === 'ludo_room_updated'), true, 'no room before decision')
  })
  uLudo.frames.length = 0
  send(uLudo, { type: 'resolve_tournament_start_warning', warningId: w1.warningId, decision: 'cancel' })
  await check('Отказ: заявката се изхвърля — стая не се създава', async () => {
    assertEqual(await expectNone(uLudo, (f) => f.type === 'ludo_room_updated' || isWarning(f)), true, 'nothing after cancel')
  })
  send(uLudo, { type: 'resolve_tournament_start_warning', warningId: w1.warningId, decision: 'continue' })
  await check('„Продължи“ със стария (вече изчерпан) warningId не изпълнява нищо', async () => {
    assertEqual(await expectNone(uLudo, (f) => f.type === 'ludo_room_updated' || isWarning(f)), true, 'stale id ignored')
  })
  uLudo.frames.length = 0
  send(uLudo, ludoCreate)
  const w2 = await waitFor(uLudo, isWarning, 8_000, 'second warning')
  send(uLudo, { type: 'resolve_tournament_start_warning', warningId: 'грешно-id', decision: 'continue' })
  await check('Грешен warningId не изпълнява пазената заявка', async () => {
    assertEqual(await expectNone(uLudo, (f) => f.type === 'ludo_room_updated'), true, 'wrong id ignored')
  })
  send(uLudo, { type: 'resolve_tournament_start_warning', warningId: w2.warningId, decision: 'continue' })
  const created = await waitFor(uLudo, (f) => f.type === 'ludo_room_updated', 8_000, 'room after continue')
  await check('Продължи: пазената заявка се изпълнява (стая се създава) без второ предупреждение', () => {
    assertEqual(uLudo.frames.filter(isWarning).length, 1, 'warnings')
    assertEqual(created.room.players.length, 1, 'room players')
  })
  uLudo.frames.length = 0
  send(uLudo, { type: 'resolve_tournament_start_warning', warningId: w2.warningId, decision: 'continue' })
  await check('Еднократно: повторно „Продължи“ със същия warningId не прави нищо', async () => {
    assertEqual(await expectNone(uLudo, () => true), true, 'no frames at all after the repeated continue')
  })
  uLudo.frames.length = 0
  send(uLudo, { type: 'join_matchmaking', stake: 5000 })
  await check('Вече в игра (Човече стая) → без предупреждение, обичайното пренасочване', async () => {
    await waitFor(uLudo, (f) => f.type === 'cross_game_commitment_blocked', 8_000, 'cross-game block')
    assertEqual(uLudo.frames.some(isWarning), false, 'no warning')
  })

  // ── Белот ──
  send(uBelot, { type: 'join_matchmaking', stake: 5000 })
  const wB = await waitFor(uBelot, isWarning, 8_000, 'belot warning')
  await check('Белот: join_matchmaking → предупреждение, без влизане в опашката', async () => {
    assertEqual(wB.requestType, 'join_matchmaking', 'requestType')
    assertEqual(await expectNone(uBelot, (f) => f.type === 'matchmaking_joined'), true, 'not queued')
  })
  send(uBelot, { type: 'resolve_tournament_start_warning', warningId: wB.warningId, decision: 'continue' })
  await check('Белот: „Продължи“ изпълнява заявката (влиза в опашката)', async () => {
    await waitFor(uBelot, (f) => f.type === 'matchmaking_joined' || f.type === 'matchmaking_status', 8_000, 'queued')
  })

  // ── Свара и Домино (предпазителят е преди проверките за достъп) ──
  send(uSvara, { type: 'join_svara_table', matchId: 'missing-table', requestId: 'r-svara' })
  const wS = await waitFor(uSvara, isWarning, 8_000, 'svara warning')
  await check('Свара: join_svara_table → предупреждение; без отговор от Свара преди решението', async () => {
    assertEqual(wS.requestType, 'join_svara_table', 'requestType')
    assertEqual(await expectNone(uSvara, (f) => String(f.type).startsWith('svara_')), true, 'svara untouched')
  })
  send(uSvara, { type: 'resolve_tournament_start_warning', warningId: wS.warningId, decision: 'continue' })
  await check('Свара: „Продължи“ предава заявката на Свара (идва неин отговор)', async () => {
    await waitFor(uSvara, (f) => String(f.type).startsWith('svara_') || f.type === 'error' || f.type === 'cross_game_commitment_blocked', 8_000, 'svara reply')
  })
  send(uDomino, { type: 'join_domino_room', roomId: 'missing-room' })
  const wD = await waitFor(uDomino, isWarning, 8_000, 'domino warning')
  await check('Домино: join_domino_room → предупреждение; без отговор от Домино преди решението', async () => {
    assertEqual(wD.requestType, 'join_domino_room', 'requestType')
    assertEqual(await expectNone(uDomino, (f) => String(f.type).startsWith('domino_')), true, 'domino untouched')
  })
  send(uDomino, { type: 'resolve_tournament_start_warning', warningId: wD.warningId, decision: 'continue' })
  await check('Домино: „Продължи“ предава заявката на Домино (идва негов отговор)', async () => {
    await waitFor(uDomino, (f) => String(f.type).startsWith('domino_') || f.type === 'error', 8_000, 'domino reply')
  })

  // ── Reconnect, fill, отменен/далечен турнир ──
  uSvara.frames.length = 0
  send(uSvara, { type: 'resume_room', roomId: 'missing-room', reconnectToken: 'x' })
  await check('Reconnect (resume_room) → без предупреждение', async () => {
    await waitFor(uSvara, (f) => f.type === 'room_resume_failed' || f.type === 'error', 8_000, 'resume reply')
    assertEqual(uSvara.frames.some(isWarning), false, 'no warning on resume')
  })
  send(uFill, { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false })
  await check('Fill турнир: предупреждение БЕЗ таймер (startsAt = null)', async () => {
    const w = await waitFor(uFill, isWarning, 8_000, 'fill warning')
    assertEqual(w.startMode, 'fill', 'mode'); assertEqual(w.startsAt, null, 'startsAt')
  })
  send(uOther, { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false })
  await check('Далечен турнир (+21 мин) → без предупреждение, стаята се създава', async () => {
    await waitFor(uOther, (f) => f.type === 'ludo_room_updated', 8_000, 'room without warning')
    assertEqual(uOther.frames.some(isWarning), false, 'no warning')
  })
  send(uCanc, { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false })
  await check('Отменен турнир (старт след 5 мин) → без предупреждение, стаята се създава', async () => {
    await waitFor(uCanc, (f) => f.type === 'ludo_room_updated', 8_000, 'room without warning')
    assertEqual(uCanc.frames.some(isWarning), false, 'no warning')
  })
  } // !onlyInvite

  // ── Корекция 1: приета покана за маса + последващо сядане → ЕДНО предупреждение на опит ──
  const uHost = await mk('h'), uInv = await mk('i')
  insertTournament('T10', uHost.profileId, { status: 'open', startMode: 'scheduled', startsAt: Date.now() + 10 * 60_000 })
  enter('T10', uInv.profileId)
  const [lowId, highId] = [uHost.profileId, uInv.profileId].sort()
  db((d) => d.prepare(`INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status)
    VALUES ('fr-1', ?, ?, ?, ?, 'accepted')`).run(uHost.profileId, uInv.profileId, lowId, highId))
  send(uHost, { type: 'create_ludo_room', stake: 10_000, playerCount: 4, manualStart: false, locked: true })
  const hostRoom = (await waitFor(uHost, (f) => f.type === 'ludo_room_updated', 8_000, 'host locked room')).room
  send(uHost, { type: 'invite_to_table', gameId: 'ludo', tableId: hostRoom.id, toProfileIds: [uInv.profileId] })
  const invite = await waitFor(uInv, (f) => String(f.type).startsWith('table_invite') && typeof f.inviteId === 'string', 8_000, 'invite received')
  send(uInv, { type: 'respond_table_invite', gameId: 'ludo', inviteId: invite.inviteId, accept: true })
  await check('Приета покана за маса сама по себе си НЕ предупреждава (само дава право за сядане)', async () => {
    await waitFor(uInv, (f) => f.type === 'table_invite_accept_confirmed', 8_000, 'accept confirmed')
    assertEqual(await expectNone(uInv, isWarning), true, 'no warning on accept')
  })
  send(uInv, { type: 'join_ludo_room', ludoRoomId: hostRoom.id })
  const wi1 = await waitFor(uInv, isWarning, 8_000, 'warning on sit')
  await check('Сядането след приетата покана предупреждава ВЕДНЪЖ и заявката е спряна', async () => {
    assertEqual(wi1.requestType, 'join_ludo_room', 'requestType')
    assertEqual(await expectNone(uInv, (f) => f.type === 'ludo_room_updated'), true, 'not seated before decision')
  })
  send(uInv, { type: 'resolve_tournament_start_warning', warningId: wi1.warningId, decision: 'cancel' })
  uInv.frames.length = 0
  send(uInv, { type: 'join_ludo_room', ludoRoomId: hostRoom.id })
  const wi2 = await waitFor(uInv, isWarning, 8_000, 'warning on new attempt')
  await check('Нов опит за сядане след „Отказ“ предупреждава пак (няма заобикаляне чрез приетата покана)', () => {
    if (wi2.warningId === wi1.warningId) throw new Error('same warningId reused')
  })
  send(uInv, { type: 'resolve_tournament_start_warning', warningId: wi2.warningId, decision: 'continue' })
  await check('„Продължи“ сяда играча; общо точно 1 предупреждение на този опит, без трето', async () => {
    await waitFor(uInv, (f) => f.type === 'ludo_room_updated' && f.room.players.length === 2, 8_000, 'seated after continue')
    assertEqual(uInv.frames.filter(isWarning).length, 1, 'warnings in the second attempt')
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
