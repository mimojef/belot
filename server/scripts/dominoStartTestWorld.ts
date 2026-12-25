/**
 * Тестов свят за Етап 5Д на Домино: РЕАЛНО лоби + РЕАЛНО хранилище на масите + РЕАЛЕН модул на мачовете (оркестратор, runtime, възстановяване, спиране) върху ИЗОЛИРАНА SQLite база,
 * с фалшиво време (FakeClock/FakeScheduler) и ФАЛШИВА гласова услуга (състояние извън „процеса“, както е истинската: оцелява рестарт). Тестови финансови ефекти (`test_ledger`) — без реални удръжки.
 *
 * „Процес“ = лоби + хранилище на масите + гласов слой + модул на мачовете + връзка към базата. Рестартът (`crash()` → `startProcess()`) губи всичко в паметта и пази базата, часовника и гласовата услуга.
 * Не е проверка сам по себе си. ТЕСТОВ код — извън `src`.
 */
import { DatabaseSync } from 'node:sqlite'
import { createDominoCommitmentFinder, type DominoCommitmentFinder } from '../src/games/domino/integration/dominoCommitment.js'
import { createDominoCrossGameFinder } from '../src/games/domino/integration/dominoCrossGame.js'
import { createDominoLobby, type DominoLobby } from '../src/games/domino/integration/dominoLobby.js'
import { createDominoMatchChannel, type DominoMatchChannel } from '../src/games/domino/integration/dominoMatchChannel.js'
import { createDominoMatchModule, type DominoMatchModule, type DominoMatchModuleDeps } from '../src/games/domino/integration/dominoMatchModule.js'
import { createDominoTableCommunication, type DominoTableCommunication, type DominoVoiceHooks } from '../src/games/domino/integration/dominoTableCommunication.js'
import { createDominoRecoveryWithDependencies } from '../src/games/domino/recovery/dominoRecovery.js'
import { createDominoRuntimeWithDependencies } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoShutdownWithDependencies } from '../src/games/domino/shutdown/dominoShutdown.js'
import { createDominoMatchStoreForDatabase, type DominoMatchStore } from '../src/games/domino/store/dominoMatchStore.js'
import type { DominoStoreEffect } from '../src/games/domino/store/index.js'
import { checkDominoCrossGame, createDominoWaitingRoomsStore, type DominoParticipationInput, type DominoParticipationVerdict } from '../src/games/domino/tables/index.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { FaultDb } from './dominoTestFaultDb.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { T0, seeded } from './dominoTestTable.js'

export type Frame = Record<string, any>

export const P = (i: number): string => `p${i}`
export const C = (i: number): string => `c${i}`

// ── Фалшива гласова услуга (външно състояние) ───────────────────────────────

export type FakeVoiceTable = { status: 'reserved' | 'waiting' | 'in_game' | 'released'; roomId: string | null; matchId: string | null; releaseCalls: number; releasedBy: string | null; seated: Set<string>; reservations: number }

