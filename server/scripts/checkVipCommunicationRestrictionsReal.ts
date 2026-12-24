/**
 * checkVipCommunicationRestrictionsReal.ts — „VIP ограничения за общуване“ срещу РЕАЛЕН сървър (изолирано копие, реална
 * SQLite, реални HTTP/WS връзки). Покрива: включване/изключване, Лафче, Теми (публикация, отговор, нова тема),
 * автоматично изтичане, рестарт, повредени стойности, вече свързани клиенти, административния лог.
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/checkVipCommunicationRestrictionsReal.ts   (от server/)
 *
 * [R1]  по подразбиране (нова база): ВКЛ., без дата; non-VIP получава vip_required за Лафче, Общи, отговор и нова тема
 * [R2]  само пълен администратор сменя настройката (403 за играч); валидацията връща 400 и нищо не се променя
 * [R3]  изключване: свързаният non-VIP получава WS известие БЕЗ презареждане; пише в Лафче, Общи, отговаря; нова тема остава
 *       само за VIP (create_topic -> vip_required; VIP я създава)
 * [R4]  VIP статусът НЕ се променя (status.isActive=false, без ред във vip_status); /api/vip/status носи communicationOpen
 * [R5]  късно свързан потребител вижда същото; административният лог е записан
 * [R6]  рестарт: настройката остава в сила
 * [R7]  ръчно възстановяване: известие, пак vip_required; VIP пише винаги
 * [R8]  автоматично изтичане: преди датата пише, веднага след нея vip_required, известие, настройката е ВКЛ./без дата
 * [R9]  повредена стойност (рестарт): fail-closed; липсващи редове (като след deploy): ВКЛ.
 * [R10] „Гледай“ и останалите VIP проверки не зависят от политиката (проверка на кода)
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket, { type RawData } from 'ws'
import { TEST_REGISTRATION_SECRET, configureDirectRegistrationForTest, prepareDirectRegistration } from './fixtures/directRegistrationTestEnv.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const PASSWORD = 'VipCommCheck1!'
const DAY = 86_400_000

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}
function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: очаквано ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)}`)
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') { srv.close(() => reject(new Error('No free port'))); return }
      const { port } = addr
      srv.close(() => resolvePort(port))
    })
  })
}

async function makeIsolated(root: string): Promise<{ serverDir: string; dbFile: string; cleanup: () => Promise<void> }> {
  const tmp = await mkdtemp(join(tmpdir(), 'belot-vip-communication-real-'))
  const serverDir = join(tmp, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(root, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(root, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(root, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(root, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(root, 'node_modules'), join(serverDir, 'node_modules'), linkType)
  await symlink(join(root, '..', 'node_modules'), join(tmp, 'node_modules'), linkType)
  return {
    serverDir,
    dbFile: join(serverDir, 'database', 'data', 'belot-v2.sqlite'),
    cleanup: async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try { await rm(tmp, { recursive: true, force: true }); return } catch { await sleep(250) }
      }
    },
  }
}

type Srv = { child: ChildProcessWithoutNullStreams; output: () => string }
function startSrv(serverDir: string, port: number): Srv {
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), BELOT_GAME_WORKER_TICK_MODE: 'worker-candidate', BELOT_GAME_WORKER_COUNT: '1', PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c: string) => chunks.push(c))
  child.stderr.on('data', (c: string) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function stopSrv(s: Srv): Promise<void> {
  if (s.child.exitCode !== null) return
  s.child.kill('SIGTERM')
  await new Promise<void>((r) => {
    const t = setTimeout(() => { s.child.kill('SIGKILL'); r() }, 15_000)
    s.child.once('exit', () => { clearTimeout(t); r() })
  })
}

type HttpResult = { status: number; body: Record<string, unknown> }
async function http(port: number, method: string, pathname: string, cookie?: string, body?: unknown): Promise<HttpResult> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let parsed: Record<string, unknown> = {}
  try { parsed = (await res.json()) as Record<string, unknown> } catch { /* празно тяло */ }
  return { status: res.status, body: parsed }
}
async function waitForReady(port: number): Promise<void> {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    try {
      const r = await http(port, 'GET', '/health')
      const pool = r.body.gameWorkerPool as { state?: string } | null | undefined
      if (r.status === 200 && r.body.ok === true && pool?.state === 'ready') return
    } catch { /* още не слуша */ }
    await sleep(150)
  }
  throw new Error('сървърът не стана готов')
}

