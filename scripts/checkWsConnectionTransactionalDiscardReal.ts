/**
 * checkWsConnectionTransactionalDiscardReal.ts — реален компилиран сървър +
 * worker (svaraRealIntegrationHarness, изолирана база, PORT=0).
 *
 * Транзакционните пътища изчисляват ново състояние с връзки, закачени за нова
 * маса, и го ИЗХВЪРЛЯТ при неуспех. След O(1) оптимизацията (connect,
 * heartbeat и close променят serverState.connections на място) тези пътища
 * трябва да останат без следа:
 *
 *  [1] handlePrivateRoomReady без капацитет (BELOT_GAME_WORKER_MAX_ROOMS_PER_WORKER=1,
 *      маса А заема единственото място): членовете на маса Б получават
 *      private_room_expired, без room_snapshot, и НЕ са закачени за маса
 *      (join_matchmaking не отговаря „Вече си в активна игра.“); heartbeat
 *      (ping) работи; close е без маса и без грешка.
 *  [2] create_room без капацитет: грешка „Не може да се създаде маса в
 *      момента.“, връзката не е закачена, close е без маса.
 *  [3] handlePrivateRoomReady с неуспешно събиране на залога (член без
 *      жълтици): private_room_expired, без room_snapshot, връзките не са
 *      закачени, балансите на останалите са непроменени (ROLLBACK).
 *  Маса А продължава да тече през цялото време.
 *
 * Минава еднакво преди и след оптимизацията (външното поведение е същото).
 *   npx tsx scripts/checkWsConnectionTransactionalDiscardReal.ts [--project-root=<път>]
 * Изисква server/dist в --project-root.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, waitForHarnessCondition } from './svaraRealIntegrationHarness.js'

const projectRoot = resolve(process.argv.find((a) => a.startsWith('--project-root='))?.slice('--project-root='.length) ?? process.cwd())
const WebSocket = createRequire(join(projectRoot, 'server/package.json'))('ws')
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const ALREADY_IN_GAME = 'Вече си в активна игра.'
const START_BALANCE = 900_000
const STAKE = 5_000

let passed = 0
let failed = 0
function ok(condition: unknown, label: string, detail?: unknown): void {
  if (condition) { passed += 1; console.log(`  PASS  ${label}`) } else { failed += 1; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}

type Backend = Awaited<ReturnType<typeof startIsolatedSvaraBackend>>
type Isolated = Awaited<ReturnType<typeof createIsolatedSvaraRoot>>
type Client = { ws: any; id: string; profileId: string; messages: any[] }

function makeEnv(isolated: Isolated, backend: Backend) {
  const port: number = backend.port
  const db = <T>(f: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 15_000 } as any); try { return f(d) } finally { d.close() } }
  db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
  const balance = (profileId: string): number => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as any)?.b ?? 0)
  const setBalance = (profileId: string, value: number): void => { db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(profileId, value)) }
  const stake = db((d) => (d.prepare('SELECT stake_amount AS s FROM match_rooms ORDER BY stake_amount LIMIT 1').get() as any)?.s as number | undefined)

  async function client(): Promise<Client> {
    const r = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `tx-${randomUUID()}@example.test`, password: 'TxTest123!', displayName: `X${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
    const body = (await r.json()) as any
    if (!body.session) throw new Error(`регистрация: ${r.status} ${JSON.stringify(body)}`)
    const profileId: string = body.session.profile.profileId
    setBalance(profileId, START_BALANCE)
    const cookie = r.headers.getSetCookie()[0]!.split(';')[0]!
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
    const c: Client = { ws, id: '', profileId, messages: [] }
    ws.on('message', (data: any) => { const m = JSON.parse(data.toString()); c.messages.push(m); if (m.type === 'connected') c.id = m.clientId })
    ws.on('error', () => {})
    await waitForHarnessCondition('connected', () => c.id !== '', 15_000)
    return c
  }
  const has = (c: Client, type: string): boolean => c.messages.some((m) => m.type === type)
  async function waitFor(c: Client, predicate: (m: any) => boolean, ms: number, from = 0): Promise<any | null> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const hit = c.messages.slice(from).find(predicate)
      if (hit) return hit
      await pause(50)
    }
    return null
  }
  /** Сяда 4 клиента на нова частна маса; `beforeLast` се вика преди 4-тия. */
  async function fillPrivateRoom(four: Client[], beforeLast?: () => void): Promise<string> {
    four[0]!.ws.send(JSON.stringify({ type: 'create_private_room', stake: STAKE, isLocked: false, waitMinutes: 15, manualStart: false, humanTurnTimeoutMs: 15_000, invitePartner: false }))
    const created = await waitFor(four[0]!, (m) => m.type === 'private_room_updated' || m.type === 'private_room_created', 10_000)
    if (!created) throw new Error('частната маса не беше създадена')
    const room = created.room ?? created
    const privateRoomId: string = room.privateRoomId ?? room.id ?? room.roomId
    for (const [i, [team, slotIndex]] of ([['A', 1], ['B', 0], ['B', 1]] as const).entries()) {
      if (i === 2) beforeLast?.()
      four[i + 1]!.ws.send(JSON.stringify({ type: 'join_private_room', privateRoomId, team, slotIndex }))
      await pause(300)
    }
    return privateRoomId
  }
  /** join_matchmaking: първата проверка е currentRoomId -> „Вече си в активна игра.“ при закачена връзка. */
  async function probeNotAttached(c: Client): Promise<{ notAttached: boolean; response: unknown }> {
    if (stake === undefined) return { notAttached: false, response: 'няма match_rooms' }
    const from = c.messages.length
    c.ws.send(JSON.stringify({ type: 'join_matchmaking', stake }))
    const response = await waitFor(c, (m) => m.type === 'error' || m.type.startsWith('matchmaking') || m.type === 'session_in_game' || m.type.endsWith('_blocked'), 5_000, from)
    if (response?.type === 'matchmaking_joined') c.ws.send(JSON.stringify({ type: 'leave_matchmaking' }))
    await pause(200)
    return { notAttached: response !== null && response.message !== ALREADY_IN_GAME && response.type !== 'session_in_game', response: response ? { type: response.type, message: response.message } : null }
  }
  async function pingPong(c: Client): Promise<boolean> {
    const from = c.messages.length
    c.ws.send('{"type":"ping"}')
    return (await waitFor(c, (m) => m.type === 'pong', 3_000, from)) !== null
  }
  /** Затваря рязко (1006) и връща реда [ws-close] за тази връзка. */
  async function closeAndRead(c: Client): Promise<any | null> {
    c.ws.terminate()
    let line: any = null
    await waitForHarnessCondition(`ws-close ${c.id}`, () => {
      const hit = backend.output().split('\n').find((l) => l.startsWith('[ws-close]') && l.includes(c.id))
      if (hit) line = JSON.parse(hit.slice('[ws-close]'.length).trim())
      return line !== null
    }, 10_000).catch(() => {})
    return line
  }
  return { port, db, balance, setBalance, client, has, waitFor, fillPrivateRoom, probeNotAttached, pingPong, closeAndRead }
}

