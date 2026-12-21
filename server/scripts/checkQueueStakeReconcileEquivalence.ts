/**
 * checkQueueStakeReconcileEquivalence.ts — ДОКАЗАТЕЛСТВО за финансова
 * еквивалентност на оптимизирания (бърз път) reconcile на queue залозите с
 * пълния скан (еталон: стратегия 'full-scan' = логиката от Етап 3Б.1 +
 * корекцията 45f18701, непроменена класификация).
 *
 * ЕТАЛОН (независим): ЗАМРАЗЕНОТО копие на matchEconomyStore.ts от production
 * d666871d — scripts/fixtures/referenceMatchEconomyStore.d666871d.ts (без общ код
 * с новия бърз път; пинната sha256 в [0]). Допълнително се сверява и вътрешната
 * стратегия 'full-scan' (рефакторираният fallback) със същия еталон.
 *
 * Реален matchEconomyStore върху ВРЕМЕННИ бази (пълният migration runner, без
 * sqlite_stat1). Всеки сценарий се строи ВЕДНЪЖ и се копира в три идентични
 * бази: еталон (d666871d), 'full-scan' и 'auto'. Сравняват се:
 *   - точните броячи (и 9-те), списъците със случаи за преглед (пълни детайли),
 *     refunded/refundFailed/inActiveRoom/consumed;
 *   - КРАЙНОТО СЪСТОЯНИЕ на ledger-а и портфейлите (кой точно е върнат и колко);
 *   - повторен старт (идемпотентност).
 *
 *  [0] Автентичност на еталона (sha256 на оригинала, без import-ите)
 *  [1] Гранични случаи около epoch, липсващи връзки, изтрити профили, активни
 *      маси, върнати/изплатени входове, scope граници, провал на refund
 *  [2] Диференциален тест: стотици случайни сценарии (seed → детерминистично)
 *  [3] Голям обем (десетки хиляди реда) — същата проверка
 *  [4] Fallback: при грешка в бързия път резултатът е на пълния скан
 *  [5] Ограничен кеш само за стартовата операция (помощник + свързване)
 *  [6] Планове: покриващи индекси, без заявка по профил/пълен скан на таблицата
 *
 * Пускане: npx tsx scripts/checkQueueStakeReconcileEquivalence.ts
 * Променливи: EQUIV_RANDOM_SCENARIOS (по подразбиране 250), EQUIV_BIG_SCOPES (30000)
 */

import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createMatchEconomyStore as createReferenceMatchEconomyStore } from './fixtures/referenceMatchEconomyStore.d666871d.js'
import {
  createMatchEconomyStore,
  MATCHMAKING_STAKE_BINDINGS_MIGRATION,
  QUEUE_STAKE_BOUND_ROWIDS_SQL,
  QUEUE_STAKE_NULL_PROFILE_ROWIDS_SQL,
  QUEUE_STAKE_RECONCILE_DETAIL_BY_ROWID_SQL,
  QUEUE_STAKE_RECONCILE_POST_EPOCH_SQL,
  QUEUE_STAKE_RECONCILE_SELECT_SQL,
  QUEUE_STAKE_UNBOUND_INPUT_COUNTS_SQL,
  type QueueStakeReconciliationReport,
} from '../src/db/matchEconomyStore.js'
import {
  QUEUE_STAKE_RECONCILE_CACHE_KIB,
  STARTUP_SQLITE_CACHE_HARD_CAP_KIB,
  withBoundedSqliteCache,
} from '../src/db/startupSqliteCache.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed++
    console.log(`  PASS  ${label}`)
  } else {
    failed++
    console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 1500)}`}`)
  }
}

const REFERENCE_ORIGINAL_SHA256 = '674db665697ad7011d99b4565f25e8cd1e5f1584f0a4987ef9bb68a4f2964496'
const EPOCH = '2026-11-26 10:00:00'
const STAKE = 5_000
const START_BALANCE = 100_000

