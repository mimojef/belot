/**
 * checkSvaraCommunicationStage6.ts — Етап 6: текстов и VIP гласов чат в „Свара“
 * върху ОБЩИТЕ услуги (tableChatService + voiceChatService) и истинското
 * lobby на „Свара“. Реална временна SQLite база с всички миграции; без LiveKit
 * мрежа (резервация, boot, presence и прекратяването не я ползват). Тестът НЕ
 * проверява реален звук — само сигнализацията и правата.
 *
 *   [V1] voiceEnabled без гласова услуга / отказана резервация → масата НЕ се създава
 *   [V2] ОБЩ лимит с Белот (max_tables): Белот заема слота → „Свара“ получава capacity_reached
 *   [V3] създаване с глас: един ред за игра 'svara', чакалнята е вързана, създателят — участник;
 *        voiceTableId само към участника с право; voiceSpeak; знак voiceChat в списъка за всички
 *   [V4] чакалня: сядане/ставане → участия; presence: само живата връзка на участника
 *   [C1] текстов чат в чакалнята: участници получават; външен — not_member
 *   [V5] старт: същата гласова маса минава в мача (in_game), без второ резервиране;
 *        текстов чат след старта НЯМА: сървърът отказва (not_member), историята е изчистена
 *   [V6] reconnect: нова връзка → presence с новата; без нова гласова маса
 *   [V7] отпаднал (без чипове) → губи гласа: voice_access_ended, участието приключва,
 *        presence отказан; без voiceTableId в изгледа; без текстов чат
 *   [V8] доброволно излязъл → губи гласа и чата; останалите продължават
 *   [V9] край на мача → гласовата маса се освобождава (слотът се връща)
 *   [V10] закрита / изтекла чакаща маса → освобождаване (+ край на чата)
 *   [V11] рестарт: възстановени чакаща и започнала маса се пазят (boot), без събития при
 *        възстановяването; присядане след рестарта → участие; масата е същата
 *   [V12] Белот: адаптерът и обвивките без промяна (резервация с game_id 'belot')
 *
 * Пускане: cd server && npx tsx scripts/checkSvaraCommunicationStage6.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createPrivateRoomChatStore } from '../src/game/privateRoomChatStore.js'
import { createSvaraLobby, type SvaraVoiceHooks } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { createGameTableRegistry, type GameTableAdapter } from '../src/tables/gameTableRegistry.js'
import { createTableChatService } from '../src/tables/tableChatService.js'
import { createVoiceChatService, type VoiceChatService } from '../src/voice/voiceChatService.js'
import { createVoiceChatStore, type VoiceChatStore } from '../src/voice/voiceChatStore.js'
import { createVoiceLiveKitApi } from '../src/voice/voiceLiveKitApi.js'
import { createVoiceLiveKitDispatcher } from '../src/voice/voiceLiveKitDispatcher.js'
import { createVoiceTokenSigner } from '../src/voice/voiceTokenIssuer.js'

const sqliteModule = await import('node:sqlite')
const sourceMigrationsDirectoryPath = resolve(process.cwd(), 'database', 'migrations')
process.env.SVARA_TEST_ENABLED = '1'
delete process.env.SVARA_PAID_MATCHES_ENABLED

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed++
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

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

const tempRoots: string[] = []
const closers: Array<() => void> = []

async function freshDatabase() {
  const root = await mkdtemp(join(tmpdir(), 'svara-stage6-'))
  tempRoots.push(root)
  await mkdir(join(root, 'database', 'migrations'), { recursive: true })
  await mkdir(join(root, 'database', 'data'), { recursive: true })
  for (const entry of await readdir(sourceMigrationsDirectoryPath, { withFileTypes: true })) {
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.sql') continue
    await cp(join(sourceMigrationsDirectoryPath, entry.name), join(root, 'database', 'migrations', entry.name))
  }
  const { databaseFilePath: path } = await ensureServerDatabaseReady({ serverRootOverride: root })
  const voiceStore = await createVoiceChatStore(path)
  closers.push(() => (voiceStore as { close?: () => void }).close?.())
  assert(voiceStore.setMode('public', { profileId: null }).ok, 'setMode public')
  const svaraStore = await createSvaraMatchSnapshotStore(path)
  closers.push(() => svaraStore.close())
  const raw = new sqliteModule.DatabaseSync(path, { open: true, enableForeignKeyConstraints: true })
  closers.push(() => raw.close())
  const seedProfile = (name: string): string => {
    const profileId = randomUUID()
    const accountId = randomUUID()
    raw.prepare(`INSERT INTO accounts (account_id, email, password_hash) VALUES (?, ?, 'x');`).run(accountId, `${accountId}@example.test`)
    raw.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?, 'human');`)
      .run(profileId, accountId, name, `${name.toLowerCase()}-${profileId.slice(0, 8)}`)
    return profileId
  }
  return { path, voiceStore, svaraStore, raw, seedProfile }
}

type Sent = Array<{ connectionId: string; message: any }>

/** Общата гласова услуга с Белот (тестов адаптер) и „Свара“ — истинският адаптер на lobby-то. */
function makeVoice(store: VoiceChatStore, svara: () => ReturnType<typeof createSvaraLobby>, vip: Set<string>, openConnections: Set<string>, sent: Sent): VoiceChatService {
  return createVoiceChatService({
    store,
    liveKit: {
      api: createVoiceLiveKitApi({ apiUrl: 'http://127.0.0.1:9', apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }, { requestTimeoutSeconds: 0.2 }),
      wsUrl: 'ws://127.0.0.1:9',
      signToken: createVoiceTokenSigner({ apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }),
    },
    dispatcher: createVoiceLiveKitDispatcher({ retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxAttempts: 1, hardTimeoutMs: 500, breakerFailureThreshold: 50 }),
    games: [
      { gameId: 'belot', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      // Точно както в index.ts.
      { gameId: 'svara', resolveSeat: (profileId, table) => svara().resolveVoiceSeat(profileId, table), listRestoredTables: () => svara().listVoiceRestoredTables() },
    ],
    isConnectionOpen: (connectionId) => openConnections.has(connectionId),
    sendToConnection: (connectionId, message) => { sent.push({ connectionId, message }) },
    isVipActive: (profileId) => vip.has(profileId),
    isBanned: () => false,
    getChatMuteStatus: () => ({ isMuted: false, mutedUntil: null }),
    env: {},
    log: () => {},
    reconcilerOptions: { scheduler: { setTimeout: () => 0, clearTimeout: () => {} }, now: () => Date.now(), retryBaseDelayMs: 1_000 },
  })
}

/** Куките на lobby-то — точно както в index.ts. */
function voiceHooks(service: VoiceChatService, admins: Set<string> = new Set()): SvaraVoiceHooks {
  return {
    reserve: (profileId) => {
      const result = service.reserveVoiceTable({ gameId: 'svara', profileId, isFullAdmin: admins.has(profileId) })
      return result.ok ? { ok: true, voiceTableId: result.voiceTableId } : { ok: false, message: result.message }
    },
    abortReservation: (id) => service.abortReservation(id),
    attachWaitingTable: (id, matchId, creator) => service.attachWaitingTable(id, matchId, creator),
    memberSeated: (id, profileId) => service.onMemberSeated(id, profileId),
    memberRemoved: (id, profileId, reason) => service.onMemberRemoved(id, profileId, reason),
    waitingEnded: (id, reason) => service.onWaitingRoomEnded(id, reason),
    matchStarted: (id, matchId) => service.onMatchStarted(id, matchId),
    matchRemoved: (id) => service.onMatchRemoved(id),
    describeSpeak: (id, profileId) => service.describeSpeakPreview(id, profileId),
  }
}

function makeHarness(db: Awaited<ReturnType<typeof freshDatabase>>, options: { clock?: Clock; persistence?: boolean; withVoice?: boolean; vip?: Set<string> } = {}) {
  const clock = options.clock ?? new Clock()
  const sent: Sent = []
  const openConnections = new Set<string>()
  const vip = options.vip ?? new Set<string>()
  const errors: unknown[] = []
  const chatEnded: string[] = []
  let lobbyRef: ReturnType<typeof createSvaraLobby> | null = null
  const voice = makeVoice(db.voiceStore, () => lobbyRef!, vip, openConnections, sent)
  const runtime = options.persistence ? undefined : createSvaraMatchRuntime({ persistence: db.svaraStore, now: clock.now })
  const lobby = createSvaraLobby({
    ...(runtime ? { runtime } : { persistence: db.svaraStore }),
    clock,
    hasOtherGameCommitment: () => false,
    onError: (error) => errors.push(error),
    getPublicProfile: (id) => ({ displayName: `P-${id.slice(0, 4)}`, avatarUrl: null }),
    ...(options.withVoice === false ? {} : { voice: voiceHooks(voice) }),
    onTableChatEnded: (matchId) => { chatEnded.push(matchId); chat.clearTable('svara', matchId) },
  })
  lobbyRef = lobby
  // Текстовият чат — общата услуга с адаптера на „Свара“ (както в index.ts).
  const chatStore = createPrivateRoomChatStore()
  const svaraAdapter: GameTableAdapter = { gameId: 'svara', chatDelivery: 'table', findMembership: (cid) => lobby.findChatMembership(cid) }
  const connectionProfiles = new Map<string, string>()
  const chat = createTableChatService({
    registry: createGameTableRegistry([svaraAdapter]),
    store: chatStore,
    getConnectionProfileId: (cid) => connectionProfiles.get(cid) ?? null,
    getMuteSnapshot: () => ({ isMuted: false }),
    send: (connectionId, message) => { frames.get(connectionId)?.push(message) },
    mutedMessage: 'muted',
  })
  const frames = new Map<string, any[]>()
  const attach = (connectionId: string, profileId: string) => {
    const session = { account: { role: 'admin' }, profile: { profileId } } as SvaraAccessSession
    frames.set(connectionId, [])
    openConnections.add(connectionId)
    connectionProfiles.set(connectionId, profileId)
    lobby.attachConnection(connectionId, { profileId, getSession: () => (openConnections.has(connectionId) ? session : null), send: (frame) => frames.get(connectionId)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) })
  }
  const disconnect = (connectionId: string) => {
    openConnections.delete(connectionId)
    lobby.disconnect(connectionId)
    voice.onGameConnectionClosed(connectionId)
  }
  const send = (connectionId: string, message: Record<string, unknown>) => lobby.handle(connectionId, { requestId: randomUUID(), ...message } as never)
  const entryFee = lobby.creationPrize.entryFees()[0]!
  const create = (connectionId: string, capacity: 2 | 3 | 4, extra: Record<string, unknown> = {}) =>
    send(connectionId, { type: 'create_svara_table', capacity, entryFee, entryPercent: 1, startMode: 'manual', ...extra })
  const last = (connectionId: string, type: string) => [...(frames.get(connectionId) ?? [])].reverse().find((frame) => frame.type === type)
  return { clock, sent, openConnections, vip, errors, chatEnded, voice, lobby, runtime, chat, frames, attach, disconnect, send, create, last }
}

