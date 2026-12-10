/**
 * checkTournamentInviteExpiryPrecheck.ts — Етап 10.3.
 *
 * expireDuePartnerInvitesAtomically се вика при всяко четене на турнир, на
 * всеки scheduler tick и при WS връзка. Преди: BEGIN IMMEDIATE/COMMIT при всяко
 * извикване, дори без изтекла покана. Сега: read-only pre-check; транзакция само
 * ако има изтекла покана; транзакцията повтаря проверката (атомарност).
 *
 *  [1] без покани: 0 × BEGIN IMMEDIATE за 60 извиквания (преди: 60)
 *  [2] чакаща, още невалидна покана: 0 × BEGIN, поканата остава чакаща
 *  [3] изтекла покана: точно 1 × BEGIN, изтича веднъж (събитие, статус), после 0
 *  [4] обхват по турнир: изтекла покана на друг турнир не отваря транзакция
 *  [5] милисекундна граница: expires_at − 1 ms не изтича, expires_at изтича
 *  [6] повторна проверка в транзакцията: поканата е разрешена от друга връзка
 *      между pre-check-а и BEGIN → не се презаписва като изтекла, няма събитие
 *  [7] същият резултат като преди: броят изтекли = върнатата стойност
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as sqlite from 'node:sqlite'
import { DatabaseSync } from 'node:sqlite'
import { createTournamentEconomyStore } from '../src/db/tournamentEconomyStore.js'
import { createTournamentStore } from '../src/db/tournamentStore.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, details = ''): void {
  if (condition) { passed += 1; console.log(`  ok ${label}`) } else { failed += 1; console.error(`  FAIL ${label}${details ? `: ${details}` : ''}`) }
}

// ─── Брояч на BEGIN IMMEDIATE (всички връзки в процеса) ─────────────────────
const counters = { beginImmediate: 0 }
let beforeBegin: (() => void) | null = null
{
  const proto = (sqlite as unknown as { DatabaseSync: { prototype: { exec: (sql: string) => unknown } } }).DatabaseSync.prototype
  const original = proto.exec
  proto.exec = function (this: unknown, sql: string) {
    if (/^\s*BEGIN IMMEDIATE/i.test(sql)) {
      counters.beginImmediate += 1
      const hook = beforeBegin
      beforeBegin = null
      hook?.()
    }
    return original.call(this, sql)
  }
}

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDir = join(serverRoot, 'database', 'migrations')
async function applyMigrations(database: DatabaseSync): Promise<void> {
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec(`CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`)
  const names = (await readdir(migrationsDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && extname(e.name).toLowerCase() === '.sql').map((e) => e.name).sort((a, b) => a.localeCompare(b, 'en'))
  for (const name of names) {
    const sql = (await readFile(join(migrationsDir, name), 'utf8')).trim()
    if (sql.length === 0) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { database.exec(sql); continue }
    database.exec('BEGIN;')
    try { database.exec(sql); database.prepare('INSERT INTO server_migrations (filename) VALUES (?)').run(name); database.exec('COMMIT;') } catch (error) {
      try { database.exec('ROLLBACK;') } catch { /* keep */ }
      throw new Error(`migration ${name}: ${String(error)}`)
    }
  }
}