// ─── помощници ──────────────────────────────────────────────────────────────
type ActiveRooms = Array<{ roomId: string; queueStakes: Array<{ queueScope: string; profileId: string }> }>

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shiftTime(base: string, seconds: number): string {
  const ms = Date.parse(base.replace(' ', 'T') + 'Z') + seconds * 1000
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

class Builder {
  readonly db: DatabaseSync
  private n = 0
  private readonly profiles = new Set<string>()
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA foreign_keys = ON;')
  }
  profile(id: string): void {
    if (this.profiles.has(id)) return
    this.profiles.add(id)
    this.db.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, id, id)
    this.db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, START_BALANCE)
  }
  ledger(scope: string, profileId: string | null, type: 'stake_debit' | 'stake_refund' | 'winner_payout', createdAt: string, snapshot: string | null = null): void {
    if (profileId !== null) this.profile(profileId)
    this.db.prepare('INSERT INTO match_economy_ledger (ledger_id, room_id, profile_id, deleted_profile_id_snapshot, entry_type, amount, balance_after, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(`l${this.n++}`, scope, profileId, snapshot, type, type === 'winner_payout' ? STAKE * 2 : STAKE, START_BALANCE, createdAt)
  }
  bind(scope: string, profileId: string, roomId: string): void {
    this.profile(profileId)
    this.db.prepare('INSERT OR IGNORE INTO matchmaking_stake_bindings (queue_scope, profile_id, room_id) VALUES (?,?,?)').run(scope, profileId, roomId)
  }
  completion(roomId: string, profileId: string, version = 1): void {
    this.profile(profileId)
    this.db.prepare('INSERT OR IGNORE INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at) VALUES (?,?,?,?,?,?,?)')
      .run(`${roomId}:v${version}`, profileId, roomId, 'A', 0, STAKE, '2026-12-01 13:00:00')
  }
  failRefundFor(scope: string): void {
    this.db.exec(`CREATE TRIGGER fail_refund_${this.n++} BEFORE INSERT ON match_economy_ledger WHEN NEW.entry_type = 'stake_refund' AND NEW.room_id = '${scope}' BEGIN SELECT RAISE(ABORT, 'simulated'); END;`)
  }
  setEpoch(epoch: string | null): void {
    if (epoch === null) this.db.prepare('DELETE FROM server_migrations WHERE filename = ?').run(MATCHMAKING_STAKE_BINDINGS_MIGRATION)
    else this.db.prepare('UPDATE server_migrations SET applied_at = ? WHERE filename = ?').run(epoch, MATCHMAKING_STAKE_BINDINGS_MIGRATION)
  }
  close(): void {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);') } catch { /* ignore */ }
    this.db.close()
  }
}

type RunOutput = {
  report: QueueStakeReconciliationReport
  second: QueueStakeReconciliationReport
  ledger: string[]
  wallets: string[]
}

/** Оригиналният доклад (d666871d) → общия формат: броячите се извеждат от списъците му. */
function normalizeReference(raw: unknown): QueueStakeReconciliationReport {
  const r = raw as Record<string, any>
  if (r.counts !== undefined || r.timings !== undefined) throw new Error('еталонът не е оригиналният код от d666871d')
  const by = (reason: string) => r.ambiguous.filter((i: { reason: string }) => i.reason === reason).length
  const counts = {
    refunded: r.refunded.length, inActiveRoom: r.inActiveRoom.length, consumed: r.consumedByCompletedMatch.length, refundFailed: r.refundFailed.length,
    ambiguous: r.ambiguous.length, preTracking: by('pre-tracking-debit'), noEpoch: by('no-tracking-epoch'), boundRoomMissing: by('bound-room-missing-without-completion'), deletedProfile: by('deleted-profile'),
  }
  const classified = counts.refunded + counts.refundFailed + counts.inActiveRoom + counts.consumed + counts.ambiguous
  return { ...r, counts, timings: { strategy: 'full-scan', queryMs: 0, refundMs: 0, totalMs: 0, detailedRows: classified, cacheKiB: null, fallbackReason: null } } as QueueStakeReconciliationReport
}

async function runOn(path: string, strategy: 'auto' | 'full-scan' | 'reference', activeRooms: ActiveRooms): Promise<RunOutput> {
  const isReference = strategy === 'reference'
  const store = isReference ? await createReferenceMatchEconomyStore(path) : await createMatchEconomyStore(path)
  const call = () => isReference
    ? normalizeReference(store.reconcileOrphanedQueueStakes({ activeRooms }))
    : (store as Awaited<ReturnType<typeof createMatchEconomyStore>>).reconcileOrphanedQueueStakes({ activeRooms, strategy: strategy as 'auto' | 'full-scan' })
  const report = call()
  const second = call()
  store.close()
  const raw = new DatabaseSync(path)
  const ledger = (raw.prepare('SELECT room_id, profile_id, entry_type, amount, balance_after FROM match_economy_ledger ORDER BY room_id, profile_id, entry_type').all() as Array<Record<string, unknown>>)
    .map((row) => JSON.stringify([row.room_id, row.profile_id, row.entry_type, row.amount, row.balance_after]))
  const wallets = (raw.prepare('SELECT profile_id, yellow_coins_balance FROM profile_wallets ORDER BY profile_id').all() as Array<Record<string, unknown>>)
    .map((row) => JSON.stringify([row.profile_id, row.yellow_coins_balance]))
  raw.close()
  return { report, second, ledger, wallets }
}

const itemKey = (i: { queueScope: string; profileId: string | null; amount: number; debitedAt: string; reason?: string; kind?: string }) =>
  JSON.stringify([i.debitedAt, i.queueScope, i.profileId, i.amount, i.reason ?? null, i.kind ?? null])
const sortedKeys = (items: Array<Parameters<typeof itemKey>[0]>) => items.map(itemKey).sort()
const isNonDecreasing = (items: Array<{ queueScope: string; debitedAt: string }>) =>
  items.every((item, i) => i === 0 || items[i - 1]!.debitedAt < item.debitedAt || (items[i - 1]!.debitedAt === item.debitedAt && items[i - 1]!.queueScope <= item.queueScope))

type Comparison = { equal: boolean; problems: string[]; fastPathUsed: boolean }

