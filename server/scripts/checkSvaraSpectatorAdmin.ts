/**
 * checkSvaraSpectatorAdmin.ts — административно наблюдение на „Свара“ (зрител,
 * САМО роля admin) върху истинското lobby и runtime. Реална временна SQLite база.
 *
 *   [P1] не-администратор (subadmin, обикновен профил) → отказ; без spectator съобщения
 *   [P2] чакаща маса (не е започнала) → wrong_phase; участник в собствения си мач → not_allowed
 *   [H1] admin наблюдава: отделен snapshot без `you`, без скрити карти и вътрешни ключове;
 *        публичните полета (места, чипове, кой е на ход, пот) и таймерите са налице
 *   [H2] ход на участник → зрителят получава актуализация (нова ревизия); картите остават скрити
 *   [G1] зрителят не може да играе: команда → not_a_participant; сядане → отказ; мачът е непроменен
 *   [G2] зрителят няма глас и текстов чат (не е участник)
 *   [L1] „Назад“ (unwatch) → край; повече актуализации няма
 *   [L2] прекъсната връзка → абонаментът е премахнат
 *   [L3] отнето право (вече не е admin) → край 'forbidden'
 *   [L4] приключил мач → край 'finished'
 *
 * Пускане: cd server && npx tsx scripts/checkSvaraSpectatorAdmin.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SVARA_SNAPSHOT_FORBIDDEN_KEYS } from '../src/games/svara/protocol/svaraSnapshotProtocol.js'

const sourceMigrationsDirectoryPath = resolve(process.cwd(), 'database', 'migrations')
process.env.SVARA_TEST_ENABLED = '1'
delete process.env.SVARA_PAID_MATCHES_ENABLED

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }

type Job = { at: number; order: number; callback: () => void }
class Clock implements SvaraClock {
  time = Date.now()
  private order = 0
  readonly jobs = new Set<Job>()
  now = () => this.time
  schedule = (callback: () => void, delay: number) => {
    const job = { at: this.time + Math.max(0, delay), order: this.order++, callback }
    this.jobs.add(job)
    return () => { this.jobs.delete(job) }
  }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let n = 0; n < 100_000; n++) {
      let next: Job | null = null
      for (const job of this.jobs) if (job.at <= end && (!next || job.at < next.at || (job.at === next.at && job.order < next.order))) next = job
      if (!next) break
      this.jobs.delete(next)
      this.time = next.at
      next.callback()
    }
    this.time = end
  }
}

const roots: string[] = []
const closers: Array<() => void> = []

console.log('\ncheckSvaraSpectatorAdmin\n')
try {
  const root = await mkdtemp(join(tmpdir(), 'svara-spectator-'))
  roots.push(root)
  await mkdir(join(root, 'database', 'migrations'), { recursive: true })
  await mkdir(join(root, 'database', 'data'), { recursive: true })
  for (const entry of await readdir(sourceMigrationsDirectoryPath, { withFileTypes: true })) {
    if (entry.isFile() && extname(entry.name).toLowerCase() === '.sql') await cp(join(sourceMigrationsDirectoryPath, entry.name), join(root, 'database', 'migrations', entry.name))
  }
  const { databaseFilePath } = await ensureServerDatabaseReady({ serverRootOverride: root })
  const store = await createSvaraMatchSnapshotStore(databaseFilePath)
  closers.push(() => store.close())

  const clock = new Clock()
  const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now })
  const errors: unknown[] = []
  const lobby = createSvaraLobby({ runtime, clock, hasOtherGameCommitment: () => false, onError: (e) => errors.push(e), getPublicProfile: (id) => ({ displayName: `P-${id.slice(0, 4)}`, avatarUrl: null }) })
  const frames = new Map<string, any[]>()
  const roles = new Map<string, string>()
  const open = new Set<string>()
  const attach = (connectionId: string, profileId: string, role: string) => {
    frames.set(connectionId, []); roles.set(connectionId, role); open.add(connectionId)
    lobby.attachConnection(connectionId, { profileId, getSession: () => (open.has(connectionId) ? { account: { role: roles.get(connectionId)! }, profile: { profileId } } : null) as never,
      send: (frame) => frames.get(connectionId)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) })
  }
  const send = (connectionId: string, message: Record<string, unknown>) => lobby.handle(connectionId, { requestId: randomUUID(), ...message } as never)
  const all = (cid: string, type: string) => (frames.get(cid) ?? []).filter((f) => f.type === type)
  const last = (cid: string, type: string) => all(cid, type).at(-1)

  const [A, B, ADM, SUB, X] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  attach('A', A, 'admin') // участник (може и да е admin)
  attach('B', B, 'pika_team')
  attach('ADM', ADM, 'admin')
  attach('SUB', SUB, 'subadmin')
  attach('X', X, 'user')
  const entryFee = lobby.creationPrize.entryFees()[0]!
  send('A', { type: 'create_svara_table', capacity: 2, entryFee, entryPercent: 1, startMode: 'manual' })
  const matchId = last('A', 'svara_table_updated').table.matchId as string
  send('B', { type: 'join_svara_table', matchId })

  await check('[P2] чакаща маса (още не е започнала) → wrong_phase', () => {
    send('ADM', { type: 'watch_svara_table', matchId })
    assert(last('ADM', 'svara_lobby_error')?.code === 'wrong_phase', JSON.stringify(last('ADM', 'svara_lobby_error')))
    assert(all('ADM', 'svara_spectator_update').length === 0, 'без наблюдение')
  })

  send('A', { type: 'start_svara_table', matchId })
  clock.advance(10_000) // раздаването приключва
  assert(runtime.getPublicTable(matchId).phase === 'in-progress', 'мачът започна')
  const hiddenCards = () => {
    const s = runtime.exportInternalStateForServer(matchId) as { round?: { hands?: Record<string, string[]> } }
    return Object.values(s.round?.hands ?? {}).flat()
  }

  await check('[P1] не-администратор (subadmin, обикновен профил) → отказ; без spectator съобщения', () => {
    send('SUB', { type: 'watch_svara_table', matchId })
    send('X', { type: 'watch_svara_table', matchId })
    assert(last('SUB', 'svara_lobby_error')?.code === 'forbidden_role', `subadmin: ${JSON.stringify(last('SUB', 'svara_lobby_error'))}`)
    assert(last('X', 'svara_lobby_error')?.code === 'forbidden_role', `обикновен: ${JSON.stringify(last('X', 'svara_lobby_error'))}`)
    assert(all('SUB', 'svara_spectator_update').length + all('X', 'svara_spectator_update').length === 0, 'без наблюдение')
  })

  await check('[P2] участник в собствения си мач → not_allowed', () => {
    send('A', { type: 'watch_svara_table', matchId })
    assert(last('A', 'svara_lobby_error')?.code === 'not_allowed', JSON.stringify(last('A', 'svara_lobby_error')))
    assert(all('A', 'svara_spectator_update').length === 0, 'без наблюдение')
  })

  const assertNoHidden = (frame: any, label: string) => {
    const json = JSON.stringify(frame)
    assert(!('you' in frame.snapshot), `${label}: без you`)
    for (const key of [...SVARA_SNAPSHOT_FORBIDDEN_KEYS, 'you', 'handPoints', 'betting', 'revealChoice', 'svaraDecision', 'voiceTableId']) {
      assert(!json.includes(`"${key}"`), `${label}: без ключ ${key}`)
    }
    const cards = hiddenCards()
    assert(cards.length > 0, 'има раздадени карти')
    for (const card of cards) assert(!json.includes(`"${card}"`), `${label}: скрита карта ${card} изтече`)
  }

  await check('[H1] admin наблюдава: отделен snapshot без you/скрити карти; публичните полета и таймерите са налице', () => {
    send('ADM', { type: 'watch_svara_table', matchId })
    const update = last('ADM', 'svara_spectator_update')
    assert(update?.matchId === matchId && update.snapshot?.type === 'svara_spectator_snapshot', JSON.stringify(update)?.slice(0, 300))
    assertNoHidden(update, 'начален')
    const s = update.snapshot
    assert(s.seats.length === 2 && s.seats.every((seat: any) => typeof seat.stack === 'number' && typeof seat.cardCount === 'number'), 'места и чипове')
    assert(s.toActId === runtime.getPlayerSnapshot(matchId, { playerId: A }).toActId, 'кой е на ход')
    assert(typeof s.round?.potTotal === 'number', 'пот')
    assert(update.table.players.length === 2 && update.table.voiceTableId === undefined, 'публичната маса без гласова')
    assert(last('ADM', 'svara_match_timing')?.matchId === matchId, 'таймерите')
  })

  const command = (profileId: string, cid: string, cmd: Record<string, unknown>) => {
    const before = frames.get(cid)!.length
    send(cid, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: runtime.getMatchRevision(matchId), command: cmd })
    return frames.get(cid)!.slice(before).some((f) => f.type === 'svara_command_result' && f.status === 'applied')
  }
  const actOnce = (): boolean => {
    const toAct = runtime.getPlayerSnapshot(matchId, { playerId: A }).toActId
    if (!toAct) return false
    const cid = toAct === A ? 'A' : 'B'
    return ['call', 'no-bet'].some((kind) => command(toAct, cid, { type: 'act', action: { kind } })) || command(toAct, cid, { type: 'look' })
  }

  await check('[H2] ход на участник → зрителят получава актуализация (нова ревизия); картите остават скрити', () => {
    const before = all('ADM', 'svara_spectator_update').length
    const revision = last('ADM', 'svara_spectator_update').snapshot.revision
    let applied = false
    for (let i = 0; i < 20 && !applied; i++) { applied = actOnce(); if (!applied) clock.advance(1_000) }
    assert(applied, 'участник направи ход')
    const updates = all('ADM', 'svara_spectator_update')
    assert(updates.length > before && updates.at(-1).snapshot.revision > revision, 'нова ревизия')
    for (const update of updates) assertNoHidden(update, 'актуализация')
  })

  await check('[G1] зрителят не може да играе: команда → not_a_participant; сядане → отказ; мачът е непроменен', () => {
    const revision = runtime.getMatchRevision(matchId)
    send('ADM', { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: revision, command: { type: 'act', action: { kind: 'fold' } } })
    assert(last('ADM', 'svara_command_error')?.code === 'not_a_participant', JSON.stringify(last('ADM', 'svara_command_error')))
    send('ADM', { type: 'join_svara_table', matchId })
    assert(last('ADM', 'svara_lobby_error') !== undefined, 'сядането е отказано')
    assert(runtime.getMatchRevision(matchId) === revision, 'мачът не е променен')
    assert(!runtime.getPublicTable(matchId).players.some((p) => p.playerId === ADM), 'не заема място')
  })

  await check('[G2] зрителят няма глас и текстов чат (не е участник)', () => {
    assert(lobby.findChatMembership('ADM') === null, 'без текстов чат')
    const seat = lobby.resolveVoiceSeat(ADM, { voiceTableId: 'x', phase: 'in_game', privateRoomId: null, serverRoomId: matchId })
    assert(seat.relation === 'none', `без глас: ${JSON.stringify(seat)}`)
  })

  await check('[L1] „Назад“ (unwatch) → край; повече актуализации няма', () => {
    attach('ADM2', ADM, 'admin')
    send('ADM2', { type: 'watch_svara_table', matchId })
    send('ADM2', { type: 'unwatch_svara_table', matchId })
    assert(last('ADM2', 'svara_spectator_ended')?.reason === 'left', JSON.stringify(last('ADM2', 'svara_spectator_ended')))
    const count = all('ADM2', 'svara_spectator_update').length
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(all('ADM2', 'svara_spectator_update').length === count, 'без актуализации след излизане')
  })

  await check('[L2] прекъсната връзка → абонаментът е премахнат', () => {
    attach('ADM3', ADM, 'admin')
    send('ADM3', { type: 'watch_svara_table', matchId })
    const count = all('ADM3', 'svara_spectator_update').length
    open.delete('ADM3')
    lobby.disconnect('ADM3')
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(all('ADM3', 'svara_spectator_update').length === count, 'без доставка след прекъсване')
  })

  await check('[L3] отнето право (вече не е admin) → край forbidden', () => {
    attach('ADM4', ADM, 'admin')
    send('ADM4', { type: 'watch_svara_table', matchId })
    roles.set('ADM4', 'user')
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(last('ADM4', 'svara_spectator_ended')?.reason === 'forbidden', JSON.stringify(last('ADM4', 'svara_spectator_ended')))
  })

  await check('[L4] приключил мач → край finished; без грешки', () => {
    assert(command(A, 'A', { type: 'exit' }), 'A излезе')
    for (let i = 0; i < 60 && runtime.getPublicTable(matchId).phase === 'in-progress'; i++) clock.advance(1_000)
    assert(runtime.getPublicTable(matchId).phase === 'finished', `фаза: ${runtime.getPublicTable(matchId).phase}`)
    assert(last('ADM', 'svara_spectator_ended')?.reason === 'finished', JSON.stringify(last('ADM', 'svara_spectator_ended')))
    assert(errors.length === 0, errors.map(String).join('; '))
  })
  lobby.shutdown()
} finally {
  for (const close of closers.reverse()) { try { close() } catch { /* */ } }
  for (const root of roots) await rm(root, { recursive: true, force: true }).catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
