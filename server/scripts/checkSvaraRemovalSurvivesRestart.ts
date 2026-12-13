/**
 * checkSvaraRemovalSurvivesRestart.ts — забраната за отстранен играч оцелява рестарт, ако чакащата маса се възстановява
 * (реална временна SQLite база, БЕЗ нова колона/миграция — списъкът е в snapshot_json на масата).
 *
 *  [1] отстраняване → списъкът е в записа на масата (същата revision, валиден запис)
 *  [2] „рестарт“ (нов store + нов lobby върху същата база) → масата е възстановена, отстраненият пак получава removed_from_table
 *  [3] покана към отстранения и право за сядане — пак отказани след рестарта; друг профил сяда нормално
 *  [4] нова маса на същия създател не наследява забраната
 *  [5] след старта/закриването записът вече няма списък (забраната отпада)
 *
 * Пускане (от server/): npx tsx scripts/checkSvaraRemovalSurvivesRestart.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'

let passed = 0, failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) } else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 800)}`}`) }
}
class Clock implements SvaraClock { time = 1_800_000_000_000; now = () => this.time; schedule = (_c: () => void, _d: number) => () => {}; defer = (c: () => void) => this.schedule(c, 0) }
process.env.SVARA_TEST_ENABLED = '1'
const dir = mkdtempSync(join(tmpdir(), 'svara-removal-restart-'))
const dbPath = join(dir, 'svara.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath)
const economy = await createSvaraEconomyStore(dbPath)
for (const fee of SVARA_TEST_ENTRY_FEES) raw.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(fee, fee * 8 / 5)
const FEE = 8_000
const profile = (id: string) => {
  raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, `Ник ${id}`, id)
  raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 100000').run(id)
}
const rowJson = (matchId: string) => JSON.parse((raw.prepare('SELECT snapshot_json AS j FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { j: string }).j)
const columnsBefore = (raw.prepare("SELECT name FROM pragma_table_info('svara_match_snapshots')").all() as Array<{ name: string }>).map((c) => c.name).join()

async function boot() {
  const store = await createSvaraMatchSnapshotStore(dbPath)
  const lobby = createSvaraLobby({ persistence: store, clock: new Clock(), paidEconomy: economy, hasOtherGameCommitment: () => false,
    getPublicProfile: (id) => ({ displayName: `Ник ${id}`, avatarUrl: null }), getProfileRole: () => 'admin' })
  if (lobby.initializeRecovery() !== 'ready') throw new Error('recovery not ready')
  const frames = new Map<string, any[]>()
  const attach = (id: string) => {
    profile(id)
    const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (f) => frames.get(id)!.push(typeof f === 'string' ? JSON.parse(f) : f) })
  }
  const msg = (id: string, m: Record<string, unknown>) => lobby.handle(id, { requestId: randomUUID(), ...m } as never)
  const lastError = (id: string) => frames.get(id)!.findLast((f) => f.type === 'svara_lobby_error')
  return { store, lobby, attach, msg, lastError }
}

try {
  const first = await boot()
  for (const id of ['h', 'a', 'b']) first.attach(id)
  first.msg('h', { type: 'create_svara_table', capacity: 3, entryFee: FEE, entryPercent: 1, startMode: 'manual', locked: true })
  const m = first.lobby.findCommitment('h')!.matchId
  first.lobby.authorizeTableInvitee(m, 'a'); first.lobby.authorizeTableInvitee(m, 'b')
  first.msg('a', { type: 'join_svara_table', matchId: m }); first.msg('b', { type: 'join_svara_table', matchId: m })
  first.msg('h', { type: 'remove_svara_table_player', matchId: m, targetProfileId: 'a' })
  const stored = first.store.load(m)!
  check('[1] списъкът е в записа на масата; същата revision; валиден запис; без нова колона',
    JSON.stringify(rowJson(m).removedProfileIds) === '["a"]' && stored.revision === rowJson(m).revision && stored.state.phase === 'lobby'
    && (raw.prepare("SELECT name FROM pragma_table_info('svara_match_snapshots')").all() as Array<{ name: string }>).map((c) => c.name).join() === columnsBefore)
  first.lobby.shutdown(); first.store.close()

  console.log('\n[2] Рестарт')
  const second = await boot()
  for (const id of ['h', 'a', 'b', 'c']) second.attach(id)
  check('масата е възстановена (чакаща, създателят и b са седнали)', second.lobby.findCommitment('h')?.matchId === m && second.store.load(m)!.state.seats.slice().sort().join() === 'b,h')
  second.msg('a', { type: 'join_svara_table', matchId: m, seat: 1 })
  check('отстраненият пак получава removed_from_table след рестарта; не е седнал', second.lastError('a')?.code === 'removed_from_table' && second.lobby.findCommitment('a') === null)
  check('[3] право за сядане и покана към отстранения — отказани след рестарта', second.lobby.authorizeTableInvitee(m, 'a') === false
    && !(second.lobby.getInviteTable(m)?.authorizedProfileIds ?? []).includes('a') && (second.lobby.getInviteTable(m)?.removedProfileIds ?? []).includes('a'))
  second.lobby.authorizeTableInvitee(m, 'c')
  second.msg('c', { type: 'join_svara_table', matchId: m, seat: 1 })
  check('друг профил сяда нормално; записът пази списъка и след нова промяна на масата', second.lobby.findCommitment('c')?.matchId === m && JSON.stringify(rowJson(m).removedProfileIds) === '["a"]')

  console.log('\n[4] Друга маса не наследява')
  second.msg('c', { type: 'leave_svara_table', matchId: m })
  second.msg('b', { type: 'leave_svara_table', matchId: m })
  second.msg('h', { type: 'leave_svara_table', matchId: m }) // създателят закрива масата
  check('[5] закритата маса — записът вече няма списък', rowJson(m).removedProfileIds === undefined && rowJson(m).state.phase === 'closed')
  second.msg('h', { type: 'create_svara_table', capacity: 3, entryFee: FEE, entryPercent: 1, startMode: 'manual' })
  const m2 = second.lobby.findCommitment('h')!.matchId
  second.msg('a', { type: 'join_svara_table', matchId: m2, seat: 1 })
  check('нова маса на същия създател → отстраненият по-рано сяда', m2 !== m && second.lobby.findCommitment('a')?.matchId === m2 && rowJson(m2).removedProfileIds === undefined)
  second.lobby.shutdown(); second.store.close()
} finally {
  economy.close(); raw.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
