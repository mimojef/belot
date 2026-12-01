/**
 * checkCampaignRandomTablesUnaffectedReal.ts — изключването на случайните маси
 * от НАЧИСЛЯВАНЕТО на кампанийни единици не променя самите случайни маси.
 *
 * Реален компилиран сървър (dist/index.js + game worker), реални WebSocket
 * играчи, реална опашка, реален мач Белот до край. Три режима със същия ход:
 *   [изключен]  CAMPAIGNS_FEATURE_ENABLED липсва
 *   [частни]    активна кампания САМО за частни маси (по подразбиране)
 *   [случайни]  активна кампания и за случайни маси
 * Сравняват се: достъп/опашка, стая и старт, удържани входове, изплащане,
 * прогрес/опит, видове WebSocket съобщения. Единствената разлика — единиците.
 *
 * За да приключи за минути, резултатът на мача се доближава до края в записания
 * snapshot (сървърът е спрян) — доиграването е от истинския worker.
 *
 *   --skip-build   без tsc/vite build
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'
import { createCampaignAdminStore } from '../server/src/campaigns/campaignAdminStore'
import { createCampaignsStore } from '../server/src/campaigns/campaignsStore'

const root = process.cwd(), STAKE = 5000
const WebSocket = createRequire(join(root, 'server/package.json'))('ws') as any
if (!process.argv.includes('--skip-build')) await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
console.log('Random Belot tables vs campaigns — real backend/worker/WS/SQLite')
type Frame = Record<string, any>
type Mode = 'изключен' | 'частни' | 'случайни'
let passed = 0
const ok = (name: string) => { passed++; console.log(`  ✓ ${name}`) }

async function run(mode: Mode) {
  const isolated = await createIsolatedSvaraRoot(root)
  const env = mode === 'изключен' ? {} : { CAMPAIGNS_FEATURE_ENABLED: '1' }
  let backend: Awaited<ReturnType<typeof startIsolatedSvaraBackend>> | undefined
  const sockets: any[] = []
  const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 10_000 }); try { return fn(d) } finally { d.close() } }
  try {
    backend = await startIsolatedSvaraBackend(isolated, { extraEnv: env })
    db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
    const players: Array<{ id: string; cookie: string; frames: Frame[] }> = []
    for (let i = 0; i < 4; i += 1) {
      const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `rnd-${randomUUID()}@example.test`, password: 'Random1!x', displayName: `R${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
      assert.equal(response.status, 200)
      const id = (await response.json() as any).session.profile.profileId as string
      db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 100000').run(id))
      players.push({ id, cookie: response.headers.getSetCookie()[0]!.split(';')[0]!, frames: [] })
    }
    if (mode !== 'изключен') {
      const admin = await createCampaignAdminStore(isolated.dbFile), campaigns = await createCampaignsStore(isolated.dbFile)
      try {
        const actor = { type: 'admin' as const, profileId: players[0]!.id }
        const saved = admin.saveCampaignConfiguration({ name: 'Кампания', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 86_400_000).toISOString(), unitNameSingular: 'т', unitNamePlural: 'т', giftSenderProfileId: null,
          earnRules: [], packageEarnRules: [], rewardTiers: [{ tierId: null, thresholdUnits: 1000, rewards: [{ rewardType: 'yellow_coins', amount: 1 }] }], ...(mode === 'случайни' ? { tableKinds: { private: true, random: true } } : {}) }, actor)
        assert(saved.ok, JSON.stringify(saved))
        assert(campaigns.activateCampaign(saved.value.campaignId, new Date(), actor).ok)
      } finally { admin.close(); campaigns.close() }
    }
    const balances = () => players.map((p) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(p.id) as { b: number }).b))
    const connect = async () => {
      for (const p of players) {
        const ws = new WebSocket(`ws://127.0.0.1:${backend!.port}/ws`, { headers: { Cookie: p.cookie } })
        sockets.push(ws)
        ws.on('error', () => {})
        const offset = p.frames.length
        ws.on('message', (data: any) => { try { p.frames.push(JSON.parse(data.toString())) } catch { /* ignore */ } })
        await wait('connected', () => p.frames.slice(offset).some((f) => f.type === 'connected'), 10_000)
      }
    }
    await connect()
    for (const [i, p] of players.entries()) { void p; sockets[i]!.send(JSON.stringify({ type: 'join_matchmaking', stake: STAKE })) }
    await wait('match_found за четиримата', () => players.every((p) => p.frames.some((f) => f.type === 'match_found')), 60_000)
    await wait('записана стая', () => db((d) => d.prepare(`SELECT room_id FROM active_room_snapshots WHERE is_active = 1 AND room_status = 'playing'`).get()) !== undefined, 30_000)
    const snapshot = () => db((d) => d.prepare(`SELECT room_id, snapshot_json FROM active_room_snapshots ORDER BY rowid DESC LIMIT 1`).get() as { room_id: string; snapshot_json: string })
    const findConfig = (value: any): any => value?.config?.stakeAmount !== undefined ? value : value?.room !== undefined ? findConfig(value.room) : null
    const roomId = snapshot().room_id
    const queueConfig = findConfig(JSON.parse(snapshot().snapshot_json)).config
    await wait('играта тръгна (worker)', () => players.every((p) => p.frames.some((f) => f.type === 'room_snapshot' && f.game && f.game.authoritativePhase !== undefined)) || players.every((p) => p.frames.filter((f) => f.type === 'room_snapshot').length >= 2), 40_000)
    const debited = balances()
    const frameTypes = [...new Set(players[0]!.frames.map((f) => f.type as string))].filter((t) => /match|room|queue|matchmaking/.test(t)).sort()

    // Спиране → резултатът близо до края → истинският worker доиграва (играчите не се връщат → ботове).
    await backend.stop(); backend = undefined
    db((d) => {
      const row = d.prepare('SELECT snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { snapshot_json: string }
      const value = JSON.parse(row.snapshot_json), room = findConfig(value)
      const state = room.game.authoritativeState
      assert(state?.score?.match, 'няма резултат в snapshot-а')
      state.score.match = { teamA: 149, teamB: 20 }
      d.prepare('UPDATE active_room_snapshots SET snapshot_json = ? WHERE room_id = ?').run(JSON.stringify(value), roomId)
    })
    backend = await startIsolatedSvaraBackend(isolated, { extraEnv: env })
    await wait('мачът приключи', () => db((d) => (d.prepare('SELECT COUNT(*) AS c FROM belot_match_completion_ledger WHERE room_id = ?').get(roomId) as { c: number }).c) === 4, 420_000)
    await wait('изплатено', () => db((d) => (d.prepare(`SELECT COUNT(*) AS c FROM match_economy_ledger WHERE entry_type = 'winner_payout' AND room_id LIKE ?`).get(`${roomId}%`) as { c: number }).c) === 2, 20_000)
    await new Promise((r) => setTimeout(r, 1500))
    const ledger = db((d) => d.prepare('SELECT profile_id, did_win, stake_amount, table_kind, is_guest_trial FROM belot_match_completion_ledger WHERE room_id = ?').all(roomId) as Frame[])
    const winners = new Set(ledger.filter((r) => r.did_win === 1).map((r) => r.profile_id as string))
    const units = db((d) => d.prepare('SELECT profile_id, units_amount FROM campaign_unit_ledger').all() as Array<{ profile_id: string; units_amount: number }>)
    return {
      observed: {
        config: { ...queueConfig, financialTerms: undefined, createdAt: undefined },
        frameTypes,
        debited,
        final: balances().map((b, i) => [winners.has(players[i]!.id), b]).sort(),
        economy: db((d) => d.prepare(`SELECT entry_type, amount, COUNT(*) AS c FROM match_economy_ledger GROUP BY entry_type, amount ORDER BY entry_type, amount`).all()),
        progress: players.map((p) => [winners.has(p.id), db((d) => { const r = d.prepare('SELECT completed_games_count AS c, won_games_count AS w FROM profile_progress WHERE profile_id = ?').get(p.id) as Frame; return [r.c, r.w] })]).sort(),
        completion: ledger.map((r) => [r.did_win, r.stake_amount, r.table_kind, r.is_guest_trial]).sort(),
        heldPayouts: db((d) => (d.prepare('SELECT COUNT(*) AS c FROM belot_held_payouts').get() as { c: number }).c),
      },
      units, winners,
    }
  } catch (error) { console.error((backend?.output() ?? '').slice(-2500)); throw error } finally {
    for (const ws of sockets) ws.terminate()
    if (backend) await backend.stop()
    await isolated.cleanup()
  }
}

