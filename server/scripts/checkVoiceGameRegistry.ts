/**
 * checkVoiceGameRegistry.ts — Етап 2: обща гласова архитектура (регистър на
 * игрите) върху ИСТИНСКА временна SQLite база с всички миграции.
 *
 * Без LiveKit мрежа (резервацията, boot и presence не я ползват).
 *
 *   [G1] регистърът: дублирана игра и двойна регистрация на Белот -> грешка;
 *   [G2] непозната игра: резервацията се отказва, слот не се заема;
 *   [G3] резервация по игра записва game_id; общ лимит (max_tables) за всички игри;
 *   [G4] старите методи на Белот са обвивки на общите (същият резултат);
 *   [G5] маса на нерегистрирана игра -> без гласов достъп (presence),
 *        регистрирана игра -> достъп (положителна контрола);
 *   [G6] boot по игри: Белот (мач пази, чакалня/липсваща стая освобождава),
 *        Свара-подобна (чакаща И започнала маса се пазят), Човече-подобна
 *        (само мачът), чужда игра със същия roomId, грешен voiceTableId,
 *        нерегистрирана игра; ротация; участията на неактивните приключват;
 *   [G7] Белот през адаптера == досегашната форма boot(restoredRooms);
 *   [G8] авариен стоп при старт освобождава всички игри.
 *
 * Пускане: cd server && npx tsx scripts/checkVoiceGameRegistry.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import {
  createVoiceChatService,
  type VoiceChatService,
  type VoiceChatServiceDeps,
  type VoiceGameAdapter,
  type VoiceRestoredRoom,
  type VoiceSeatLookup,
} from '../src/voice/voiceChatService.js'
import { createVoiceChatStore, type VoiceChatStore } from '../src/voice/voiceChatStore.js'
import type { VoiceTableRecord } from '../src/voice/voiceChatTypes.js'
import { createVoiceLiveKitApi } from '../src/voice/voiceLiveKitApi.js'
import { createVoiceLiveKitDispatcher } from '../src/voice/voiceLiveKitDispatcher.js'
import { createVoiceTokenSigner } from '../src/voice/voiceTokenIssuer.js'

const sqliteModule = await import('node:sqlite')
const sourceMigrationsDirectoryPath = resolve(process.cwd(), 'database', 'migrations')

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed++
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: очаквано ${String(expected)}, получено ${String(actual)}`)
}

const tempRoots: string[] = []
const toClose: Array<{ close?: () => void }> = []
const services: VoiceChatService[] = []

async function freshDatabase(): Promise<{ path: string; store: VoiceChatStore; seedProfile: (name: string) => string }> {
  const root = await mkdtemp(join(tmpdir(), 'belot-voice-registry-'))
  tempRoots.push(root)
  await mkdir(join(root, 'database', 'migrations'), { recursive: true })
  await mkdir(join(root, 'database', 'data'), { recursive: true })
  for (const entry of await readdir(sourceMigrationsDirectoryPath, { withFileTypes: true })) {
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.sql') continue
    await cp(join(sourceMigrationsDirectoryPath, entry.name), join(root, 'database', 'migrations', entry.name))
  }
  const { databaseFilePath: path } = await ensureServerDatabaseReady({ serverRootOverride: root })
  const store = await createVoiceChatStore(path)
  toClose.push(store as { close?: () => void })
  assert(store.setMode('public', { profileId: null }).ok, 'setMode')
  const seedProfile = (name: string): string => {
    const raw = new sqliteModule.DatabaseSync(path, { open: true, enableForeignKeyConstraints: true })
    try {
      const profileId = randomUUID()
      const accountId = randomUUID()
      raw.prepare(`INSERT INTO accounts (account_id, email, password_hash) VALUES (?, ?, 'x');`).run(accountId, `${accountId}@example.test`)
      raw.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?, 'human');`)
        .run(profileId, accountId, name, `${name.toLowerCase()}-${profileId.slice(0, 8)}`)
      return profileId
    } finally {
      raw.close()
    }
  }
  return { path, store, seedProfile }
}

type ServiceOptions = Partial<Pick<VoiceChatServiceDeps, 'games' | 'resolveSeat' | 'isTableAtMatchEnd' | 'env'>> & { vip?: Set<string> }
function makeService(store: VoiceChatStore, options: ServiceOptions, sent: Array<{ connectionId: string; message: any }> = []): VoiceChatService {
  const vip = options.vip ?? new Set<string>()
  const service = createVoiceChatService({
    store,
    liveKit: {
      api: createVoiceLiveKitApi({ apiUrl: 'http://127.0.0.1:9', apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }, { requestTimeoutSeconds: 0.2 }),
      wsUrl: 'ws://127.0.0.1:9',
      signToken: createVoiceTokenSigner({ apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }),
    },
    dispatcher: createVoiceLiveKitDispatcher({ retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxAttempts: 1, hardTimeoutMs: 500, breakerFailureThreshold: 50 }),
    ...(options.games === undefined ? {} : { games: options.games }),
    ...(options.resolveSeat === undefined ? {} : { resolveSeat: options.resolveSeat }),
    ...(options.isTableAtMatchEnd === undefined ? {} : { isTableAtMatchEnd: options.isTableAtMatchEnd }),
    isConnectionOpen: () => true,
    sendToConnection: (connectionId, message) => { sent.push({ connectionId, message }) },
    isVipActive: (profileId) => vip.has(profileId),
    isBanned: () => false,
    getChatMuteStatus: () => ({ isMuted: false, mutedUntil: null }),
    env: options.env ?? {},
    log: () => {},
    reconcilerOptions: { scheduler: { setTimeout: () => 0, clearTimeout: () => {} }, now: () => Date.now(), retryBaseDelayMs: 1_000 },
  })
  services.push(service)
  return service
}

/** Тестов адаптер: места по `${voiceTableId}|${profileId}`; брои извикванията. */
function testAdapter(gameId: string, restored: VoiceGameAdapter['listRestoredTables'] = () => []) {
  const seats = new Map<string, VoiceSeatLookup>()
  const calls = { resolveSeat: 0 }
  const adapter: VoiceGameAdapter = {
    gameId,
    resolveSeat: (profileId: string, table: VoiceTableRecord) => {
      calls.resolveSeat += 1
      return seats.get(`${table.voiceTableId}|${profileId}`) ?? { relation: 'none' }
    },
    listRestoredTables: restored,
  }
  return { adapter, seats, calls }
}

