/**
 * checkProfileDeletionPacing.ts — Етап 5: оптимизация на изтриването на профили.
 * САМО временни бази и временни upload директории.
 *
 * [I] Миграция 20261213_002: FK колоните на големите дъщерни таблици са с индекс
 *     (търсенето по тях е SEARCH, не SCAN); миграцията е идемпотентна.
 * [D] Координатор (административно изтриване):
 *     D1 изтриване на ЕДИН профил — коректно (данни, одит, регистър, snapshot, FK);
 *     D2 няколко профила — реална пауза МЕЖДУ тях (не преди първия, не след последния);
 *     D3 реално чакане (без подмяна) — измерен интервал между две изтривания;
 *     D4 отмяна на висящо изтриване по време на паузата — профилът НЕ се изтрива;
 *     D5 профил, влязъл в игра по време на паузата — не се изтрива, висящият ред остава;
 *     D6 цялост: чужди данни/финанси непроменени, foreign_key_check и integrity_check чисти.
 * [W] Worker за самоизтриване: пауза между две заявки в един пуск; и двата профила изтрити.
 * [S] Структурно: runner-ът е single-flight, интервалът остава 60 s.
 *
 * Пускане: cd server && npx tsx scripts/checkProfileDeletionPacing.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createAuthStore } from '../src/db/authStore.js'
import { createPendingProfileModerationStore } from '../src/db/pendingProfileModerationStore.js'
import { createProfileHardDeleteService, type ProfileHardDeleteService } from '../src/db/profileHardDeleteService.js'
import { createProfileDeletionExecutor } from '../src/db/profileDeletionExecutor.js'
import { PROFILE_DELETION_GRACE_PERIOD_MS } from '../src/db/profileDeletionSchedule.js'
import { appendProfileDeletionLedgerEntry, readProfileDeletionLedger } from '../src/db/profileDeletionLedger.js'
import {
  ADMIN_PROFILE_DELETION_PAUSE_BETWEEN_PROFILES_MS,
  createAdminProfileDeletionCoordinator,
} from '../src/core/adminProfileDeletionCoordinator.js'
import {
  createProfileDeletionWorker,
  PROFILE_DELETION_WORKER_PAUSE_BETWEEN_REQUESTS_MS,
} from '../src/core/profileDeletionWorker.js'
import { removeProfileDeletionFile, type ProfileDeletionUploadRoots } from '../src/uploads/profileDeletionFileRemoval.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

let passed = 0
let failed = 0

async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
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
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: очаквано ${String(expected)}, получено ${String(actual)}`)
}

const sourceServerRoot = resolve(process.cwd())
const MIGRATION_FILE = '20261213_002_profile_fk_child_indexes.sql'
const PASSWORD = 'secret123'

console.log('\ncheckProfileDeletionPacing')

const root = await mkdtemp(join(tmpdir(), 'belot-profile-deletion-pacing-'))
await mkdir(join(root, 'database', 'migrations'), { recursive: true })
await mkdir(join(root, 'database', 'data'), { recursive: true })
for (const entry of await readdir(join(sourceServerRoot, 'database', 'migrations'), { withFileTypes: true })) {
  if (entry.isFile() && extname(entry.name).toLowerCase() === '.sql') {
    await cp(join(sourceServerRoot, 'database', 'migrations', entry.name), join(root, 'database', 'migrations', entry.name))
  }
}
const { databaseFilePath } = await ensureServerDatabaseReady({ serverRootOverride: root })

const uploadsRoot = join(root, 'uploads')
const roots: ProfileDeletionUploadRoots = {
  avatars: join(uploadsRoot, 'avatars'),
  profileGallery: join(uploadsRoot, 'profile-gallery'),
  chatAttachments: join(uploadsRoot, 'chat-attachments'),
  topicAttachments: join(uploadsRoot, 'topic-attachments'),
  topicMuteEvidenceAttachments: join(uploadsRoot, 'topic-mute-evidence-attachments'),
  supportAttachments: join(uploadsRoot, 'support-attachments'),
}
for (const dir of Object.values(roots)) await mkdir(dir, { recursive: true })
const ledgerPath = join(root, 'deletion-ledger', 'profile-deletions.jsonl')

const sqliteModule = await import('node:sqlite')
const db: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, { open: true, enableForeignKeyConstraints: true })
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')

const progressStore = await createPlayerProgressStore(databaseFilePath)
const pendingStore = await createPendingProfileModerationStore(databaseFilePath)
const authStore = await createAuthStore(databaseFilePath, progressStore, {
  registrationVerificationCodeSecret: 'profile-deletion-pacing-secret-0123456789',
  getRegistrationVerificationMode: () => 'direct',
  getActiveBanForProfile: () => null,
  isProfileScheduledForAdminDeletion: () => false,
})
const hardDelete = await createProfileHardDeleteService(databaseFilePath, { uploadRoots: roots })
const selfExecutor = await createProfileDeletionExecutor(databaseFilePath)

type User = { profileId: string; accountId: string }
let counter = 0
function registerUser(label: string, coins = 0): User {
  counter += 1
  const result = authStore.register({
    email: `pace-${label.toLowerCase()}-${counter}@example.test`,
    password: PASSWORD,
    displayName: `Pace${label}${counter}`,
    gender: 'male',
    visitorId: randomUUID(),
  })
  if (!result.ok || result.mode !== 'direct') throw new Error(`регистрация: ${JSON.stringify(result)}`)
  const profileId = result.session.profile.profileId as string
  if (coins > 0) {
    db.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance;`).run(profileId, coins)
  }
  return { profileId, accountId: result.session.account.accountId }
}
const count = (sql: string, ...params: Array<string | number>) => Number((db.prepare(sql).get(...params) as { c: number }).c)
const profileExists = (profileId: string): boolean => count('SELECT COUNT(*) AS c FROM profiles WHERE profile_id = ?;', profileId) === 1

const admin = registerUser('Admin')
db.prepare(`UPDATE accounts SET role = 'admin' WHERE account_id = ?;`).run(admin.accountId)

/** Редове във всички индексирани от миграцията дъщерни таблици (за профил). */
function seedIndexedChildRows(user: User, other: User): { visitorId: string } {
  for (let i = 0; i < 3; i += 1) {
    db.prepare(`INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at) VALUES (?, ?, 'room-pace', 'A', ?, 0, '2026-12-01 10:00:00');`)
      .run(`scope-${user.profileId}-${i}`, user.profileId, i % 2)
  }
  db.prepare(`INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at) VALUES (?, ?, 'room-pace', 'B', 1, 0, '2026-12-01 10:00:00');`)
    .run(`scope-other-${other.profileId}`, other.profileId)
  const visitorId = randomUUID()
  db.prepare(`INSERT INTO site_visitors (anonymous_visitor_id, first_profile_id, last_profile_id) VALUES (?, ?, ?);`).run(visitorId, user.profileId, user.profileId)
  const [lower, higher] = user.profileId < other.profileId ? [user.profileId, other.profileId] : [other.profileId, user.profileId]
  db.prepare(`INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status, kind) VALUES (?, ?, ?, ?, ?, 'accepted', 'friend');`)
    .run(randomUUID(), user.profileId, other.profileId, lower, higher)
  return { visitorId }
}

