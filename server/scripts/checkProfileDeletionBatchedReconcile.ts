/**
 * Етап 6Б3 — диференциален regression check за пакетния
 * profileDeletionCommitmentReconcile.
 *
 * Референтен алгоритъм = ДОСЛОВНО досегашните assessProfileDeletionGameCommitment
 * и reconcileProfileDeletionRequestsWithGameCommitments (index.ts @ ddf2c0aa)
 * над същите източници. Новият = runProfileDeletionCommitmentReconcile с
 * пакетните източници (svaraLobby.createCommitmentLookup +
 * createPersistedActiveGameBatch) и повторна проверка преди отмяна.
 *
 * Реални: миграции (отделни временни бази), profileDeletionRequestStore
 * (отмяна през durable протокола, тригерите), svaraMatchSnapshotStore, лоби и
 * runtime на Свара (възстановени мачове). Паметта на Белот/Човече — подаден набор.
 *
 * Сравнява за всеки сценарий: оценката present/absent/unknown за всеки профил,
 * последователността от действия, броя грешки и крайното състояние на
 * заявките/отмените — при 0, 1, 10, 50 и 200 чакащи заявки и втори цикъл.
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createProfileDeletionRequestStore, type ProfileDeletionRequestStore } from '../src/db/profileDeletionRequestStore.js'
import type { PersistedActiveGameEvidence } from '../src/db/profileDeletionParticipationChecks.js'
import { createSvaraMatchSnapshotStore, type SvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { assessProfileDeletionCommitmentFrom, runProfileDeletionCommitmentReconcile } from '../src/core/profileDeletionCommitmentReconcile.js'

const savedEnv = { svara: process.env.SVARA_TEST_ENABLED, node: process.env.NODE_ENV }
process.env.SVARA_TEST_ENABLED = '1'
delete process.env.NODE_ENV

const SECRET = 'profile-deletion-batched-reconcile-secret-0123456789abcdef'
const workDir = mkdtempSync(join(tmpdir(), 'profile-deletion-batched-'))
const templatePath = join(workDir, 'template.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: templatePath })
let dbCounter = 0

// ── сценарий ────────────────────────────────────────────────────────────────
type SvaraSpec = { matchId: string; seats: string[]; start?: boolean; absent?: string[]; exited?: string[] }
type Spec = {
  profiles: string[]
  requests: string[] // профили с чакаща заявка (по ред на заявките)
  memory?: string[]
  belotRows?: string[] // суров snapshot_json (може и невалиден)
  ludoRows?: string[]
  svaraRecovered?: SvaraSpec[] // записани преди възстановяването → в паметта на лобито и в SQLite
  svaraDbOnly?: SvaraSpec[] // записани след възстановяването → само в SQLite
  svaraRamOnlyDeleteRows?: string[] // match_id: редът изтрит след възстановяването → само в паметта
  corruptSvaraBeforeRecovery?: boolean
  corruptSvaraAfterRecovery?: boolean
  provenRequests?: string[] // профили, чиято заявка регистърът доказва като необратима
  breakTables?: string[] // таблици, преименувани след създаването на store-овете (грешка при четене)
}

class Clock implements SvaraClock {
  now = () => Date.now()
  schedule = () => () => {}
  defer = () => () => {}
}

type Env = {
  path: string
  requests: ProfileDeletionRequestStore
  svaraStore: SvaraMatchSnapshotStore
  lobby: ReturnType<typeof createSvaraLobby>
  memory: Set<string>
  proven: Set<string>
  requestIdByProfile: Map<string, string>
  raw: DatabaseSync
  close(): void
}

const belotRoom = (humans: string[], extra: (id: string) => Record<string, unknown> = () => ({})) => JSON.stringify({
  status: 'playing',
  seats: Object.fromEntries(humans.map((id, i) => [String(i), { participant: { kind: 'human', identity: { profileId: id }, permanentlyLeftAt: null, ...extra(id) } }])),
})
const ludoMatch = (players: string[]) => JSON.stringify({ players: players.map((profileId) => ({ profileId })) })

function seedSvara(store: SvaraMatchSnapshotStore, specs: SvaraSpec[]) {
  const runtime = createSvaraMatchRuntime({ persistence: store, now: () => Date.now() })
  for (const spec of specs) {
    runtime.registerMatch({ matchId: spec.matchId, creator: { playerId: spec.seats[0]! }, capacity: Math.max(2, spec.seats.length) as 2 | 3 | 4, entryFee: 5000, entryPercent: 1, startMode: spec.start ? 'auto' : 'manual' })
    for (const id of spec.seats.slice(1)) runtime.executeParticipantCommand(spec.matchId, { playerId: id }, `join-${id}`, { type: 'join-seat' })
    for (const id of spec.absent ?? []) runtime.executeSystemCommand(spec.matchId, `absent-${id}`, { type: 'set-absent', playerId: id, absent: true })
    for (const id of spec.exited ?? []) runtime.executeParticipantCommand(spec.matchId, { playerId: id }, `exit-${id}`, { type: 'exit' })
  }
}

async function buildEnv(spec: Spec): Promise<Env> {
  const path = join(workDir, `env-${++dbCounter}.sqlite`)
  copyFileSync(templatePath, path)
  const raw = new DatabaseSync(path)
  raw.exec('PRAGMA busy_timeout = 5000')
  const nowIso = new Date().toISOString()
  const scheduled = new Date(Date.parse(nowIso) + 30 * 86_400_000).toISOString()
  const insertAccount = raw.prepare(`INSERT INTO accounts (account_id, email, password_hash) VALUES (?, ?, 'x')`)
  const insertProfile = raw.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, created_at) VALUES (?, ?, ?, ?, '2026-01-01 00:00:00')`)
  const insertRequest = raw.prepare(`INSERT INTO profile_deletion_requests (request_id, profile_id, account_id_snapshot, profile_created_at_snapshot, requested_at, scheduled_for)
    VALUES (?, ?, ?, '2026-01-01 00:00:00', ?, ?)`)
  const requestIdByProfile = new Map<string, string>()
  raw.exec('BEGIN')
  spec.profiles.forEach((id, i) => { insertAccount.run(`acc-${i}`, `p${i}@example.test`); insertProfile.run(id, `acc-${i}`, `P${i}`, `p${i}`) })
  spec.requests.forEach((id, i) => {
    const requestId = `req-${String(i).padStart(4, '0')}`
    requestIdByProfile.set(id, requestId)
    insertRequest.run(requestId, id, `acc-${spec.profiles.indexOf(id)}`, nowIso, scheduled)
  })
  raw.exec('PRAGMA ignore_check_constraints = ON') // повредените snapshot-и (json_valid CHECK)
  const insertBelot = raw.prepare(`INSERT INTO active_room_snapshots (room_id, snapshot_version, room_status, game_phase, state_version, snapshot_json, is_active) VALUES (?, 1, 'playing', 'playing', 1, ?, 1)`)
  spec.belotRows?.forEach((json, i) => insertBelot.run(`room-${i}`, json))
  const insertLudo = raw.prepare(`INSERT INTO active_ludo_match_snapshots (match_id, snapshot_version, ludo_room_id, match_status, revision, snapshot_json, is_active) VALUES (?, 1, ?, 'in_progress', 1, ?, 1)`)
  spec.ludoRows?.forEach((json, i) => insertLudo.run(`ludo-${i}`, `ludo-room-${i}`, json))
  raw.exec('COMMIT')

  const svaraStore = await createSvaraMatchSnapshotStore(path)
  seedSvara(svaraStore, spec.svaraRecovered ?? [])
  const corruptOneActiveSvara = () => raw.prepare(`UPDATE svara_match_snapshots SET snapshot_json = 'PRIVATE not json' WHERE match_id = (SELECT match_id FROM svara_match_snapshots WHERE match_status IN ('lobby','in-progress') ORDER BY match_id LIMIT 1)`).run()
  if (spec.corruptSvaraBeforeRecovery) corruptOneActiveSvara()
  const lobby = createSvaraLobby({ persistence: svaraStore, clock: new Clock(), hasOtherGameCommitment: () => false, onError: () => {} })
  lobby.initializeRecovery()
  seedSvara(svaraStore, spec.svaraDbOnly ?? [])
  for (const matchId of spec.svaraRamOnlyDeleteRows ?? []) raw.prepare('DELETE FROM svara_match_snapshots WHERE match_id = ?').run(matchId)
  if (spec.corruptSvaraAfterRecovery) corruptOneActiveSvara()

  const requests = await createProfileDeletionRequestStore(path, { rateLimitSecret: SECRET })
  for (const table of spec.breakTables ?? []) raw.exec(`ALTER TABLE ${table} RENAME TO ${table}_broken`)
  const proven = new Set((spec.provenRequests ?? []).map((id) => requestIdByProfile.get(id)!))
  return {
    path, requests, svaraStore, lobby, raw, requestIdByProfile, proven, memory: new Set(spec.memory ?? []),
    close() { lobby.shutdown?.(); requests.close(); svaraStore.close(); raw.close() },
  }
}

// ── референтният (досегашен) алгоритъм — дословно от index.ts @ ddf2c0aa ──────
function referenceAssess(env: Env, profileId: string): PersistedActiveGameEvidence {
  if (env.memory.has(profileId)) return 'present' // isProfileInActiveGame || session || Belot || Ludo (паметта)
  const svaraCommitment = env.lobby.findCommitment(profileId) as { matchId?: unknown } | null
  // { matchId: '' } е fail-closed маркерът на Свара при недостъпно хранилище.
  const svaraUnknown = svaraCommitment !== null && svaraCommitment.matchId === ''
  if (svaraCommitment !== null && !svaraUnknown) return 'present'
  const persisted = env.requests.assessPersistedActiveGame(profileId)
  if (persisted === 'present') return 'present'
  return svaraUnknown || persisted === 'unknown' ? 'unknown' : 'absent'
}

type Log = { actions: string[]; errors: number }
function cancelLikeIndex(env: Env, candidate: { requestId: string }, log: Log) {
  const cancelled = env.requests.cancelForActiveParticipation(candidate.requestId, { isDeletionProven: (id) => env.proven.has(id) })
  log.actions.push(`${candidate.requestId}:${cancelled.ok ? 'cancelled' : cancelled.code}`)
}

function referenceReconcile(env: Env, log: Log) {
  let candidates: Array<{ requestId: string; profileId: string }>
  try {
    candidates = env.requests.listPendingRequestsWithoutCancellation(200)
  } catch {
    log.errors++
    return
  }
  for (const candidate of candidates) {
    try {
      if (referenceAssess(env, candidate.profileId) !== 'present') continue
      cancelLikeIndex(env, candidate, log)
    } catch {
      log.errors++
    }
  }
}

function batchSources(env: Env) {
  const persisted = env.requests.createPersistedActiveGameBatch()
  return {
    hasLocalGameCommitment: (id: string) => env.memory.has(id),
    findSvaraCommitment: env.lobby.createCommitmentLookup(),
    assessPersistedActiveGame: (id: string) => persisted.assess(id),
  }
}

function batchedReconcile(env: Env, log: Log, hooks: { afterBatchRead?: () => void } = {}) {
  runProfileDeletionCommitmentReconcile({
    listCandidates: () => env.requests.listPendingRequestsWithoutCancellation(200),
    createBatchSources: () => {
      const sources = batchSources(env)
      if (hooks.afterBatchRead) {
        // Конкурентна промяна СЛЕД пакетното четене: първо се „прочита“ всичко.
        for (const id of env.requestIdByProfile.keys()) assessProfileDeletionCommitmentFrom(sources, id)
        hooks.afterBatchRead()
      }
      return sources
    },
    assessFresh: (id) => referenceAssess(env, id),
    cancel: (candidate) => cancelLikeIndex(env, candidate, log),
    onError: () => { log.errors++ },
  })
}

function finalState(env: Env) {
  return {
    requests: env.raw.prepare('SELECT request_id, profile_id, status FROM profile_deletion_requests ORDER BY request_id').all(),
    cancellations: env.raw.prepare('SELECT request_id, profile_id, source, previous_status FROM profile_deletion_cancellations ORDER BY request_id').all(),
    notices: (env.raw.prepare('SELECT COUNT(*) AS n FROM profile_deletion_auto_cancellation_notices').get() as { n: number }).n,
  }
}

const results: string[] = []
const ok = (name: string) => { results.push(name); console.log(`  PASS ${name}`) }

/** Диференциално: оценки за всички профили + два цикъла reconcile върху еднакви начални състояния. */
async function differential(label: string, spec: Spec): Promise<{ present: number; unknown: number; absent: number; cancelled: number }> {
  const evidence = await buildEnv(spec)
  const batch = batchSources(evidence)
  const counts = { present: 0, unknown: 0, absent: 0, cancelled: 0 }
  for (const id of spec.profiles) {
    let expected: string, actual: string
    try { expected = referenceAssess(evidence, id) } catch { expected = 'throws' }
    try { actual = assessProfileDeletionCommitmentFrom(batch, id) } catch { actual = 'throws' }
    assert.equal(actual, expected, `${label}: evidence for ${JSON.stringify(id)}`)
    // Всеки източник поотделно (композицията може да маскира разлика в един от тях).
    const outcome = (fn: () => unknown) => { try { return JSON.stringify(fn()) } catch (error) { return `throws:${(error as Error)?.constructor?.name}` } }
    assert.equal(outcome(() => batch.assessPersistedActiveGame(id)), outcome(() => evidence.requests.assessPersistedActiveGame(id)), `${label}: persisted evidence for ${JSON.stringify(id)}`)
    assert.equal(outcome(() => batch.findSvaraCommitment(id)), outcome(() => evidence.lobby.findCommitment(id)), `${label}: Svara commitment for ${JSON.stringify(id)}`)
    if (expected === 'present' || expected === 'unknown' || expected === 'absent') counts[expected]++
  }
  evidence.close()

  const oldEnv = await buildEnv(spec), newEnv = await buildEnv(spec)
  for (let pass = 1; pass <= 2; pass++) {
    const oldLog: Log = { actions: [], errors: 0 }, newLog: Log = { actions: [], errors: 0 }
    referenceReconcile(oldEnv, oldLog)
    batchedReconcile(newEnv, newLog)
    assert.deepEqual(newLog.actions, oldLog.actions, `${label}: actions (pass ${pass})`)
    assert.equal(newLog.errors, oldLog.errors, `${label}: errors (pass ${pass})`)
    assert.deepEqual(finalState(newEnv), finalState(oldEnv), `${label}: final request state (pass ${pass})`)
    if (pass === 1) counts.cancelled = oldLog.actions.filter((a) => a.endsWith(':cancelled')).length
  }
  oldEnv.close(); newEnv.close()
  return counts
}