const results = {} as Record<Mode, Awaited<ReturnType<typeof run>>>
try {
  for (const mode of ['изключен', 'частни', 'случайни'] as const) {
    results[mode] = await run(mode)
    const o = results[mode].observed
    assert.deepEqual(o.completion.map((r) => r[2]), ['random', 'random', 'random', 'random'], 'трайният вид: случайна (през опашка, worker и рестарт)')
    assert(o.debited.every((b) => b === 100_000 - STAKE), 'входовете са удържани от четиримата')
    assert(o.progress.every(([won, value]) => JSON.stringify(value) === JSON.stringify([1, won ? 1 : 0])), 'прогрес: 1 изигран мач, победа за победителите')
    assert.equal(o.heldPayouts, 0)
    ok(`[${mode}] опашка → стая → worker → рестарт → край: входове, изплащане и прогрес са записани`)
  }
  for (const mode of ['частни', 'случайни'] as const) assert.deepEqual(results[mode].observed, results['изключен'].observed, `режим „${mode}“ се различава от изключен флаг`)
  ok('стая, съобщения, входове, изплащане, икономически журнал и прогрес са ЕДНАКВИ в трите режима')
  assert.deepEqual([results['изключен'].units.length, results['частни'].units.length], [0, 0])
  assert.deepEqual(new Set(results['случайни'].units.map((u) => u.profile_id)), results['случайни'].winners)
  assert(results['случайни'].units.length === 2 && results['случайни'].units.every((u) => u.units_amount === 1))
  ok('единствената разлика — единиците: 0 при изключени случайни маси; 1 за всеки победител при включени')
  console.log(`\n${passed} passed, 0 failed`)
} catch (error) { console.error(error); process.exitCode = 1 }
process.exit()