type User = { cookie: string; profileId: string; email: string }
async function registerAndLogin(port: number, email: string, displayName: string): Promise<User> {
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, displayName, gender: 'male', ...prepareDirectRegistration() }),
  })
  if (reg.status !== 200) throw new Error(`Register ${email}: ${reg.status} ${await reg.text()}`)
  return login(port, email)
}
async function login(port: number, email: string): Promise<User> {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }),
  })
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  const cookie = (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0]
  if (!cookie) throw new Error(`Без cookie за ${email}`)
  const me = await http(port, 'GET', '/api/auth/me', cookie)
  const profileId = ((me.body.session as { profile?: { profileId?: string } } | undefined)?.profile?.profileId) ?? ''
  if (!profileId) throw new Error(`Без profileId за ${email}`)
  return { cookie, profileId, email }
}
function promoteRole(dbFile: string, email: string, role: string): void {
  const db = new DatabaseSync(dbFile)
  db.exec('PRAGMA journal_mode = WAL;')
  db.prepare('UPDATE accounts SET role = ?, updated_at = CURRENT_TIMESTAMP WHERE email = ?').run(role, email)
  db.close()
}

type Msg = Record<string, unknown> & { type: string }
const buffers = new WeakMap<WebSocket, Msg[]>()
function openWs(port: number, cookie: string): Promise<WebSocket> {
  return new Promise((resolveWs, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
    const buffer: Msg[] = []
    buffers.set(ws, buffer)
    ws.on('message', (raw: RawData) => { try { buffer.push(JSON.parse(raw.toString())) } catch { /* игнор */ } })
    const t = setTimeout(() => { ws.terminate(); reject(new Error('WS open timeout')) }, 8000)
    ws.once('open', () => { clearTimeout(t); resolveWs(ws) })
    ws.once('error', (error) => { clearTimeout(t); reject(error) })
  })
}
const send = (ws: WebSocket, message: Record<string, unknown>): void => ws.send(JSON.stringify(message))
async function waitFor(ws: WebSocket, predicate: (m: Msg) => boolean, timeoutMs = 6000): Promise<Msg> {
  const buffer = buffers.get(ws)!
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const index = buffer.findIndex(predicate)
    if (index !== -1) return buffer.splice(index, 1)[0]!
    if (Date.now() > deadline) throw new Error('Timeout: очакваното WS съобщение не дойде; последни: ' + JSON.stringify(buffer.slice(-4)).slice(0, 600))
    await sleep(25)
  }
}

/**
 * Потвърждението към изпращача идва само ако връзката е абонирана за ТАЗИ тема, а връзката може да е абонирана само
 * за една тема наведнъж — затова се абонираме при смяна на темата.
 */
const subscribedTopic = new WeakMap<WebSocket, string>()
async function ensureSubscribed(ws: WebSocket, topicId: string): Promise<void> {
  if (subscribedTopic.get(ws) === topicId) return
  send(ws, { type: 'subscribe_topic_messages', topicId, afterSeq: 0 })
  await waitFor(ws, (m) => m.type === 'topic_message_catchup' && m.topicId === topicId)
  subscribedTopic.set(ws, topicId)
}

let seq = 0
const nextId = (prefix: string): string => `${prefix}-${++seq}`