async function withBackend(extraEnv: Record<string, string>, body: (env: ReturnType<typeof makeEnv>, backend: Backend) => Promise<void>): Promise<void> {
  const isolated = await createIsolatedSvaraRoot(projectRoot)
  const backend = await startIsolatedSvaraBackend(isolated, { extraEnv })
  try {
    await body(makeEnv(isolated, backend), backend)
  } finally {
    await backend.stop()
    await isolated.cleanup()
  }
}

console.log(`\ncheckWsConnectionTransactionalDiscardReal (${projectRoot})`)

console.log('\n[1]+[2] Без капацитет (1 маса на worker)')
await withBackend({ BELOT_GAME_WORKER_MAX_ROOMS_PER_WORKER: '1' }, async (env, backend) => {
  const a = [await env.client(), await env.client(), await env.client(), await env.client()]
  await env.fillPrivateRoom(a)
  ok(await env.waitFor(a[0]!, (m) => m.type === 'room_snapshot', 20_000), 'маса А стартира и заема единственото място')

  const b = [await env.client(), await env.client(), await env.client(), await env.client()]
  await env.fillPrivateRoom(b)
  const expired = await Promise.all(b.map((c) => env.waitFor(c, (m) => m.type === 'private_room_expired', 15_000)))
  ok(expired.every(Boolean), '[1] членовете на маса Б получават private_room_expired')
  ok(backend.output().includes('[private-room] no runtime capacity'), '[1] сървърът отчита липса на капацитет')
  await pause(1_000)
  ok(b.every((c) => !env.has(c, 'room_snapshot')), '[1] нито един член на Б не получава room_snapshot')
  for (const [i, c] of b.entries()) {
    const probe = await env.probeNotAttached(c)
    ok(probe.notAttached, `[1] член ${i + 1} на Б не е закачен за маса (join_matchmaking)`, probe.response)
  }
  ok(await env.pingPong(b[0]!), '[1] heartbeat/ping на член на Б работи')
  const closeB = await env.closeAndRead(b[1]!)
  ok(closeB !== null && closeB.attachedToRoom === false && closeB.roomId === undefined, '[1] close на член на Б е без маса', closeB)

  const c = await env.client()
  const from = c.messages.length
  c.ws.send(JSON.stringify({ type: 'create_room', displayName: 'C' }))
  const err = await env.waitFor(c, (m) => m.type === 'error' || m.type === 'room_created', 10_000, from)
  ok(err?.type === 'error' && err.message === 'Не може да се създаде маса в момента.', '[2] create_room без капацитет връща грешка', err)
  ok(backend.output().includes('[create-room] no runtime capacity'), '[2] сървърът отчита липса на капацитет при create_room')
  const probeC = await env.probeNotAttached(c)
  ok(probeC.notAttached, '[2] връзката след create_room не е закачена за маса', probeC.response)
  ok(await env.pingPong(c), '[2] heartbeat/ping работи')
  const closeC = await env.closeAndRead(c)
  ok(closeC !== null && closeC.attachedToRoom === false, '[2] close след create_room е без маса', closeC)

  const aFrom = a[0]!.messages.length
  // Играчите на А не играят: ходът им изтича (15 s) и сървърът продължава играта.
  ok(await env.waitFor(a[0]!, (m) => m.type === 'room_snapshot', 25_000, aFrom), 'маса А продължава да тече')
  const control = await env.probeNotAttached(a[1]!)
  ok(!control.notAttached, 'контрола: играч на маса А Е закачен (пробата различава)', control.response)
  ok(!/\[ws\] disconnect error/.test(backend.output()), 'няма „[ws] disconnect error“ в лога')
  for (const x of [...a, ...b]) x.ws.terminate()
})