const tempDir = await mkdtemp(join(tmpdir(), 'belot-invite-precheck-'))
try {
  const dbPath = join(tempDir, 'economy.sqlite')
  const seed = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
  await applyMigrations(seed)
  const profiles = Array.from({ length: 16 }, () => randomUUID())
  for (const [i, id] of profiles.entries()) {
    seed.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, `P${i}`, `p${i}`)
    seed.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, 1_000_000)
  }
  seed.close()
  const economy = await createTournamentEconomyStore(dbPath)
  const tournaments = await createTournamentStore(dbPath)
  const mk = (creator: string, name: string) => {
    const r = tournaments.createTournament({ name, creatorProfileId: creator, visibility: 'public', entryFee: 5_000, startMode: 'fill', playerCapacity: 16 })
    if (!r.ok) throw new Error(`tournament: ${r.reason}`)
    return r.tournament.tournamentId
  }
  const t1 = mk(profiles[14]!, 'T1')
  const t2 = mk(profiles[15]!, 'T2')
  const [a, b, c, d, e, f, g, h, i2, j2, k, l, m, n] = profiles as string[] as [string, string, string, string, string, string, string, string, string, string, string, string, string, string]
  const view = new DatabaseSync(dbPath)
  view.exec('PRAGMA busy_timeout = 5000')
  const q = <T>(sql: string, ...p: unknown[]) => view.prepare(sql).all(...(p as never[])) as T[]
  const inviteStatus = (id: string) => q<{ status: string }>('SELECT status FROM tournament_partner_invites WHERE invite_id = ?', id)[0]?.status
  const expiredEvents = (id: string) => q<{ n: number }>(`SELECT COUNT(*) n FROM tournament_events WHERE event_type = 'partner_invite_expired' AND payload_json LIKE ?`, `%${id}%`)[0]!.n
  const expiresAt = (id: string) => q<{ expires_at: string }>('SELECT expires_at FROM tournament_partner_invites WHERE invite_id = ?', id)[0]!.expires_at
  const setExpiry = (id: string, ms: number) => {
    const raw = expiresAt(id)
    const iso = new Date(ms).toISOString()
    view.prepare('UPDATE tournament_partner_invites SET expires_at = ? WHERE invite_id = ?').run(raw.includes('T') ? iso : iso.replace('T', ' ').replace(/\.\d+Z$/, ''), id)
  }
  const invite = (tournamentId: string, inviter: string, invitee: string): string => {
    const r = economy.createPartnerInviteAtomically(tournamentId, inviter, invitee)
    if (!r.ok) throw new Error(`invite: ${r.reason}`)
    return r.invite.inviteId
  }
  const callsOfAllKinds = (): void => {
    economy.expireDuePartnerInvitesAtomically()
    economy.expireDuePartnerInvitesAtomically(t1)
    economy.countReservedPendingPlaces(t1)
    economy.countReservedPendingPlaces(t2)
    economy.listUndismissedPendingPartnerInvitesForProfile(a)
    economy.getOutgoingPendingInviteForProfile(t1, a)
  }

  console.log('\n[1] no invites at all')
  {
    const before = counters.beginImmediate
    for (let x = 0; x < 10; x += 1) callsOfAllKinds()
    check('60 calls → 0 BEGIN IMMEDIATE (before: 60)', counters.beginImmediate - before === 0, String(counters.beginImmediate - before))
  }

  console.log('\n[2] a pending, not yet due invite')
  const pending = invite(t1, a, b)
  {
    const before = counters.beginImmediate
    for (let x = 0; x < 5; x += 1) callsOfAllKinds()
    check('30 calls → 0 BEGIN IMMEDIATE', counters.beginImmediate - before === 0, String(counters.beginImmediate - before))
    check('the invite is still pending', inviteStatus(pending) === 'pending')
  }

  console.log('\n[3] a due invite expires exactly once (atomically)')
  const due = invite(t1, c, d)
  setExpiry(due, Date.now() - 60_000)
  {
    const before = counters.beginImmediate
    const expired = economy.expireDuePartnerInvitesAtomically()
    check('returns 1 and opens exactly one transaction', expired === 1 && counters.beginImmediate - before === 1, `${expired}/${counters.beginImmediate - before}`)
    check('status expired + exactly one event', inviteStatus(due) === 'expired' && expiredEvents(due) === 1)
    check('the other (not due) invite is untouched', inviteStatus(pending) === 'pending')
    const mid = counters.beginImmediate
    for (let x = 0; x < 5; x += 1) callsOfAllKinds()
    check('afterwards: 0 BEGIN IMMEDIATE and no second expiry', counters.beginImmediate === mid && expiredEvents(due) === 1)
  }

  console.log('\n[4] tournament scope')
  const dueT2 = invite(t2, e, f)
  setExpiry(dueT2, Date.now() - 60_000)
  {
    const before = counters.beginImmediate
    check('call scoped to T1 does not open a transaction for the due invite of T2', economy.expireDuePartnerInvitesAtomically(t1) === 0 && counters.beginImmediate === before && inviteStatus(dueT2) === 'pending')
    check('call scoped to T2 expires it (1 transaction)', economy.expireDuePartnerInvitesAtomically(t2) === 1 && counters.beginImmediate === before + 1 && inviteStatus(dueT2) === 'expired')
  }

  console.log('\n[5] millisecond boundary')
  const edge = invite(t1, g, h)
  const edgeAt = Date.now() + 120_000
  setExpiry(edge, edgeAt)
  {
    const before = counters.beginImmediate
    check('expires_at − 1 ms: not expired, no transaction', economy.expireDuePartnerInvitesAtomically(undefined, new Date(edgeAt - 1)) === 0 && counters.beginImmediate === before && inviteStatus(edge) === 'pending')
    check('expires_at: expired (1 transaction)', economy.expireDuePartnerInvitesAtomically(undefined, new Date(edgeAt)) === 1 && counters.beginImmediate === before + 1 && inviteStatus(edge) === 'expired')
  }

  console.log('\n[6] the check is repeated inside the transaction')
  const raced = invite(t1, i2, j2)
  setExpiry(raced, Date.now() - 60_000)
  {
    // между pre-check-а (вижда изтекла покана) и BEGIN IMMEDIATE друга връзка я разрешава
    beforeBegin = () => { view.prepare(`UPDATE tournament_partner_invites SET status = 'cancelled', responded_at = CURRENT_TIMESTAMP WHERE invite_id = ?`).run(raced) }
    const result = economy.expireDuePartnerInvitesAtomically()
    check('returns 0: the invite was resolved by someone else', result === 0, String(result))
    check('status stays as resolved by the other connection (not overwritten as expired)', inviteStatus(raced) === 'cancelled' && expiredEvents(raced) === 0, `${inviteStatus(raced)}/${expiredEvents(raced)}`)
    check('no open transaction left, store usable', economy.expireDuePartnerInvitesAtomically() === 0)
  }

  console.log('\n[7] several due invites in one transaction')
  const many = [invite(t1, k, l), invite(t2, m, n)]
  for (const id of many) setExpiry(id, Date.now() - 1_000)
  {
    const before = counters.beginImmediate
    const expired = economy.expireDuePartnerInvitesAtomically()
    check('both expire in ONE transaction, return value = number expired', expired === 2 && counters.beginImmediate - before === 1 && many.every((id) => inviteStatus(id) === 'expired' && expiredEvents(id) === 1), `${expired}/${counters.beginImmediate - before}`)
  }
  view.close()
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed > 0 ? 1 : 0