/** Опит за публикация в тема: връща 'ok' или кода на отказа. */
async function postTopicMessage(ws: WebSocket, topicId: string, body: string): Promise<{ result: 'ok' | string; messageId?: string }> {
  await ensureSubscribed(ws, topicId)
  const requestId = nextId('msg')
  send(ws, { type: 'send_topic_message', topicId, body, requestId })
  const m = await waitFor(ws, (x) => (x.type === 'topic_message' || x.type === 'topic_message_error') && x.requestId === requestId)
  return m.type === 'topic_message' ? { result: 'ok', messageId: String(m.messageId) } : { result: String(m.code) }
}
async function postTopicReply(ws: WebSocket, topicId: string, parentMessageId: string, body: string): Promise<'ok' | string> {
  await ensureSubscribed(ws, topicId)
  const requestId = nextId('reply')
  send(ws, { type: 'send_topic_reply', topicId, parentMessageId, body, requestId })
  const m = await waitFor(ws, (x) => (x.type === 'topic_reply' || x.type === 'topic_reply_error') && x.requestId === requestId)
  return m.type === 'topic_reply' ? 'ok' : String(m.code)
}
async function createTopic(ws: WebSocket, title: string): Promise<'ok' | string> {
  const requestId = nextId('topic')
  send(ws, { type: 'create_topic', title, requestId })
  const m = await waitFor(ws, (x) => (x.type === 'topic_created' || x.type === 'topic_create_error') && x.requestId === requestId)
  return m.type === 'topic_created' ? 'ok' : String(m.code)
}
const iso = (ms: number): string => new Date(ms).toISOString()
function rawSetting(dbFile: string, key: string): string | null {
  const db = new DatabaseSync(dbFile)
  try {
    const row = db.prepare('SELECT setting_value FROM admin_settings WHERE setting_key = ?').get(key) as { setting_value: string } | undefined
    return row?.setting_value ?? null
  } finally { db.close() }
}
function writeRawSetting(dbFile: string, key: string, value: string | null): void {
  const db = new DatabaseSync(dbFile)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    if (value === null) db.prepare('DELETE FROM admin_settings WHERE setting_key = ?').run(key)
    else db.prepare('INSERT INTO admin_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run(key, value)
  } finally { db.close() }
}
function vipRowCount(dbFile: string, profileId: string): number {
  const db = new DatabaseSync(dbFile)
  try {
    return (db.prepare('SELECT COUNT(*) AS c FROM vip_status WHERE profile_id = ?').get(profileId) as { c: number }).c
  } finally { db.close() }
}

const FLAG = 'vip_communication_restrictions_enabled'
const RESTORE = 'vip_communication_restore_at'

console.log('\n=== „VIP ограничения за общуване“ — реален сървър ===\n')