/** Ред директно в хранилището (подготовка на „състоянието отпреди рестарта“). */
function seedTable(store: VoiceChatStore, gameId: string, waitingId: string | null, matchId: string | null): string {
  const reserved = store.reserveVoiceTable({ emergencyStop: false, requesterIsFullAdmin: true, gameId })
  if (!reserved.ok) throw new Error(`reserve ${gameId}: ${reserved.code}`)
  const id = reserved.table.voiceTableId
  if (waitingId !== null) assert(store.bindPrivateRoom(id, waitingId).ok, 'bind')
  if (matchId !== null) assert(store.markInGame(id, matchId).ok, 'markInGame')
  return id
}

console.log('\ncheckVoiceGameRegistry\n')

try {
  await check('[G1] регистърът: дублирана игра -> грешка; Белот през resolveSeat И в games -> грешка', async () => {
    const { store } = await freshDatabase()
    let threw = false
    try { makeService(store, { games: [testAdapter('svara').adapter, testAdapter('svara').adapter] }) } catch (error) { threw = String(error).includes('voice_game_duplicate:svara') }
    assert(threw, 'дублирана игра')
    threw = false
    try { makeService(store, { games: [testAdapter('belot').adapter], resolveSeat: () => ({ relation: 'none' }) }) } catch (error) { threw = String(error).includes('voice_game_duplicate:belot') }
    assert(threw, 'двойна регистрация на Белот')
  })

  await check('[G2] непозната игра: reserveVoiceTable -> voice_chat_unavailable, без зает слот и без ред', async () => {
    const { store, seedProfile } = await freshDatabase()
    const creator = seedProfile('Creator')
    const service = makeService(store, { games: [testAdapter('belot').adapter], vip: new Set([creator]) })
    service.boot()
    const result = service.reserveVoiceTable({ gameId: 'chess', profileId: creator, isFullAdmin: false })
    assert(!result.ok && result.code === 'voice_chat_unavailable', JSON.stringify(result))
    assertEqual(store.countActiveVoiceTables(), 0, 'слот')
  })

  await check('[G3] резервацията записва game_id; ОБЩ лимит (max_tables) за всички игри, без квоти; освобождаване връща слота', async () => {
    const { store, seedProfile } = await freshDatabase()
    const creator = seedProfile('Creator')
    assert(store.setMaxTables(2, { profileId: null }).ok, 'max_tables=2')
    const service = makeService(store, { games: [testAdapter('belot').adapter, testAdapter('svara').adapter, testAdapter('ludo').adapter], vip: new Set([creator]) })
    service.boot()
    const belot = service.reserveVoiceTableForPrivateRoom({ profileId: creator, isFullAdmin: false })
    const svara = service.reserveVoiceTable({ gameId: 'svara', profileId: creator, isFullAdmin: false })
    assert(belot.ok && svara.ok, 'двете резервации')
    if (!belot.ok || !svara.ok) return
    assertEqual(store.getVoiceTable(belot.voiceTableId)?.gameId, 'belot', 'старата обвивка -> belot')
    assertEqual(store.getVoiceTable(svara.voiceTableId)?.gameId, 'svara', 'svara')
    const ludo = service.reserveVoiceTable({ gameId: 'ludo', profileId: creator, isFullAdmin: false })
    assert(!ludo.ok && ludo.code === 'voice_chat_capacity_reached' && ludo.activeCount === 2 && ludo.maxTables === 2, `общ лимит: ${JSON.stringify(ludo)}`)
    const belot2 = service.reserveVoiceTableForPrivateRoom({ profileId: creator, isFullAdmin: false })
    assert(!belot2.ok && belot2.code === 'voice_chat_capacity_reached', 'и Белот вижда същия лимит')
    service.abortReservation(svara.voiceTableId)
    const ludoAgain = service.reserveVoiceTable({ gameId: 'ludo', profileId: creator, isFullAdmin: false })
    assert(ludoAgain.ok && store.getVoiceTable(ludoAgain.voiceTableId)?.gameId === 'ludo', 'освободеният слот е общ')
    // Промяна на лимита през съществуващата настройка действа за всички.
    assert(store.setMaxTables(3, { profileId: null }).ok, 'max_tables=3')
    assert(service.reserveVoiceTable({ gameId: 'svara', profileId: creator, isFullAdmin: false }).ok, 'по-висок лимит')
  })

  await check('[G4] старите методи на Белот са обвивки на общите: attach/старт/неуспешен старт/премахване', async () => {
    const { store, seedProfile } = await freshDatabase()
    const creator = seedProfile('Creator')
    const service = makeService(store, { games: [testAdapter('belot').adapter, testAdapter('svara').adapter], vip: new Set([creator]) })
    service.boot()
    const reserve = (gameId: string) => {
      const r = service.reserveVoiceTable({ gameId, profileId: creator, isFullAdmin: false })
      if (!r.ok) throw new Error(`reserve ${gameId}`)
      return r.voiceTableId
    }
    const oldT = reserve('belot')
    const newT = reserve('svara')
    service.attachPrivateRoom(oldT, 'private-1', creator)
    service.attachWaitingTable(newT, 'svara-match-1', creator)
    assertEqual(store.getVoiceTable(oldT)?.privateRoomId, 'private-1', 'attachPrivateRoom')
    assertEqual(store.getVoiceTable(newT)?.privateRoomId, 'svara-match-1', 'attachWaitingTable')
    assert(store.getActiveMembership(oldT, creator) !== null && store.getActiveMembership(newT, creator) !== null, 'участие на създателя (и двата пътя)')
    service.onGameStarted(oldT, 'server-1')
    service.onMatchStarted(newT, 'svara-match-1')
    assert(store.getVoiceTable(oldT)?.phase === 'in_game' && store.getVoiceTable(oldT)?.serverRoomId === 'server-1', 'onGameStarted')
    assert(store.getVoiceTable(newT)?.phase === 'in_game' && store.getVoiceTable(newT)?.serverRoomId === 'svara-match-1', 'onMatchStarted (същият id като чакащата маса)')
    service.onServerRoomRemoved(oldT)
    service.onMatchRemoved(newT)
    assert(store.getVoiceTable(oldT)?.releaseReason === 'server_room_removed' && store.getVoiceTable(newT)?.releaseReason === 'server_room_removed', 'премахване')
    const failOld = reserve('belot')
    const failNew = reserve('svara')
    service.onGameStartFailed(failOld)
    service.onMatchStartFailed(failNew)
    assert(store.getVoiceTable(failOld)?.releaseReason === 'game_start_failed' && store.getVoiceTable(failNew)?.releaseReason === 'game_start_failed', 'неуспешен старт')
  })

  await check('[G5] маса на НЕрегистрирана игра -> presence not_a_player, адаптерите не се питат; регистрирана -> ok', async () => {
    const { store, seedProfile } = await freshDatabase()
    const player = seedProfile('Player')
    const svara = testAdapter('svara')
    const sent: Array<{ connectionId: string; message: any }> = []
    const service = makeService(store, { games: [testAdapter('belot').adapter, svara.adapter] }, sent)
    const unknownTable = seedTable(store, 'chess', 'chess-1', null)
    const knownTable = seedTable(store, 'svara', 'svara-1', null)
    service.boot()
    // Масите в чакалня се освобождават при boot (никой не ги изброява) —
    // затова масите за проверката се създават СЛЕД boot().
    const liveUnknown = seedTable(store, 'chess', 'chess-2', null)
    const liveKnown = seedTable(store, 'svara', 'svara-2', null)
    assert(store.getVoiceTable(unknownTable)?.status === 'released' && store.getVoiceTable(knownTable)?.status === 'released', 'неизброените чакални са освободени при boot')
    svara.seats.set(`${liveKnown}|${player}`, { relation: 'player', permanentlyLeft: false, seatConnectionId: 'conn-1' })
    svara.seats.set(`${liveUnknown}|${player}`, { relation: 'player', permanentlyLeft: false, seatConnectionId: 'conn-1' })
    const before = svara.calls.resolveSeat
    service.handlePresence('conn-1', player, { type: 'voice_presence', voiceTableId: liveUnknown, clientInstanceId: 'ci-1', onTableScreen: true })
    const deny = sent.find((s) => s.message.type === 'voice_presence_result' && s.message.voiceTableId === liveUnknown)
    assert(deny?.message.ok === false && deny.message.code === 'not_a_player', JSON.stringify(deny))
    assertEqual(svara.calls.resolveSeat, before, 'адаптерът на друга игра не се ползва за чужда маса')
    service.handlePresence('conn-1', player, { type: 'voice_presence', voiceTableId: liveKnown, clientInstanceId: 'ci-1', onTableScreen: true })
    const ok = sent.find((s) => s.message.type === 'voice_presence_result' && s.message.voiceTableId === liveKnown)
    assert(ok?.message.ok === true, `регистрирана игра: ${JSON.stringify(ok)}`)
  })

  await check('[G6] boot по игри: пазят се само действително възстановените маси на регистрираните игри', async () => {
    const { store, seedProfile } = await freshDatabase()
    const [p1, p2, p3, p4] = ['P1', 'P2', 'P3', 'P4'].map(seedProfile) as [string, string, string, string]
    const belotLive = seedTable(store, 'belot', 'b-wait-0', 'b-room-1')
    const belotWaiting = seedTable(store, 'belot', 'b-wait-1', null)
    const belotGone = seedTable(store, 'belot', 'b-wait-2', 'b-room-gone')
    const svaraWaiting = seedTable(store, 'svara', 's-match-1', null)
    const svaraStarted = seedTable(store, 'svara', 's-match-2', 's-match-2')
    const svaraWrongId = seedTable(store, 'svara', 's-match-3', null)
    const svaraForeignRoom = seedTable(store, 'svara', 's-match-4', 's-shared')
    const ludoWaiting = seedTable(store, 'ludo', 'l-room-1', null)
    const ludoMatch = seedTable(store, 'ludo', 'l-room-2', 'l-match-2')
    const unknown = seedTable(store, 'chess', 'c-wait', 'c-match')
    for (const [table, profiles] of [[belotLive, [p1, p2]], [svaraWaiting, [p3, p4]], [ludoMatch, [p1, p4]]] as const) {
      for (const profileId of profiles) assert(store.startMembership({ membershipId: randomUUID(), voiceTableId: table, profileId, entitled: true }).ok, 'membership')
    }
    const liveBelot = store.allocateGeneration(belotLive, null)
    const liveSvara = store.allocateGeneration(svaraWaiting, null)
    assert(liveBelot.ok && liveSvara.ok, 'генерации')
    const belot = testAdapter('belot', () => [
      { phase: 'in_game', roomId: 'b-room-1', activeProfileIds: [p1] },
      // Белот стая със същия id като мача на чужда игра — не пази чуждия ред.
      { phase: 'in_game', roomId: 's-shared', activeProfileIds: [] },
    ])
    const svara = testAdapter('svara', () => [
      { phase: 'waiting', roomId: 's-match-1', voiceTableId: svaraWaiting, activeProfileIds: [p3, p4] },
      { phase: 'in_game', roomId: 's-match-2', voiceTableId: svaraStarted, activeProfileIds: [] },
      { phase: 'waiting', roomId: 's-match-3', voiceTableId: randomUUID(), activeProfileIds: [] },
    ])
    const ludo = testAdapter('ludo', () => [{ phase: 'in_game', roomId: 'l-match-2', voiceTableId: ludoMatch, activeProfileIds: [p1, p4] }])
    const service = makeService(store, { games: [belot.adapter, svara.adapter, ludo.adapter] })
    service.boot()
    const status = (id: string) => {
      const t = store.getVoiceTable(id)
      return t?.status === 'active' ? 'active' : `released:${t?.releaseReason}`
    }
    const expectations: Array<[string, string, string]> = [
      [belotLive, 'active', 'Белот: възстановен мач'],
      [belotWaiting, 'released:boot_waiting_room_lost', 'Белот: чакалнята не оцелява'],
      [belotGone, 'released:boot_server_room_missing', 'Белот: невъзстановена стая'],
      [svaraWaiting, 'active', 'Свара: възстановена ЧАКАЩА маса'],
      [svaraStarted, 'active', 'Свара: възстановен мач (един id)'],
      [svaraWrongId, 'released:boot_waiting_room_lost', 'грешен voiceTableId'],
      [svaraForeignRoom, 'released:boot_server_room_missing', 'чужда игра със същия roomId'],
      [ludoWaiting, 'released:boot_waiting_room_lost', 'Човече: чакалнята не оцелява'],
      [ludoMatch, 'active', 'Човече: възстановен мач'],
      [unknown, 'released:boot_server_room_missing', 'нерегистрирана игра'],
    ]
    for (const [id, expected, label] of expectations) assertEqual(status(id), expected, label)
    assertEqual(store.countActiveVoiceTables(), 4, 'заетите слотове след boot')
    assert(liveBelot.ok && store.getGeneration(liveBelot.roomName)?.retireReason === 'boot_rotation', 'ротация (Белот)')
    assert(liveSvara.ok && store.getGeneration(liveSvara.roomName)?.retireReason === 'boot_rotation', 'ротация (Свара)')
    assert(store.getActiveMembership(belotLive, p1) !== null && store.getActiveMembership(belotLive, p2) === null, 'Белот: неактивният губи участието')
    assert(store.getActiveMembership(svaraWaiting, p3) !== null && store.getActiveMembership(svaraWaiting, p4) !== null, 'Свара: участията на чакащата маса се пазят')
    assert(store.getActiveMembership(ludoMatch, p1) !== null && store.getActiveMembership(ludoMatch, p4) !== null, 'Човече: участията на мача се пазят')
    // Описанието за говорене идва само от заредените участия на запазените маси.
    assert(service.describeSpeakPreview(svaraWaiting, p3) !== null, 'участието е заредено в паметта')
  })

  await check('[G7] Белот през адаптера дава СЪЩИЯ резултат като досегашния boot(restoredRooms)', async () => {
    const run = async (mode: 'legacy' | 'adapter') => {
      const { store, seedProfile } = await freshDatabase()
      const [a, b] = ['A', 'B'].map(seedProfile) as [string, string]
      const live = seedTable(store, 'belot', 'w-0', 'room-1')
      const waiting = seedTable(store, 'belot', 'w-1', null)
      const gone = seedTable(store, 'belot', 'w-2', 'room-gone')
      for (const profileId of [a, b]) assert(store.startMembership({ membershipId: randomUUID(), voiceTableId: live, profileId, entitled: true }).ok, 'membership')
      const restoredRooms: VoiceRestoredRoom[] = [
        { serverRoomId: 'room-1', voiceTableId: live, activeProfileIds: [a] },
        { serverRoomId: 'room-novoice', voiceTableId: null, activeProfileIds: [a, b] },
      ]
      if (mode === 'legacy') {
        makeService(store, { resolveSeat: () => ({ relation: 'none' }) }).boot(restoredRooms)
      } else {
        const adapter = testAdapter('belot', () => restoredRooms.flatMap((room) => (room.voiceTableId === null ? [] : [{ phase: 'in_game' as const, roomId: room.serverRoomId, activeProfileIds: room.activeProfileIds }])))
        makeService(store, { games: [adapter.adapter] }).boot()
      }
      const describe = (id: string) => `${store.getVoiceTable(id)?.status}:${store.getVoiceTable(id)?.releaseReason ?? '-'}`
      return [describe(live), describe(waiting), describe(gone), String(store.getActiveMembership(live, a) !== null), String(store.getActiveMembership(live, b) !== null), String(store.countActiveVoiceTables())].join('|')
    }
    const legacy = await run('legacy')
    const adapter = await run('adapter')
    assertEqual(adapter, legacy, 'еднакъв резултат')
    assertEqual(legacy, 'active:-|released:boot_waiting_room_lost|released:boot_server_room_missing|true|false|1', 'очакваният резултат')
  })

  await check('[G8] авариен стоп при старт (VOICE_CHAT_ENABLED=0) освобождава масите на ВСИЧКИ игри', async () => {
    const { store } = await freshDatabase()
    const belotLive = seedTable(store, 'belot', 'w', 'room-1')
    const svaraWaiting = seedTable(store, 'svara', 's-1', null)
    const belot = testAdapter('belot', () => [{ phase: 'in_game', roomId: 'room-1', activeProfileIds: [] }])
    const svara = testAdapter('svara', () => [{ phase: 'waiting', roomId: 's-1', activeProfileIds: [] }])
    makeService(store, { games: [belot.adapter, svara.adapter], env: { VOICE_CHAT_ENABLED: '0' } }).boot()
    assert(store.getVoiceTable(belotLive)?.releaseReason === 'mode_off' && store.getVoiceTable(svaraWaiting)?.releaseReason === 'mode_off', 'mode_off за всички')
  })
} finally {
  for (const service of services) { try { service.dispose() } catch { /* ignore */ } }
  for (const store of toClose) { try { store.close?.() } catch { /* ignore */ } }
  for (const root of tempRoots) await rm(root, { recursive: true, force: true }).catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
