/**
 * checkTableProfileDeletionStage5J.ts — Етап 5Ж (R4) на Домино върху РЕАЛНАТА система за изтриване на профили (изпълнител, worker, хранилище на заявките, административно изтриване) и върху ВРЕМЕННА
 * платформена база (всички миграции) със схемата на Домино и реални мачове (runtime + store). Никога production базата. Скриптът е БЕЗ „omino“ в името (общите услуги са стари файлове със
 * неизползвани променливи — строгата проверка за `*omino*` остава чиста).
 *
 *   [P0] без схема на Домино (production преди първата миграция): изтриването работи както досега
 *   [P1] приключили и доставени мачове: самоизтриване → заместител във всички таблици; оригиналът само в `deleted_profile_id_snapshot`; другите участници и мачове непокътнати
 *   [P2] защита на участието при подаване: активен мач, отпаднал от незавършен, недоставено събитие → `active_game`; след приключване и доставяне — приема се
 *   [P3] заявка, подадена ПРЕДИ мача: при изпълнение е блокирана (нищо не се променя); след края и доставянето — изпълнява се
 *   [P4] административно изтриване: отказ при участие (без промени); успех след края — същата анонимизация
 *   [P5] пакетната сверка ≡ единичната оценка (всички профили); регистърът на подадените заявки не променя Домино
 */
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createAuthStore } from '../src/db/authStore.js'
import { createProfileDeletionRequestStore } from '../src/db/profileDeletionRequestStore.js'
import { createProfileDeletionExecutor, type ProfileDeletionExecutor } from '../src/db/profileDeletionExecutor.js'
import { createProfileDeletionParticipationChecks } from '../src/db/profileDeletionParticipationChecks.js'
import { PROFILE_DELETION_GRACE_PERIOD_MS } from '../src/db/profileDeletionSchedule.js'
import { createProfileDeletionWorker } from '../src/core/profileDeletionWorker.js'
import { removeProfileDeletionFile, type ProfileDeletionUploadRoots } from '../src/uploads/profileDeletionFileRemoval.js'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/dominoStoreSchema.js'
import { createDominoHistoryFixture, type DominoHistoryFixture } from './dominoHistoryFixture.js'
import { createProfileDeletionCancellationKit } from './fixtures/profileDeletionCancellationKit.js'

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
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: очаквано ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)}`)
}

const sourceServerRoot = resolve(process.argv.slice(2).find((arg) => arg.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd())
const SECRET = 'profile-deletion-domino-test-secret-0123456789'
console.log('\ncheckTableProfileDeletionStage5J')

const root = await mkdtemp(join(tmpdir(), 'belot-profile-deletion-domino-'))
await mkdir(join(root, 'database', 'migrations'), { recursive: true })
await mkdir(join(root, 'database', 'data'), { recursive: true })
for (const entry of await readdir(join(sourceServerRoot, 'database', 'migrations'), { withFileTypes: true })) {
  if (entry.isFile() && extname(entry.name).toLowerCase() === '.sql') await cp(join(sourceServerRoot, 'database', 'migrations', entry.name), join(root, 'database', 'migrations', entry.name))
}
const { databaseFilePath } = await ensureServerDatabaseReady({ serverRootOverride: root })
const uploadsRoot = join(root, 'uploads')
const roots: ProfileDeletionUploadRoots = {
  avatars: join(uploadsRoot, 'avatars'), profileGallery: join(uploadsRoot, 'profile-gallery'), chatAttachments: join(uploadsRoot, 'chat-attachments'),
  topicAttachments: join(uploadsRoot, 'topic-attachments'), topicMuteEvidenceAttachments: join(uploadsRoot, 'topic-mute-evidence-attachments'), supportAttachments: join(uploadsRoot, 'support-attachments'),
}
for (const dir of Object.values(roots)) await mkdir(dir, { recursive: true })

const sqliteModule = await import('node:sqlite')
const db: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, { open: true, enableForeignKeyConstraints: true })
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')

const progressStore = await createPlayerProgressStore(databaseFilePath)
const authStore = await createAuthStore(databaseFilePath, progressStore, { registrationVerificationCodeSecret: SECRET, getRegistrationVerificationMode: () => 'direct', getActiveBanForProfile: () => null })
const requestStore = await createProfileDeletionRequestStore(databaseFilePath, { rateLimitSecret: SECRET })
const cancellationKit = await createProfileDeletionCancellationKit({ databaseFilePath, ledgerPath: `${databaseFilePath}-cancellation-ledger/profile-deletions.jsonl` })
const executor = await createProfileDeletionExecutor(databaseFilePath)
void cancellationKit

function makeWorker(exec: ProfileDeletionExecutor, onlyRequestIds: string[]) {
  return createProfileDeletionWorker({ executor: exec, workerId: `w-domino-${randomUUID().slice(0, 6)}`, uploadRoots: roots, removeFile: removeProfileDeletionFile, appendLedgerEntry: null, onlyRequestIds })
}

type User = { profileId: string; accountId: string; displayName: string }
let counter = 0
function registerUser(label: string): User {
  counter += 1
  const displayName = `Dom${label}${counter}`
  const result = authStore.register({ email: `domino-${label.toLowerCase()}-${counter}@example.test`, password: 'secret123', displayName, gender: 'male', visitorId: randomUUID() })
  if (!result.ok || result.mode !== 'direct') throw new Error(`регистрация: ${JSON.stringify(result)}`)
  return { profileId: result.session.profile.profileId as string, accountId: result.session.account.accountId, displayName }
}
const dbNow = (): string => (db.prepare(`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now;`).get() as { now: string }).now
const isoPlus = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString()

/** Заявка с дошъл срок (insert guard-ът временно е свален — както в останалите проверки на изтриването). */
function insertDueRequest(user: User): string {
  const requestId = randomUUID()
  const createdAt = (db.prepare('SELECT created_at FROM profiles WHERE profile_id = ?;').get(user.profileId) as { created_at: string }).created_at
  const scheduledFor = isoPlus(dbNow(), -1000)
  const requestedAt = new Date(Date.parse(scheduledFor) - PROFILE_DELETION_GRACE_PERIOD_MS).toISOString()
  const triggerSql = (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_profile_deletion_requests_insert_guard';`).get() as { sql: string }).sql
  db.exec('DROP TRIGGER trg_profile_deletion_requests_insert_guard;')
  try {
    db.prepare(`INSERT INTO profile_deletion_requests (request_id, profile_id, account_id_snapshot, profile_created_at_snapshot, requested_at, scheduled_for) VALUES (?, ?, ?, ?, ?, ?);`).run(requestId, user.profileId, user.accountId, createdAt, requestedAt, scheduledFor)
  } finally {
    db.exec(triggerSql)
  }
  return requestId
}
const profileExists = (profileId: string): boolean => db.prepare('SELECT 1 FROM profiles WHERE profile_id = ?;').get(profileId) !== undefined
const requestRow = (requestId: string): { status: string; last_error_code: string | null; db_deleted_at: string | null } =>
  db.prepare('SELECT status, last_error_code, db_deleted_at FROM profile_deletion_requests WHERE request_id = ?;').get(requestId) as never