const iso0 = await makeIsolated(serverRoot)
const port = await getFreePort()
let srv = startSrv(iso0.serverDir, port)
const openSockets: WebSocket[] = []
try {
  console.log(`  Чакам сървъра на порт ${port}…`)
  await waitForReady(port)
  console.log('  Сървърът е готов.\n')
  configureDirectRegistrationForTest(iso0.dbFile)

  const runId = `${Date.now()}-${process.pid}`
  const adminCandidate = await registerAndLogin(port, `vc-owner-${runId}@example.test`, 'VcOwnerCheck')
  const userA = await registerAndLogin(port, `vc-a-${runId}@example.test`, 'VcPlainA')
  const userB = await registerAndLogin(port, `vc-b-${runId}@example.test`, 'VcPlainB')
  const userV = await registerAndLogin(port, `vc-v-${runId}@example.test`, 'VcVip')
  promoteRole(iso0.dbFile, adminCandidate.email, 'admin')
  const admin = await login(port, adminCandidate.email)
  const claim = await http(port, 'POST', '/api/vip/claim-launch-gift', userV.cookie, {})
  assert(claim.status === 200, `VIP подарък: ${claim.status}`)

  const patch = (cookie: string | undefined, body: unknown): Promise<HttpResult> => http(port, 'PATCH', '/api/admin/settings', cookie, body)
  const getSettings = async (): Promise<{ enabled: unknown; restoreAt: unknown }> => {
    const r = await http(port, 'GET', '/api/admin/settings', admin.cookie)
    const s = r.body.settings as Record<string, unknown>
    return { enabled: s.vipCommunicationRestrictionsEnabled, restoreAt: s.vipCommunicationRestoreAt }
  }
  const vipStatus = async (user: User): Promise<{ isActive: unknown; communicationOpen: unknown }> => {
    const r = await http(port, 'GET', '/api/vip/status', user.cookie)
    return { isActive: (r.body.status as { isActive?: unknown } | undefined)?.isActive, communicationOpen: r.body.communicationOpen }
  }

  let wsA = await openWs(port, userA.cookie); openSockets.push(wsA)
  const wsV = await openWs(port, userV.cookie); openSockets.push(wsV)

  // Корен за отговорите — публикува го VIP потребителят (винаги може).
  const root = await postTopicMessage(wsV, 'topic-general', 'корен за отговори')
  assertEqual(root.result, 'ok', 'VIP публикува корена')

  await check('[R1] по подразбиране: ВКЛ., без дата; non-VIP получава vip_required за Лафче, Общи, отговор и нова тема', async () => {
    assertEqual(await getSettings(), { enabled: true, restoreAt: null }, 'настройка по подразбиране')
    assertEqual(await vipStatus(userA), { isActive: false, communicationOpen: false }, '/api/vip/status')
    assertEqual((await postTopicMessage(wsA, 'topic-lafche', 'опит Лафче')).result, 'vip_required', 'Лафче')
    assertEqual((await postTopicMessage(wsA, 'topic-general', 'опит Общи')).result, 'vip_required', 'Общи')
    assertEqual(await postTopicReply(wsA, 'topic-general', root.messageId!, 'опит отговор'), 'vip_required', 'отговор')
    assertEqual(await createTopic(wsA, 'Тема без VIP'), 'vip_required', 'нова тема')
  })

  await check('[R2] само пълен администратор сменя настройката; валидацията връща 400 и нищо не се променя', async () => {
    assertEqual((await patch(userA.cookie, { vipCommunicationRestrictionsEnabled: false })).status, 403, 'играч')
    assertEqual((await patch(undefined, { vipCommunicationRestrictionsEnabled: false })).status, 403, 'без сесия')
    const future = iso(Date.now() + DAY)
    const bad: unknown[] = [
      { vipCommunicationRestrictionsEnabled: 'false' },
      { vipCommunicationRestoreAt: future },
      { vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: future },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: iso(Date.now() - DAY) },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: iso(Date.now() + 366 * DAY) },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: 'garbage' },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: 42 },
    ]
    for (const body of bad) assertEqual((await patch(admin.cookie, body)).status, 400, `невалидно: ${JSON.stringify(body)}`)
    assertEqual(await getSettings(), { enabled: true, restoreAt: null }, 'нищо не е променено')
    assertEqual(rawSetting(iso0.dbFile, FLAG), null, 'без запис в базата')
  })

  await check('[R3] изключване: свързаният non-VIP получава известие без презареждане и пише в Лафче, Общи, отговаря; нова тема остава само за VIP', async () => {
    const res = await patch(admin.cookie, { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: null })
    assertEqual(res.status, 200, `PATCH: ${JSON.stringify(res.body)}`)
    const notice = await waitFor(wsA, (m) => m.type === 'vip_communication_policy_updated')
    assertEqual(notice.open, true, 'известие open=true')
    assertEqual(await getSettings(), { enabled: false, restoreAt: null }, 'настройка ИЗКЛ.')
    assertEqual((await postTopicMessage(wsA, 'topic-lafche', 'Лафче без VIP')).result, 'ok', 'Лафче')
    assertEqual((await postTopicMessage(wsA, 'topic-general', 'Общи без VIP')).result, 'ok', 'Общи')
    assertEqual(await postTopicReply(wsA, 'topic-general', root.messageId!, 'отговор без VIP'), 'ok', 'отговор')
    assertEqual(await createTopic(wsA, 'Тема без VIP'), 'vip_required', 'нова тема остава VIP привилегия (интерфейсът не я ползва)')
    assertEqual(await createTopic(wsV, 'Тема на VIP при отворено общуване'), 'ok', 'VIP създава тема както досега')
  })

  await check('[R4] VIP статусът не се променя: isActive остава false, няма ред във vip_status; communicationOpen=true', async () => {
    assertEqual(await vipStatus(userA), { isActive: false, communicationOpen: true }, '/api/vip/status')
    assertEqual(vipRowCount(iso0.dbFile, userA.profileId), 0, 'без ред във vip_status')
  })

  await check('[R5] късно свързан потребител вижда същото; административният лог е записан', async () => {
    assertEqual(await vipStatus(userB), { isActive: false, communicationOpen: true }, 'B /api/vip/status')
    const wsB = await openWs(port, userB.cookie); openSockets.push(wsB)
    assertEqual((await postTopicMessage(wsB, 'topic-lafche', 'B пише в Лафче')).result, 'ok', 'B Лафче')
    const log = srv.output()
    assert(log.includes(`[vip-communication] admin profile=${admin.profileId} set restrictions ON -> OFF restoreAt=none -> none`), 'административен лог за изключването')
    assert(log.includes('[vip-communication] effective state changed source=admin restrictions=OFF'), 'лог за смяна на ефективното състояние')
  })

  await check('[R5м] мутът остава в сила при изключени ограничения: topic_muted за Лафче, Общи и отговор (нова тема остава VIP -> vip_required); след края на мута пише отново', async () => {
    const wsMuted = await openWs(port, userB.cookie); openSockets.push(wsMuted)
    const db = new DatabaseSync(iso0.dbFile)
    db.exec('PRAGMA journal_mode = WAL;')
    db.prepare('INSERT INTO topic_section_mutes (profile_id, muted_until, reason) VALUES (?, ?, ?)').run(userB.profileId, iso(Date.now() + DAY), 'check')
    db.close()
    assertEqual((await postTopicMessage(wsMuted, 'topic-lafche', 'мутнат пише')).result, 'topic_muted', 'Лафче')
    assertEqual((await postTopicMessage(wsMuted, 'topic-general', 'мутнат пише в Общи')).result, 'topic_muted', 'Общи')
    assertEqual(await postTopicReply(wsMuted, 'topic-general', root.messageId!, 'мутнат отговаря'), 'topic_muted', 'отговор')
    assertEqual(await createTopic(wsMuted, 'Тема на мутнат'), 'vip_required', 'нова тема: VIP проверката е преди мута')
    const cleanup = new DatabaseSync(iso0.dbFile)
    cleanup.exec('PRAGMA journal_mode = WAL;')
    cleanup.prepare('DELETE FROM topic_section_mutes WHERE profile_id = ?').run(userB.profileId)
    cleanup.close()
    assertEqual((await postTopicMessage(wsMuted, 'topic-lafche', 'мутът изтече')).result, 'ok', 'след мута пише (общуването е отворено)')
  })

  await check('[R6] рестарт: настройката остава в сила (и след нова връзка на клиента)', async () => {
    for (const ws of openSockets.splice(0)) ws.terminate()
    await stopSrv(srv)
    srv = startSrv(iso0.serverDir, port)
    await waitForReady(port)
    assertEqual(await getSettings(), { enabled: false, restoreAt: null }, 'след рестарт')
    wsA = await openWs(port, userA.cookie); openSockets.push(wsA)
    assertEqual((await postTopicMessage(wsA, 'topic-lafche', 'след рестарт')).result, 'ok', 'пише след рестарт')
    assertEqual(await vipStatus(userA), { isActive: false, communicationOpen: true }, 'status след рестарт')
  })

  await check('[R7] ръчно възстановяване: известие, отново vip_required; VIP пише винаги; настройката е ВКЛ. без дата', async () => {
    const wsVip = await openWs(port, userV.cookie); openSockets.push(wsVip)
    const res = await patch(admin.cookie, { vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null })
    assertEqual(res.status, 200, 'PATCH ВКЛ.')
    const notice = await waitFor(wsA, (m) => m.type === 'vip_communication_policy_updated')
    assertEqual(notice.open, false, 'известие open=false')
    assertEqual(await getSettings(), { enabled: true, restoreAt: null }, 'ВКЛ.')
    assertEqual((await postTopicMessage(wsA, 'topic-lafche', 'след ВКЛ.')).result, 'vip_required', 'non-VIP отново отказан')
    assertEqual((await postTopicMessage(wsVip, 'topic-lafche', 'VIP пише винаги')).result, 'ok', 'VIP пише')
    assertEqual(await vipStatus(userA), { isActive: false, communicationOpen: false }, 'status')
    assert(srv.output().includes('set restrictions OFF -> ON'), 'административен лог за включването')
  })

  await check('[R8] автоматично изтичане: преди датата пише; веднага след нея vip_required; известие; настройката е ВКЛ. без дата', async () => {
    const restoreAt = iso(Date.now() + 9_000)
    const res = await patch(admin.cookie, { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: restoreAt })
    assertEqual(res.status, 200, `PATCH с дата: ${JSON.stringify(res.body)}`)
    assertEqual((await waitFor(wsA, (m) => m.type === 'vip_communication_policy_updated')).open, true, 'отворено')
    assertEqual(await getSettings(), { enabled: false, restoreAt }, 'с дата')
    assertEqual((await postTopicMessage(wsA, 'topic-general', 'преди изтичането')).result, 'ok', 'пише преди датата')
    while (Date.now() <= Date.parse(restoreAt)) await sleep(100)
    // Веднага след датата — решението е при четене (не чака watcher-а).
    assertEqual((await postTopicMessage(wsA, 'topic-general', 'след изтичането')).result, 'vip_required', 'отказано веднага след датата')
    const notice = await waitFor(wsA, (m) => m.type === 'vip_communication_policy_updated', 9_000)
    assertEqual(notice.open, false, 'известие за автоматичното възстановяване')
    assertEqual(await getSettings(), { enabled: true, restoreAt: null }, 'ефективно ВКЛ. без дата')
    assertEqual(await vipStatus(userA), { isActive: false, communicationOpen: false }, 'status')
    assertEqual(rawSetting(iso0.dbFile, RESTORE), restoreAt, 'записаната дата е непроменена (изчислява се при четене)')
    assert(srv.output().includes('effective state changed source=watcher restrictions=ON'), 'лог за автоматичното възстановяване')
  })

  await check('[R9] повредена стойност (рестарт) -> ВКЛ.; липсващи редове (състоянието след deploy) -> ВКЛ.', async () => {
    for (const ws of openSockets.splice(0)) ws.terminate()
    await stopSrv(srv)
    writeRawSetting(iso0.dbFile, FLAG, '0')
    writeRawSetting(iso0.dbFile, RESTORE, 'garbage')
    srv = startSrv(iso0.serverDir, port)
    await waitForReady(port)
    wsA = await openWs(port, userA.cookie); openSockets.push(wsA)
    assertEqual(await getSettings(), { enabled: true, restoreAt: null }, 'повредена дата -> ВКЛ.')
    assertEqual((await postTopicMessage(wsA, 'topic-lafche', 'при повредена дата')).result, 'vip_required', 'отказано при повредена дата')
    assertEqual(await vipStatus(userA), { isActive: false, communicationOpen: false }, 'status')
    for (const ws of openSockets.splice(0)) ws.terminate()
    await stopSrv(srv)
    writeRawSetting(iso0.dbFile, FLAG, null)
    writeRawSetting(iso0.dbFile, RESTORE, null)
    srv = startSrv(iso0.serverDir, port)
    await waitForReady(port)
    wsA = await openWs(port, userA.cookie); openSockets.push(wsA)
    assertEqual(await getSettings(), { enabled: true, restoreAt: null }, 'без редове -> ВКЛ.')
    assertEqual((await postTopicMessage(wsA, 'topic-lafche', 'без редове')).result, 'vip_required', 'отказано без редове')
  })

  await check('[R10] „Гледай“ и останалите VIP проверки не зависят от политиката (проверка на кода)', async () => {
    const source = await readFile(join(serverRoot, 'src', 'index.ts'), 'utf8')
    const spectatorGate = await readFile(join(serverRoot, 'src', 'core', 'evaluateVipSpectatorGateEligibility.ts'), 'utf8')
    assert(!spectatorGate.includes('ommunication'), 'вратата на „Гледай“ не знае за политиката')
    const sweep = source.slice(source.indexOf('function revalidateSpectatorVipAccess'), source.indexOf('const VIP_COMMUNICATION_POLICY_WATCH_INTERVAL_MS'))
    assert(sweep.includes('vipStore.getStatus(profileId).isActive') && !sweep.includes('ommunication'), 'проверката на зрителите остава само VIP')
    assert(/isVipActive: \(profileId\) => vipStore\.getStatus\(profileId\)\.isActive,\s*\n\s*\/\/ Подаръци/.test(source), 'Свара: наблюдението остава само VIP')
    const helper = source.slice(source.indexOf('function isVipCommunicationOpenForProfile'), source.indexOf('function canWriteInTopicsSection'))
    assert(helper.includes('isTemporaryProfile(profileId)'), 'гостите/временните профили са изключени от политиката')
    const used = source.match(/canWriteInTopicsSection\(/g) ?? []
    assertEqual(used.length, 3, 'дефиниция + две места за писане (публикация и отговор)')
    const createStart = source.indexOf("if (message.type === 'create_topic')")
    const createHandler = source.slice(createStart, createStart + 2500)
    assert(createStart > 0 && createHandler.includes('vipStore.getStatus(creatorProfileId).isActive') && !createHandler.includes('canWriteInTopicsSection'), 'create_topic остава само по истинския VIP статус')
    assert(source.includes("'ludo_match_watch_vip_required'"), 'Човече: наблюдението остава VIP')
  })
} catch (error) {
  failed += 1
  console.error('  Неочаквана грешка в теста:', error)
  console.error('  --- край на изхода на сървъра ---\n' + srv.output().slice(-2500))
} finally {
  for (const ws of openSockets) { try { ws.terminate() } catch { /* вече затворен */ } }
  await stopSrv(srv)
  await iso0.cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