function newCoordinator(extra: { pauseBetweenProfilesMs?: number; sleep?: (ms: number) => Promise<void>; isTargetInActiveGame?: (profileId: string) => boolean; hardDeleteService?: Pick<ProfileHardDeleteService, 'hardDeleteProfile'> }) {
  return createAdminProfileDeletionCoordinator({
    databaseFilePath,
    hardDeleteService: extra.hardDeleteService ?? hardDelete,
    pendingStore,
    ledgerPath,
    offsiteRequired: false,
    isTargetInActiveGame: extra.isTargetInActiveGame ?? (() => false),
    pauseBetweenProfilesMs: extra.pauseBetweenProfilesMs,
    sleep: extra.sleep,
  })
}

function schedule(coordinator: Awaited<ReturnType<typeof newCoordinator>>, user: User): string {
  const scheduled = coordinator.schedule({ targetProfileId: user.profileId, actorProfileId: admin.profileId, actorAccountId: admin.accountId, reason: 'Административно изтриване', supportRequestMessageId: null })
  if (!scheduled.ok) throw new Error(`schedule: ${JSON.stringify(scheduled)}`)
  return scheduled.operationId
}

try {
  console.log('\n[I] Индекси по FK колоните на големите дъщерни таблици')

  const INDEXED: Array<[string, string]> = [
    ['belot_match_completion_ledger', 'profile_id'],
    ['site_visitors', 'first_profile_id'],
    ['round_capot_mission_ledger', 'profile_id'],
    ['round_contra_mission_ledger', 'profile_id'],
    ['profile_friendships', 'higher_profile_id'],
    ['topic_message_likes', 'liker_profile_id'],
    ['lobby_chat_messages', 'sender_profile_id'],
    ['tournament_events', 'actor_profile_id'],
  ]

  await check('[I1] Търсенето по всяка от колоните е SEARCH по индекс (без SCAN на таблицата)', () => {
    for (const [table, column] of INDEXED) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE ${column} = ?;`).all('x') as Array<{ detail: string }>).map((row) => row.detail).join(' | ')
      assert(/SEARCH/.test(plan) && /INDEX/.test(plan) && !/SCAN/.test(plan), `${table}.${column}: ${plan}`)
    }
  })

  await check('[I2] Миграцията е идемпотентна и не променя данни/правила (само CREATE INDEX IF NOT EXISTS)', async () => {
    const sql = await readFile(join(sourceServerRoot, 'database', 'migrations', MIGRATION_FILE), 'utf8')
    const statements = sql.split('\n').filter((line) => !line.trim().startsWith('--') && line.trim().length > 0).join(' ')
    assert(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|ANALYZE|REINDEX|VACUUM)\b/i.test(statements), 'само CREATE INDEX')
    assertEqual((statements.match(/CREATE INDEX IF NOT EXISTS/g) ?? []).length, INDEXED.length, 'брой индекси')
    const before = count(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index';`)
    db.exec(sql)
    db.exec(sql)
    assertEqual(count(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index';`), before, 'повторно прилагане')
  })

  console.log('\n[D] Координатор: изтриване на един и на няколко профила')

  await check('[D1] Един профил: изтрит коректно (профил, одит, регистър, snapshot в ledger, SET NULL, чужди редове непроменени)', async () => {
    const user = registerUser('One', 5000)
    const other = registerUser('OneOther', 7000)
    const { visitorId } = seedIndexedChildRows(user, other)
    const otherWalletBefore = count('SELECT yellow_coins_balance AS c FROM profile_wallets WHERE profile_id = ?;', other.profileId)
    const coordinator = await newCoordinator({})
    try {
      const operationId = schedule(coordinator, user)
      const run = await coordinator.runOnce()
      assertEqual(run.executed, 1, 'изпълнено')
      assert(!profileExists(user.profileId), 'профилът е изтрит')
      assert(profileExists(other.profileId), 'чуждият профил е цял')
      assertEqual(count('SELECT COUNT(*) AS c FROM admin_profile_deletions WHERE log_id = ?;', operationId), 1, 'един одитен ред')
      assertEqual(count('SELECT COUNT(*) AS c FROM belot_match_completion_ledger WHERE deleted_profile_id_snapshot = ? AND profile_id IS NULL;', user.profileId), 3, 'ledger: snapshot + профилът откачен (3 реда)')
      assertEqual(count('SELECT COUNT(*) AS c FROM belot_match_completion_ledger WHERE profile_id = ?;', other.profileId), 1, 'чуждият ledger ред е непроменен')
      assertEqual(count('SELECT COUNT(*) AS c FROM site_visitors WHERE anonymous_visitor_id = ? AND first_profile_id IS NULL AND last_profile_id IS NULL;', visitorId), 1, 'посетителят остава, връзката към профила е SET NULL')
      assertEqual(count('SELECT COUNT(*) AS c FROM profile_friendships WHERE lower_profile_id = ? OR higher_profile_id = ?;', user.profileId, user.profileId), 0, 'приятелствата на профила са изтрити (CASCADE)')
      assertEqual(count('SELECT yellow_coins_balance AS c FROM profile_wallets WHERE profile_id = ?;', other.profileId), otherWalletBefore, 'чужд баланс непроменен')
      const state = readProfileDeletionLedger(ledgerPath).records.filter((record) => 'operationId' in record && record.operationId === operationId).map((record) => record.kind)
      assert(state.includes('admin_delete_intent') && state.includes('admin_delete_completed'), `регистър: ${state.join(',')}`)
    } finally {
      coordinator.close()
    }
  })

  await check('[D2] Няколко профила: реална пауза МЕЖДУ изтриванията (не преди първия, не след последния); паузата по подразбиране е 250 ms', async () => {
    assertEqual(ADMIN_PROFILE_DELETION_PAUSE_BETWEEN_PROFILES_MS, 250, 'константа')
    const users = [registerUser('M1'), registerUser('M2'), registerUser('M3')]
    const events: string[] = []
    const recording: Pick<ProfileHardDeleteService, 'hardDeleteProfile'> = {
      hardDeleteProfile: async (input) => {
        events.push(`del:${input.targetProfileId}`)
        const result = await hardDelete.hardDeleteProfile(input)
        events.push(`done:${input.targetProfileId}:${result.ok ? 'ok' : 'refused'}`)
        return result
      },
    }
    const sleeps: number[] = []
    const coordinator = await newCoordinator({ hardDeleteService: recording, sleep: async (ms) => { sleeps.push(ms); events.push('sleep') } })
    try {
      for (const user of users) schedule(coordinator, user)
      const run = await coordinator.runOnce()
      assertEqual(run.executed, 3, 'изпълнени')
      assertEqual(sleeps.length, 2, 'точно две паузи (между трите профила)')
      assert(sleeps.every((ms) => ms === ADMIN_PROFILE_DELETION_PAUSE_BETWEEN_PROFILES_MS), `паузите: ${sleeps.join(',')}`)
      assert(events[0]!.startsWith('del:') && events[events.length - 1]!.startsWith('done:'), 'без пауза преди първия/след последния')
      const sleepPositions = events.map((event, index) => (event === 'sleep' ? index : -1)).filter((index) => index >= 0)
      for (const position of sleepPositions) {
        assert(events[position - 1]!.startsWith('done:') && events[position + 1]!.startsWith('del:'), `пауза между завършено и следващо изтриване: ${events.join(' ')}`)
      }
      for (const user of users) assert(!profileExists(user.profileId), 'профилът е изтрит')
    } finally {
      coordinator.close()
    }
  })

  await check('[D3] Реално чакане: между края на едно и началото на следващо изтриване има поне ~пауза (без подмяна на sleep)', async () => {
    const users = [registerUser('R1'), registerUser('R2')]
    const stamps: Array<{ start: number; end: number }> = []
    const recording: Pick<ProfileHardDeleteService, 'hardDeleteProfile'> = {
      hardDeleteProfile: async (input) => {
        const start = performance.now()
        const result = await hardDelete.hardDeleteProfile(input)
        stamps.push({ start, end: performance.now() })
        return result
      },
    }
    const coordinator = await newCoordinator({ hardDeleteService: recording, pauseBetweenProfilesMs: 150 })
    try {
      for (const user of users) schedule(coordinator, user)
      assertEqual((await coordinator.runOnce()).executed, 2, 'изпълнени')
      assertEqual(stamps.length, 2, 'две изтривания')
      const gap = stamps[1]!.start - stamps[0]!.end
      assert(gap >= 140, `интервал между изтриванията ${gap.toFixed(0)} ms (очаквано ≥ ~150)`)
    } finally {
      coordinator.close()
    }
  })

  await check('[D4] Отмяна на висящото изтриване по време на паузата -> профилът НЕ се изтрива', async () => {
    const users = [registerUser('C1'), registerUser('C2'), registerUser('C3')]
    let sleeps = 0
    let cancelledOperation: string | null = null
    const coordinator = await newCoordinator({
      sleep: async () => {
        sleeps += 1
        if (sleeps === 1 && cancelledOperation !== null) pendingStore.clearPendingDeleteForOperation(cancelledOperation)
      },
    })
    try {
      const operations = users.map((user) => schedule(coordinator, user))
      cancelledOperation = operations[1]!
      const run = await coordinator.runOnce()
      assert(!profileExists(users[0]!.profileId), 'първият е изтрит')
      assert(profileExists(users[1]!.profileId), 'отменено по време на паузата -> профилът е жив')
      assert(!profileExists(users[2]!.profileId), 'третият е изтрит')
      assertEqual(run.executed, 2, 'изпълнени')
      assertEqual(count('SELECT COUNT(*) AS c FROM admin_profile_deletions WHERE deleted_profile_id = ?;', users[1]!.profileId), 0, 'без одитен ред за отменения')
    } finally {
      coordinator.close()
      pendingStore.clearPending(users[1]!.profileId)
    }
  })

  await check('[D5] Профил, влязъл в игра по време на паузата, не се изтрива; висящият ред остава', async () => {
    const users = [registerUser('G1'), registerUser('G2'), registerUser('G3')]
    const active = new Set<string>()
    let first = true
    const coordinator = await newCoordinator({
      isTargetInActiveGame: (profileId) => active.has(profileId),
      sleep: async () => { if (first) { first = false; active.add(users[1]!.profileId) } },
    })
    try {
      for (const user of users) schedule(coordinator, user)
      const run = await coordinator.runOnce()
      assertEqual(run.executed, 2, 'изпълнени (G1, G3)')
      assert(profileExists(users[1]!.profileId), 'профилът в игра е жив')
      assert(pendingStore.listPendingDeletes().some((pending) => pending.targetProfileId === users[1]!.profileId), 'висящият ред остава')
      active.clear()
      assertEqual((await coordinator.runOnce()).executed, 1, 'след края на играта се изпълнява')
      assert(!profileExists(users[1]!.profileId), 'изтрит след играта')
    } finally {
      coordinator.close()
    }
  })

  await check('[D6] Цялост след всички изтривания: foreign_key_check и integrity_check чисти; несвързаните данни непроменени', () => {
    assertEqual(db.prepare('PRAGMA foreign_key_check;').all().length, 0, 'foreign_key_check')
    assertEqual((db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string }).integrity_check, 'ok', 'integrity_check')
    assertEqual(count(`SELECT COUNT(*) AS c FROM profiles WHERE profile_id = ?;`, admin.profileId), 1, 'администраторът е цял')
  })

  console.log('\n[W] Worker за самоизтриване: пауза между две заявки в един пуск')

  await check('[W1] Две заявки с изтекъл срок: и двата профила изтрити; паузите са 250 ms и идват след изтриването на първия', async () => {
    assertEqual(PROFILE_DELETION_WORKER_PAUSE_BETWEEN_REQUESTS_MS, 250, 'константа')
    const users = [registerUser('W1'), registerUser('W2')]
    for (const user of users) {
      const createdAt = (db.prepare('SELECT created_at FROM profiles WHERE profile_id = ?;').get(user.profileId) as { created_at: string }).created_at
      const scheduledFor = new Date(Date.now() - 1000).toISOString()
      const triggerSql = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'trg_profile_deletion_requests_insert_guard';`).get() as { sql: string }).sql
      db.exec('DROP TRIGGER trg_profile_deletion_requests_insert_guard;')
      try {
        db.prepare(`INSERT INTO profile_deletion_requests (request_id, profile_id, account_id_snapshot, profile_created_at_snapshot, requested_at, scheduled_for) VALUES (?, ?, ?, ?, ?, ?);`)
          .run(randomUUID(), user.profileId, user.accountId, createdAt, new Date(Date.parse(scheduledFor) - PROFILE_DELETION_GRACE_PERIOD_MS).toISOString(), scheduledFor)
      } finally {
        db.exec(triggerSql)
      }
    }
    const sleeps: Array<{ ms: number; firstGone: boolean; secondGone: boolean }> = []
    const worker = createProfileDeletionWorker({
      executor: selfExecutor,
      workerId: 'w-pacing',
      uploadRoots: roots,
      removeFile: removeProfileDeletionFile,
      appendLedgerEntry: (entry) => appendProfileDeletionLedgerEntry(ledgerPath, entry),
      sleep: async (ms) => { sleeps.push({ ms, firstGone: !profileExists(users[0]!.profileId), secondGone: !profileExists(users[1]!.profileId) }) },
    })
    const summary = await worker.runOnce()
    assertEqual(summary.completed, 2, 'завършени заявки')
    for (const user of users) assert(!profileExists(user.profileId), 'профилът е изтрит')
    assert(sleeps.length >= 1 && sleeps.every((s) => s.ms === 250), `паузи: ${JSON.stringify(sleeps)}`)
    assert(sleeps[0]!.firstGone && !sleeps[0]!.secondGone, 'първата пауза е СЛЕД първото и ПРЕДИ второто изтриване')
    assertEqual(db.prepare('PRAGMA foreign_key_check;').all().length, 0, 'foreign_key_check')
  })

  console.log('\n[S] Runner: един пуск наведнъж, интервал 60 s')

  await check('[S1] index.ts: single-flight флаг (освобождава се във finally) и интервал по подразбиране 60 s', async () => {
    const index = await readFile(join(sourceServerRoot, 'src', 'index.ts'), 'utf8')
    const fn = index.slice(index.indexOf('async function runAdminProfileDeletionRunner()'))
    const body = fn.slice(0, fn.indexOf('\n}\n') + 3)
    assert(/adminProfileDeletionRunnerRunning\)\s*return/.test(body), 'ранно излизане при вече тичащ пуск')
    assert(/adminProfileDeletionRunnerRunning = true/.test(body), 'флагът се вдига')
    assert(/finally\s*\{\s*adminProfileDeletionRunnerRunning = false/.test(body), 'флагът се сваля във finally')
    assert(/ADMIN_PROFILE_DELETION_RUNNER_INTERVAL_MS = parsePositiveIntegerEnv\(\s*'ADMIN_PROFILE_DELETION_RUNNER_INTERVAL_MS',\s*process\.env\.ADMIN_PROFILE_DELETION_RUNNER_INTERVAL_MS,\s*60 \* 1000,/.test(index), 'интервалът е 60 s')
  })
} catch (error) {
  failed += 1
  console.error(`  FAIL  неочаквана грешка: ${error instanceof Error ? error.stack : String(error)}`)
}

hardDelete.close()
for (const closer of [() => pendingStore.close(), () => authStore.close(), () => (progressStore as { close?: () => void }).close?.(), () => db.close()]) {
  try { closer() } catch { /* вече затворено */ }
}
await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)

console.log(`\n${'═'.repeat(60)}`)
console.log(`Passed: ${passed}  Failed: ${failed}`)
process.exitCode = failed > 0 ? 1 : 0