const presence = (h: ReturnType<typeof makeHarness>, connectionId: string, profileId: string, voiceTableId: string, clientInstanceId = `ci-${connectionId}`) => {
  const from = h.sent.length
  h.voice.handlePresence(connectionId, profileId, { type: 'voice_presence', voiceTableId, clientInstanceId, onTableScreen: true })
  return h.sent.slice(from).reverse().find((s) => s.connectionId === connectionId && s.message.type === 'voice_presence_result' && s.message.voiceTableId === voiceTableId)?.message
}

console.log('\ncheckSvaraCommunicationStage6\n')

try {
  const db = await freshDatabase()
  const [A, B, C, D, E, X] = ['Ana', 'Boris', 'Cveti', 'Dimo', 'Emil', 'Xena'].map(db.seedProfile) as [string, string, string, string, string, string]

  await check('[V1] voiceEnabled без гласова услуга / отказана резервация (без VIP) → масата не е създадена, слот не е зает', () => {
    const plain = makeHarness(db, { withVoice: false })
    plain.voice.boot()
    plain.attach('a0', A)
    plain.create('a0', 2, { voiceEnabled: true })
    const err = plain.last('a0', 'svara_lobby_error')
    assert(err?.code === 'voice_unavailable', `без услуга: ${JSON.stringify(err)}`)
    assert(plain.lobby.findCommitment(A) === null, 'без маса')
    plain.lobby.shutdown()
    const h = makeHarness(db)
    h.voice.boot()
    h.attach('a1', A)
    h.create('a1', 2, { voiceEnabled: true })
    const vipErr = h.last('a1', 'svara_lobby_error')
    assert(vipErr?.code === 'voice_unavailable' && /VIP/.test(vipErr.message), `без VIP: ${JSON.stringify(vipErr)}`)
    assert(h.lobby.findCommitment(A) === null, 'без маса без VIP')
    const rows = db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE status = 'active'`).get() as { n: number }
    assert(rows.n === 0, `няма активни гласови маси: ${rows.n}`)
    h.lobby.shutdown()
  })

  await check('[V2] ОБЩ лимит с Белот: Белот заема единствения слот → „Свара“ получава отказ (масата не е създадена)', () => {
    const h = makeHarness(db, { vip: new Set([A, B]) })
    h.voice.boot()
    assert(db.voiceStore.setMaxTables(1, { profileId: null }).ok, 'max_tables=1')
    const belot = h.voice.reserveVoiceTableForPrivateRoom({ profileId: B, isFullAdmin: false })
    assert(belot.ok, `Белот резервира: ${JSON.stringify(belot)}`)
    h.attach('a2', A)
    h.create('a2', 2, { voiceEnabled: true })
    const err = h.last('a2', 'svara_lobby_error')
    assert(err?.code === 'voice_unavailable' && /заети/.test(err.message), `лимитът е общ: ${JSON.stringify(err)}`)
    assert(h.lobby.findCommitment(A) === null, 'без маса')
    if (belot.ok) h.voice.abortReservation(belot.voiceTableId)
    assert(db.voiceStore.setMaxTables(10, { profileId: null }).ok, 'max_tables=10')
    h.lobby.shutdown()
  })

  // Общ сценарий [V3]–[V9] — една маса с 4 места.
  const h = makeHarness(db, { vip: new Set([A]) })
  h.voice.boot()
  for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D], ['X', X]] as const) h.attach(cid, pid)
  h.send('X', { type: 'request_svara_tables_list' })
  let matchId = ''
  let voiceTableId = ''

  await check('[V3] създаване с глас: ред за игра svara, вързана чакалня, създателят е участник; voiceTableId само към участника', () => {
    h.create('A', 4, { voiceEnabled: true })
    const updated = h.last('A', 'svara_table_updated')
    assert(updated?.table?.voiceChat === true && typeof updated.table.voiceTableId === 'string', `към създателя: ${JSON.stringify(updated?.table)}`)
    matchId = updated.table.matchId
    voiceTableId = updated.table.voiceTableId
    assert(updated.voiceSpeak && updated.voiceSpeak.canSpeak === true, `voiceSpeak (VIP): ${JSON.stringify(updated.voiceSpeak)}`)
    const row = db.voiceStore.getVoiceTable(voiceTableId)
    assert(row?.gameId === 'svara' && row.status === 'active' && row.phase === 'waiting' && row.privateRoomId === matchId, `ред: ${JSON.stringify(row)}`)
    const list = h.last('X', 'svara_tables_list')
    const listed = list?.tables?.find((t: any) => t.matchId === matchId)
    assert(listed?.voiceChat === true && listed.voiceTableId === undefined, `външният вижда само знака: ${JSON.stringify(listed)}`)
    assert(h.voice.describeSpeakPreview(voiceTableId, A) !== null, 'създателят има участие')
    assert(h.runtime!.getVoiceTableId(matchId) === voiceTableId, 'гласовата маса е в config на мача')
  })

  await check('[V4] чакалня: сядане → участие и voiceTableId; ставане → участието приключва; presence само от живата връзка', () => {
    h.send('B', { type: 'join_svara_table', matchId })
    assert(h.last('B', 'svara_table_updated')?.table?.voiceTableId === voiceTableId, 'B получава гласовата маса')
    assert(h.voice.describeSpeakPreview(voiceTableId, B)?.blockedReason === 'vip_required', 'B без VIP — слуша, говоренето е VIP')
    h.send('B', { type: 'leave_svara_table', matchId })
    assert(h.voice.describeSpeakPreview(voiceTableId, B) === null, 'B стана → без участие')
    const denied = presence(h, 'B', B, voiceTableId)
    assert(denied?.ok === false && denied.code === 'not_a_player', `B след ставане: ${JSON.stringify(denied)}`)
    for (const cid of ['B', 'C', 'D']) h.send(cid, { type: 'join_svara_table', matchId })
    const outsider = presence(h, 'X', X, voiceTableId)
    assert(outsider?.ok === false && outsider.code === 'not_a_player', `външен: ${JSON.stringify(outsider)}`)
    const wrongConnection = presence(h, 'X', B, voiceTableId)
    assert(wrongConnection?.ok === false && wrongConnection.code === 'not_seat_connection', `чужда връзка: ${JSON.stringify(wrongConnection)}`)
    for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D]] as const) {
      const ok = presence(h, cid, pid, voiceTableId)
      assert(ok?.ok === true, `${cid} presence: ${JSON.stringify(ok)}`)
    }
  })

  await check('[C1] текстов чат в чакалнята: участниците получават; външен — not_member (абонамент и изпращане)', () => {
    h.chat.subscribe('A', { protocol: 'table', gameId: 'svara', tableId: matchId })
    assert(h.last('A', 'table_chat_history')?.tableId === matchId, 'история')
    h.chat.sendMessage('A', { protocol: 'table', gameId: 'svara', tableId: matchId, body: 'здрасти', requestId: 'r1' })
    for (const cid of ['A', 'B', 'C', 'D']) assert(h.last(cid, 'table_chat_message')?.body === 'здрасти', `${cid} получава`)
    assert(h.last('A', 'table_chat_message')?.requestId === 'r1' && h.last('B', 'table_chat_message')?.requestId === undefined, 'ехо само към изпращача')
    assert(h.last('X', 'table_chat_message') === undefined, 'външният не получава')
    h.chat.subscribe('X', { protocol: 'table', gameId: 'svara', tableId: matchId })
    h.chat.sendMessage('X', { protocol: 'table', gameId: 'svara', tableId: matchId, body: 'аз', requestId: 'rx' })
    const errs = (h.frames.get('X') ?? []).filter((f) => f.type === 'table_chat_error')
    assert(errs.length === 2 && errs.every((f) => f.code === 'not_member'), `външен: ${JSON.stringify(errs)}`)
  })

  await check('[V5] старт: същата гласова маса минава в мача (in_game), без второ резервиране; текстовият чат е отказан', () => {
    const tablesBefore = (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'svara'`).get() as { n: number }).n
    h.send('A', { type: 'start_svara_table', matchId })
    assert(h.runtime!.getPublicTable(matchId).phase === 'in-progress', 'мачът започна')
    const row = db.voiceStore.getVoiceTable(voiceTableId)
    assert(row?.phase === 'in_game' && row.serverRoomId === matchId && row.status === 'active', `in_game: ${JSON.stringify(row)}`)
    const tablesAfter = (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'svara'`).get() as { n: number }).n
    assert(tablesAfter === tablesBefore, 'без нова гласова маса')
    assert(h.last('C', 'svara_table_updated')?.table?.voiceTableId === voiceTableId, 'същото voiceTableId в мача')
    const ok = presence(h, 'C', C, voiceTableId)
    assert(ok?.ok === true, `presence в мача: ${JSON.stringify(ok)}`)
    // Само глас в мача: текстовият чат е отказан от СЪРВЪРА (не само скрит).
    assert(h.chatEnded.includes(matchId), 'историята приключи със старта')
    for (const cid of ['A', 'B', 'C', 'D']) assert(h.lobby.findChatMembership(cid) === null, `${cid}: без членство в чата`)
    const before = h.frames.get('C')!.length
    h.chat.subscribe('D', { protocol: 'table', gameId: 'svara', tableId: matchId })
    h.chat.sendMessage('A', { protocol: 'table', gameId: 'svara', tableId: matchId, body: 'в играта', requestId: 'rg' })
    const refusedSend = h.last('A', 'table_chat_error')
    assert(refusedSend?.code === 'not_member' && refusedSend.requestId === 'rg', `изпращането е отказано: ${JSON.stringify(refusedSend)}`)
    assert(h.last('D', 'table_chat_error')?.code === 'not_member', 'абонаментът е отказан')
    assert(!h.frames.get('C')!.slice(before).some((f) => f.type === 'table_chat_message'), 'никой не получава съобщение')
  })

  await check('[V6] reconnect: нова връзка поема мястото; presence от старата — отказ; без нова гласова маса', () => {
    h.attach('A2', A)
    h.disconnect('A')
    const seat = h.lobby.resolveVoiceSeat(A, db.voiceStore.getVoiceTable(voiceTableId)!)
    assert(seat.relation === 'player' && !seat.permanentlyLeft && seat.seatConnectionId === 'A2', `място: ${JSON.stringify(seat)}`)
    const ok = presence(h, 'A2', A, voiceTableId, 'ci-A2')
    assert(ok?.ok === true, `нова връзка: ${JSON.stringify(ok)}`)
    const stale = presence(h, 'A', A, voiceTableId, 'ci-A-old')
    // Затворената връзка не получава нищо (и не поема мястото); отворена чужда — not_seat_connection.
    assert(stale === undefined || stale.ok === false, `старата връзка: ${JSON.stringify(stale)}`)
    assert(h.lobby.resolveVoiceSeat(A, db.voiceStore.getVoiceTable(voiceTableId)!).relation === 'player', 'мястото остава на A2')
    const tables = (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'svara' AND status = 'active'`).get() as { n: number }).n
    assert(tables === 1, `една активна маса: ${tables}`)
    h.chat.sendMessage('A2', { protocol: 'table', gameId: 'svara', tableId: matchId, body: 'пак съм тук', requestId: 'r2' })
    assert(h.last('A2', 'table_chat_error')?.code === 'not_member', 'и след reconnect няма текстов чат в мача')
  })

  // Игра до отпадане: A и B залагат всичко, C и D пасуват.
  const conn: Record<string, string> = { [A]: 'A2', [B]: 'B', [C]: 'C', [D]: 'D' }
  const folders = new Set([C, D])
  const command = (profileId: string, cmd: Record<string, unknown>): boolean => {
    const cid = conn[profileId]!
    const before = h.frames.get(cid)!.length
    h.send(cid, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: h.runtime!.getMatchRevision(matchId), command: cmd })
    return h.frames.get(cid)!.slice(before).some((f) => f.type === 'svara_command_result' && f.status === 'applied')
  }
  const playUntilEliminated = (): string | null => {
    for (let i = 0; i < 4_000; i++) {
      const s = h.runtime!.exportInternalStateForServer(matchId) as any
      if (s.phase !== 'in-progress') return null
      const out = s.seats.find((id: string) => s.status[id] === 'eliminated')
      if (out) return out
      const round = s.round
      if (round && (round.kind === 'ordinary' || round.kind === 'svara') && !round.dealing && round.betting?.toAct) {
        const p = round.betting.toAct as string
        const order = folders.has(p) ? ['fold', 'no-bet', 'call'] : ['all-in', 'call', 'no-bet']
        const tryAll = () => order.some((kind) => command(p, { type: 'act', action: { kind } }))
        if (tryAll()) continue
        command(p, { type: 'look' })
        if (tryAll()) continue
      }
      h.clock.advance(1_000)
    }
    return null
  }
  let eliminated: string | null = null

  await check('[V7] отпаднал → губи гласа (voice_access_ended, участие, presence), без voiceTableId; без текстов чат', () => {
    eliminated = playUntilEliminated()
    assert(eliminated !== null, 'някой отпадна, мачът продължава')
    const cid = conn[eliminated]!
    const ended = h.sent.find((s) => s.connectionId === cid && s.message.type === 'voice_access_ended' && s.message.voiceTableId === voiceTableId)
    assert(ended !== undefined, 'сървърът прекрати гласовата сесия на отпадналия')
    assert(h.voice.describeSpeakPreview(voiceTableId, eliminated) === null, 'участието приключи')
    const denied = presence(h, cid, eliminated, voiceTableId, `ci-${cid}-again`)
    assert(denied?.ok === false, `presence след отпадане: ${JSON.stringify(denied)}`)
    const seat = h.lobby.resolveVoiceSeat(eliminated, db.voiceStore.getVoiceTable(voiceTableId)!)
    assert(seat.relation === 'player' && seat.permanentlyLeft, `окончателно напуснал: ${JSON.stringify(seat)}`)
    const view = h.last(cid, 'svara_table_updated')
    assert(view && view.table.voiceTableId === undefined && view.voiceSpeak === undefined, `изгледът без глас: ${JSON.stringify(view?.table?.voiceTableId)}`)
    const remaining = [A, B].find((id) => id !== eliminated)!
    assert(h.voice.describeSpeakPreview(voiceTableId, remaining) !== null && h.voice.describeSpeakPreview(voiceTableId, C) !== null, 'останалите пазят гласа')
    assert(db.voiceStore.getVoiceTable(voiceTableId)?.status === 'active', 'масата остава активна')
    assert(h.lobby.findChatMembership(cid) === null, 'без текстов чат в мача')
  })

  await check('[V8] доброволно излязъл → губи гласа и чата; останалите продължават', () => {
    assert(command(D, { type: 'exit' }), 'D излезе')
    assert(h.voice.describeSpeakPreview(voiceTableId, D) === null, 'D без участие')
    assert(h.sent.some((s) => s.connectionId === 'D' && s.message.type === 'voice_access_ended'), 'сесията на D е прекратена')
    assert(h.lobby.findChatMembership('D') === null, 'D без чат')
    assert(h.runtime!.getPublicTable(matchId).phase === 'in-progress', 'мачът продължава')
    assert(db.voiceStore.getVoiceTable(voiceTableId)?.status === 'active', 'масата е активна')
  })

  await check('[V9] край на мача → гласовата маса се освобождава; изплащането/победителят не зависят от гласа', () => {
    assert(command(C, { type: 'exit' }), 'C излезе')
    for (let i = 0; i < 200 && h.runtime!.getPublicTable(matchId).phase !== 'finished'; i++) h.clock.advance(1_000)
    const table = h.runtime!.getPublicTable(matchId)
    assert(table.phase === 'finished', `приключи: ${table.phase}`)
    assert(db.voiceStore.getVoiceTable(voiceTableId)?.status === 'released', `освободена: ${JSON.stringify(db.voiceStore.getVoiceTable(voiceTableId))}`)
    assert(h.errors.length === 0, `без грешки: ${String(h.errors[0])}`)
  })
  h.lobby.shutdown()

  await check('[V10] закрита и изтекла чакаща маса → освобождаване на гласа + край на чата', () => {
    const t = makeHarness(db, { vip: new Set([E]) })
    t.voice.boot()
    t.attach('E', E)
    t.create('E', 2, { voiceEnabled: true })
    const first = t.last('E', 'svara_table_updated')!.table
    t.send('E', { type: 'leave_svara_table', matchId: first.matchId })
    assert(db.voiceStore.getVoiceTable(first.voiceTableId)?.status === 'released', 'закрита → освободена')
    assert(t.chatEnded.includes(first.matchId), 'закрита → край на чата')
    t.create('E', 2, { voiceEnabled: true, waitMinutes: 5 })
    const second = t.last('E', 'svara_table_updated')!.table
    assert(second.matchId !== first.matchId && second.voiceTableId !== first.voiceTableId, 'нова маса')
    t.clock.advance(5 * 60_000 + 1_000)
    const row = db.voiceStore.getVoiceTable(second.voiceTableId)
    assert(row?.status === 'released' && row.releaseReason === 'waiting_room_expired', `изтекла: ${JSON.stringify(row)}`)
    t.lobby.shutdown()
  })

  await check('[V11] рестарт: възстановени чакаща и започнала маса се пазят (boot), без събития; същата маса след рестарта', () => {
    const vip = new Set([A, C])
    const clock = new Clock()
    const t1 = makeHarness(db, { persistence: true, clock, vip })
    assert(t1.lobby.initializeRecovery() === 'ready', 'recovery')
    t1.voice.boot()
    for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D]] as const) t1.attach(cid, pid)
    t1.create('A', 2, { voiceEnabled: true })
    const waiting = t1.last('A', 'svara_table_updated')!.table
    t1.create('C', 2, { voiceEnabled: true })
    const started = t1.last('C', 'svara_table_updated')!.table
    t1.send('D', { type: 'join_svara_table', matchId: started.matchId })
    t1.send('C', { type: 'start_svara_table', matchId: started.matchId })
    assert(db.voiceStore.getVoiceTable(started.voiceTableId)?.phase === 'in_game', 'започнала')
    t1.lobby.shutdown()
    t1.voice.dispose?.()
    // „Рестарт“: нов lobby + нова гласова услуга върху същата база.
    const t2 = makeHarness(db, { persistence: true, clock, vip })
    assert(t2.lobby.initializeRecovery() === 'ready', 'recovery след рестарт')
    const restored = t2.lobby.listVoiceRestoredTables()
    assert(restored.some((r) => r.roomId === waiting.matchId && r.phase === 'waiting' && r.voiceTableId === waiting.voiceTableId), `чакаща: ${JSON.stringify(restored)}`)
    assert(restored.some((r) => r.roomId === started.matchId && r.phase === 'in_game' && r.activeProfileIds.length === 2), `започнала: ${JSON.stringify(restored)}`)
    t2.voice.boot()
    assert(db.voiceStore.getVoiceTable(waiting.voiceTableId)?.status === 'active' && db.voiceStore.getVoiceTable(started.voiceTableId)?.status === 'active', 'и двете се пазят след boot')
    assert(t2.voice.describeSpeakPreview(started.voiceTableId, D) !== null, 'участията са възстановени')
    for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D]] as const) t2.attach(cid, pid)
    const ok = presence(t2, 'D', D, started.voiceTableId)
    assert(ok?.ok === true, `presence след рестарт: ${JSON.stringify(ok)}`)
    t2.send('B', { type: 'join_svara_table', matchId: waiting.matchId })
    assert(t2.last('B', 'svara_table_updated')?.table?.voiceTableId === waiting.voiceTableId, 'присядане след рестарта → същата гласова маса')
    assert(t2.voice.describeSpeakPreview(waiting.voiceTableId, B) !== null, 'участие след рестарта')
    const active = (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'svara' AND status = 'active'`).get() as { n: number }).n
    assert(active === 2, `без втора гласова маса: ${active}`)
    t2.lobby.shutdown()
  })

  await check('[V12] Белот: обвивките резервират с game_id belot; адаптерът на Свара не участва', () => {
    const t = makeHarness(db, { vip: new Set([E]) })
    t.voice.boot()
    const reservation = t.voice.reserveVoiceTableForPrivateRoom({ profileId: E, isFullAdmin: false })
    assert(reservation.ok, `Белот: ${JSON.stringify(reservation)}`)
    if (reservation.ok) {
      assert(db.voiceStore.getVoiceTable(reservation.voiceTableId)?.gameId === 'belot', 'game_id belot')
      t.voice.abortReservation(reservation.voiceTableId)
    }
    t.lobby.shutdown()
  })
} finally {
  for (const close of closers.reverse()) { try { close() } catch { /* */ } }
  for (const root of tempRoots) await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