// ── вселена от профили (вкл. гранични идентификатори) ─────────────────────────
const UNUSUAL = ['prof-1', 'a"quote', 'back\\slash', 'кирилица-профил', 'emoji-😀', 'percent%_under', 'x'.repeat(122), 'ws id', 'bad�id', 'json"}],"x":"']
function universe(size: number) {
  const profiles: string[] = []
  const spec: Required<Pick<Spec, 'memory' | 'belotRows' | 'ludoRows' | 'svaraRecovered' | 'svaraDbOnly'>> = { memory: [], belotRows: [], ludoRows: [], svaraRecovered: [], svaraDbOnly: [] }
  const belotBuffer: string[] = [], leftBuffer: string[] = []
  for (let i = 0; i < size; i++) {
    const category = i % 10
    const id = category === 9 ? `${UNUSUAL[Math.floor(i / 10) % UNUSUAL.length]}#${i}` : category === 7 ? `prof-${i}` : `profile-${String(i).padStart(4, '0')}`
    profiles.push(id)
    if (category === 0) spec.memory.push(id)
    if (category === 1) belotBuffer.push(id)
    if (category === 2) spec.ludoRows.push(ludoMatch([id, `ludo-other-${i}`]))
    if (category === 3) spec.svaraRecovered.push({ matchId: `svara-rec-${i}`, seats: [id, `svara-other-${i}`], start: true, absent: i % 20 === 3 ? [id] : [] })
    if (category === 4) spec.svaraDbOnly.push({ matchId: `svara-db-${i}`, seats: [id], start: false })
    if (category === 6) leftBuffer.push(id)
    if (category === 7) spec.belotRows.push(belotRoom([`prof-${i}0`, `prof-${i}1`])) // id е префикс на чужди → instr кандидат, но absent
    if (category === 8) {
      spec.belotRows.push(belotRoom([id]))
      spec.ludoRows.push(ludoMatch([id]))
      spec.svaraRecovered.push({ matchId: `svara-multi-${i}`, seats: [id], start: false })
    }
    if (category === 9 && i % 20 === 9) spec.belotRows.push(belotRoom([id])) // необичаен id в истинска игра
    if (belotBuffer.length === 4) spec.belotRows.push(belotRoom(belotBuffer.splice(0)))
  }
  if (belotBuffer.length) spec.belotRows.push(belotRoom(belotBuffer))
  if (leftBuffer.length) spec.belotRows.push(belotRoom(leftBuffer, () => ({ permanentlyLeftAt: 1 })))
  // Изход/отпадане на Свара: не е ангажимент.
  spec.svaraRecovered.push({ matchId: 'svara-exit', seats: ['svara-exit-a', 'svara-exit-b', 'svara-exit-c'], start: true, exited: ['svara-exit-c'] })
  profiles.push('svara-exit-a', 'svara-exit-b', 'svara-exit-c')
  return { profiles, ...spec }
}