function compareOutputs(full: RunOutput, fast: RunOutput, expectFastPath: boolean): Comparison {
  const problems: string[] = []
  const eq = (name: string, a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${name}: full=${JSON.stringify(a).slice(0, 300)} fast=${JSON.stringify(b).slice(0, 300)}`) }
  for (const [label, a, b] of [['first', full.report, fast.report], ['second', full.second, fast.second]] as const) {
    eq(`${label}.trackingEpoch`, a.trackingEpoch, b.trackingEpoch)
    eq(`${label}.counts`, a.counts, b.counts)
    eq(`${label}.refunded`, sortedKeys(a.refunded), sortedKeys(b.refunded))
    eq(`${label}.refundFailed`, sortedKeys(a.refundFailed), sortedKeys(b.refundFailed))
    eq(`${label}.inActiveRoom`, sortedKeys(a.inActiveRoom), sortedKeys(b.inActiveRoom))
    eq(`${label}.consumed`, sortedKeys(a.consumedByCompletedMatch), sortedKeys(b.consumedByCompletedMatch))
    // случаите за преглед (всичко без исторически pre-tracking) — пълни детайли и в двата
    eq(`${label}.ambiguous(non-pre-tracking)`, sortedKeys(a.ambiguous.filter((i) => i.reason !== 'pre-tracking-debit')), sortedKeys(b.ambiguous.filter((i) => i.reason !== 'pre-tracking-debit')))
    if (a.ambiguous.filter((i) => i.reason === 'pre-tracking-debit').length !== a.counts.preTracking) problems.push(`${label}.full pre-tracking items != counter`)
    // вътрешна съгласуваност на броячите
    for (const [name, rep] of [['full', a], ['fast', b]] as const) {
      const c = rep.counts
      if (c.ambiguous !== c.preTracking + c.noEpoch + c.boundRoomMissing + c.deletedProfile) problems.push(`${label}.${name}.ambiguous != sum(reasons)`)
      if (c.refunded !== rep.refunded.length || c.refundFailed !== rep.refundFailed.length || c.inActiveRoom !== rep.inActiveRoom.length || c.consumed !== rep.consumedByCompletedMatch.length) problems.push(`${label}.${name}.counts != list lengths`)
    }
    // редът на изпълнение на refund-ите е по (created_at, room_id), както в еталона
    if (!isNonDecreasing(b.refunded) || !isNonDecreasing(b.refundFailed)) problems.push(`${label}.fast refunds not ordered by (created_at, scope)`)
  }
  eq('ledger (крайно състояние)', full.ledger, fast.ledger)
  eq('wallets (крайно състояние)', full.wallets, fast.wallets)
  const used = fast.report.timings.strategy === 'fast-path'
  if (expectFastPath && (!used || fast.report.timings.fallbackReason !== null)) problems.push(`очакван бърз път, но strategy=${fast.report.timings.strategy} fallback=${fast.report.timings.fallbackReason}`)
  return { equal: problems.length === 0, problems, fastPathUsed: used }
}

/** full = ЕТАЛОНЪТ от d666871d; fast = 'auto'; internal = вътрешният 'full-scan' (fallback). Всички се сравняват с еталона. */
async function runScenario(dir: string, template: string, name: string, build: (b: Builder) => ActiveRooms, expectFastPath = true): Promise<{ cmp: Comparison; full: RunOutput; fast: RunOutput }> {
  const a = join(dir, `${name}-full.sqlite`)
  const b = join(dir, `${name}-fast.sqlite`)
  const c = join(dir, `${name}-internal.sqlite`)
  copyFileSync(template, a)
  const builder = new Builder(a)
  const activeRooms = build(builder)
  builder.close()
  copyFileSync(a, b)
  copyFileSync(a, c)
  const full = await runOn(a, 'reference', activeRooms)
  const fast = await runOn(b, 'auto', activeRooms)
  const internal = await runOn(c, 'full-scan', activeRooms)
  const cmp = compareOutputs(full, fast, expectFastPath)
  const cmpInternal = compareOutputs(full, internal, false)
  return {
    cmp: { equal: cmp.equal && cmpInternal.equal, fastPathUsed: cmp.fastPathUsed, problems: [...cmp.problems, ...cmpInternal.problems.map((p) => `[internal full-scan] ${p}`)] },
    full,
    fast,
  }
}

// ─── сценарии ────────────────────────────────────────────────────────────────
const T_BEFORE = shiftTime(EPOCH, -1)
const T_SAME = EPOCH
const T_AFTER = shiftTime(EPOCH, 1)
const T_FAR_PAST = '2026-03-01 08:00:00'
const T_FAR_FUTURE = '2026-12-20 08:00:00'

function randomScenario(seed: number): (b: Builder) => ActiveRooms {
  return (b) => {
    const rnd = mulberry32(seed)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!
    const chance = (p: number) => rnd() < p
    const profiles = Array.from({ length: 12 }, (_, i) => `rp-${i}`)
    const times = [T_FAR_PAST, T_BEFORE, T_SAME, T_AFTER, T_FAR_FUTURE, shiftTime(EPOCH, -3600), shiftTime(EPOCH, 3600)]
    b.setEpoch(chance(0.08) ? null : EPOCH)
    const activeRooms: ActiveRooms = []
    const activeRoomIds = new Set<string>()
    const keys: Array<{ queueScope: string; profileId: string }> = []
    const scopes = 30 + Math.floor(rnd() * 90)
    for (let i = 0; i < scopes; i++) {
      const scope = `queue:s${seed}-${i}`
      const profile = pick(profiles)
      const createdAt = pick(times)
      const kind = pick(['plain', 'plain', 'plain', 'plain', 'refunded', 'paid', 'both', 'null', 'null-settled', 'shared', 'weird'] as const)
      if (kind === 'weird') {
        const weird = pick(['queue;x', 'queue', 'queueX', 'rm-1:v2', 'queue:', 'queue9'])
        b.ledger(`${weird}${i}`, profile, 'stake_debit', createdAt)
        continue
      }
      if (kind === 'null' || kind === 'null-settled') {
        b.ledger(scope, null, 'stake_debit', createdAt, `gone-${i}`)
        if (kind === 'null-settled') b.ledger(scope, null, 'stake_refund', shiftTime(createdAt, 5))
        if (chance(0.15)) b.ledger(scope, null, 'stake_debit', shiftTime(createdAt, 1), `gone2-${i}`) // втори NULL ред на същия scope
        continue
      }
      b.ledger(scope, profile, 'stake_debit', createdAt)
      if (kind === 'refunded' || kind === 'both') b.ledger(scope, profile, 'stake_refund', shiftTime(createdAt, 5))
      if (kind === 'paid' || kind === 'both') b.ledger(scope, profile, 'winner_payout', shiftTime(createdAt, 9))
      let other: string | null = null
      if (kind === 'shared') {
        other = pick(profiles.filter((p) => p !== profile))
        b.ledger(scope, other, 'stake_debit', pick(times))
      }
      const room = `room-${seed}-${i}`
      const bound = pick(['none', 'none', 'none', 'bound', 'bound', 'bound-completed', 'bound-completed-other', 'bound-completed-otherroom', 'bound-other-profile'] as const)
      if (bound !== 'none') {
        b.bind(scope, bound === 'bound-other-profile' ? pick(profiles.filter((p) => p !== profile)) : profile, room)
        if (bound === 'bound-completed') b.completion(room, profile)
        if (bound === 'bound-completed-other') b.completion(room, pick(profiles.filter((p) => p !== profile)))
        if (bound === 'bound-completed-otherroom') b.completion(`${room}-x`, profile)
        if (other !== null && chance(0.5)) b.bind(scope, other, `${room}-o`)
        if (chance(0.4)) { activeRoomIds.add(room) }
      }
      if (chance(0.15)) keys.push({ queueScope: scope, profileId: profile })
      if (chance(0.03)) keys.push({ queueScope: `queue:ghost-${seed}-${i}`, profileId: profile }) // ключ без ledger ред
      if (chance(0.04)) b.failRefundFor(scope)
    }
    for (const roomId of activeRoomIds) activeRooms.push({ roomId, queueStakes: [] })
    // активни маси с ключове (с и без връзка)
    while (keys.length > 0) {
      const chunk = keys.splice(0, 1 + Math.floor(rnd() * 3))
      activeRooms.push({ roomId: `active-keyed-${activeRooms.length}`, queueStakes: chunk })
    }
    return activeRooms
  }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'queue-reconcile-equivalence-'))
  try {
    const template = join(dir, 'template.sqlite')
    await ensureServerDatabaseReady({ databaseFilePathOverride: template })
    console.log('шаблонът е готов (пълният migration runner, без sqlite_stat1)')

    // ─── [0] автентичност на еталона ───────────────────────────────────────
    console.log('\n[0] Автентичност на независимия еталон (d666871d)')
    {
      const fixture = readFileSync(join(import.meta.dirname, 'fixtures/referenceMatchEconomyStore.d666871d.ts'), 'utf8').replace(/\r\n/g, '\n')
      const body = fixture.slice(fixture.indexOf('*/\n') + 3)
      const restored = body.replace(/from '\.\.\/\.\.\/src\/db\//g, "from './").replace(/from '\.\.\/\.\.\/src\//g, "from '../")
      const sha = createHash('sha256').update(restored).digest('hex')
      check('еталонът е точното копие на matchEconomyStore.ts от d666871d (sha256 без import пътищата)', sha === REFERENCE_ORIGINAL_SHA256, sha)
      check('еталонът няма новия код (counts/timings/бърз път)', !/withBoundedSqliteCache|planQueueStakesFastPath|QueueStakeReconciliationCounts|QUEUE_STAKE_RECONCILE_POST_EPOCH_SQL/.test(body))
    }

    // ─── [1] гранични случаи ───────────────────────────────────────────────
    console.log('\n[1] Гранични случаи (всеки се сравнява с еталона И има изрични очаквания)')
    {
      const edge = await runScenario(dir, template, 'edge', (b) => {
        b.setEpoch(EPOCH)
        // около epoch — без връзка, съществуващ профил
        b.ledger('queue:e-before', 'pa', 'stake_debit', T_BEFORE)      // преди → pre-tracking
        b.ledger('queue:e-same', 'pb', 'stake_debit', T_SAME)          // равно → pre-tracking (строго „след“)
        b.ledger('queue:e-after', 'pc', 'stake_debit', T_AFTER)        // след → доказано осиротял → refund
        b.ledger('queue:e-far-past', 'pd', 'stake_debit', T_FAR_PAST)
        b.ledger('queue:e-far-future', 'pe', 'stake_debit', T_FAR_FUTURE) // refund
        // изтрит профил (NULL) преди и след epoch — винаги за преглед, никога refund
        b.ledger('queue:d-before', null, 'stake_debit', T_BEFORE, 'gone-1')
        b.ledger('queue:d-after', null, 'stake_debit', T_AFTER, 'gone-2')
        b.ledger('queue:d-settled', null, 'stake_debit', T_FAR_PAST, 'gone-3')
        b.ledger('queue:d-settled', null, 'stake_refund', T_FAR_PAST)  // върнат → изключен
        // липсваща връзка срещу връзка на друг профил
        b.ledger('queue:x-otherbind', 'pf', 'stake_debit', T_AFTER)    // връзка е на друг → за pf е непривързан → refund
        b.bind('queue:x-otherbind', 'pg', 'room-xo')
        // привързани: към активна, към липсваща без завършен мач, със завършен, преди epoch
        b.ledger('queue:b-active', 'ph', 'stake_debit', T_AFTER); b.bind('queue:b-active', 'ph', 'room-live')
        b.ledger('queue:b-missing', 'pi', 'stake_debit', T_AFTER); b.bind('queue:b-missing', 'pi', 'room-gone')
        b.ledger('queue:b-done', 'pj', 'stake_debit', T_AFTER); b.bind('queue:b-done', 'pj', 'room-done'); b.completion('room-done', 'pj')
        b.ledger('queue:b-pre-missing', 'pk', 'stake_debit', T_FAR_PAST); b.bind('queue:b-pre-missing', 'pk', 'room-gone2')
        b.ledger('queue:b-pre-done', 'pl', 'stake_debit', T_BEFORE); b.bind('queue:b-pre-done', 'pl', 'room-done2'); b.completion('room-done2', 'pl')
        b.ledger('queue:b-pre-live', 'pm', 'stake_debit', T_FAR_PAST); b.bind('queue:b-pre-live', 'pm', 'room-live2')
        // активни ключове без връзка: преди и след epoch, и със settled дебит
        b.ledger('queue:k-pre', 'pn', 'stake_debit', T_FAR_PAST)       // в активна маса → inActiveRoom (НЕ pre-tracking)
        b.ledger('queue:k-post', 'po', 'stake_debit', T_AFTER)         // в активна маса → inActiveRoom (НЕ refund)
        b.ledger('queue:k-settled', 'pp', 'stake_debit', T_AFTER); b.ledger('queue:k-settled', 'pp', 'stake_refund', T_AFTER) // върнат → изключен
        // изплатен / не-queue scope-ове
        b.ledger('queue:paid', 'pq', 'stake_debit', T_AFTER); b.ledger('queue:paid', 'pq', 'winner_payout', T_AFTER)
        for (const weird of ['queue;edge', 'queue', 'queueX', 'room-1:v3', 'queue9']) b.ledger(weird, 'pr', 'stake_debit', T_AFTER)
        b.ledger('queue:', 'ps', 'stake_debit', T_AFTER)               // най-ниската граница на диапазона
        // провал на refund за един осиротял и успех за друг
        b.ledger('queue:fail-me', 'pt', 'stake_debit', T_AFTER); b.failRefundFor('queue:fail-me')
        b.ledger('queue:ok-me', 'pu', 'stake_debit', T_AFTER)
        return [
          { roomId: 'room-live', queueStakes: [] },
          { roomId: 'room-live2', queueStakes: [] },
          { roomId: 'room-keyed', queueStakes: [{ queueScope: 'queue:k-pre', profileId: 'pn' }, { queueScope: 'queue:k-post', profileId: 'po' }, { queueScope: 'queue:k-settled', profileId: 'pp' }, { queueScope: 'queue:ghost', profileId: 'pv' }] },
        ]
      })
      check('еталон и бърз път: идентични доклади и крайно състояние', edge.cmp.equal, edge.cmp.problems)
      const c = edge.fast.report.counts
      const refundedScopes = edge.fast.report.refunded.map((i) => i.queueScope).sort()
      check('refund точно за доказано осиротелите (след epoch, без връзка, не в активна маса)',
        JSON.stringify(refundedScopes) === JSON.stringify(['queue:', 'queue:e-after', 'queue:e-far-future', 'queue:ok-me', 'queue:x-otherbind']), refundedScopes)
      check('„равно на epoch“ и „преди epoch“ НЕ се връщат (строго „след“)', !refundedScopes.includes('queue:e-same') && !refundedScopes.includes('queue:e-before') && !refundedScopes.includes('queue:e-far-past'))
      check('провалилият се refund е в refundFailed (не е частично върнат)', edge.fast.report.refundFailed.map((i) => i.queueScope).join() === 'queue:fail-me' && edge.fast.report.counts.refundFailed === 1)
      check('pre-tracking: точен брой (before, same, far-past) без активния ключ k-pre', c.preTracking === 3, c)
      check('изтрит профил: преди И след epoch са в случаите за преглед с детайли (settled — изключен)', c.deletedProfile === 2 && edge.fast.report.ambiguous.filter((i) => i.reason === 'deleted-profile').map((i) => i.queueScope).sort().join() === 'queue:d-after,queue:d-before')
      check('привързан към липсваща маса без завършен мач (преди и след epoch) → за преглед', c.boundRoomMissing === 2)
      check('активна маса: по връзка (2) + по ключ преди и след epoch (2) → inActiveRoom=4', c.inActiveRoom === 4, c)
      check('завършен мач (преди и след epoch) → consumed=2', c.consumed === 2, c)
      check('бързият път е използван; действителните подробни редове са само изключенията', edge.fast.report.timings.strategy === 'fast-path' && edge.fast.report.timings.detailedRows < 30, edge.fast.report.timings)
      check('повторен старт: нищо не се връща повторно', edge.fast.second.counts.refunded === 0 && edge.fast.second.counts.refundFailed === 1)

      const noEpoch = await runScenario(dir, template, 'noepoch', (b) => {
        b.setEpoch(null)
        b.ledger('queue:n-1', 'pa', 'stake_debit', T_AFTER)
        b.ledger('queue:n-2', 'pb', 'stake_debit', T_FAR_PAST)
        b.ledger('queue:n-3', null, 'stake_debit', T_AFTER, 'gone')
        return []
      }, false)
      check('без epoch: еталонът и auto са идентични (auto ползва пълния скан); нищо не се връща', noEpoch.cmp.equal && noEpoch.fast.report.timings.strategy === 'full-scan' && noEpoch.fast.report.counts.noEpoch === 2 && noEpoch.fast.report.counts.refunded === 0, noEpoch.cmp.problems)
    }

    // ─── [2] диференциален тест ────────────────────────────────────────────
    console.log('\n[2] Диференциален тест (случайни сценарии; еталон = оригиналът от d666871d)')
    {
      const N = Number(process.env.EQUIV_RANDOM_SCENARIOS ?? 250)
      let mismatches = 0
      let fastUsed = 0
      let refundsTotal = 0, failuresTotal = 0, preTotal = 0, activeTotal = 0, deletedTotal = 0, consumedTotal = 0, boundMissingTotal = 0
      const firstProblems: string[] = []
      for (let seed = 1; seed <= N; seed++) {
        const result = await runScenario(dir, template, `rnd-${seed}`, randomScenario(seed), false)
        if (!result.cmp.equal) { mismatches++; if (firstProblems.length < 3) firstProblems.push(`seed=${seed}: ${result.cmp.problems.slice(0, 3).join(' | ')}`) }
        if (result.cmp.fastPathUsed) fastUsed++
        const c = result.fast.report.counts
        refundsTotal += c.refunded; failuresTotal += c.refundFailed; preTotal += c.preTracking; activeTotal += c.inActiveRoom
        deletedTotal += c.deletedProfile; consumedTotal += c.consumed; boundMissingTotal += c.boundRoomMissing
        for (const suffix of ['full', 'fast', 'internal']) { try { rmSync(join(dir, `rnd-${seed}-${suffix}.sqlite`), { force: true }) } catch { /* Windows */ } }
      }
      check(`${N} сценария: 0 разминавания (броячи, списъци, refund-и, крайно състояние, повторен старт)`, mismatches === 0, firstProblems)
      check(`бързият път е реално упражнен (≥ 85% от сценариите; останалите са без epoch)`, fastUsed >= Math.floor(N * 0.85), { fastUsed, N })
      check('покритие: сценариите съдържат refund-и, провали, pre-tracking, активни, изтрити, consumed и bound-missing', refundsTotal > 50 && failuresTotal > 0 && preTotal > 100 && activeTotal > 50 && deletedTotal > 50 && consumedTotal > 20 && boundMissingTotal > 20, { refundsTotal, failuresTotal, preTotal, activeTotal, deletedTotal, consumedTotal, boundMissingTotal })
    }

    // ─── [3] голям обем ────────────────────────────────────────────────────
    console.log('\n[3] Голям обем')
    {
      const scopes = Number(process.env.EQUIV_BIG_SCOPES ?? 30000)
      const big = await runScenario(dir, template, 'big', (b) => {
        const rnd = mulberry32(777)
        b.setEpoch(EPOCH)
        b.db.exec('BEGIN')
        for (let p = 0; p < 40; p++) b.profile(`bp-${p}`)
        const active: ActiveRooms = []
        for (let i = 0; i < scopes; i++) {
          const profile = `bp-${Math.floor(rnd() * 40)}`
          const r = rnd()
          const scope = `queue:big-${i}`
          if (r < 0.62) b.ledger(scope, profile, 'stake_debit', T_FAR_PAST)                                        // исторически, без връзка
          else if (r < 0.66) b.ledger(scope, null, 'stake_debit', T_FAR_PAST, `g-${i}`)                            // изтрит профил
          else if (r < 0.9) { b.ledger(scope, profile, 'stake_debit', shiftTime(EPOCH, 100 + i)); b.bind(scope, profile, `br-${i}`); if (rnd() < 0.9) b.completion(`br-${i}`, profile) }
          else if (r < 0.93) { b.ledger(scope, profile, 'stake_debit', T_FAR_PAST); b.ledger(scope, profile, 'stake_refund', T_FAR_PAST) }
          else if (r < 0.97) b.ledger(scope, profile, 'stake_debit', shiftTime(EPOCH, 100 + i))                    // осиротял
          else if (r < 0.985) { b.ledger(scope, profile, 'stake_debit', T_FAR_PAST); active.push({ roomId: `big-active-${i}`, queueStakes: [{ queueScope: scope, profileId: profile }] }) }
          else { b.ledger(scope, profile, 'stake_debit', shiftTime(EPOCH, 100 + i)); b.ledger(scope, profile, 'winner_payout', shiftTime(EPOCH, 200 + i)) }
        }
        b.db.exec('COMMIT')
        return active
      })
      check(`${scopes} scope-а: еталон и бърз път са идентични`, big.cmp.equal, big.cmp.problems)
      const c = big.fast.report.counts
      const scale = scopes / 30000 // праговете са за 30 000 (по подразбиране); пропорционални при по-малък обем
      check('обемът е реален (пропорционално на 30 000: ≥10 000 pre-tracking, ≥4 000 consumed, ≥300 върнати)', c.preTracking > 10000 * scale * 0.9 && c.consumed > 4000 * scale * 0.9 && c.refunded > 300 * scale * 0.9, c)
      check('бързият път изброява поотделно само малка част от редовете', big.fast.report.timings.detailedRows < big.full.report.timings.detailedRows / 2, [big.fast.report.timings.detailedRows, big.full.report.timings.detailedRows])
    }

    // ─── [4] fallback ──────────────────────────────────────────────────────
    console.log('\n[4] Fallback към пълния скан при грешка в бързия път')
    {
      const a = join(dir, 'fb.sqlite')
      copyFileSync(template, a)
      const b = new Builder(a)
      b.setEpoch(EPOCH)
      b.ledger('queue:f-orphan', 'pa', 'stake_debit', T_AFTER)
      b.ledger('queue:f-old', 'pb', 'stake_debit', T_FAR_PAST)
      b.ledger('queue:f-del', null, 'stake_debit', T_AFTER, 'gone')
      b.close()
      const store = await createMatchEconomyStore(a)
      // Невалиден ключ на активна маса (обект вместо текст) → bind на параметър хвърля в бързия път.
      const report = store.reconcileOrphanedQueueStakes({ activeRooms: [{ roomId: 'r', queueStakes: [{ queueScope: 'queue:x', profileId: {} as never }] }] })
      store.close()
      check('бързият път отказва; докладът е на пълния скан', report.timings.strategy === 'full-scan' && typeof report.timings.fallbackReason === 'string' && report.timings.fallbackReason.length > 0, report.timings)
      check('докладът не е удвоен (нулиран преди пълния скан)', report.counts.refunded === 1 && report.refunded.length === 1 && report.counts.preTracking === 1 && report.counts.deletedProfile === 1 && report.ambiguous.length === 2, report.counts)
      const raw = new DatabaseSync(a)
      check('refund е изпълнен точно веднъж', (raw.prepare(`SELECT COUNT(*) AS n FROM match_economy_ledger WHERE room_id = 'queue:f-orphan' AND entry_type = 'stake_refund'`).get() as { n: number }).n === 1)
      raw.close()
    }

    // ─── [5] кеш ───────────────────────────────────────────────────────────
    console.log('\n[5] Ограничен кеш само за стартовата операция')
    {
      const path = join(dir, 'cache.sqlite')
      copyFileSync(template, path)
      const db = new DatabaseSync(path)
      const read = () => (db.prepare('PRAGMA cache_size;').get() as { cache_size: number }).cache_size
      const before = read()
      let inside = 0
      withBoundedSqliteCache(db, QUEUE_STAKE_RECONCILE_CACHE_KIB, (info) => { inside = read(); return info })
      check(`вътре: -${QUEUE_STAKE_RECONCILE_CACHE_KIB} KiB; след: върнат на ${before}`, inside === -QUEUE_STAKE_RECONCILE_CACHE_KIB && read() === before, { before, inside, after: read() })
      let threw = false
      try { withBoundedSqliteCache(db, 32768, () => { throw new Error('boom') }) } catch { threw = true }
      check('при грешка в операцията кешът също се връща', threw && read() === before)
      check('лимитът е ограничен: постоянната е ≤ 64 MiB и под твърдата граница', QUEUE_STAKE_RECONCILE_CACHE_KIB <= 65_536 && QUEUE_STAKE_RECONCILE_CACHE_KIB <= STARTUP_SQLITE_CACHE_HARD_CAP_KIB)
      for (const bad of [0, -1, 1.5, STARTUP_SQLITE_CACHE_HARD_CAP_KIB + 1, Number.NaN]) {
        let rejected = false
        try { withBoundedSqliteCache(db, bad, () => 1) } catch { rejected = true }
        check(`невалиден лимит ${String(bad)} се отхвърля`, rejected && read() === before)
      }
      const broken = { exec: () => { throw new Error('pragma failed') }, prepare: () => ({ get: () => undefined }) }
      check('при неуспех на PRAGMA операцията върви без промяна на кеша', withBoundedSqliteCache(broken, 1024, (info) => info.appliedKiB === null) === true)
      db.close()
      const storeSource = readFileSync(join(import.meta.dirname, '../src/db/matchEconomyStore.ts'), 'utf8')
      const indexSource = readFileSync(join(import.meta.dirname, '../src/index.ts'), 'utf8')
      check('кешът се вдига само в reconcileOrphanedQueueStakes (един извикващ)', (storeSource.match(/withBoundedSqliteCache\(/g) ?? []).length === 1 && !/withBoundedSqliteCache|cache_size/.test(indexSource))
      check('постоянните настройки на връзките не се пипат (няма друг PRAGMA cache_size/mmap)', !/PRAGMA\s+(cache_size|mmap_size)/i.test(storeSource.replace(/startupSqliteCache/g, '')))
    }

    // ─── [6] планове ───────────────────────────────────────────────────────
    console.log('\n[6] Планове на новите заявки (без sqlite_stat1)')
    {
      const a = join(dir, 'plan.sqlite')
      copyFileSync(template, a)
      const raw = new DatabaseSync(a)
      check('няма sqlite_stat1', (raw.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'`).get() as { n: number }).n === 0)
      const plan = (sql: string, ...params: unknown[]) => (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{ detail: string }>).map((r) => r.detail).join('\n')
      const post = plan(QUEUE_STAKE_RECONCILE_POST_EPOCH_SQL, EPOCH)
      check('след epoch: диапазон по idx_match_economy_ledger_room_id; completion по idx_..._room (не по профил)',
        post.includes('SEARCH debit USING INDEX idx_match_economy_ledger_room_id (room_id>? AND room_id<?)') && post.includes('idx_belot_match_completion_ledger_room') && !post.includes('idx_belot_match_completion_ledger_profile_id'), post)
      const bound = plan(QUEUE_STAKE_BOUND_ROWIDS_SQL)
      check('с връзка: води се от връзките, дебитът по покриващ индекс (ключ), без диапазон по цялата история',
        bound.split('\n')[0]!.includes('matchmaking_stake_bindings') && bound.includes('SEARCH debit USING COVERING INDEX') && bound.includes('room_id=? AND profile_id=? AND entry_type=?') && !bound.includes('room_id>?'), bound)
      const counts = plan(QUEUE_STAKE_UNBOUND_INPUT_COUNTS_SQL)
      check('броячите без връзка: само покриващи индекси (без четене на редове от таблицата)', !/SEARCH \w+ USING INDEX|SCAN match_economy_ledger/.test(counts) && counts.includes('COVERING INDEX'), counts)
      const nul = plan(QUEUE_STAKE_NULL_PROFILE_ROWIDS_SQL)
      check('изтрит профил: по индекса на profile_id (само NULL редовете)', nul.includes('idx_match_economy_ledger_profile_id (profile_id=?)'), nul)
      const detail = plan(QUEUE_STAKE_RECONCILE_DETAIL_BY_ROWID_SQL)
      check('детайли по rowid: директен достъп', detail.includes('SEARCH debit USING INTEGER PRIMARY KEY (rowid=?)'), detail)
      // структурна еквивалентност: пост-epoch SQL = легаси SQL + само филтъра, rowid колоната и допълнителния детерминистичен ред
      const norm = (sql: string) => sql.replace(/\s+/g, ' ').trim()
      const derived = norm(QUEUE_STAKE_RECONCILE_SELECT_SQL)
        .replace('SELECT debit.room_id AS queue_scope,', 'SELECT debit.rowid AS ledger_rowid, debit.room_id AS queue_scope,')
        .replace("AND debit.entry_type = 'stake_debit'", "AND debit.entry_type = 'stake_debit' AND debit.created_at > ?")
        .replace('ORDER BY debit.created_at ASC, debit.room_id ASC;', 'ORDER BY debit.created_at ASC, debit.room_id ASC, debit.rowid ASC;')
      check('пост-epoch заявката е легаси заявката + (rowid, created_at > ?, допълнителен ред) — нищо друго', derived === norm(QUEUE_STAKE_RECONCILE_POST_EPOCH_SQL))
      raw.close()
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: отворени SQLite файлове */ }
  }

  console.log(`\nРезултат: ${passed} PASS, ${failed} FAIL`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
