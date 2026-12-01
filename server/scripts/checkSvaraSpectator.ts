/**
 * checkSvaraSpectator.ts — наблюдение („Гледай“) на „Свара“ върху истинското
 * lobby, runtime и ОБЩАТА гласова услуга. Реална временна SQLite база; без
 * LiveKit мрежа (presence/токенът се отказват преди нея). Модел: „Не се сърди
 * човече“ — всеки влязъл профил с достъп до играта; заключена маса — само с
 * право за сядане; без изключения по роля.
 *
 *   [A1] обикновен потребител БЕЗ достъп до „Свара“ (затворен режим) → отказ
 *   [A2] обикновен потребител с достъп (публичен режим) → гледа отключена маса
 *   [A3] чакаща маса → wrong_phase; участник в собствения мач → not_allowed
 *   [A4] заключена маса: непоканен (вкл. admin) → table_locked; поканен (не седнал) → гледа
 *   [H1] отделен snapshot без you/скрити карти/вътрешни ключове; публичните полета и таймерите
 *   [H2] ход на участник → актуализация; картите остават скрити
 *   [G1] зрителят не може да играе или да седне; мачът е непроменен
 *   [V1] маса с глас: зрителят НЕ получава гласовата маса; presence и токен — отказ (сървър)
 *   [V2] играчите запазват гласа си (presence/участия), зрителят не ги засяга
 *   [L1] „Назад“ → край; [L2] прекъсната връзка → без доставка
 *   [L3] отпаднал достъп (затворен режим) → край forbidden; [L4] приключил мач → край finished
 *   [P1] наблюдението е VIP функция: без VIP → vip_required (вкл. поканен за заключена маса)
 *   [P2] отнет VIP → revalidateSpectators() прекратява (vip_required); [P3] и при следващо обновяване
 *
 * Пускане: cd server && npx tsx scripts/checkSvaraSpectator.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby, type SvaraVoiceHooks } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { setSvaraPublicAccessProvider } from '../src/games/svara/svaraAccess.js'
import { SVARA_SNAPSHOT_FORBIDDEN_KEYS } from '../src/games/svara/protocol/svaraSnapshotProtocol.js'
import { createVoiceChatService, type VoiceChatService } from '../src/voice/voiceChatService.js'
import { createVoiceChatStore } from '../src/voice/voiceChatStore.js'
import { createVoiceLiveKitApi } from '../src/voice/voiceLiveKitApi.js'
import { createVoiceLiveKitDispatcher } from '../src/voice/voiceLiveKitDispatcher.js'
import { createVoiceTokenSigner } from '../src/voice/voiceTokenIssuer.js'

const sqliteModule = await import('node:sqlite')
const sourceMigrationsDirectoryPath = resolve(process.cwd(), 'database', 'migrations')
process.env.SVARA_TEST_ENABLED = '1'
delete process.env.SVARA_PAID_MATCHES_ENABLED
let publicAccess = false
setSvaraPublicAccessProvider(() => publicAccess)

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

console.log('\ncheckSvaraSpectator\n')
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
  const voiceStore = await createVoiceChatStore(databaseFilePath)
  closers.push(() => (voiceStore as { close?: () => void }).close?.())
  assert(voiceStore.setMode('public', { profileId: null }).ok, 'voice public')
  const raw = new sqliteModule.DatabaseSync(databaseFilePath, { open: true, enableForeignKeyConstraints: true })
  closers.push(() => raw.close())
  const seed = (name: string): string => {
    const profileId = randomUUID(), accountId = randomUUID()
    raw.prepare(`INSERT INTO accounts (account_id, email, password_hash) VALUES (?, ?, 'x');`).run(accountId, `${accountId}@example.test`)
    raw.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?, 'human');`).run(profileId, accountId, name, `${name.toLowerCase()}-${profileId.slice(0, 8)}`)
    return profileId
  }

  const clock = new Clock()
  const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now })
  const errors: unknown[] = []
  const frames = new Map<string, any[]>()
  const roles = new Map<string, string>()
  const open = new Set<string>()
  const sent: Array<{ connectionId: string; message: any }> = []
  const vip = new Set<string>()
  let lobbyRef: ReturnType<typeof createSvaraLobby> | null = null
  // Общата гласова услуга — „Свара“ с истинския адаптер на lobby-то (както в index.ts).
  const voice: VoiceChatService = createVoiceChatService({
    store: voiceStore,
    liveKit: {
      api: createVoiceLiveKitApi({ apiUrl: 'http://127.0.0.1:9', apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }, { requestTimeoutSeconds: 0.2 }),
      wsUrl: 'ws://127.0.0.1:9',
      signToken: createVoiceTokenSigner({ apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }),
    },
    dispatcher: createVoiceLiveKitDispatcher({ retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxAttempts: 1, hardTimeoutMs: 500, breakerFailureThreshold: 50 }),
    games: [
      { gameId: 'belot', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      { gameId: 'svara', resolveSeat: (profileId, table) => lobbyRef!.resolveVoiceSeat(profileId, table), listRestoredTables: () => lobbyRef!.listVoiceRestoredTables() },
    ],
    isConnectionOpen: (connectionId) => open.has(connectionId),
    sendToConnection: (connectionId, message) => { sent.push({ connectionId, message }) },
    isVipActive: (profileId) => vip.has(profileId),
    isBanned: () => false,
    getChatMuteStatus: () => ({ isMuted: false, mutedUntil: null }),
    env: {},
    log: () => {},
    reconcilerOptions: { scheduler: { setTimeout: () => 0, clearTimeout: () => {} }, now: () => Date.now(), retryBaseDelayMs: 1_000 },
  })
  const voiceHooks: SvaraVoiceHooks = {
    reserve: (profileId) => { const r = voice.reserveVoiceTable({ gameId: 'svara', profileId, isFullAdmin: false }); return r.ok ? { ok: true, voiceTableId: r.voiceTableId } : { ok: false, message: r.message } },
    abortReservation: (id) => voice.abortReservation(id),
    attachWaitingTable: (id, matchId, creator) => voice.attachWaitingTable(id, matchId, creator),
    memberSeated: (id, profileId) => voice.onMemberSeated(id, profileId),
    memberRemoved: (id, profileId, reason) => voice.onMemberRemoved(id, profileId, reason),
    waitingEnded: (id, reason) => voice.onWaitingRoomEnded(id, reason),
    matchStarted: (id, matchId) => voice.onMatchStarted(id, matchId),
    matchRemoved: (id) => voice.onMatchRemoved(id),
    describeSpeak: (id, profileId) => voice.describeSpeakPreview(id, profileId),
  }
  const lobby = createSvaraLobby({ runtime, clock, hasOtherGameCommitment: () => false, onError: (e) => errors.push(e),
    getPublicProfile: (id) => ({ displayName: `P-${id.slice(0, 4)}`, avatarUrl: null }), voice: voiceHooks, isVipActive: (id) => vip.has(id) })
  lobbyRef = lobby
  voice.boot()
  const attach = (connectionId: string, profileId: string, role: string) => {
    frames.set(connectionId, []); roles.set(connectionId, role); open.add(connectionId)
    lobby.attachConnection(connectionId, { profileId, getSession: () => (open.has(connectionId) ? { account: { role: roles.get(connectionId)! }, profile: { profileId } } : null) as never,
      send: (frame) => frames.get(connectionId)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) })
  }
  const send = (connectionId: string, message: Record<string, unknown>) => lobby.handle(connectionId, { requestId: randomUUID(), ...message } as never)
  const all = (cid: string, type: string) => (frames.get(cid) ?? []).filter((f) => f.type === type)
  const last = (cid: string, type: string) => all(cid, type).at(-1)
  const presence = (connectionId: string, profileId: string, voiceTableId: string) => {
    const from = sent.length
    voice.handlePresence(connectionId, profileId, { type: 'voice_presence', voiceTableId, clientInstanceId: `ci-${connectionId}`, onTableScreen: true })
    return sent.slice(from).reverse().find((s) => s.connectionId === connectionId && s.message.type === 'voice_presence_result')?.message
  }

  // Обикновени потребители (роля user) — достъпът идва от публичния режим.
  const [A, B, X, D, E, F, ADM] = ['Ana', 'Boris', 'Xena', 'Dimo', 'Emil', 'Fani', 'Admin'].map(seed) as [string, string, string, string, string, string, string]
  vip.add(A)
  for (const [cid, pid, role] of [['A', A, 'user'], ['B', B, 'user'], ['X', X, 'user'], ['D', D, 'user'], ['E', E, 'user'], ['F', F, 'user'], ['ADM', ADM, 'admin']] as const) attach(cid, pid, role)
  publicAccess = true
  const entryFee = lobby.creationPrize.entryFees()[0]!
  // M1: отключена маса с глас (A — VIP създател, B).
  send('A', { type: 'create_svara_table', capacity: 2, entryFee, entryPercent: 1, startMode: 'manual', voiceEnabled: true })
  const m1 = last('A', 'svara_table_updated').table
  const matchId = m1.matchId as string
  const voiceTableId = m1.voiceTableId as string
  assert(voiceTableId, 'маса с глас')
  send('B', { type: 'join_svara_table', matchId })

  await check('[A3] чакаща маса → wrong_phase', () => {
    vip.add(X)
    send('X', { type: 'watch_svara_table', matchId })
    vip.delete(X)
    assert(last('X', 'svara_lobby_error')?.code === 'wrong_phase', JSON.stringify(last('X', 'svara_lobby_error')))
  })

  // M2: заключена маса (D създател; E поканен, но не седи; F поканен и седи).
  send('D', { type: 'create_svara_table', capacity: 2, entryFee, entryPercent: 1, startMode: 'manual', locked: true })
  const lockedId = last('D', 'svara_table_updated').table.matchId as string
  assert(lobby.authorizeTableInvitee(lockedId, E) && lobby.authorizeTableInvitee(lockedId, F), 'покани')
  send('F', { type: 'join_svara_table', matchId: lockedId })
  // Двата мача стартират заедно; часовникът — само до края на раздаването (без изтекли ходове).
  send('A', { type: 'start_svara_table', matchId })
  send('D', { type: 'start_svara_table', matchId: lockedId })
  clock.advance(10_000)
  assert(runtime.getPublicTable(matchId).phase === 'in-progress', 'M1 започна')
  assert(runtime.getPublicTable(lockedId).phase === 'in-progress', 'M2 започна')

  const hiddenCards = (id: string) => Object.values((runtime.exportInternalStateForServer(id) as { round?: { hands?: Record<string, string[]> } }).round?.hands ?? {}).flat()
  /** Всички ключове на обекта (рекурсивно) — проверката е за КЛЮЧОВЕ, не за стойности. */
  const keysOf = (value: unknown, out = new Set<string>()): Set<string> => {
    if (value && typeof value === 'object') for (const [key, nested] of Object.entries(value)) { out.add(key); keysOf(nested, out) }
    return out
  }
  const assertNoHidden = (frame: any, id: string, label: string) => {
    const json = JSON.stringify(frame)
    assert(!('you' in frame.snapshot), `${label}: без you`)
    const keys = keysOf(frame)
    for (const key of [...SVARA_SNAPSHOT_FORBIDDEN_KEYS, 'you', 'handPoints', 'betting', 'revealChoice', 'svaraDecision', 'voiceTableId']) assert(!keys.has(key), `${label}: без ключ ${key}`)
    const cards = hiddenCards(id)
    assert(cards.length > 0, 'има раздадени карти')
    for (const card of cards) assert(!json.includes(`"${card}"`), `${label}: скрита карта ${card}`)
  }

  await check('[A1] обикновен потребител БЕЗ достъп до „Свара“ (затворен режим) → отказ', () => {
    publicAccess = false
    send('X', { type: 'watch_svara_table', matchId })
    publicAccess = true
    assert(last('X', 'svara_lobby_error')?.code === 'forbidden_role', JSON.stringify(last('X', 'svara_lobby_error')))
    assert(all('X', 'svara_spectator_update').length === 0, 'без наблюдение')
  })

  await check('[P1] влязъл потребител с достъп, но БЕЗ VIP → vip_required (сървър)', () => {
    send('X', { type: 'watch_svara_table', matchId })
    assert(last('X', 'svara_lobby_error')?.code === 'vip_required', JSON.stringify(last('X', 'svara_lobby_error')))
    assert(all('X', 'svara_spectator_update').length === 0, 'без наблюдение')
    send('E', { type: 'watch_svara_table', matchId: lockedId })
    assert(last('E', 'svara_lobby_error')?.code === 'vip_required', `поканен без VIP: ${JSON.stringify(last('E', 'svara_lobby_error'))}`)
    assert(all('E', 'svara_spectator_update').length === 0, 'поканен без VIP не гледа')
  })
  // Оттук зрителите са VIP.
  vip.add(X); vip.add(E); vip.add(ADM)

  await check('[A3] участник в собствения мач → not_allowed', () => {
    send('A', { type: 'watch_svara_table', matchId })
    assert(last('A', 'svara_lobby_error')?.code === 'not_allowed', JSON.stringify(last('A', 'svara_lobby_error')))
  })

  await check('[A4] заключена маса: непоканен VIP (вкл. admin) → table_locked; поканен VIP (не седнал) → гледа', () => {
    send('X', { type: 'watch_svara_table', matchId: lockedId })
    assert(last('X', 'svara_lobby_error')?.code === 'table_locked', `непоканен: ${JSON.stringify(last('X', 'svara_lobby_error'))}`)
    send('ADM', { type: 'watch_svara_table', matchId: lockedId })
    assert(last('ADM', 'svara_lobby_error')?.code === 'table_locked', `admin без покана: ${JSON.stringify(last('ADM', 'svara_lobby_error'))}`)
    assert(all('X', 'svara_spectator_update').length + all('ADM', 'svara_spectator_update').length === 0, 'без наблюдение')
    send('E', { type: 'watch_svara_table', matchId: lockedId })
    const update = last('E', 'svara_spectator_update')
    assert(update?.matchId === lockedId, `поканеният гледа: ${JSON.stringify(last('E', 'svara_lobby_error'))}`)
    assertNoHidden(update, lockedId, 'заключена')
    send('E', { type: 'unwatch_svara_table', matchId: lockedId })
  })

  await check('[A2][H1] обикновен потребител гледа: отделен snapshot без you/скрити карти; публичните полета и таймерите', () => {
    send('X', { type: 'watch_svara_table', matchId })
    const update = last('X', 'svara_spectator_update')
    assert(update?.matchId === matchId && update.snapshot?.type === 'svara_spectator_snapshot', JSON.stringify(update)?.slice(0, 300))
    assertNoHidden(update, matchId, 'начален')
    const s = update.snapshot
    assert(s.seats.length === 2 && s.seats.every((seat: any) => typeof seat.stack === 'number'), 'места и чипове')
    assert(s.toActId === runtime.getPlayerSnapshot(matchId, { playerId: A }).toActId, 'кой е на ход')
    assert(typeof s.round?.potTotal === 'number', 'пот')
    assert(last('X', 'svara_match_timing')?.matchId === matchId, 'таймерите')
  })

  await check('[V1] маса с глас: зрителят НЕ получава гласовата маса; presence и токен — отказ (сървър)', async () => {
    const update = last('X', 'svara_spectator_update')
    assert(update.table.voiceTableId === undefined && !JSON.stringify(update).includes(voiceTableId), 'без гласовата маса в кадрите')
    assert(lobby.resolveVoiceSeat(X, voiceStore.getVoiceTable(voiceTableId)!).relation === 'none', 'зрителят не е място за гласа')
    const denied = presence('X', X, voiceTableId)
    assert(denied?.ok === false && denied.code === 'not_a_player', `presence: ${JSON.stringify(denied)}`)
    let token: { status: number; body: Record<string, unknown> } | null = null
    await voice.handleTokenRequest({ profileId: X, voiceTableId, clientInstanceId: 'ci-X-token' }, (result) => { token = result as never })
    assert(token !== null && (token as { status: number }).status !== 200, `токен: ${JSON.stringify(token)}`)
    assert(voice.describeSpeakPreview(voiceTableId, X) === null, 'без участие в гласа')
  })

  await check('[V2] играчите запазват гласа си; зрителят не ги засяга', () => {
    for (const [cid, pid] of [['A', A], ['B', B]] as const) {
      const ok = presence(cid, pid, voiceTableId)
      assert(ok?.ok === true, `${cid} presence: ${JSON.stringify(ok)}`)
      assert(voice.describeSpeakPreview(voiceTableId, pid) !== null, `${cid} участие`)
    }
    assert(voice.describeSpeakPreview(voiceTableId, A)?.canSpeak === true, 'VIP създателят говори')
    assert(voiceStore.getVoiceTable(voiceTableId)?.status === 'active', 'масата е активна')
  })

  const command = (cid: string, cmd: Record<string, unknown>) => {
    const before = frames.get(cid)!.length
    send(cid, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: runtime.getMatchRevision(matchId), command: cmd })
    return frames.get(cid)!.slice(before).some((f) => f.type === 'svara_command_result' && f.status === 'applied')
  }
  const actOnce = (): boolean => {
    const toAct = runtime.getPlayerSnapshot(matchId, { playerId: A }).toActId
    if (!toAct) return false
    const cid = toAct === A ? 'A' : 'B'
    return command(cid, { type: 'look' }) || ['call', 'no-bet'].some((kind) => command(cid, { type: 'act', action: { kind } }))
  }

  await check('[H2] ход на участник → актуализация; картите остават скрити', () => {
    const before = all('X', 'svara_spectator_update').length
    let applied = false
    for (let i = 0; i < 20 && !applied; i++) { applied = actOnce(); if (!applied) clock.advance(1_000) }
    assert(applied, 'ход')
    const updates = all('X', 'svara_spectator_update')
    assert(updates.length > before, 'нова актуализация')
    for (const update of updates) assertNoHidden(update, matchId, 'актуализация')
  })

  await check('[G1] зрителят не може да играе или да седне; мачът е непроменен', () => {
    const revision = runtime.getMatchRevision(matchId)
    send('X', { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: revision, command: { type: 'act', action: { kind: 'fold' } } })
    assert(last('X', 'svara_command_error')?.code === 'not_a_participant', JSON.stringify(last('X', 'svara_command_error')))
    send('X', { type: 'join_svara_table', matchId })
    assert(last('X', 'svara_lobby_error') !== undefined, 'сядането е отказано')
    assert(runtime.getMatchRevision(matchId) === revision, 'непроменен')
    assert(!runtime.getPublicTable(matchId).players.some((p) => p.playerId === X), 'без място')
    assert(lobby.findChatMembership('X') === null, 'без текстов чат')
  })

  await check('[L1] „Назад“ → край; без актуализации', () => {
    attach('X2', X, 'user')
    send('X2', { type: 'watch_svara_table', matchId })
    send('X2', { type: 'unwatch_svara_table', matchId })
    assert(last('X2', 'svara_spectator_ended')?.reason === 'left', JSON.stringify(last('X2', 'svara_spectator_ended')))
    const count = all('X2', 'svara_spectator_update').length
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(all('X2', 'svara_spectator_update').length === count, 'без актуализации')
  })

  await check('[L2] прекъсната връзка → без доставка', () => {
    attach('X3', X, 'user')
    send('X3', { type: 'watch_svara_table', matchId })
    const count = all('X3', 'svara_spectator_update').length
    open.delete('X3')
    lobby.disconnect('X3')
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(all('X3', 'svara_spectator_update').length === count, 'без доставка')
  })

  await check('[L3] отпаднал достъп (затворен режим) → край forbidden', () => {
    publicAccess = false
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    publicAccess = true
    assert(last('X', 'svara_spectator_ended')?.reason === 'forbidden', JSON.stringify(last('X', 'svara_spectator_ended')))
  })

  await check('[P2] отнет/изтекъл VIP по време на наблюдение → периодичната проверка прекратява (vip_required)', () => {
    attach('X5', X, 'user')
    send('X5', { type: 'watch_svara_table', matchId })
    assert(last('X5', 'svara_spectator_update')?.matchId === matchId, 'гледа')
    vip.delete(X)
    lobby.revalidateSpectators()
    assert(last('X5', 'svara_spectator_ended')?.reason === 'vip_required', JSON.stringify(last('X5', 'svara_spectator_ended')))
    const count = all('X5', 'svara_spectator_update').length
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(all('X5', 'svara_spectator_update').length === count, 'без доставка след края')
    vip.add(X)
  })

  await check('[P3] отнет VIP → и следващото обновяване на мача прекратява наблюдението (vip_required)', () => {
    attach('X6', X, 'user')
    send('X6', { type: 'watch_svara_table', matchId })
    assert(last('X6', 'svara_spectator_update')?.matchId === matchId, 'гледа')
    vip.delete(X)
    for (let i = 0; i < 10 && !actOnce(); i++) clock.advance(1_000)
    assert(last('X6', 'svara_spectator_ended')?.reason === 'vip_required', JSON.stringify(last('X6', 'svara_spectator_ended')))
    vip.add(X)
  })

  await check('[L4] приключил мач → край finished; гласът се освобождава; без грешки', () => {
    attach('X4', X, 'user')
    send('X4', { type: 'watch_svara_table', matchId })
    assert(command('A', { type: 'exit' }), 'A излезе')
    for (let i = 0; i < 60 && runtime.getPublicTable(matchId).phase === 'in-progress'; i++) clock.advance(1_000)
    assert(runtime.getPublicTable(matchId).phase === 'finished', 'приключи')
    assert(last('X4', 'svara_spectator_ended')?.reason === 'finished', JSON.stringify(last('X4', 'svara_spectator_ended')))
    assert(voiceStore.getVoiceTable(voiceTableId)?.status !== 'active', 'гласовата маса е освободена')
    assert(errors.length === 0, errors.map(String).join('; '))
  })
  lobby.shutdown()
} finally {
  for (const close of closers.reverse()) { try { close() } catch { /* */ } }
  for (const root of roots) await rm(root, { recursive: true, force: true }).catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