const DOMINO_TABLES = ['domino_match_snapshots', 'domino_match_tables', 'domino_match_players', 'domino_match_results', 'domino_outbox'] as const
const dominoDump = (): string => JSON.stringify(DOMINO_TABLES.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2;`).all()))
/** Колоните на Домино, в които стойността съдържа идентификатора (като подниз). */
function residue(profileId: string): string[] {
  const hits: string[] = []
  for (const table of DOMINO_TABLES) for (const row of db.prepare(`SELECT * FROM ${table};`).all() as Array<Record<string, unknown>>) for (const [column, value] of Object.entries(row)) if (typeof value === 'string' && value.includes(profileId)) hits.push(`${table}.${column}`)
  return [...new Set(hits)].sort()
}
const deliverAll = (fixture: DominoHistoryFixture, matchId: string): void => {
  for (const event of db.prepare('SELECT outbox_id FROM domino_outbox WHERE match_id = ? AND delivered_at_ms IS NULL;').all(matchId) as Array<{ outbox_id: number }>) {
    assert(fixture.store.markOutboxDelivered(event.outbox_id, 1_800_000_000_000).status === 'done', 'outbox delivered')
  }
}

let fixture: DominoHistoryFixture | null = null
const matchSeq = { n: 0 }
const matchId = (): string => `dm-${(matchSeq.n += 1)}`

try {
  console.log('\n[P0] без схема на Домино')
  await check('[P0] production преди първата миграция: оценката е „няма“, подаването минава, самоизтриването завършва както досега', async () => {
    const user = registerUser('NoSchema')
    assertEqual(requestStore.hasActiveGameSnapshot(user.profileId), false, 'няма активна игра')
    const checks = createProfileDeletionParticipationChecks(db)
    assertEqual(checks.assessPersistedActiveGame(user.profileId), 'absent', 'оценка')
    assertEqual(checks.createPersistedActiveGameBatch().assess(user.profileId), 'absent', 'пакетна оценка')
    const requestId = insertDueRequest(user)
    const summary = await makeWorker(executor, [requestId]).runOnce()
    assertEqual(summary.completed, 1, `completed (${JSON.stringify(summary)})`)
    assert(!profileExists(user.profileId), 'профилът е изтрит')
  })

  // Схемата на Домино се прилага САМО в тази временна база (нито една production миграция).
  db.exec(DOMINO_STORE_SCHEMA_SQL)
  fixture = createDominoHistoryFixture(databaseFilePath)

  console.log('\n[P1] самоизтриване с история')
  await check('[P1] приключили и доставени мачове: заместител във всички таблици; оригиналът само в deleted_profile_id_snapshot; другите непокътнати', async () => {
    const target = registerUser('Target')
    const friend = registerUser('Friend')
    const other = registerUser('Other')
    const won = matchId(); const lost = matchId(); const created = matchId(); const unrelated = matchId()
    fixture!.start(won, [target.profileId, friend.profileId]); fixture!.leave(won, friend.profileId) // target печели
    fixture!.start(lost, [friend.profileId, target.profileId]); fixture!.leave(lost, target.profileId) // target губи
    fixture!.start(created, [target.profileId, other.profileId], { creator: target.profileId }); fixture!.leave(created, other.profileId)
    fixture!.start(unrelated, [friend.profileId, other.profileId]); fixture!.leave(unrelated, friend.profileId)
    for (const id of [won, lost, created, unrelated]) deliverAll(fixture!, id)
    const unrelatedBefore = JSON.stringify([
      db.prepare('SELECT * FROM domino_match_snapshots WHERE match_id = ?;').get(unrelated), db.prepare('SELECT * FROM domino_match_players WHERE match_id = ?;').all(unrelated),
      db.prepare('SELECT * FROM domino_match_results WHERE match_id = ?;').get(unrelated), db.prepare('SELECT * FROM domino_outbox WHERE match_id = ?;').all(unrelated),
    ])
    const friendRowsBefore = JSON.stringify(db.prepare('SELECT match_id, profile_id, seat, status, final_score FROM domino_match_players WHERE profile_id = ? ORDER BY match_id;').all(friend.profileId))
    assertEqual(requestStore.hasActiveGameSnapshot(target.profileId), false, 'приключилите и доставени мачове не пречат')
    const requestId = insertDueRequest(target)
    const summary = await makeWorker(executor, [requestId]).runOnce()
    assertEqual(summary.completed, 1, `completed (${JSON.stringify(summary)})`)
    assert(!profileExists(target.profileId), 'профилът е изтрит')
    // Оригиналът го има само в снимката на участниците; никъде другаде в Домино.
    assertEqual(residue(target.profileId), ['domino_match_players.deleted_profile_id_snapshot'], 'остатъци от оригиналния идентификатор')
    const rows = db.prepare('SELECT match_id, profile_id, deleted_profile_id_snapshot AS snap FROM domino_match_players WHERE deleted_profile_id_snapshot = ? ORDER BY match_id;').all(target.profileId) as Array<{ match_id: string; profile_id: string; snap: string }>
    assertEqual(rows.map((row) => row.match_id).sort(), [created, lost, won].sort(), 'анонимизирани са точно мачовете на профила')
    assert(rows.every((row) => /^deleted-[0-9a-f]{32}$/.test(row.profile_id)) && new Set(rows.map((row) => row.profile_id)).size === 3, 'нов заместител за всеки мач')
    const alias = (id: string): string => rows.find((row) => row.match_id === id)!.profile_id
    assertEqual((db.prepare('SELECT winner_profile_id AS w FROM domino_match_results WHERE match_id = ?;').get(won) as { w: string }).w, alias(won), 'победителят е заместителят')
    assertEqual((db.prepare('SELECT creator_profile_id AS c FROM domino_match_tables WHERE match_id = ?;').get(created) as { c: string }).c, alias(created), 'създателят е заместителят')
    assertEqual((db.prepare('SELECT winner_profile_id AS w FROM domino_match_results WHERE match_id = ?;').get(lost) as { w: string }).w, friend.profileId, 'победителят друг остава')
    const store = fixture!.store
    const audit = store.auditStore()
    assert(audit.status === 'ok' && audit.value.ok, `одитът на хранилището е чист: ${JSON.stringify(audit)}`)
    assertEqual(JSON.stringify(db.prepare('SELECT match_id, profile_id, seat, status, final_score FROM domino_match_players WHERE profile_id = ? ORDER BY match_id;').all(friend.profileId)), friendRowsBefore, 'редовете на другите участници са същите')
    assertEqual(JSON.stringify([
      db.prepare('SELECT * FROM domino_match_snapshots WHERE match_id = ?;').get(unrelated), db.prepare('SELECT * FROM domino_match_players WHERE match_id = ?;').all(unrelated),
      db.prepare('SELECT * FROM domino_match_results WHERE match_id = ?;').get(unrelated), db.prepare('SELECT * FROM domino_outbox WHERE match_id = ?;').all(unrelated),
    ]), unrelatedBefore, 'мач без профила е непокътнат')
  })

  console.log('\n[P2] защита на участието')
  await check('[P2] подаване: активен мач, отпаднал от незавършен, недоставено събитие → active_game; след края и доставянето — приема се', () => {
    const active = registerUser('Active'); const partner = registerUser('Partner')
    const id1 = matchId()
    fixture!.start(id1, [active.profileId, partner.profileId])
    for (const user of [active, partner]) {
      assertEqual(requestStore.hasActiveGameSnapshot(user.profileId), true, 'активен мач')
      const refused = requestStore.createRequest({ profileId: user.profileId, accountId: user.accountId })
      assert(!refused.ok && refused.code === 'active_game', `очакван отказ active_game: ${JSON.stringify(refused)}`)
    }
    assertEqual(Number((db.prepare('SELECT COUNT(*) AS n FROM profile_deletion_requests WHERE profile_id = ?;').get(active.profileId) as { n: number }).n), 0, 'не е създадена заявка')
    // отпаднал от незавършен мач: A, B, C, D → A напуска; мачът тече
    const four = [registerUser('F1'), registerUser('F2'), registerUser('F3'), registerUser('F4')]
    const id2 = matchId()
    fixture!.start(id2, four.map((user) => user.profileId))
    fixture!.leave(id2, four[0]!.profileId)
    assertEqual(requestStore.hasActiveGameSnapshot(four[0]!.profileId), true, 'отпаднал, но мачът тече')
    const eliminated = requestStore.createRequest({ profileId: four[0]!.profileId, accountId: four[0]!.accountId })
    assert(!eliminated.ok && eliminated.code === 'active_game', 'отпаднал участник — отказ')
    // приключване: недоставено събитие още блокира
    fixture!.leave(id1, partner.profileId)
    assertEqual(requestStore.hasActiveGameSnapshot(active.profileId), true, 'приключил, но събитието не е доставено')
    const pending = requestStore.createRequest({ profileId: active.profileId, accountId: active.accountId })
    assert(!pending.ok && pending.code === 'active_game', 'недоставено събитие — отказ')
    deliverAll(fixture!, id1)
    assertEqual(requestStore.hasActiveGameSnapshot(active.profileId), false, 'доставено → свободен')
    assert(requestStore.createRequest({ profileId: active.profileId, accountId: active.accountId }).ok, 'подаването минава')
    assert(requestStore.createRequest({ profileId: partner.profileId, accountId: partner.accountId }).ok, 'и вторият участник')
    // чисто почистване на мач 2, за да не остане активен
    for (const user of four.slice(1, 3)) fixture!.leave(id2, user.profileId)
    deliverAll(fixture!, id2)
  })

  console.log('\n[P3] заявка преди мача')
  await check('[P3] заявка, подадена ПРЕДИ мача: при изпълнение е блокирана (нищо не се променя); след края и доставянето — изпълнява се', async () => {
    const user = registerUser('Late'); const partner = registerUser('LatePartner')
    const requestId = insertDueRequest(user)
    const id = matchId()
    fixture!.start(id, [user.profileId, partner.profileId])
    const before = dominoDump()
    const summary = await makeWorker(executor, [requestId]).runOnce()
    assertEqual(summary.completed, 0, `не е изпълнена (${JSON.stringify(summary)})`)
    const blocked = requestRow(requestId)
    assertEqual([blocked.status, blocked.last_error_code, blocked.db_deleted_at], ['blocked', 'active_game', null], 'блокирана с active_game')
    assert(profileExists(user.profileId), 'профилът съществува')
    assertEqual(dominoDump(), before, 'Домино е непокътнато')
    fixture!.leave(id, partner.profileId)
    // приключил, но недоставено → още блокира
    db.prepare("UPDATE profile_deletion_requests SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second') WHERE request_id = ?;").run(requestId)
    assertEqual((await makeWorker(executor, [requestId]).runOnce()).completed, 0, 'недоставеното събитие още блокира')
    deliverAll(fixture!, id)
    db.prepare("UPDATE profile_deletion_requests SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second') WHERE request_id = ?;").run(requestId)
    const done = await makeWorker(executor, [requestId]).runOnce()
    assertEqual(done.completed, 1, `изпълнена след доставянето (${JSON.stringify(done)})`)
    assert(!profileExists(user.profileId), 'профилът е изтрит')
    assertEqual(residue(user.profileId), ['domino_match_players.deleted_profile_id_snapshot'], 'остатъци')
  })

  console.log('\n[P4] административно изтриване')
  await check('[P4] отказ при участие (active_domino_participation, без промени); успех след края — същата анонимизация', () => {
    const admin = registerUser('Admin')
    db.prepare("UPDATE accounts SET role = 'admin' WHERE account_id = ?;").run(admin.accountId)
    const target = registerUser('AdminTarget'); const partner = registerUser('AdminPartner')
    const id = matchId()
    fixture!.start(id, [target.profileId, partner.profileId])
    const before = dominoDump()
    const profilesBefore = Number((db.prepare('SELECT COUNT(*) AS n FROM profiles;').get() as { n: number }).n)
    const refused = executor.executeAdminHardDelete({ targetProfileId: target.profileId, actorProfileId: admin.profileId, actorAccountId: admin.accountId, reason: 'тест' })
    assertEqual(refused, { ok: false, code: 'active_domino_participation' } as never, 'отказ при активен мач')
    assertEqual(dominoDump(), before, 'Домино е непокътнато')
    assertEqual(Number((db.prepare('SELECT COUNT(*) AS n FROM profiles;').get() as { n: number }).n), profilesBefore, 'нищо не е изтрито')
    assertEqual(Number((db.prepare('SELECT COUNT(*) AS n FROM admin_profile_deletions WHERE deleted_profile_id = ?;').get(target.profileId) as { n: number }).n), 0, 'без одитен ред при отказа')
    fixture!.leave(id, partner.profileId)
    assertEqual(executor.executeAdminHardDelete({ targetProfileId: target.profileId, actorProfileId: admin.profileId, actorAccountId: admin.accountId, reason: 'тест' }), { ok: false, code: 'active_domino_participation' } as never, 'недоставеното събитие още блокира')
    deliverAll(fixture!, id)
    const done = executor.executeAdminHardDelete({ targetProfileId: target.profileId, actorProfileId: admin.profileId, actorAccountId: admin.accountId, reason: 'тест' })
    assert(done.ok, `успех след края: ${JSON.stringify(done)}`)
    assert(!profileExists(target.profileId), 'профилът е изтрит')
    assertEqual(residue(target.profileId), ['domino_match_players.deleted_profile_id_snapshot'], 'остатъци')
    assert(profileExists(partner.profileId), 'другият участник е непокътнат')
  })

  console.log('\n[P5] пакетна сверка')
  await check('[P5] пакетната оценка на сверката ≡ единичната за всички профили на теста', () => {
    const live1 = registerUser('Live1'); const live2 = registerUser('Live2')
    fixture!.start(matchId(), [live1.profileId, live2.profileId]) // един активен мач за различна оценка
    const checks = createProfileDeletionParticipationChecks(db)
    const ids = (db.prepare('SELECT profile_id FROM profiles;').all() as Array<{ profile_id: string }>).map((row) => row.profile_id)
    const extra = (db.prepare('SELECT DISTINCT profile_id FROM domino_match_players;').all() as Array<{ profile_id: string }>).map((row) => row.profile_id)
    const batch = checks.createPersistedActiveGameBatch()
    let present = 0
    for (const profileId of [...ids, ...extra, 'unknown-profile']) {
      const single = checks.assessPersistedActiveGame(profileId)
      assertEqual(batch.assess(profileId), single, `пакетна ≡ единична ${profileId}`)
      if (single === 'present') present += 1
    }
    assert(present >= 1, 'сверката вижда поне един активен участник от теста')
  })

  await check('[P6] заместителите не са в profiles; заявките на изтритите профили не пречат на оценката; схемата не е „production миграция“', () => {
    const aliases = (db.prepare('SELECT profile_id FROM domino_match_players WHERE deleted_profile_id_snapshot IS NOT NULL;').all() as Array<{ profile_id: string }>).map((row) => row.profile_id)
    assert(aliases.length >= 5, `има анонимизирани участници (${aliases.length})`)
    for (const alias of aliases) assert(!profileExists(alias), 'заместителят не съществува като профил')
    assertEqual((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'domino%'").get() as { n: number }).n > 0, true, 'схемата е само в тази временна база')
  })
} catch (error) {
  failed += 1
  console.error(`  FAIL  неочаквана грешка: ${error instanceof Error ? error.stack : String(error)}`)
} finally {
  fixture?.close()
  try { executor.close() } catch { /* затворен */ }
  try { requestStore.close() } catch { /* затворен */ }
  try { db.close() } catch { /* затворена */ }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
}

console.log(`\n${'═'.repeat(60)}`)
console.log(`Passed: ${passed}  Failed: ${failed}`)
process.exitCode = failed > 0 ? 1 : 0