export class FakeVoiceService {
  seq = 0
  readonly tables = new Map<string, FakeVoiceTable>()
  readonly log: string[] = []
  /** Колко от следващите извиквания на `matchRemoved` да хвърлят (услугата недостъпна). */
  failMatchRemoved = 0
  /** Колко от следващите извиквания на `memberRemoved`/`memberSeated`/`matchStarted` да хвърлят (грешка в гласа не бива да анулира мача). */
  failMemberCalls = 0
  /** Най-много едновременно активни (неосвободени) маси — общият лимит на услугата. */
  capacity = Number.POSITIVE_INFINITY
  active(): number { return [...this.tables.values()].filter((table) => table.status !== 'released').length }
  count(status: FakeVoiceTable['status']): number { return [...this.tables.values()].filter((table) => table.status === status).length }
  private release(id: string, how: string): void {
    const table = this.tables.get(id)
    if (table === undefined) { this.log.push(`${how}:${id}:unknown`); return }
    table.releaseCalls += 1
    this.log.push(`${how}:${id}`)
    if (table.status === 'released') return
    table.status = 'released'
    table.releasedBy = how
  }
  hooks(): DominoVoiceHooks {
    return {
      reserve: (profileId) => {
        if (this.active() >= this.capacity) return { ok: false, message: 'Гласовите маси са заети.', voiceCode: 'voice_chat_capacity_reached' }
        this.seq += 1
        const id = `vt${this.seq}`
        this.tables.set(id, { status: 'reserved', roomId: null, matchId: null, releaseCalls: 0, releasedBy: null, seated: new Set(), reservations: 1 })
        this.log.push(`reserve:${id}:${profileId}`)
        return { ok: true, voiceTableId: id }
      },
      abortReservation: (id) => this.release(id, 'abort'),
      attachWaitingTable: (id, roomId) => { const table = this.tables.get(id); if (table !== undefined) { table.status = 'waiting'; table.roomId = roomId } this.log.push(`attach:${id}`) },
      memberSeated: (id, profileId) => { if (this.failMemberCalls > 0) { this.failMemberCalls -= 1; throw new Error('voice member call failed') } this.tables.get(id)?.seated.add(profileId); this.log.push(`seated:${id}:${profileId}`) },
      memberRemoved: (id, profileId, reason) => { if (this.failMemberCalls > 0) { this.failMemberCalls -= 1; throw new Error('voice member call failed') } this.tables.get(id)?.seated.delete(profileId); this.log.push(`removed:${id}:${profileId}:${reason}`) },
      waitingEnded: (id, reason) => this.release(id, `ended:${reason}`),
      matchStarted: (id, matchId) => { const table = this.tables.get(id); if (table !== undefined) { table.status = 'in_game'; table.matchId = matchId } this.log.push(`matchStarted:${id}:${matchId}`) },
      matchRemoved: (id) => {
        if (this.failMatchRemoved > 0) { this.failMatchRemoved -= 1; this.log.push(`matchRemoved:${id}:threw`); throw new Error('voice service unavailable') }
        this.release(id, 'matchRemoved')
      },
      describeSpeak: () => ({ canSpeak: true, blockedReason: null, mutedUntil: null }),
    }
  }
  /** Общото `voiceChatService.boot()`: всяка маса, която не е в списъка на възстановените, се освобождава (чакащите и невъзстановените мачове). */
  boot(restored: ReadonlyArray<{ voiceTableId: string }>): { released: string[]; retained: string[] } {
    const keep = new Set(restored.map((table) => table.voiceTableId))
    const released: string[] = []
    const retained: string[] = []
    for (const [id, table] of this.tables) {
      if (table.status === 'released') continue
      if (table.status === 'in_game' && keep.has(id)) { retained.push(id); continue }
      this.release(id, 'boot')
      released.push(id)
    }
    return { released, retained }
  }
  releaseCalls(id: string): number { return this.tables.get(id)?.releaseCalls ?? 0 }
}

// ── Порт за допустимост (управляван от теста) ───────────────────────────────

export class Ports {
  /** Профил → решение; липсва → `{ ok: true }`. 'throw' — портът хвърля. */
  readonly verdicts = new Map<string, DominoParticipationVerdict | 'throw'>()
  readonly denied = new Set<string>()
  /** Профили без роля в Домино (отказ „няма достъп“ в канала). */
  readonly noRole = new Set<string>()
  /** Профили, чиято проверка за собствен активен мач се пропуска (състезание между проверката и старта). */
  readonly skipOwnMatchCheck = new Set<string>()
  /** Етап 5Ж: независимият четец на ангажимента е недостъпен (отварянето хвърля) — двойна повреда. */
  readerFails = false
  /** Етап 5З: тестовият флаг е изключен — нови маси и мачове не стартират (стартовата бариера е затворена), достъпът до канала на мача е само до собствения активен мач; започнатите мачове продължават. */
  flagOff = false
  /** Колко независими четци са отворени (и колко са затворени) — доказва, че четецът се ползва само при нужда и се затваря със спирането. */
  readersOpened = 0
  readersClosed = 0
  roleOf = (profileId: string): string => (this.noRole.has(profileId) ? 'player' : 'admin')
  readonly calls: string[] = []
  check = (input: DominoParticipationInput): DominoParticipationVerdict => {
    this.calls.push(`${input.profileId}:${input.entryFee}`)
    const verdict = this.verdicts.get(input.profileId)
    if (verdict === 'throw') throw new Error('participation port exploded')
    return verdict ?? { ok: true }
  }
}

export type StartWorldOptions = {
  voice?: boolean
  seed?: number
  /** Тестови финансов ефект на старта и на края (запис в `test_ledger` в САМАТА транзакция). */
  ledger?: boolean
  /** Пускане на модула без `start()` (за проверки на готовността). */
  limits?: Partial<DominoMatchModuleDeps['limits'] & object>
}

