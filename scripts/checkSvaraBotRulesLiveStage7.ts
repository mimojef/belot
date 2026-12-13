/**
 * checkSvaraBotRulesLiveStage7.ts — Етап 7: новите правила със заместващи ботове срещу ЖИВ ЛОКАЛЕН сървър (компилиран сървър,
 * изолирано копие, временна SQLite база, платени маси, WebSocket клиенти). Активирането е САМО в тази тестова среда
 * (SVARA_BOT_RULES_TEST=1, NODE_ENV=test) и през реалния админ API (PATCH /api/admin/settings).
 *
 *  [L1] изключвателят и стратегията през админ API; невалидни стойности → 400; мач по старите правила при изключен изключвател
 *  [L2] включване: нови мачове по новите правила със записана стратегия; започнатите не се променят; изключване → нови по старите
 *  [L3] поемане от бот (изтекъл ход): публично за всички, player_bot_controlled, „Върни се“; пауза при напускане (match_paused,
 *       [svara-exit]); край с победа на оставащия; [svara-bots]; чипове запазени
 *  [L4] победа на бот: пълната награда точно веднъж, признакът във финансовия ред
 *  [L5] аварийно спиране и рестарт при ОБРАТНО състояние на изключвателя: версиите и заместването са запазени, ботът продължава,
 *       старите мачове продължават по старите правила, наградите — точно веднъж
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraBotRulesLiveStage7.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from '../server/node_modules/ws/wrapper.mjs'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd()
const FEE = 5000, WALLET = 100_000
const PRIZE: Record<number, number> = { 2: 8000, 3: 12_000 }
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void> | void) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1200) : String(error)}`) }
}
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

if (!process.argv.includes('--skip-build')) await runNode(root, ['server/node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
const isolated = await createIsolatedSvaraRoot(root)
const env = { SVARA_PAID_MATCHES_ENABLED: '1', SVARA_BOT_RULES_TEST: '1' }
let backend = await startIsolatedSvaraBackend(isolated, { extraEnv: env })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 10_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
db((d) => d.prepare("INSERT INTO admin_settings (setting_key, setting_value) VALUES ('svara_public_access_enabled', '1') ON CONFLICT(setting_key) DO UPDATE SET setting_value = '1'").run())
await backend.stop()
backend = await startIsolatedSvaraBackend(isolated, { extraEnv: env })

type Frame = Record<string, any>
type Peer = { tag: string; id: string; cookie: string; ws: WebSocket | null; frames: Frame[] }
const peers: Peer[] = []
async function register(tag: string, role?: string): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-s7-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraStage7!', displayName: `S7${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role) db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, WALLET))
  const peer: Peer = { tag, id, cookie: response.headers.getSetCookie()[0]!.split(';')[0]!, ws: null, frames: [] }
  peers.push(peer)
  return peer
}
async function connect(peer: Peer): Promise<void> {
  peer.ws?.terminate()
  const ws = new WebSocket(`ws://127.0.0.1:${backend.port}/ws`, { headers: { Cookie: peer.cookie } })
  peer.ws = ws
  ws.on('error', () => {})
  const offset = peer.frames.length
  ws.on('message', (data) => { try { peer.frames.push(JSON.parse(data.toString())) } catch { /* ignore */ } })
  await wait(`${peer.tag} connected`, () => peer.frames.slice(offset).some((f) => f.type === 'connected'), 15_000)
}
const send = (peer: Peer, frame: Frame) => peer.ws!.send(JSON.stringify(frame))
async function request(peer: Peer, frame: Frame): Promise<Frame> {
  const requestId = randomUUID(), offset = peer.frames.length
  send(peer, { ...frame, requestId })
  const match = () => peer.frames.slice(offset).find((f) => f.requestId === requestId || f.type === 'svara_lobby_error')
  await wait(`${peer.tag} ${frame.type}`, () => !!match(), 10_000)
  const reply = match()!
  assert.notEqual(reply.type, 'svara_lobby_error', `${peer.tag} ${frame.type}: ${reply.code}`)
  return reply
}
/** Изпраща игрова команда с текущата ревизия; връща кода на грешката (ако има) след кратко изчакване. */
async function command(peer: Peer, matchId: string, body: Frame): Promise<string | null> {
  // Ботовете и системните преходи местят ревизията: като истинския клиент, при stale_action се опитва отново със свежа ревизия.
  for (let attempt = 0; attempt < 6; attempt++) {
    const commandId = randomUUID(), offset = peer.frames.length
    send(peer, { type: 'submit_svara_command', matchId, commandId, expectedRevision: stored(matchId)?.revision ?? 0, command: body })
    const reply = () => peer.frames.slice(offset).find((f) => (f.type === 'svara_command_result' || f.type === 'svara_command_error') && (f.commandId === commandId || f.type === 'svara_command_error'))
    await wait(`${peer.tag} ${body.type} reply`, () => !!reply(), 10_000)
    const r = reply()!
    if (r.type === 'svara_command_error' && r.code === 'stale_action' && attempt < 5) { await pause(300); continue }
    return r.type === 'svara_command_error' ? String(r.code) : null
  }
  return 'stale_action'
}
const lastSnapshot = (peer: Peer, matchId: string): Frame | undefined => [...peer.frames].reverse().find((f) => f.type === 'svara_match_snapshot' && f.matchId === matchId)
const stored = (matchId: string) => db((d) => { const row = d.prepare('SELECT revision, snapshot_json AS s FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; s: string } | undefined; return row ? { revision: row.revision, state: JSON.parse(row.s).state as any } : null })
const state = (matchId: string) => stored(matchId)!.state
const finance = (matchId: string) => db((d) => d.prepare('SELECT status, winner_profile_id AS winner, winner_controlled_by_bot AS bot, ledger_scope AS scope FROM svara_match_finance WHERE match_id = ?').get(matchId) as { status: string; winner: string | null; bot: number; scope: string })
const balance = (peer: Peer) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(peer.id) as { b: number }).b)
const payouts = (matchId: string) => db((d) => d.prepare("SELECT profile_id AS id, amount FROM svara_match_economy_ledger WHERE entry_type = 'svara_winner_payout' AND match_id = ?").all(finance(matchId).scope) as Array<{ id: string; amount: number }>).map((r) => ({ id: r.id, amount: r.amount }))
const chips = (s: any) => Object.values(s.stacks as Record<string, number>).reduce((n, v) => n + v, 0) + (s.removedChips ?? 0) + s.lockedPots.reduce((n: number, p: any) => n + p.amount, 0) + (s.carried ?? []).reduce((n: number, c: any) => n + (c.amount ?? 0), 0)

async function startTable(players: Peer[]): Promise<string> {
  const matchId = (await request(players[0]!, { type: 'create_svara_table', capacity: players.length, entryFee: FEE, entryPercent: 1, startMode: 'auto' })).table.matchId as string
  for (const p of players.slice(1)) await request(p, { type: 'join_svara_table', matchId })
  await wait(`маса ${matchId} започна`, () => stored(matchId)?.state.phase === 'in-progress', 15_000)
  return matchId
}
const admin = await register('adm', 'admin')
const settings = async (method: 'GET' | 'PATCH', body?: Frame) => {
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/admin/settings`, { method, headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, body: await response.json() as any }
}

console.log('\ncheckSvaraBotRulesLiveStage7 — жив локален сървър, активиране само в тестова среда\n')
const mk = async (tag: string, count: number) => { const list: Peer[] = []; for (let i = 0; i < count; i++) list.push(await register(`${tag}${i + 1}`)); for (const p of list) await connect(p); return list }
const A = await mk('A', 2), B = await mk('B', 3), C = await mk('C', 2), D = await mk('D', 2), E = await mk('E', 3)
let matchA = '', matchB = '', matchC = '', matchD = '', matchE = ''

await check('L1: админ API — изключвател и стратегия; невалидно → 400; по подразбиране изключено', async () => {
  const initial = await settings('GET')
  assert.equal(initial.status, 200); assert.equal(initial.body.settings.svaraBotRulesEnabled, false); assert.equal(initial.body.settings.svaraBotStrategy, 'aggressive')
  assert.equal((await settings('PATCH', { svaraBotRulesEnabled: '1' })).status, 400)
  assert.equal((await settings('PATCH', { svaraBotStrategy: 'turbo' })).status, 400)
  assert.equal((await settings('GET')).body.settings.svaraBotRulesEnabled, false, 'невалидна заявка не променя нищо')
  matchA = await startTable(A)
  const s = state(matchA)
  assert.equal(s.rulesVersion, undefined, 'при изключен изключвател мачът е по старите правила')
  for (const key of ['botControlled', 'botSeed', 'botStrategy', 'departures', 'pause', 'decidedWinner']) assert.equal(s[key], undefined, `старо състояние без ${key}`)
})

await check('L2: включване през API — нови мачове по новите правила; започнатите не се променят; изключване → по старите', async () => {
  const on = await settings('PATCH', { svaraBotRulesEnabled: true, svaraBotStrategy: 'normal' })
  assert.equal(on.status, 200); assert.equal(on.body.settings.svaraBotRulesEnabled, true)
  ;[matchB, matchD, matchE] = [await startTable(B), await startTable(D), await startTable(E)]
  for (const id of [matchB, matchD, matchE]) { const s = state(id); assert.equal(s.rulesVersion, 2); assert.equal(s.botStrategy, 'normal'); assert.deepEqual(s.botControlled, []); assert.match(s.botSeed, /^[0-9a-f]{16}$/) }
  assert.equal((await settings('PATCH', { svaraBotStrategy: 'cautious' })).status, 200)
  assert.equal(state(matchB).botStrategy, 'normal', 'промяната на стратегията не засяга започнал мач')
  assert.equal((await settings('PATCH', { svaraBotRulesEnabled: false })).status, 200)
  matchC = await startTable(C)
  assert.equal(state(matchC).rulesVersion, undefined, 'след изключване новите мачове са по старите правила')
  assert.equal(state(matchB).rulesVersion, 2); assert.equal(state(matchA).rulesVersion, undefined, 'започнатите мачове не са променени')
  // snapshot-ите: новите полета само при новите правила
  await wait('snapshot-и на B и A', () => !!lastSnapshot(B[0]!, matchB) && !!lastSnapshot(A[0]!, matchA), 10_000)
  const sb = lastSnapshot(B[0]!, matchB)!, sa = lastSnapshot(A[0]!, matchA)!
  assert(sb.seats.every((x: Frame) => x.botControlled === false) && sb.you.botControlled === false && typeof sb.you.exitForfeitsReward === 'boolean' && sb.pause === null, 'B: нови полета')
  assert(!JSON.stringify(sa).includes('botControlled') && !('pause' in sa) && !('exitForfeitsReward' in sa.you), 'A (старо): без нови полета')
  assert(!JSON.stringify([...B, ...A].flatMap((p) => p.frames)).match(/"(botSeed|botStrategy|botTurn|departures|decidedWinner)"/), 'вътрешните полета не излизат към клиентите')
})

let controlledB = '', controlledD = '', controlledE = ''
const toPeer = (list: Peer[], id: string) => list.find((p) => p.id === id)!
await check('L3a: изтекъл ход → заместване (публично), player_bot_controlled, „Върни се“', async () => {
  await wait('заместване в B, D, E (изтекъл ход)', () => [matchB, matchD, matchE].every((id) => state(id).botControlled.length === 1), 80_000)
  controlledB = state(matchB).botControlled[0]; controlledD = state(matchD).botControlled[0]; controlledE = state(matchE).botControlled[0]
  await wait('snapshot със заместването', () => B.every((p) => lastSnapshot(p, matchB)?.seats.some((s: Frame) => s.playerId === controlledB && s.botControlled === true)), 10_000)
  const own = lastSnapshot(toPeer(B, controlledB), matchB)!
  assert.equal(own.you.botControlled, true)
  assert(B.filter((p) => p.id !== controlledB).every((p) => lastSnapshot(p, matchB)!.you.botControlled === false), 'другите не са заместени')
  assert.equal(await command(toPeer(B, controlledB), matchB, { type: 'look' }), 'player_bot_controlled')
  assert.equal(await command(toPeer(B, controlledB), matchB, { type: 'request-return' }), null)
  await wait('връщане', () => state(matchB).botControlled.length === 0, 10_000)
  assert(B.every((p) => lastSnapshot(p, matchB)!.seats.every((s: Frame) => s.botControlled === false)), 'надписът изчезва за всички')
})

await check('L3b: напускане при трима — разпределяне и пауза (match_paused), [svara-exit]; чиповете се запазват', async () => {
  const toAct = lastSnapshot(B[0]!, matchB)!.toActId as string | null
  const leaver = B.find((p) => p.id !== toAct && p.id !== controlledB) ?? B.find((p) => p.id !== toAct)!
  const other = B.find((p) => p.id !== leaver.id)!
  const before = chips(state(matchB))
  assert.equal(await command(leaver, matchB, { type: 'exit' }), null)
  const s = state(matchB)
  assert.equal(s.departures.length, 1); assert(s.pause, 'има пауза')
  assert.equal(chips(s), before, 'чиповете са запазени')
  await wait('snapshot с пауза', () => !!lastSnapshot(other, matchB)?.pause, 8_000)
  const pause = lastSnapshot(other, matchB)!.pause
  assert.equal(pause.distributions[0].leaverId, leaver.id); assert.equal(pause.distributions[0].transfers.reduce((n: number, t: Frame) => n + t.amount, 0), pause.distributions[0].free)
  assert.equal(await command(other, matchB, { type: 'look' }), 'match_paused')
  await wait('краят на паузата', () => state(matchB).pause === null, 8_000)
  assert(backend.output().includes(`[svara-exit] match=${matchB} leaver=${leaver.id}`), '[svara-exit] в дневника на сървъра')
  assert.equal(finance(matchB).status, 'collected', 'парите още не са изплатени')
})

await check('L3c: край при трима→двама→победител: награда точно веднъж; [svara-bots]; чипове', async () => {
  const active = B.filter((p) => state(matchB).status[p.id] === 'active')
  assert.equal(active.length, 2)
  const [quitter, winner] = [active[0]!, active[1]!]
  assert.equal(await command(quitter, matchB, { type: 'exit' }), null)
  await wait('край на B', () => state(matchB).phase === 'finished', 10_000)
  await wait('изплащане B', () => finance(matchB).status === 'paid', 10_000)
  assert.equal(finance(matchB).winner, winner.id); assert.deepEqual(payouts(matchB), [{ id: winner.id, amount: PRIZE[3]! }])
  assert.deepEqual(B.map((p) => balance(p) - WALLET), B.map((p) => p === winner ? PRIZE[3]! - FEE : -FEE))
  await pause(500)
  assert(backend.output().includes(`[svara-bots] match=${matchB}`), '[svara-bots] при края на мача')
})

await check('L4: победа на бот — пълна награда веднъж, признакът във финансовия ред', async () => {
  const bot = toPeer(D, controlledD), human = D.find((p) => p.id !== controlledD)!
  assert.equal(await command(human, matchD, { type: 'exit' }), null)
  await wait('край на D', () => state(matchD).phase === 'finished', 10_000)
  await wait('изплащане D', () => finance(matchD).status === 'paid', 10_000)
  const f = finance(matchD)
  assert.equal(f.winner, bot.id); assert.equal(f.bot, 1, 'признакът „победител, управляван от бот“')
  assert.equal(state(matchD).decidedWinner.byBot, true)
  assert.deepEqual(payouts(matchD), [{ id: bot.id, amount: PRIZE[2]! }])
  assert.deepEqual(D.map((p) => balance(p) - WALLET), D.map((p) => p === bot ? PRIZE[2]! - FEE : -FEE))
})

await check('L5: аварийно спиране и рестарт при обратно състояние на изключвателя — версиите, заместването, наградите', async () => {
  // E: заместен играч; A: старо правило; C: старо правило. Изключвателят е изключен — включваме го ПРЕДИ рестарта (обратно състояние).
  assert.equal((await settings('PATCH', { svaraBotRulesEnabled: true })).status, 200)
  const beforeE = state(matchE)
  assert.deepEqual(beforeE.botControlled, [controlledE])
  await backend.crash()
  backend = await startIsolatedSvaraBackend(isolated, { extraEnv: env })
  for (const p of peers.filter((x) => x !== admin)) await connect(p)
  assert.equal(state(matchE).rulesVersion, 2); assert.equal(state(matchA).rulesVersion, undefined); assert.equal(state(matchC).rulesVersion, undefined)
  assert.equal(state(matchE).botStrategy, 'normal', 'стратегията е записаната, не настоящата')
  assert.deepEqual(state(matchE).botControlled, [controlledE], 'заместването е запазено')
  assert.equal(finance(matchE).status, 'collected'); assert.equal(payouts(matchE).length, 0, 'без плащане при рестарт')
  await wait('snapshot след рестарт', () => E.every((p) => !!lastSnapshot(p, matchE)), 15_000)
  await request(E[0]!, { type: 'request_svara_table_state', matchId: matchE }).catch(() => {})
  const revision = stored(matchE)!.revision
  await wait('ботът продължава след рестарта', () => stored(matchE)!.revision > revision || state(matchE).phase !== 'in-progress', 40_000)
  assert.equal(state(matchE).phase, 'in-progress')
  assert.equal(chips(state(matchE)), chips(beforeE), 'чиповете са запазени')
  // финал на E: двама напускат → победа за третия (награда веднъж)
  const [q1, q2] = E.filter((p) => p.id !== controlledE)
  assert.equal(await command(q1!, matchE, { type: 'exit' }), null, 'първо напускане в E')
  await wait('край на паузата в E', () => state(matchE).pause === null, 10_000)
  // Ако първото напускане вече е оставило един в играта, мачът е приключил (R51) и второто не е нужно.
  if (state(matchE).phase === 'in-progress') assert.equal(await command(q2!, matchE, { type: 'exit' }), null, 'второ напускане в E')
  await wait('край на E', () => state(matchE).phase === 'finished' && finance(matchE).status === 'paid', 15_000)
  assert.equal(finance(matchE).winner, controlledE); assert.equal(finance(matchE).bot, 1)
  assert.deepEqual(payouts(matchE), [{ id: controlledE, amount: PRIZE[3]! }])
  // старите мачове A и C след рестарта: старата пътека. Докато никой не е играл, старите правила сами са ги довършили (липса на
  // играчи) — тогава се проверява само, че разплащането е цялостно и еднократно; иначе — напускане и награда точно веднъж.
  for (const [list, id] of [[A, matchA], [C, matchC]] as Array<[Peer[], string]>) {
    assert.equal(state(id).rulesVersion, undefined, `${id}: старите правила`)
    if (state(id).phase === 'in-progress') {
      assert.equal(await command(list[1]!, id, { type: 'exit' }), null, `напускане в ${id}`)
      await wait(`край на ${id}`, () => state(id).phase === 'finished' && finance(id).status === 'paid', 15_000)
      assert.equal(finance(id).winner, list[0]!.id)
      assert.deepEqual(payouts(id), [{ id: list[0]!.id, amount: PRIZE[2]! }])
    } else {
      await pause(1500)
      assert(['paid', 'held', 'refunded'].includes(finance(id).status), `${id}: финансов статус ${finance(id).status}`)
      assert(payouts(id).length <= 1, `${id}: най-много едно изплащане`)
      assert(list.every((p) => balance(p) - WALLET >= -FEE && balance(p) - WALLET <= PRIZE[2]! - FEE), `${id}: баланси в допустими граници`)
    }
    assert.equal(finance(id).bot, 0); assert.equal(state(id).departures, undefined, 'старият мач — без нови полета')
  }
})

for (const peer of peers) peer.ws?.terminate()
let stopError: unknown = null
try { await backend.stop() } catch (error) { stopError = error }
await isolated.cleanup()
console.log(`\nSvara bot rules live (Stage 7): ${passed} passed, ${failed} failed`)
if (stopError) console.error(`backend stop: ${String(stopError)}`)
process.exit(failed > 0 || stopError ? 1 : 0)
