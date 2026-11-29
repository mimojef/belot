/**
 * checkSvaraLockedTables.ts — Етап 3А: заключени маси и покани в „Свара“ (реална временна SQLite база).
 *
 *  [V1] създаване: отключена (без access) / заключена 2, 3, 4 (access = създателят), запис в базата
 *  [V2] непоканен → table_locked преди място/баланс/удържане (вкл. избрано място и пълна маса)
 *  [V3] покана → приемане → правото е записано на място (същата revision) → сядане на избрано място;
 *       авто старт (2) и ръчен старт (3) с удържане само при старта
 *  [V4] отказ / изтичане / отмяна → без право
 *  [V5] директна заявка към runtime-а (без лобито) → table-locked; право след старта — не
 *  [V6] достъп до „Свара“: поканата и приемането отказват профил без достъп; сядането също
 *  [V7] двойно участие: приел покана, но в друга игра / на друга маса за Свара → отказ
 *  [V8] административната забрана за съвместна игра (само Белот) НЕ важи: покана → приемане → сядане
 *  [V9] рестарт на чакаща заключена маса: заключването и правата се възстановяват
 *  [V10] стар запис без access → отключена след рестарт; подправен access → невалиден запис
 *  [V11] запис на правото: конфликт на revision, отключена маса, таван
 *  [V12] старт → висящите покани за масата се отменят (onTableLeftLobby)
 *
 * Само временна база. Пускане (от server/): npx tsx scripts/checkSvaraLockedTables.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore, serializeSvaraStoredMatch } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { parseSvaraLobbyMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { createSvaraMatchRuntime, SvaraRuntimeError } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { validateSvaraStoredMatch } from '../src/games/svara/runtime/svaraStoredMatchValidation.js'
import { SVARA_TABLE_ACCESS_MAX_PROFILES, SvaraPersistenceError, type SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { createTableInviteService, TABLE_INVITE_TTL_MS } from '../src/tables/tableInviteService.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 1500)}`}`) }
}

class Clock implements SvaraClock {
  time = 1_800_000_000_000
  now = () => this.time
  schedule = (_callback: () => void, _delay: number) => () => {}
  defer = (callback: () => void) => this.schedule(callback, 0)
}
process.env.SVARA_TEST_ENABLED = '1'
const dir = mkdtempSync(join(tmpdir(), 'svara-locked-tables-'))
const dbPath = join(dir, 'svara.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath)
const economy = await createSvaraEconomyStore(dbPath)
const store = await createSvaraMatchSnapshotStore(dbPath)
for (const fee of SVARA_TEST_ENTRY_FEES) {
  raw.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(fee, fee * 8 / 5)
}
const FEE = 8_000
const profile = (id: string, balance = 100_000) => {
  raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, `Ник ${id}`, id)
  raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, balance)
}
const balance = (id: string) => (raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(id) as { b: number }).b
const ledgerCount = (matchId: string) => (raw.prepare('SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id LIKE ?').get(`${matchId}:a%`) as { n: number }).n
const rowRevision = (matchId: string) => (raw.prepare('SELECT revision AS r FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { r: number }).r
const rowJson = (matchId: string) => JSON.parse((raw.prepare('SELECT snapshot_json AS j FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { j: string }).j) as SvaraStoredMatch

type LobbyOptions = { roles?: Map<string, string>; otherCommitment?: Set<string> }

function makeLobby(options: LobbyOptions = {}) {
  const roles = options.roles ?? new Map<string, string>()
  const otherCommitment = options.otherCommitment ?? new Set<string>()
  const left: string[] = []
  // Свързването е като в index.ts: tableInvites се ползва от onTableLeftLobby.
  let invites: ReturnType<typeof createTableInviteService> | null = null
  const lobby = createSvaraLobby({
    persistence: store, clock: new Clock(), paidEconomy: economy,
    hasOtherGameCommitment: (id) => otherCommitment.has(id),
    getPublicProfile: (id) => ({ displayName: `Ник ${id}`, avatarUrl: null }),
    getProfileRole: (id) => roles.get(id) ?? 'admin',
    onTableLeftLobby: (matchId) => { left.push(matchId); invites?.clearTable('svara', matchId) },
  })
  if (lobby.initializeRecovery() !== 'ready') throw new Error('recovery not ready')
  const frames = new Map<string, any[]>()
  const toProfile: Array<{ profileId: string; message: any }> = []
  const toConnection: Array<{ connectionId: string; message: any }> = []
  const timers: Array<() => void> = []
  invites = createTableInviteService({
    adapters: [{
      gameId: 'svara',
      findSeatedTable: (connectionId, profileId) => lobby.getInviteTableForMember(connectionId, profileId),
      getTable: (tableId) => lobby.getInviteTable(tableId),
      authorize: (tableId, profileId) => lobby.authorizeTableInvitee(tableId, profileId),
      canAccessGame: (profileId) => lobby.canProfileAccess(profileId),
    }],
    areFriends: () => true,
    isBlockedEitherWay: () => false,
    getPublicProfile: (id) => ({ displayName: `Ник ${id}`, avatarUrl: null }),
    sendToProfile: (profileId, message) => toProfile.push({ profileId, message }),
    sendToConnection: (connectionId, message) => toConnection.push({ connectionId, message }),
    schedule: (run) => { timers.push(run); return () => {} },
  })
  const attach = (id: string, balanceValue = 100_000) => {
    profile(id, balanceValue)
    const session = { account: { role: roles.get(id) ?? 'admin' }, profile: { profileId: id } } as SvaraAccessSession
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (frame) => frames.get(id)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) })
  }
  const create = (id: string, capacity: 2 | 3 | 4, startMode: 'auto' | 'manual', locked: boolean) => {
    lobby.handle(id, { type: 'create_svara_table', requestId: randomUUID(), capacity, entryFee: FEE, entryPercent: 1, startMode, ...(locked ? { locked: true } : {}) } as never)
    return lobby.findCommitment(id)?.matchId ?? null
  }
  const join = (id: string, matchId: string, seat?: number) =>
    lobby.handle(id, { type: 'join_svara_table', matchId, requestId: randomUUID(), ...(seat === undefined ? {} : { seat }) } as never)
  const lastError = (id: string) => frames.get(id)!.findLast((f) => f.type === 'svara_lobby_error')
  const inviteAndGetId = (host: string, matchId: string, to: string) => {
    invites!.invite(host, host, { gameId: 'svara', tableId: matchId, toProfileIds: [to] })
    return toProfile.filter((f) => f.profileId === to && f.message.type === 'table_invite_received').at(-1)?.message.inviteId as string | undefined
  }
  const lastTo = (connectionId: string) => toConnection.filter((f) => f.connectionId === connectionId).at(-1)?.message
  return { lobby, invites: invites!, frames, attach, create, join, lastError, inviteAndGetId, lastTo, toProfile, timers, left }
}

try {
  console.log('\n[V1] Създаване')
  {
    check('парсер: locked:true се пази; locked:false/липса → без полето; невалиден тип → отказ',
      (parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 2, entryFee: FEE, startMode: 'auto', locked: true }) as any)?.locked === true
      && !('locked' in (parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 2, entryFee: FEE, startMode: 'auto', locked: false }) as any))
      && !('locked' in (parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 2, entryFee: FEE, startMode: 'auto' }) as any))
      && parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 2, entryFee: FEE, startMode: 'auto', locked: 'yes' }) === null)
    const t = makeLobby()
    t.attach('u1h')
    const open = t.create('u1h', 3, 'auto', false)!
    check('отключена маса: без access в записа (както досега)', store.load(open)!.access === undefined && t.lobby.getInviteTable(open)?.locked === false)
    t.lobby.handle('u1h', { type: 'leave_svara_table', matchId: open, requestId: randomUUID() } as never)
    for (const capacity of [2, 3, 4] as const) {
      const host = `v1h${capacity}`
      t.attach(host)
      const m = t.create(host, capacity, capacity === 3 ? 'manual' : 'auto', true)!
      const stored = store.load(m)!
      check(`заключена маса с ${capacity} места: access = [създателят], revision 0, формат 1`, stored.access?.locked === true && JSON.stringify(stored.access.authorizedProfileIds) === JSON.stringify([host])
        && stored.revision === 0 && stored.formatVersion === 1 && t.lobby.getInviteTable(m)?.locked === true)
      t.lobby.handle(host, { type: 'leave_svara_table', matchId: m, requestId: randomUUID() } as never)
    }
    t.lobby.shutdown()
  }

  console.log('\n[V2] Непоканен профил')
  {
    const t = makeLobby()
    for (const id of ['v2h', 'v2x']) t.attach(id)
    const m = t.create('v2h', 2, 'auto', true)!
    const before = balance('v2x')
    t.join('v2x', m)
    check('сядане без покана → table_locked (текстът е като в Белот)', t.lastError('v2x')?.code === 'table_locked' && t.lastError('v2x')?.message === 'Масата е заключена — нужна е покана.')
    t.join('v2x', m, 1)
    check('и с избрано място → table_locked; без място, без удържане, без финансов запис', t.lastError('v2x')?.code === 'table_locked' && t.lobby.findCommitment('v2x') === null
      && balance('v2x') === before && ledgerCount(m) === 0 && economy.getFinance(m) === null)
    check('масата остава чакаща със създателя', store.load(m)!.state.phase === 'lobby' && JSON.stringify(store.load(m)!.state.seats) === JSON.stringify(['v2h']))
    t.lobby.handle('v2h', { type: 'leave_svara_table', matchId: m, requestId: randomUUID() } as never)
    t.lobby.shutdown()
  }

  console.log('\n[V3] Покана → приемане → сядане; авто и ръчен старт')
  {
    const t = makeLobby()
    for (const id of ['v3h', 'v3f', 'v3m', 'v3a', 'v3b']) t.attach(id)
    const m = t.create('v3h', 2, 'auto', true)!
    const revisionBefore = rowRevision(m)
    const inviteId = t.inviteAndGetId('v3h', m, 'v3f')!
    check('поканата е създадена (Свара адаптер: седнал създател на заключена чакаща маса)', typeof inviteId === 'string' && t.lastTo('v3h')?.sent?.length === 1)
    t.invites.respond('v3f', 'v3f', { gameId: 'svara', inviteId, accept: true })
    check('приемане → потвърждение; правото е в записа, revision е същата (не е игрова команда)', t.lastTo('v3f')?.type === 'table_invite_accept_confirmed'
      && rowJson(m).access?.authorizedProfileIds.includes('v3f') === true && rowRevision(m) === revisionBefore && store.load(m)!.revision === revisionBefore)
    check('приемането не сяда', !store.load(m)!.state.seats.includes('v3f'))
    t.join('v3f', m, 1)
    const started = store.load(m)!
    check('поканеният сяда на избраното място → пълна маса → авто старт с удържане на двата входа', started.state.phase === 'in-progress' && [...started.state.seats].sort().join() === 'v3f,v3h' && ledgerCount(m) === 2)
    check('access остава в записа и след старта (без значение за играта)', started.access?.authorizedProfileIds.includes('v3f') === true)

    const m3 = t.create('v3m', 3, 'manual', true)!
    for (const id of ['v3a', 'v3b']) {
      const id2 = t.inviteAndGetId('v3m', m3, id)!
      t.invites.respond(id, id, { gameId: 'svara', inviteId: id2, accept: true })
    }
    t.join('v3a', m3, 2); t.join('v3b', m3)
    check('ръчен старт: пълна заключена маса остава чакаща до „Старт“, без удържане', store.load(m3)!.state.phase === 'lobby' && store.load(m3)!.state.seats.length === 3 && ledgerCount(m3) === 0)
    t.lobby.handle('v3m', { type: 'start_svara_table', matchId: m3, requestId: randomUUID() } as never)
    check('„Старт“ от създателя → започнал, три входа', store.load(m3)!.state.phase === 'in-progress' && ledgerCount(m3) === 3)
    t.lobby.shutdown()
  }

  console.log('\n[V4] Отказ, изтичане, отмяна')
  {
    const t = makeLobby()
    for (const id of ['v4h', 'v4d', 'v4e', 'v4c']) t.attach(id)
    const m = t.create('v4h', 4, 'auto', true)!
    const declined = t.inviteAndGetId('v4h', m, 'v4d')!
    t.invites.respond('v4d', 'v4d', { gameId: 'svara', inviteId: declined, accept: false })
    t.join('v4d', m)
    check('отказана покана → table_locked', t.lastError('v4d')?.code === 'table_locked')
    t.inviteAndGetId('v4h', m, 'v4e')
    for (const run of t.timers.splice(0)) run() // срокът изтича (таймерът на услугата)
    check('изтекла покана: table_invite_expired', t.toProfile.some((f) => f.profileId === 'v4e' && f.message.type === 'table_invite_expired'))
    t.join('v4e', m)
    check('изтекла покана → table_locked', t.lastError('v4e')?.code === 'table_locked')
    const cancelled = t.inviteAndGetId('v4h', m, 'v4c')!
    t.invites.cancel('v4h', 'v4h', { gameId: 'svara', inviteId: cancelled })
    t.invites.respond('v4c', 'v4c', { gameId: 'svara', inviteId: cancelled, accept: true })
    t.join('v4c', m)
    check('отменена покана: приемането → invite_not_found, сядането → table_locked', t.lastTo('v4c')?.code === 'invite_not_found' && t.lastError('v4c')?.code === 'table_locked')
    check('нито един от тримата не е в access', JSON.stringify(rowJson(m).access?.authorizedProfileIds) === JSON.stringify(['v4h']))
    t.lobby.handle('v4h', { type: 'leave_svara_table', matchId: m, requestId: randomUUID() } as never)
    t.lobby.shutdown()
  }

  console.log('\n[V5] Директна заявка към runtime-а')
  {
    const runtime = createSvaraMatchRuntime({ persistence: store })
    runtime.registerMatch({ matchId: `rt-${randomUUID()}`.slice(0, 40), creator: { playerId: 'v5h' }, capacity: 2, entryFee: FEE, startMode: 'manual', locked: true })
    const matchId = runtime.listMatchIds()[0]!
    let code: string | null = null
    try { runtime.executeParticipantCommand(matchId, { playerId: 'v5x' }, 'c1', { type: 'join-seat' }) } catch (e) { code = e instanceof SvaraRuntimeError ? e.code : String(e) }
    check('join-seat без право (заобикаляне на лобито) → table-locked, без промяна', code === 'table-locked' && runtime.getMatchRevision(matchId) === 0 && !runtime.isParticipant(matchId, 'v5x'))
    check('authorizeTablePlayer → true; повторно → true (идемпотентно)', runtime.authorizeTablePlayer(matchId, 'v5x') && runtime.authorizeTablePlayer(matchId, 'v5x')
      && JSON.stringify(runtime.getTableAccess(matchId)?.authorizedProfileIds) === JSON.stringify(['v5h', 'v5x']))
    runtime.executeParticipantCommand(matchId, { playerId: 'v5x' }, 'c2', { type: 'join-seat' })
    runtime.executeParticipantCommand(matchId, { playerId: 'v5h' }, 'c3', { type: 'start-match' })
    check('след старта: ново право не се дава', runtime.getPublicTable(matchId).phase === 'in-progress' && runtime.authorizeTablePlayer(matchId, 'late') === false)
    check('getTableAccess връща копие (промяната на копието не засяга мача)', (() => { const copy = runtime.getTableAccess(matchId)!; copy.authorizedProfileIds.push('evil'); return !runtime.getTableAccess(matchId)!.authorizedProfileIds.includes('evil') })())
    runtime.releaseMatch(matchId, { allowUnfinished: true })
  }

  console.log('\n[V6] Достъп до „Свара“')
  {
    const roles = new Map([['v6n', 'user']]) // публичният достъп е изключен (по подразбиране)
    const t = makeLobby({ roles })
    for (const id of ['v6h', 'v6n']) t.attach(id)
    const m = t.create('v6h', 2, 'auto', true)!
    t.invites.invite('v6h', 'v6h', { gameId: 'svara', tableId: m, toProfileIds: ['v6n'] })
    check('покана към профил без достъп → no_game_access (поканата не се създава)', t.lastTo('v6h')?.rejected?.[0]?.code === 'no_game_access' && !t.toProfile.some((f) => f.profileId === 'v6n'))
    // Дори ако правото бъде записано (адаптерът не проверява ролята — това прави услугата), сядането пак проверява достъпа.
    check('(подготовка) право, записано директно през адаптера', t.lobby.authorizeTableInvitee(m, 'v6n') === true)
    t.join('v6n', m)
    check('профил без достъп с право → сядането отказва forbidden_role (достъпът не се заобикаля)', t.lastError('v6n')?.code === 'forbidden_role' && t.lobby.findCommitment('v6n') === null)
    t.lobby.handle('v6h', { type: 'leave_svara_table', matchId: m, requestId: randomUUID() } as never)
    t.lobby.shutdown()
  }

  console.log('\n[V7] Двойно участие')
  {
    const otherCommitment = new Set<string>()
    const t = makeLobby({ otherCommitment })
    for (const id of ['v7h', 'v7f', 'v7o']) t.attach(id)
    const m = t.create('v7h', 3, 'auto', true)!
    const other = t.create('v7o', 2, 'auto', false)!
    for (const id of ['v7f', 'v7o']) {
      const inviteId = t.inviteAndGetId('v7h', m, id)!
      t.invites.respond(id, id, { gameId: 'svara', inviteId, accept: true })
    }
    otherCommitment.add('v7f')
    t.join('v7f', m)
    check('с право, но участва в друга игра → other_game_commitment', t.lastError('v7f')?.code === 'other_game_commitment' && t.lobby.findCommitment('v7f') === null)
    t.join('v7o', m)
    check('с право, но седи на друга маса за Свара → svara_commitment', t.lastError('v7o')?.code === 'svara_commitment' && t.lobby.findCommitment('v7o')?.matchId === other)
    for (const [host, matchId] of [['v7h', m], ['v7o', other]] as const) t.lobby.handle(host, { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
    t.lobby.shutdown()
  }

  console.log('\n[V8] Забраната за съвместна игра е само за Белот — не важи в Свара')
  {
    // Лобито няма зависимост за забрани: подадена (напр. по погрешка) проверка се игнорира напълно.
    const calls: string[] = []
    const lobbyWithExtra = createSvaraLobby({
      persistence: store, clock: new Clock(), paidEconomy: economy, hasOtherGameCommitment: () => false,
      getPublicProfile: (id) => ({ displayName: id, avatarUrl: null }),
      ...({ isCoPlayRestricted: () => { calls.push('called'); return true } } as object),
    })
    if (lobbyWithExtra.initializeRecovery() !== 'ready') throw new Error('recovery')
    for (const id of ['v8h', 'v8r']) {
      profile(id)
      const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
      lobbyWithExtra.attachConnection(id, { profileId: id, getSession: () => session, send: () => {} })
    }
    lobbyWithExtra.handle('v8h', { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: FEE, entryPercent: 1, startMode: 'manual' } as never)
    const open = lobbyWithExtra.findCommitment('v8h')!.matchId
    lobbyWithExtra.handle('v8r', { type: 'join_svara_table', matchId: open, requestId: randomUUID() } as never)
    check('отключена маса: сядането не проверява забрани (няма извикване), играчът сяда', calls.length === 0 && lobbyWithExtra.findCommitment('v8r')?.matchId === open)
    lobbyWithExtra.handle('v8r', { type: 'leave_svara_table', matchId: open, requestId: randomUUID() } as never)
    lobbyWithExtra.handle('v8h', { type: 'leave_svara_table', matchId: open, requestId: randomUUID() } as never)
    lobbyWithExtra.shutdown()

    // Заключена маса: покана → приемане → сядане без проверка за забрани (услугата няма такава).
    const t = makeLobby()
    for (const id of ['v8lh', 'v8lr']) t.attach(id)
    const m = t.create('v8lh', 2, 'manual', true)!
    const inviteId = t.inviteAndGetId('v8lh', m, 'v8lr')!
    t.invites.respond('v8lr', 'v8lr', { gameId: 'svara', inviteId, accept: true })
    t.join('v8lr', m)
    check('заключена маса: покана, приемане и сядане минават (без административни забрани)', typeof inviteId === 'string' && t.lobby.findCommitment('v8lr')?.matchId === m)
    t.lobby.handle('v8lh', { type: 'start_svara_table', matchId: m, requestId: randomUUID() } as never)
    check('стартът на мача също не проверява забрани', store.load(m)!.state.phase === 'in-progress' && calls.length === 0)
    t.lobby.shutdown()
  }
  console.log('\n[V9] Рестарт на чакаща заключена маса')
  {
    const t = makeLobby()
    for (const id of ['v9h', 'v9f']) t.attach(id)
    const m = t.create('v9h', 3, 'auto', true)!
    const inviteId = t.inviteAndGetId('v9h', m, 'v9f')!
    t.invites.respond('v9f', 'v9f', { gameId: 'svara', inviteId, accept: true })
    t.lobby.shutdown()
    const r = makeLobby()
    for (const id of ['v9h', 'v9f', 'v9x', 'v9g']) r.attach(id)
    check('след рестарт: масата е чакаща и заключена, access = [създател, приел]', r.lobby.getInviteTable(m)?.locked === true && r.lobby.getInviteTable(m)?.waiting === true
      && JSON.stringify(r.lobby.getInviteTable(m)?.authorizedProfileIds) === JSON.stringify(['v9h', 'v9f']))
    r.join('v9x', m)
    check('след рестарт: непоканен → table_locked', r.lastError('v9x')?.code === 'table_locked')
    r.join('v9f', m, 2)
    check('след рестарт: приелият покана сяда на избраното място', store.load(m)!.state.seatPositions?.v9f === 2)
    const inviteAfter = r.inviteAndGetId('v9h', m, 'v9g')!
    r.invites.respond('v9g', 'v9g', { gameId: 'svara', inviteId: inviteAfter, accept: true })
    r.join('v9g', m)
    check('нова покана след рестарт работи; пълна → авто старт', store.load(m)!.state.phase === 'in-progress' && ledgerCount(m) === 3)
    r.lobby.shutdown()
  }

  console.log('\n[V10] Стари записи и подправен access')
  {
    // Стар запис = чакаща маса, записана БЕЗ access (точно каквото пише по-старият backend).
    const t = makeLobby()
    t.attach('v10h')
    const legacy = t.create('v10h', 2, 'auto', false)!
    const legacyJson = rowJson(legacy)
    check('записът на отключена маса е без нови полета (същите ключове като досега)', !('access' in legacyJson) && JSON.stringify(Object.keys(legacyJson).sort()) === JSON.stringify(['deadlineSequence', 'deadlines', 'formatVersion', 'matchId', 'revision', 'state']))
    t.lobby.shutdown()
    const r = makeLobby()
    for (const id of ['v10h', 'v10x']) r.attach(id)
    check('стар запис след рестарт → отключена маса', r.lobby.getInviteTable(legacy)?.locked === false)
    r.join('v10x', legacy)
    check('стар запис: всеки може да седне (досегашното поведение) → авто старт', store.load(legacy)!.state.phase === 'in-progress')
    r.lobby.shutdown()

    const lobbyBase = structuredClone(legacyJson)
    const tampered = (access: unknown): boolean => { try { validateSvaraStoredMatch({ ...lobbyBase, access } as never); return true } catch (e) { return !(e instanceof SvaraPersistenceError) } }
    check('валиден access се приема', tampered({ locked: true, authorizedProfileIds: ['v10h', 'x'] }))
    check('без създателя → невалиден', !tampered({ locked: true, authorizedProfileIds: ['x'] }))
    check('locked:false → невалиден', !tampered({ locked: false, authorizedProfileIds: ['v10h'] }))
    check('повторен профил → невалиден', !tampered({ locked: true, authorizedProfileIds: ['v10h', 'v10h'] }))
    check('допълнително поле → невалиден', !tampered({ locked: true, authorizedProfileIds: ['v10h'], extra: 1 }))
    check('празен списък → невалиден', !tampered({ locked: true, authorizedProfileIds: [] }))
    check(`над ${SVARA_TABLE_ACCESS_MAX_PROFILES} профила → невалиден`, !tampered({ locked: true, authorizedProfileIds: ['v10h', ...Array.from({ length: SVARA_TABLE_ACCESS_MAX_PROFILES }, (_, i) => `p${i}`)] }))
    let serializeRejected = false
    try { serializeSvaraStoredMatch({ ...lobbyBase, access: { locked: true, authorizedProfileIds: ['nobody'] } } as never) } catch (e) { serializeRejected = e instanceof SvaraPersistenceError }
    check('подправен access не може да се запише (сериализацията отказва)', serializeRejected)
  }

  console.log('\n[V11] Запис на правото')
  {
    const t = makeLobby()
    for (const id of ['v11h', 'v11o']) t.attach(id)
    const m = t.create('v11h', 4, 'auto', true)!
    const stale = structuredClone(store.load(m)!)
    t.lobby.handle('v11o', { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: FEE, entryPercent: 1, startMode: 'auto' } as never)
    const open = t.lobby.findCommitment('v11o')!.matchId
    check('отключена маса → правото не се дава', t.lobby.authorizeTableInvitee(open, 'z') === false && store.load(open)!.access === undefined)
    // Запис с остаряла revision (масата междувременно се е променила) → конфликт, нищо не се пише.
    t.attach('v11s'); t.lobby.authorizeTableInvitee(m, 'v11s'); t.join('v11s', m)
    let conflict = false
    try { store.saveTableAccess!({ ...stale, access: { locked: true, authorizedProfileIds: ['v11h', 'evil'] } }) } catch (e) { conflict = e instanceof SvaraPersistenceError && e.code === 'revision-conflict' }
    check('saveTableAccess с остаряла revision → revision-conflict, записът е непроменен', conflict && !rowJson(m).access!.authorizedProfileIds.includes('evil'))
    let ok = true
    for (let i = 0; i < SVARA_TABLE_ACCESS_MAX_PROFILES - 2; i += 1) ok &&= t.lobby.authorizeTableInvitee(m, `cap${i}`)
    check(`таван ${SVARA_TABLE_ACCESS_MAX_PROFILES} профила: до тавана — да, след него — не`, ok && rowJson(m).access!.authorizedProfileIds.length === SVARA_TABLE_ACCESS_MAX_PROFILES && t.lobby.authorizeTableInvitee(m, 'over') === false)
    for (const [host, matchId] of [['v11h', m], ['v11o', open]] as const) t.lobby.handle(host, { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
    t.lobby.shutdown()
  }

  console.log('\n[V12] Старт/закриване → висящите покани се отменят')
  {
    const t = makeLobby()
    for (const id of ['v12h', 'v12f', 'v12w']) t.attach(id)
    const m = t.create('v12h', 2, 'auto', true)!
    const accepted = t.inviteAndGetId('v12h', m, 'v12f')!
    t.invites.respond('v12f', 'v12f', { gameId: 'svara', inviteId: accepted, accept: true })
    // Втора маса: покана, която ще остане висяща до закриването.
    const waitingInvite = t.inviteAndGetId('v12h', m, 'v12w')!
    t.join('v12f', m)
    check('авто старт → onTableLeftLobby → висящата покана е отменена (table_invite_cancelled)', t.left.includes(m)
      && t.toProfile.some((f) => f.profileId === 'v12w' && f.message.type === 'table_invite_cancelled' && f.message.inviteId === waitingInvite)
      && t.invites.listPendingForTable('svara', m).length === 0)
    t.invites.respond('v12w', 'v12w', { gameId: 'svara', inviteId: waitingInvite, accept: true })
    check('отговор на отменената покана → invite_not_found', t.lastTo('v12w')?.code === 'invite_not_found')
    t.lobby.shutdown()
  }
  void TABLE_INVITE_TTL_MS
} finally {
  store.close(); economy.close(); raw.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
