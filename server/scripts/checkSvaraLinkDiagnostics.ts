/**
 * checkSvaraLinkDiagnostics.ts — диагностика `[svara-link]` на връзката на участник в мач на Свара (само наблюдение).
 * Истинското лоби (createSvaraLobby) в процеса, с фалшив часовник и временна база; без мрежа. Проверява, че:
 *  [L1] нова връзка на участник в мач → reconnect/snapshot_sent (+ фаза), затваряне на връзка с изглед на масата → disconnect
 *  [L2] приключил мач: нова връзка → snapshot_sent (finished); след изрично затваряне („Към лобито“) → без snapshot и без snapshot_sent
 *  [L3] неуспешни проверки преди да е определен мач (без сесия/достъп/готовност) — без ред и без допълнителни проверки
 *  [L4] без шум: връзка на профил без мач, връзка без изглед на маса → никакъв ред
 *  [L5] приемник, който хвърля, никога не пречи — snapshot-ът пак се доставя и мачът не се променя
 *  [L6] редът няма лични данни (само опаки идентификатори и фиксирани причини)
 *
 * Пускане: cd server && node_modules/.bin/tsx scripts/checkSvaraLinkDiagnostics.ts
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
const { ensureServerDatabaseReady } = await import('../src/db/ensureServerDatabaseReady.js')
const { createSvaraEconomyStore } = await import('../src/db/svaraEconomyStore.js')
const { createSvaraMatchSnapshotStore } = await import('../src/db/svaraMatchSnapshotStore.js')
const { createSvaraLobby } = await import('../src/games/svara/createSvaraLobby.js')
const { createSvaraMatchRuntime } = await import('../src/games/svara/runtime/svaraMatchRuntime.js')
const { SVARA_TEST_ENTRY_FEES } = await import('../src/games/svara/svaraTableCreationOptions.js')
import type { SvaraLinkEvent } from '../src/games/svara/createSvaraLobby.js'

let passed = 0
let failed = 0
async function check(label: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) {
    failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log('\ncheckSvaraLinkDiagnostics\n')

const dir = mkdtempSync(join(tmpdir(), 'svara-link-'))
const dbPath = join(dir, 's.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
for (const fee of SVARA_TEST_ENTRY_FEES) raw.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, ?, ?, ?, ?)').run(fee, 1, fee * 2 * 4 / 5, 1, 2000)
const economy = await createSvaraEconomyStore(dbPath)
const ENTRY = 5_000
const profile = (id: string) => {
  raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?)').run(id, id, id.toLowerCase(), 'human')
  raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, 1_000_000)
}
class Clock {
  time = Date.now() + 3 * 86_400_000
  jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let n = 0; n < 50_000; n++) { const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]; if (!job) break; this.time = Math.max(this.time, job.at); job.active = false; job.callback() }
    this.time = end
  }
}
type Frame = { type: string; [key: string]: any }

async function setup(onLink?: (event: SvaraLinkEvent) => void, options: { recover?: boolean } = {}) {
  const clock = new Clock()
  const store = await createSvaraMatchSnapshotStore(dbPath)
  const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now, botRulesForTests: {} })
  const errors: unknown[] = []
  const progression = { record: () => true, recordedCount: () => 2, liveSince: () => null }
  const lobby = createSvaraLobby({ runtime, clock, hasOtherGameCommitment: () => false, onError: (e: unknown) => { errors.push(e) }, paidEconomy: economy, progression, ...(onLink ? { onLink } : {}) })
  if (options.recover !== false && lobby.initializeRecovery() !== 'ready') throw new Error('лобито не е готово')
  const frames = new Map<string, Frame[]>()
  const sessions = new Map<string, { account: { role: string }; profile: { profileId: string } } | null>()
  const attach = (connId: string, profileId: string, role = 'admin') => {
    sessions.set(connId, { account: { role }, profile: { profileId } })
    frames.set(connId, [])
    lobby.attachConnection(connId, { profileId, getSession: () => sessions.get(connId) ?? null, send: (f: unknown) => frames.get(connId)!.push((typeof f === 'string' ? JSON.parse(f) : f) as Frame) } as never)
  }
  return { clock, store, runtime, lobby, frames, sessions, attach, errors }
}
async function startMatch(tag: string, onLink?: (event: SvaraLinkEvent) => void) {
  const events: SvaraLinkEvent[] = []
  const s = await setup((event) => { events.push(event); onLink?.(event) })
  const A = `${tag}-a`, B = `${tag}-b`
  profile(A); profile(B)
  s.attach(`${A}#1`, A); s.attach(`${B}#1`, B)
  s.lobby.handle(`${A}#1`, { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: ENTRY, entryPercent: 1, startMode: 'auto' } as never)
  const matchId = s.frames.get(`${A}#1`)!.filter((f) => f.type === 'svara_table_updated').pop()!.table.matchId as string
  s.lobby.handle(`${B}#1`, { type: 'join_svara_table', matchId, requestId: randomUUID() } as never)
  return { ...s, A, B, matchId, events }
}
const links = (events: SvaraLinkEvent[], evt: SvaraLinkEvent['evt']) => events.filter((event) => event.evt === evt)

await check('[L1] нова връзка на участник → reconnect/snapshot_sent с фаза; затваряне на връзка с изглед на масата → disconnect', async () => {
  const t = await startMatch('l1')
  try {
    t.clock.advance(25_000)
    t.attach(`${t.A}#2`, t.A)
    t.events.length = 0
    t.lobby.reconnect(`${t.A}#2`)
    const reconnects = links(t.events, 'reconnect')
    assert.equal(reconnects.length, 1)
    assert.deepEqual({ ...reconnects[0]!, profileId: undefined }, { evt: 'reconnect', connectionId: `${t.A}#2`, profileId: undefined, matchId: t.matchId, result: 'snapshot_sent', phase: 'in-progress' })
    assert.equal(reconnects[0]!.profileId, t.A)
    assert.ok(t.frames.get(`${t.A}#2`)!.some((f) => f.type === 'svara_match_snapshot'), 'snapshot не е доставен')
    // връзката с изглед на масата се затваря
    t.events.length = 0
    t.lobby.disconnect(`${t.A}#1`)
    const disconnects = links(t.events, 'disconnect')
    assert.equal(disconnects.length, 1)
    assert.equal(disconnects[0]!.matchId, t.matchId); assert.equal(disconnects[0]!.connectionId, `${t.A}#1`); assert.equal(disconnects[0]!.phase, 'in-progress')
    assert.equal(t.errors.length, 0, t.errors.map(String).join())
  } finally { t.lobby.shutdown(); t.store.close() }
})

await check('[L2] приключил мач: нова връзка → snapshot_sent (finished); след изрично затваряне — без snapshot и без snapshot_sent', async () => {
  const t = await startMatch('l2')
  try {
    t.clock.advance(25_000)
    t.lobby.handle(`${t.B}#1`, { type: 'submit_svara_command', matchId: t.matchId, commandId: randomUUID(), expectedRevision: t.runtime.getMatchRevision(t.matchId), command: { type: 'exit' } } as never)
    t.clock.advance(9_000)
    assert.equal(t.runtime.getPublicTable(t.matchId).phase, 'finished')
    t.attach(`${t.A}#2`, t.A)
    t.events.length = 0
    t.lobby.reconnect(`${t.A}#2`)
    const first = links(t.events, 'reconnect')
    assert.equal(first.length, 1); assert.equal(first[0]!.result, 'snapshot_sent'); assert.equal(first[0]!.phase, 'finished')
    // изрично затваряне на резултата („Към лобито“)
    t.lobby.handle(`${t.A}#2`, { type: 'leave_svara_table', matchId: t.matchId, requestId: randomUUID() } as never)
    t.attach(`${t.A}#3`, t.A)
    t.events.length = 0
    t.lobby.reconnect(`${t.A}#3`)
    assert.equal(t.frames.get(`${t.A}#3`)!.length, 0, 'затвореният резултат не бива да се праща отново')
    assert.equal(links(t.events, 'reconnect').filter((e) => e.result === 'snapshot_sent').length, 0)
  } finally { t.lobby.shutdown(); t.store.close() }
})

await check('[L3] неуспешни проверки преди да е определен мач (без сесия, без достъп, преди готовност) не дават редове и не правят допълнителни проверки', async () => {
  const t = await startMatch('l3')
  try {
    t.attach(`${t.A}#2`, t.A); t.sessions.set(`${t.A}#2`, null) // без сесия
    t.events.length = 0
    t.lobby.reconnect(`${t.A}#2`)
    assert.deepEqual(t.events, [], 'no_session')
    t.attach(`${t.A}#3`, t.A, 'user') // роля без достъп, но участник → продължава (snapshot), без reason
    t.events.length = 0
    t.lobby.reconnect(`${t.A}#3`)
    assert.ok(t.events.every((e) => e.result === 'snapshot_sent'), JSON.stringify(t.events))
  } finally { t.lobby.shutdown(); t.store.close() }
  const events: SvaraLinkEvent[] = []
  const s2 = await setup((event) => events.push(event), { recover: false })
  try {
    profile('l3-x'); s2.attach('x#1', 'l3-x')
    s2.lobby.reconnect('x#1')
    assert.deepEqual(events, [], 'преди готовност')
  } finally { s2.lobby.shutdown(); s2.store.close() }
})

await check('[L4] без шум: профил без мач, връзка без изглед на маса и чакаща маса не дават редове', async () => {
  const t = await startMatch('l4')
  try {
    profile('l4-nomatch'); t.attach('n#1', 'l4-nomatch')
    t.events.length = 0
    t.lobby.reconnect('n#1')
    t.lobby.disconnect('n#1')
    assert.deepEqual(t.events, [], JSON.stringify(t.events))
    // чакаща маса (още не е започнал мач): връзка и затваряне не дават редове
    profile('l4-w1'); t.attach('w#1', 'l4-w1')
    t.lobby.handle('w#1', { type: 'create_svara_table', requestId: randomUUID(), capacity: 4, entryFee: ENTRY, entryPercent: 1, startMode: 'manual' } as never)
    t.attach('w#2', 'l4-w1'); t.events.length = 0
    t.lobby.reconnect('w#2'); t.lobby.disconnect('w#1'); t.lobby.disconnect('w#2')
    assert.deepEqual(t.events, [], 'чакаща маса: ' + JSON.stringify(t.events))
  } finally { t.lobby.shutdown(); t.store.close() }
})

await check('[L5] приемник, който хвърля, не пречи: snapshot се доставя, мачът не се променя, няма грешки в лобито', async () => {
  const t = await startMatch('l5', () => { throw new Error('sink') })
  try {
    t.clock.advance(25_000)
    t.attach(`${t.A}#2`, t.A)
    const revision = t.runtime.getMatchRevision(t.matchId)
    t.lobby.reconnect(`${t.A}#2`)
    t.lobby.disconnect(`${t.A}#1`)
    assert.ok(t.frames.get(`${t.A}#2`)!.some((f) => f.type === 'svara_match_snapshot'))
    assert.equal(t.runtime.getMatchRevision(t.matchId), revision)
    assert.equal(t.errors.length, 0, t.errors.map(String).join())
  } finally { t.lobby.shutdown(); t.store.close() }
})

await check('[L6] редът съдържа само опаки идентификатори, фиксирани причини и фаза (без имена, e-mail, карти, токени)', async () => {
  const t = await startMatch('l6')
  try {
    t.clock.advance(25_000)
    t.attach(`${t.A}#2`, t.A); t.lobby.reconnect(`${t.A}#2`); t.lobby.disconnect(`${t.A}#1`)
    const allowed = new Set(['evt', 'connectionId', 'profileId', 'matchId', 'result', 'reason', 'phase', 'revision'])
    assert.ok(t.events.length >= 2)
    for (const event of t.events) for (const key of Object.keys(event)) assert.ok(allowed.has(key), `непозволено поле: ${key}`)
  } finally { t.lobby.shutdown(); t.store.close() }
})

raw.close()
try { rmSync(dir, { recursive: true, force: true }) } catch { /* без значение */ }
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