console.log('\n[3] Неуспешно събиране на залога')
await withBackend({}, async (env, backend) => {
  const d = [await env.client(), await env.client(), await env.client(), await env.client()]
  await env.fillPrivateRoom(d, () => env.setBalance(d[0]!.profileId, 0))
  const expired = await Promise.all(d.map((c) => env.waitFor(c, (m) => m.type === 'private_room_expired', 15_000)))
  ok(expired.every(Boolean), '[3] всички членове получават private_room_expired')
  ok(backend.output().includes('[private-room] stake collection failed'), '[3] сървърът отчита неуспешно събиране на залога')
  await pause(1_000)
  ok(d.every((c) => !env.has(c, 'room_snapshot')), '[3] нито един член не получава room_snapshot')
  ok(d.slice(1).every((c) => env.balance(c.profileId) === START_BALANCE), '[3] балансите на останалите са непроменени (ROLLBACK)', d.slice(1).map((c) => env.balance(c.profileId)))
  for (const [i, c] of d.entries()) {
    const probe = await env.probeNotAttached(c)
    ok(probe.notAttached, `[3] член ${i + 1} не е закачен за маса (join_matchmaking)`, probe.response)
  }
  ok(await env.pingPong(d[1]!), '[3] heartbeat/ping работи')
  const closeD = await env.closeAndRead(d[2]!)
  ok(closeD !== null && closeD.attachedToRoom === false, '[3] close е без маса', closeD)
  ok(!/\[ws\] disconnect error/.test(backend.output()), 'няма „[ws] disconnect error“ в лога')
  for (const x of d) x.ws.terminate()
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