console.log('Profile deletion batched reconcile (Етап 6Б3)')
try {
  // [1] основен диференциален сценарий при 0, 1, 10, 50 и 200 чакащи заявки
  {
    const u = universe(220)
    const summary: string[] = []
    for (const n of [0, 1, 10, 50, 200]) {
      const c = await differential(`main n=${n}`, { ...u, requests: u.profiles.slice(0, n) })
      summary.push(`n=${n}: ${c.cancelled} отменени`)
    }
    ok(`main: identical evidence for ${u.profiles.length} profiles and identical cancellations/final state for 0/1/10/50/200 requests, two passes (${summary.join('; ')})`)
  }

  // [2] повредени/непълни snapshot-и (Белот, Човече)
  {
    const profiles = ['b-corrupt', 'b-null-seats', 'b-other-status', 'b-public', 'b-bot', 'l-not-array', 'l-corrupt', 'l-null', 'mixed-present', 'clean']
    const c = await differential('corrupt rows', {
      profiles, requests: profiles,
      belotRows: [
        '{"status":"playing","seats":{"0":{"participant":{"kind":"human","identity":{"profileId":"b-corrupt"}', // невалиден JSON
        JSON.stringify({ status: 'playing', seats: null, note: 'b-null-seats' }),
        JSON.stringify({ status: 'waiting', seats: { 0: { participant: { kind: 'human', identity: { profileId: 'b-other-status' } } } } }),
        JSON.stringify({ status: 'playing', seats: { 0: { participant: { kind: 'human', publicProfile: { profileId: 'b-public' } } } } }),
        JSON.stringify({ status: 'playing', seats: { 0: { participant: { kind: 'bot', identity: { profileId: 'b-bot' } } } } }),
        'null-but-mentions mixed-present', // невалиден → unknown за mixed-present
        belotRoom(['mixed-present']), // ...но истинска игра → present
      ],
      ludoRows: [JSON.stringify({ players: 'l-not-array' }), '{"players":[{"profileId":"l-corrupt"}', 'null', JSON.stringify({ players: null, x: 'l-null' })],
    })
    assert(c.unknown >= 4 && c.present >= 2, JSON.stringify(c))
    ok(`corrupt/incomplete Belot and Ludo rows: identical present/unknown/absent and actions (${JSON.stringify(c)})`)
  }

  // [3] Свара: разминаване памет/SQLite, повреден активен ред, провалено възстановяване
  {
    const profiles = ['s-ram', 's-db', 's-ram-only', 's-absent', 's-lobby', 'm-belot', 'nobody']
    const base: Spec = {
      profiles, requests: profiles,
      belotRows: [belotRoom(['m-belot'])],
      svaraRecovered: [
        { matchId: 'm-ram', seats: ['s-ram', 'x-ram'], start: true },
        { matchId: 'm-ram-only', seats: ['s-ram-only'], start: false },
        { matchId: 'm-absent', seats: ['s-absent', 'x-absent'], start: true, absent: ['s-absent'] },
        { matchId: 'm-lobby', seats: ['s-lobby'], start: false },
      ],
      svaraDbOnly: [{ matchId: 'm-db', seats: ['s-db'], start: false }],
      svaraRamOnlyDeleteRows: ['m-ram-only'],
    }
    const divergence = await differential('svara divergence', base)
    const corruptAfter = await differential('svara corrupt active row after recovery', { ...base, corruptSvaraAfterRecovery: true })
    const failed = await differential('svara recovery failed', { ...base, corruptSvaraBeforeRecovery: true, svaraRamOnlyDeleteRows: [] })
    assert(corruptAfter.unknown > 0 && failed.unknown > 0, 'unreadable Svara store stays unknown (never absent)')
    ok(`Svara RAM/SQLite divergence, corrupt active row, failed recovery: identical (${JSON.stringify({ divergence, corruptAfter, failed })})`)
  }

  // [4] грешки при четене и необратимо решение в регистъра
  {
    const profiles = ['r-mem', 'r-belot', 'r-ludo', 'r-svara', 'r-none']
    const base: Spec = {
      profiles, requests: profiles, memory: ['r-mem'],
      belotRows: [belotRoom(['r-belot'])], ludoRows: [ludoMatch(['r-ludo'])],
      svaraDbOnly: [{ matchId: 'm-r', seats: ['r-svara'], start: false }],
    }
    for (const table of ['active_room_snapshots', 'active_ludo_match_snapshots', 'svara_match_snapshots']) {
      await differential(`read error ${table}`, { ...base, breakTables: [table] })
    }
    await differential('deletion proven in ledger', { ...base, provenRequests: ['r-belot', 'r-mem'] })
    ok('read errors (Belot, Ludo, Svara tables) and ledger-proven deletions: identical actions, errors and final state')
  }

  // [5] конкурентни промени след пакетното четене
  {
    const profiles = ['c-vanishes', 'c-appears', 'c-stays', 'c-flash']
    const spec: Spec = { profiles, requests: profiles, belotRows: [belotRoom(['c-vanishes']), belotRoom(['c-stays'])] }
    const env = await buildEnv(spec)
    const log: Log = { actions: [], errors: 0 }
    let flashSeenByPerProfilePath: string | null = null
    batchedReconcile(env, log, {
      afterBatchRead: () => {
        // „Друг процес“: играта на c-vanishes свършва, c-appears и c-flash влизат в Човече.
        env.raw.prepare(`UPDATE active_room_snapshots SET is_active = 0 WHERE snapshot_json LIKE '%c-vanishes%'`).run()
        env.raw.prepare(`INSERT INTO active_ludo_match_snapshots (match_id, snapshot_version, ludo_room_id, match_status, revision, snapshot_json, is_active) VALUES ('late', 1, 'late-room', 'in_progress', 1, ?, 1)`).run(ludoMatch(['c-appears']))
        env.raw.prepare(`INSERT INTO active_ludo_match_snapshots (match_id, snapshot_version, ludo_room_id, match_status, revision, snapshot_json, is_active) VALUES ('flash', 1, 'flash-room', 'in_progress', 1, ?, 1)`).run(ludoMatch(['c-flash']))
        // Досегашният път, проверил c-flash в този момент, би видял ангажимента (документирана разлика в момента на четене).
        flashSeenByPerProfilePath = referenceAssess(env, 'c-flash')
      },
    })
    const id = (p: string) => env.requestIdByProfile.get(p)!
    const cancellations = (p: string) => (env.raw.prepare(`SELECT COUNT(*) AS n FROM profile_deletion_cancellations WHERE request_id = ?`).get(id(p)) as { n: number }).n
    const status = (p: string) => (env.raw.prepare(`SELECT status FROM profile_deletion_requests WHERE request_id = ?`).get(id(p)) as { status: string }).status
    assert.deepEqual(log.actions, [`${id('c-stays')}:cancelled`], 'only the still-present commitment is cancelled (fresh re-check)')
    assert.equal(flashSeenByPerProfilePath, 'present')
    // c-flash: ангажиментът приключва преди следващия цикъл.
    env.raw.prepare(`UPDATE active_ludo_match_snapshots SET is_active = 0 WHERE match_id = 'flash'`).run()
    const next: Log = { actions: [], errors: 0 }
    batchedReconcile(env, next)
    assert.deepEqual(next.actions, [`${id('c-appears')}:cancelled`], 'the new commitment is cancelled on the next cycle')
    assert.equal(cancellations('c-vanishes'), 0)
    // Пропуснат кратък ангажимент: заявката остава чакаща, без отмяна и без грешка (fail-safe посока — нищо не се трие).
    assert.equal(cancellations('c-flash'), 0)
    assert.equal(status('c-flash'), 'pending')
    assert.equal(log.errors + next.errors, 0)
    env.close()
    ok('concurrent changes after the batch read: a vanished commitment is not cancelled; a new one is picked up on the next cycle; a commitment that appears after the batch and ends before the next cycle leaves the request pending (no cancel, no error)')
  }

  // [6] без заявки — нито едно четене на snapshot-и
  {
    const env = await buildEnv({ profiles: ['z'], requests: [], belotRows: [belotRoom(['z'])] })
    let created = 0
    runProfileDeletionCommitmentReconcile({
      listCandidates: () => env.requests.listPendingRequestsWithoutCancellation(200),
      createBatchSources: () => { created++; return batchSources(env) },
      assessFresh: () => { throw new Error('must not run') },
      cancel: () => { throw new Error('must not run') },
      onError: (e) => { throw e },
    })
    assert.equal(created, 0)
    env.close()
    ok('no pending requests: early return without reading any snapshot')
  }
} finally {
  try { rmSync(workDir, { recursive: true, force: true }) } catch { /* Windows: WAL файловете може да са още заключени */ }
  if (savedEnv.svara === undefined) delete process.env.SVARA_TEST_ENABLED; else process.env.SVARA_TEST_ENABLED = savedEnv.svara
  if (savedEnv.node !== undefined) process.env.NODE_ENV = savedEnv.node
}
console.log(`\nProfile deletion batched reconcile: ${results.length} passed, 0 failed`)