export type Proc = {
  scheduler: FakeScheduler
  fault: FaultDb
  store: DominoMatchStore
  comm: DominoTableCommunication
  lobby: DominoLobby
  module: DominoMatchModule
  /** Етап 5Е: каналът на мача и търсачът на ангажименти (както в index.ts). */
  channel: DominoMatchChannel
  commitments: DominoCommitmentFinder
  frames: Map<string, Frame[]>
  errors: unknown[]
  failures: string[]
  conns: Map<string, { profileId: string; status: string }>
  state: { open: boolean }
  stopped: boolean
}

export function createStartWorld(options: StartWorldOptions = {}) {
  const db: DominoTestDb = createIsolatedDominoTestDb()
  const clock = new FakeClock(T0)
  const voice = new FakeVoiceService()
  const ports = new Ports()
  const seed = options.seed ?? 7
  const peek = db.connect()
  if (options.ledger === true) {
    peek.exec('CREATE TABLE IF NOT EXISTS test_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL, kind TEXT NOT NULL, profile_id TEXT NOT NULL, amount INTEGER NOT NULL)')
  }
  let tick = 1_800_000_000_000
  let idSeq = 0
  let processNo = 0
  /** Независимите четци на всички „процеси“ на света (затварят се при dispose — на Windows отворена връзка не позволява изтриване на файла). */
  const independentReaders: DatabaseSync[] = []
  const ledgerRows = (): Array<{ match_id: string; kind: string; profile_id: string; amount: number }> =>
    options.ledger === true ? (peek.prepare('SELECT match_id, kind, profile_id, amount FROM test_ledger ORDER BY id').all() as never) : []

  /** Режимът на тестовите ефекти: 'ok'; 'effect-throws' — ефектът хвърля в транзакцията (откат); 'port-throws' — самият порт не може да даде ефекти. */
  const effects = { mode: 'ok' as 'ok' | 'effect-throws' | 'port-throws' }
  const startEffects = (claim: { matchId: string; entryFee: number; profileIds: readonly string[] }): readonly DominoStoreEffect[] => {
    if (effects.mode === 'port-throws') throw new Error('the effects port is unavailable')
    return [
    (transaction, context) => {
      if (effects.mode === 'effect-throws') throw new Error('insufficient funds')
      for (const profileId of claim.profileIds) transaction.run('INSERT INTO test_ledger (match_id, kind, profile_id, amount) VALUES (?, ?, ?, ?)', context.matchId, 'debit', profileId, -claim.entryFee)
    },
    ]
  }
  const finishEffects = (context: { matchId: string }): readonly DominoStoreEffect[] => [
    (transaction) => { transaction.run('INSERT INTO test_ledger (match_id, kind, profile_id, amount) VALUES (?, ?, ?, ?)', context.matchId, 'payout', 'winner', 1) },
  ]

  function startProcess(): Proc {
    processNo += 1
    const scheduler = new FakeScheduler(clock)
    const fault = new FaultDb(new DatabaseSync(db.file, { enableForeignKeyConstraints: true }))
    const store = createDominoMatchStoreForDatabase(fault, { now: () => (tick += 1), failStop: (error) => { throw error } })
    const errors: unknown[] = []
    const failures: string[] = []
    const frames = new Map<string, Frame[]>()
    const conns = new Map<string, { profileId: string; status: string }>()
    const state = { open: true }
    const onError = (cause: unknown): void => { errors.push(cause) }
    // eslint-disable-next-line prefer-const
    let module: DominoMatchModule
    // eslint-disable-next-line prefer-const
    let lobby: DominoLobby
    // eslint-disable-next-line prefer-const
    let channel: DominoMatchChannel
    // eslint-disable-next-line prefer-const
    let commitments: DominoCommitmentFinder
    // Портът за участие както в index.ts: СОБСТВЕНИЯТ активен мач на Домино е първият източник, после решението на теста.
    const ownMatchFinder = createDominoCrossGameFinder([
      (profileId) => { const finding = commitments.findActiveMatch(profileId); return finding.status === 'committed' ? finding.location : finding.status === 'unavailable' ? 'unavailable' : null },
    ])
    const participation = (input: DominoParticipationInput): DominoParticipationVerdict => {
      // `skipOwnMatchCheck`: симулира състезание — проверката е минала точно преди мачът на профила да започне по друг път.
      const own = ports.skipOwnMatchCheck.has(input.profileId) ? ({ ok: true } as const) : checkDominoCrossGame(ownMatchFinder, input.profileId)
      return own.ok ? ports.check(input) : own
    }
    const comm = createDominoTableCommunication({
      ...(options.voice === false ? {} : { voice: voice.hooks() }),
      getRoomById: (roomId) => lobby.store.getRoomById(roomId),
      liveConnectionIdOf: (profileId) => [...conns].find(([, value]) => value.profileId === profileId && value.status === 'connected')?.[0] ?? null,
      canProfileAccess: (profileId) => !ports.denied.has(profileId),
      onError,
    })
    lobby = createDominoLobby({
      createStore: (hooks) => createDominoWaitingRoomsStore({
        clock: { now: () => clock.value, schedule: (callback, delayMs) => { const handle = scheduler.setTimer(callback, delayMs); return () => scheduler.clearTimer(handle) } },
        createId: () => `p${processNo}-id${(idSeq += 1)}`,
        isAdmissionOpen: () => state.open,
        isStartOpen: () => module.isStartOpen(),
        checkParticipation: participation,
        voice: comm.storePort,
        paidMatchesAvailable: true,
        ...hooks,
      }),
      communication: comm,
      getConnection: (connectionId) => conns.get(connectionId) ?? null,
      getSession: (connectionId) => { const connection = conns.get(connectionId); return connection === undefined ? null : { account: { role: ports.roleOf(connection.profileId) }, profile: { profileId: connection.profileId } } },
      getProfileRole: (profileId) => ports.roleOf(profileId),
      getProfile: (profileId) => ({ displayName: `Player ${profileId}`, avatarUrl: null }),
      send: (connectionId, message) => { const list = frames.get(connectionId) ?? []; list.push(message as Frame); frames.set(connectionId, list) },
      isFeatureEnabled: () => true,
      // Общият попъп „Вече участвате в друга игра“ (с местоположение) — записва се като кадър към връзката.
      sendCrossGameBlocked: (connectionId, location) => { const list = frames.get(connectionId) ?? []; list.push({ type: 'cross_game_commitment_blocked', location }); frames.set(connectionId, list); return true },
      onStartClaimed: (claim) => module.onStartClaimed(claim),
      onError,
    })
    module = createDominoMatchModule({
      enabled: () => true,
      startsAllowed: () => !ports.flagOff,
      openStore: () => store,
      rooms: () => lobby.store,
      communication: comm,
      checkParticipation: participation,
      canProfileAccess: (profileId) => !ports.denied.has(profileId),
      openIndependentReader: () => {
        if (ports.readerFails) throw new Error('the independent reader is unavailable')
        const connection = new DatabaseSync(db.file)
        connection.exec('PRAGMA busy_timeout = 0; PRAGMA query_only = ON;')
        ports.readersOpened += 1
        independentReaders.push(connection)
        return {
          prepare: (sql: string) => { if (ports.readerFails) throw new Error('the independent reader is unavailable'); return connection.prepare(sql) as never },
          close: () => { ports.readersClosed += 1; if (connection.isOpen) connection.close() },
        }
      },
      notifyStartFailure: (roomId) => { failures.push(roomId); lobby.notifyStartFailure(roomId) },
      scheduler: { setTimer: (callback, delayMs) => scheduler.setTimer(callback, delayMs), clearTimer: (handle) => scheduler.clearTimer(handle as never) },
      onError,
      ...(options.ledger === true ? { startEffects, finishEffects, recoveryEffectsForFinish: () => [(transaction) => { transaction.run("INSERT INTO test_ledger (match_id, kind, profile_id, amount) VALUES ('recovered', 'payout', 'winner', 1)") }] as readonly DominoStoreEffect[] } : {}),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      createRuntime: (runtimeOptions) => createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(seed), seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2) }, runtimeOptions),
      createRecovery: (dependencies, recoveryOptions) => createDominoRecoveryWithDependencies({ ...dependencies, scheduler, workClock: () => 0 }, recoveryOptions),
      createShutdown: (dependencies, shutdownOptions) => createDominoShutdownWithDependencies({ ...dependencies, scheduler, now: () => clock.value }, shutdownOptions),
      retryDelaysMs: [1000, 2000, 5000],
      heldPollMs: 2000,
      onMatchNotification: (note) => channel.onNotification(note),
      onMatchStarted: (matchId) => channel.onMatchStarted(matchId),
    })
    commitments = createDominoCommitmentFinder({
      getWaitingRoomId: (profileId) => lobby.store.getRoomByProfileId(profileId)?.id ?? null,
      findActiveMatchOf: (profileId) => module.findActiveMatchOf(profileId),
    })
    channel = createDominoMatchChannel({
      getConnection: (connectionId) => conns.get(connectionId) ?? null,
      getSession: (connectionId) => { const connection = conns.get(connectionId); return connection === undefined ? null : { account: { role: ports.roleOf(connection.profileId) }, profile: { profileId: connection.profileId } } },
      send: (connectionId, message) => { const list = frames.get(connectionId) ?? []; list.push(message as Frame); frames.set(connectionId, list) },
      module,
      nowMs: () => clock.value,
      isFeatureEnabled: () => !ports.flagOff,
      onError,
    })
    return { scheduler, fault, store, comm, lobby, module, channel, commitments, frames, errors, failures, conns, state, stopped: false }
  }

  let proc = startProcess()

  const world = {
    db, clock, voice, ports, peek, effects,
    get proc(): Proc { return proc },
    ledgerRows,
    /** Движи времето (изпълнява всички таймери по пътя). */
    pump(ms = 0): void { proc.scheduler.advanceBy(ms) },
    /** Състояние на готовността. */
    readiness: () => proc.module.readiness(),
    /** Пускане: `module.start()` и цикли, докато възстановяването приключи (или спре). */
    boot(maxMs = 120_000): void {
      proc.module.start()
      let waited = 0
      while (proc.module.readiness() === 'recovering' || proc.module.readiness() === 'initialization') {
        proc.scheduler.advanceBy(250)
        waited += 250
        if (waited > maxMs) throw new Error(`the module did not become ready: ${proc.module.readiness()}`)
      }
    },
    /** Процесът умира без грешка и без спиране: паметта се губи, базата, часовникът и гласовата услуга остават. */
    crash(): void {
      proc.stopped = true
      for (const handle of proc.scheduler.pending()) handle.cancelled = true
      try { proc.fault.close() } catch { /* вече затворена */ }
    },
    /** Нов процес над същата база (не е пуснат — `boot()`); общото `boot()` на гласовата услуга се вика отделно (`bootVoice`). */
    restart(): Proc { proc = startProcess(); return proc },
    /** Общото `voiceChatService.boot()` на този процес: възстановените маси се четат от трайното хранилище. */
    bootVoice(): { released: string[]; retained: string[] } {
      return voice.boot(proc.module.restoreVoiceFromStore())
    },
    /** Контролирано спиране (като SIGTERM): първата стъпка е синхронна, после цикли до край. */
    async stop(maxMs = 60_000): Promise<Awaited<ReturnType<Proc['module']['stop']>>> {
      const promise = proc.module.stop()
      let done = false
      let value: Awaited<typeof promise> = null
      void promise.then((result) => { done = true; value = result })
      let waited = 0
      while (!done) {
        proc.scheduler.advanceBy(10)
        await Promise.resolve()
        await new Promise<void>((resolve) => setImmediate(resolve))
        waited += 10
        if (waited > maxMs) throw new Error('the controlled stop did not finish')
      }
      proc.stopped = true
      return value
    },
    // ── Връзки и команди (през реалното лоби) ──
    connect(i: number): string {
      proc.conns.set(C(i), { profileId: P(i), status: 'connected' })
      return C(i)
    },
    disconnect(i: number): void {
      const connection = proc.conns.get(C(i))
      if (connection !== undefined) connection.status = 'disconnected'
      proc.lobby.onConnectionClosed(C(i))
    },
    send(i: number, message: Record<string, unknown>): void {
      proc.lobby.handle(C(i), message as never, false)
      // Всяко съобщение на играч е собствена задача на event loop-а: setImmediate на runtime (подновяване на бюджета на трайните записи) се изпълнява между две съобщения.
      proc.scheduler.runImmediates()
    },
    create(i: number, fields: Record<string, unknown> = {}): string | null {
      if (!proc.conns.has(C(i))) this.connect(i)
      this.send(i, { type: 'create_domino_room', fields: { capacity: 2, entryFee: 5000, startMode: 'auto', turnSeconds: 5, waitMinutes: 15, locked: false, voiceEnabled: false, ...fields } })
      return proc.lobby.store.getRoomByProfileId(P(i))?.id ?? null
    },
    join(i: number, roomId: string): void {
      if (!proc.conns.has(C(i))) this.connect(i)
      this.send(i, { type: 'join_domino_room', roomId })
    },
    start(i: number, roomId: string): void { this.send(i, { type: 'start_domino_room', roomId }) },
    leave(i: number, roomId: string): void { this.send(i, { type: 'leave_domino_room', roomId }) },
    frames: (i: number): Frame[] => proc.frames.get(C(i)) ?? [],
    framesOf: (i: number, type: string): Frame[] => (proc.frames.get(C(i)) ?? []).filter((frame) => frame.type === type),
    /** Създава 2-местна маса и я запълва: p1 създава, p2 сяда. Връща идентификатора на масата. */
    fillPair(fields: Record<string, unknown> = {}, creator = 1, joiner = 2): string {
      const roomId = this.create(creator, fields)
      if (roomId === null) throw new Error(`fillPair: the table was not created: ${JSON.stringify(this.framesOf(creator, 'domino_error').slice(-1))}`)
      this.join(joiner, roomId)
      return roomId
    },
    // ── Канал на мача (5Е) ──
    /** Нова свързана връзка на профила (като при удостоверяване): известие за активен мач/резултати. */
    openConnection(i: number, connectionId: string = C(i)): string {
      proc.conns.set(connectionId, { profileId: P(i), status: 'connected' })
      proc.channel.onConnectionOpened(connectionId)
      proc.scheduler.runImmediates()
      return connectionId
    },
    /** Съобщение към канала от ТАЗИ връзка (профилът е само от връзката). */
    channelSend(connectionId: string, message: Record<string, unknown>): void {
      proc.channel.handle(connectionId, message as never, false)
      proc.scheduler.runImmediates()
    },
    /** Изместена връзка: старата не е 'connected' (като `handleDisconnect` на index.ts). */
    displace(connectionId: string): void {
      const connection = proc.conns.get(connectionId)
      if (connection !== undefined) connection.status = 'disconnected'
    },
    closeConnection(connectionId: string): void {
      proc.conns.delete(connectionId)
      proc.channel.onConnectionClosed(connectionId)
    },
    framesOfConnection: (connectionId: string, type: string): Frame[] => (proc.frames.get(connectionId) ?? []).filter((frame) => frame.type === type),
    activeMatchOf(i: number): string | null {
      const found = proc.store.findActiveMatchForProfile(P(i))
      return found.status === 'ok' ? found.value : null
    },
    matchInfo: (matchId: string) => proc.module.parts().runtime?.getMatchInfo(matchId) ?? null,
    /** Играе мача до край без човешки действия (времето на ходовете изтича → ботове). Връща броя цикли. */
    playToEnd(matchId: string, maxMs = 6 * 60 * 60 * 1000): void {
      let waited = 0
      for (;;) {
        const info = this.matchInfo(matchId)
        if (info === null || info.lifecycle === 'finished') return
        proc.scheduler.advanceBy(1000)
        waited += 1000
        if (waited > maxMs) throw new Error(`the match ${matchId} did not finish in ${maxMs} ms (phase=${info.phase})`)
      }
    },
    /** Играе, докато мачът стигне фазата (напр. 'round-pause'). */
    playUntilPhase(matchId: string, phase: string, maxMs = 6 * 60 * 60 * 1000): boolean {
      let waited = 0
      for (;;) {
        const info = this.matchInfo(matchId)
        if (info !== null && info.phase === phase) return true
        if (info === null || info.lifecycle === 'finished') return false
        proc.scheduler.advanceBy(250)
        waited += 250
        if (waited > maxMs) throw new Error(`the match ${matchId} did not reach ${phase}`)
      }
    },
    dispose(): void {
      try { proc.fault.close() } catch { /* затворена */ }
      for (const reader of independentReaders) { try { if (reader.isOpen) reader.close() } catch { /* затворен */ } }
      db.dispose()
    },
  }
  return world
}

export type StartWorld = ReturnType<typeof createStartWorld>
