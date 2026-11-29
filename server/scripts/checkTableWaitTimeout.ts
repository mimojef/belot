/**
 * checkTableWaitTimeout.ts — Етап 3Б: време за изчакване на чакащите маси в „Свара“ и „Не се сърди човече“.
 *
 *  [P] стойности: 5/10/15/30; липса → без срок (сегашните клиенти); невалидни → отказ (общ модул, парсер на Свара и на Човече)
 *  [L*] Човече (ludoRoomsStore + attemptLudoRoomStart, управляем часовник):
 *       непълна/пълна-ръчна маса изтича; старт/сядане след срока → отказ без удържане;
 *       авто старт преди срока → таймерът отпада; едновременен старт и изтичане; освобождаване
 *       на местата, правата и поканите (Етап 3А); ранен таймер; стая без срок
 *  [S*] Свара (реална временна SQLite база, управляем часовник):
 *       записан абсолютен срок; изтичане на непълна и на пълна-ръчна маса (известия, без удържане);
 *       авто старт преди срока; старт/сядане след срока; едновременен старт и изтичане;
 *       заключена маса с покана; рестарт преди и след срока; стар запис без срок; валидация
 *
 * Само временна база. Пускане (от server/): npx tsx scripts/checkTableWaitTimeout.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { parseSvaraLobbyMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { validateSvaraStoredMatch } from '../src/games/svara/runtime/svaraStoredMatchValidation.js'
import { SvaraPersistenceError } from '../src/games/svara/runtime/svaraPersistence.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { createLudoRoomsStore, type LudoRoom } from '../src/game/ludoRoomsStore.js'
import { createAttemptLudoRoomStart } from '../src/game/attemptLudoRoomStart.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { DEFAULT_TABLE_WAIT_MINUTES, parseTableWaitMinutes, TABLE_WAIT_MINUTES } from '../src/tables/tableWaitTimeout.js'
import { createTableInviteService } from '../src/tables/tableInviteService.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 1200)}`}`) }
}
const MIN = 60_000

/** Управляем часовник: schedule пази callback-ите, advance изпълнява дължимите по ред. */
class ManualClock implements SvaraClock {
  time: number
  private seq = 0
  private timers = new Map<number, { at: number; run: () => void }>()
  constructor(start = 1_800_000_000_000) { this.time = start }
  now = () => this.time
  schedule = (run: () => void, delay: number) => {
    const id = ++this.seq
    this.timers.set(id, { at: this.time + Math.max(0, delay), run })
    return () => { this.timers.delete(id) }
  }
  defer = (run: () => void) => this.schedule(run, 0)
  /** Мести часовника; изпълнява дължимите таймери (и новопланираните в процеса). */
  advance(ms: number): void {
    const target = this.time + ms
    for (let guard = 0; guard < 10_000; guard += 1) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.timers.delete(due[0])
      this.time = Math.max(this.time, due[1].at)
      due[1].run()
    }
    this.time = target
  }
  /** Само мести часовника (таймерите „закъсняват“). */
  jump(ms: number): void { this.time += ms }
  pending(): number { return this.timers.size }
}

// ─── [P] Стойности ──────────────────────────────────────────────────────────
console.log('\ncheckTableWaitTimeout\n')
console.log('[P] Разрешени стойности, по подразбиране, невалидни')
{
  check('разрешени: 5/10/15/30 (15 — само предварителният избор на бъдещата форма, сървърът не го прилага сам)', JSON.stringify(TABLE_WAIT_MINUTES) === '[5,10,15,30]' && DEFAULT_TABLE_WAIT_MINUTES === 15
    && TABLE_WAIT_MINUTES.every((m) => parseTableWaitMinutes(m)?.minutes === m))
  check('липсващо поле → без срок (не 15)', JSON.stringify(parseTableWaitMinutes(undefined)) === JSON.stringify({ ok: true }))
  const invalid: unknown[] = [0, 1, 20, 45, 60, -5, 15.5, '15', null, true, {}, [15], Number.NaN]
  check('невалидни изрично подадени → null (без тихо коригиране)', invalid.every((v) => parseTableWaitMinutes(v) === null))
  const svara = (waitMinutes: unknown) => parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 2, entryFee: 8000, startMode: 'auto', ...(waitMinutes === undefined ? {} : { waitMinutes }) }) as any
  check('Свара: всяка разрешена стойност се пази; липса → без полето (без срок)', TABLE_WAIT_MINUTES.every((m) => svara(m)?.waitMinutes === m) && svara(undefined) !== null && !('waitMinutes' in svara(undefined)))
  check('Свара: невалидна стойност → заявката се отказва', invalid.every((v) => svara(v) === null))
  const ludo = (waitMinutes: unknown) => parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2, manualStart: false, ...(waitMinutes === undefined ? {} : { waitMinutes }) })) as any
  check('Човече: всяка разрешена стойност се пази; липса → без полето (без срок)', TABLE_WAIT_MINUTES.every((m) => ludo(m)?.waitMinutes === m) && ludo(undefined) !== null && !('waitMinutes' in ludo(undefined)))
  check('Човече: невалидна стойност → заявката се отказва', invalid.filter((v) => !Number.isNaN(v as number)).every((v) => ludo(v) === null))
  const belot = parseClientMessage(JSON.stringify({ type: 'create_private_room', stake: 1000, isLocked: false, waitMinutes: 20 }))
  check('Белот: собственият парсер е непроменен (20 → отказ)', belot === null)
}

// ─── [L] Човече ─────────────────────────────────────────────────────────────
console.log('\n[L] Не се сърди човече')
type LudoHarness = ReturnType<typeof makeLudo>
function makeLudo() {
  const clock = new ManualClock()
  const events: string[] = []
  const expired: LudoRoom[] = []
  const removed: string[] = []
  const ready: string[] = []
  const store = createLudoRoomsStore({
    onRoomsChanged: () => events.push('changed'),
    onRoomReady: (room) => ready.push(room.id),
    onMemberKicked: () => {},
    onRoomRemoved: (room) => removed.push(room.id),
    onRoomExpired: (room) => expired.push(room),
  }, clock)
  const debits: string[][] = []
  const attempt = createAttemptLudoRoomStart({
    ludoRoomsStore: store,
    ludoEconomyStore: { collectLudoMatchStakesWithInitialSnapshot: (_m: string, ids: string[]) => { debits.push(ids); return { ok: true } } } as never,
    buildInitialMatch: (room) => ({ players: room.players.map((p, i) => ({ profileId: p.profileId, displayName: p.displayName, avatarUrl: null, color: (['red', 'yellow', 'blue', 'green'] as const)[i]! })), state: {} as never }),
    hasEnoughBalance: () => true,
    onPlayerEjectedForInsufficientBalance: () => {},
    onRoomUpdated: () => {},
  })
  const p = (id: string) => ({ connectionId: `c-${id}`, profileId: id, displayName: id, avatarUrl: null })
  return { clock, store, attempt, expired, removed, ready, debits, p, events }
}
{
  const h: LudoHarness = makeLudo()
  for (const minutes of TABLE_WAIT_MINUTES) {
    const r = h.store.createRoom({ ...h.p(`m${minutes}`), stake: 1000, playerCount: 4, manualStart: true, waitMinutes: minutes })
    check(`[L1] ${minutes} мин: срокът е от създаването (expiresAt = сега + ${minutes} мин)`, r.ok && r.room.waitMinutes === minutes && r.room.expiresAt === h.clock.now() + minutes * MIN)
    if (r.ok) h.store.leaveRoom(`c-m${minutes}`)
  }
  check('[L1] напуснал последен → таймерът е спрян', h.clock.pending() === 0)

  // Непълна маса изтича.
  const a = h.store.createRoom({ ...h.p('ah'), stake: 1000, playerCount: 4, manualStart: false, waitMinutes: 5 })
  if (!a.ok) throw new Error('create')
  h.clock.advance(2 * MIN)
  h.store.joinRoom({ roomId: a.room.id, ...h.p('ag') })
  check('[L2] сядане преди срока — нормално; срокът НЕ се рестартира при сядане', h.store.getRoomById(a.room.id)?.players.length === 2 && h.store.getRoomById(a.room.id)?.expiresAt === a.room.expiresAt)
  h.clock.advance(3 * MIN - 1)
  check('[L2] 1 ms преди срока — стаята още чака', h.store.getRoomById(a.room.id) !== null && h.expired.length === 0)
  h.clock.advance(1)
  check('[L2] непълна маса: изтича точно в срока — премахната, onRoomExpired/onRoomRemoved', h.store.getRoomById(a.room.id) === null && h.expired.map((r) => r.id).join() === a.room.id && h.removed.includes(a.room.id))
  check('[L2] местата са освободени: участниците могат да създадат/влязат в друга маса', h.store.getRoomByConnectionId('c-ah') === null && h.store.getRoomByProfileId('ag') === null
    && h.store.createRoom({ ...h.p('ah'), stake: 1000, playerCount: 2, manualStart: true, waitMinutes: 5 }).ok)
  check('[L2] без удържане при изтичане', h.debits.length === 0)

  // Пълна маса с ръчен старт — срокът продължава.
  const m = h.store.createRoom({ ...h.p('mh'), stake: 1000, playerCount: 2, manualStart: true, waitMinutes: 10 })
  if (!m.ok) throw new Error('create')
  h.store.joinRoom({ roomId: m.room.id, ...h.p('mg') })
  h.clock.advance(10 * MIN)
  check('[L3] пълна маса с ръчен старт: изтича без старт; без удържане', h.store.getRoomById(m.room.id) === null && h.expired.some((r) => r.id === m.room.id) && h.debits.length === 0)
  const lateStart = h.store.startRoom('c-mh')
  check('[L3] „Старт“ след изтичането → отказ (стаята я няма)', !lateStart.ok)

  // Авто старт преди срока.
  const s = h.store.createRoom({ ...h.p('sh'), stake: 1000, playerCount: 2, manualStart: false, waitMinutes: 5 })
  if (!s.ok) throw new Error('create')
  const joined = h.store.joinRoom({ roomId: s.room.id, ...h.p('sg') })
  const started = joined.ok && joined.readyToStart ? h.attempt(s.room.id) : null
  const expiredBefore = h.expired.length
  h.clock.advance(30 * MIN)
  check('[L4] авто старт преди срока: стартира, удържане веднъж, таймерът отпада (стар таймер не пипа мача)',
    started?.outcome === 'started' && h.debits.length === 1 && h.ready.includes(s.room.id) && h.expired.length === expiredBefore)

  // Старт след срока, когато таймерът още не е изпълнен (закъснял event loop).
  const late = h.store.createRoom({ ...h.p('lh'), stake: 1000, playerCount: 2, manualStart: true, waitMinutes: 5 })
  if (!late.ok) throw new Error('create')
  h.store.joinRoom({ roomId: late.room.id, ...h.p('lg') })
  h.clock.jump(5 * MIN)
  const startLate = h.store.startRoom('c-lh')
  check('[L5] ръчен „Старт“ след срока (таймерът закъснява) → ludo_room_expired; без удържане', !startLate.ok && startLate.code === 'ludo_room_expired'
    && h.debits.length === 1 && h.store.getRoomById(late.room.id) === null)
  h.clock.advance(0)
  check('[L5] закъснелият таймер след това — без второ изтичане', h.expired.filter((r) => r.id === late.room.id).length === 1)

  // Сядане след срока.
  const j = h.store.createRoom({ ...h.p('jh'), stake: 1000, playerCount: 2, manualStart: false, waitMinutes: 5 })
  if (!j.ok) throw new Error('create')
  h.clock.jump(5 * MIN)
  const joinLate = h.store.joinRoom({ roomId: j.room.id, ...h.p('jg') })
  check('[L6] сядане след срока → ludo_room_expired (без авто старт и удържане)', !joinLate.ok && joinLate.code === 'ludo_room_expired' && h.debits.length === 1)

  // Едновременен старт и изтичане: срокът е точно сега; стартът минава през attempt.
  const c = h.store.createRoom({ ...h.p('ch'), stake: 1000, playerCount: 2, manualStart: true, waitMinutes: 5 })
  if (!c.ok) throw new Error('create')
  h.store.joinRoom({ roomId: c.room.id, ...h.p('cg') })
  h.clock.jump(5 * MIN)
  const raced = h.attempt(c.room.id)
  const again = h.attempt(c.room.id)
  check('[L7] старт в момента на срока → expired (срокът печели), без удържане; повторен опит — not_found',
    raced.outcome === 'expired' && again.outcome === 'not_found' && h.debits.length === 1)

  // Ранен таймер: callback преди срока → нов опит, без преждевременно изтичане.
  const e = h.store.createRoom({ ...h.p('eh'), stake: 1000, playerCount: 4, manualStart: true, waitMinutes: 5 })
  if (!e.ok) throw new Error('create')
  e.room.expiresAt = h.clock.now() + 5 * MIN + 500 // симулира разлика между часовниците
  h.clock.advance(5 * MIN)
  check('[L8] ранно задействан таймер → стаята още чака (нов таймер)', h.store.getRoomById(e.room.id) !== null)
  h.clock.advance(500)
  check('[L8] … и изтича в реалния срок', h.store.getRoomById(e.room.id) === null)

  // Стар клиент: заявка без waitMinutes → парсерът не добавя поле → стая без срок (както в index.ts).
  const oldClient = parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2, manualStart: true })) as any
  const n = h.store.createRoom({ ...h.p('nh'), stake: 1000, playerCount: 2, manualStart: true, ...(oldClient.waitMinutes !== undefined ? { waitMinutes: oldClient.waitMinutes } : {}) })
  if (!n.ok) throw new Error('create')
  h.store.joinRoom({ roomId: n.room.id, ...h.p('ng') })
  const expiredCount = h.expired.length
  h.clock.advance(24 * 60 * MIN)
  check('[L9] стар клиент (без waitMinutes) → без срок: пълната ръчна стая чака и след 24 ч; без таймер', n.room.expiresAt === undefined
    && h.store.getRoomById(n.room.id)?.players.length === 2 && h.expired.length === expiredCount)
  check('[L9] стар клиент: ръчният старт работи както досега', h.store.startRoom('c-nh').ok && h.attempt(n.room.id).outcome === 'started')
  // Нов клиент с изричен срок → правилно изтичане.
  const newClient = parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2, manualStart: true, waitMinutes: 10 })) as any
  const w = h.store.createRoom({ ...h.p('wh'), stake: 1000, playerCount: 2, manualStart: true, waitMinutes: newClient.waitMinutes })
  if (!w.ok) throw new Error('create')
  h.clock.advance(10 * MIN)
  check('[L9] нов клиент с изричен срок (10) → изтича в срока', newClient.waitMinutes === 10 && h.store.getRoomById(w.room.id) === null && h.expired.some((r) => r.id === w.room.id))
}

console.log('\n[L10] Заключена маса (Етап 3А): изтичане премахва поканите и правата')
{
  const h = makeLudo()
  const sent: Array<{ to: string; m: any }> = []
  const invites = createTableInviteService({
    adapters: [{
      gameId: 'ludo',
      findSeatedTable: (connectionId, profileId) => {
        const room = h.store.getRoomByConnectionId(connectionId)
        return room && room.players.some((p) => p.profileId === profileId) ? { tableId: room.id, locked: room.locked === true, waiting: true, seatedProfileIds: room.players.map((p) => p.profileId), authorizedProfileIds: [...(room.authorizedProfileIds ?? [])], freeSeats: room.playerCount - room.players.length } : null
      },
      getTable: (tableId) => { const room = h.store.getRoomById(tableId); return room ? { tableId, locked: room.locked === true, waiting: true, seatedProfileIds: room.players.map((p) => p.profileId), authorizedProfileIds: [...(room.authorizedProfileIds ?? [])], freeSeats: room.playerCount - room.players.length } : null },
      authorize: (tableId, profileId) => h.store.authorizeProfile(tableId, profileId),
    }],
    areFriends: () => true, isBlockedEitherWay: () => false, getPublicProfile: () => null,
    sendToProfile: (to, m) => sent.push({ to, m }), sendToConnection: (to, m) => sent.push({ to, m }),
    schedule: () => () => {},
  })
  // Свързване като в index.ts.
  const store2 = h.store
  const r = store2.createRoom({ ...h.p('kh'), stake: 1000, playerCount: 4, manualStart: true, locked: true, waitMinutes: 5 })
  if (!r.ok) throw new Error('create')
  invites.invite('c-kh', 'kh', { gameId: 'ludo', tableId: r.room.id, toProfileIds: ['accepted', 'pending'] })
  const acceptId = sent.find((s) => s.to === 'accepted' && s.m.type === 'table_invite_received')!.m.inviteId
  const pendingId = sent.find((s) => s.to === 'pending' && s.m.type === 'table_invite_received')!.m.inviteId
  invites.respond('c-accepted', 'accepted', { gameId: 'ludo', inviteId: acceptId, accept: true })
  h.clock.advance(5 * MIN)
  for (const id of h.removed) invites.clearTable('ludo', id) // onRoomRemoved → clearTable (index.ts)
  check('висящата покана е отменена (table_invite_cancelled)', sent.some((s) => s.to === 'pending' && s.m.type === 'table_invite_cancelled' && s.m.inviteId === pendingId))
  invites.respond('c-pending', 'pending', { gameId: 'ludo', inviteId: pendingId, accept: true })
  check('отговор на поканата след изтичането → invite_not_found', sent.at(-1)?.m.code === 'invite_not_found')
  const rejoin = store2.joinRoom({ roomId: r.room.id, ...h.p('accepted') })
  check('приелият покана не може да седне в изтеклата маса; правото не се дава повторно', !rejoin.ok && store2.authorizeProfile(r.room.id, 'accepted') === false)
}

// ─── [S] Свара ──────────────────────────────────────────────────────────────
console.log('\n[S] Свара')
process.env.SVARA_TEST_ENABLED = '1'
const dir = mkdtempSync(join(tmpdir(), 'table-wait-timeout-'))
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
const ledgerCount = (matchId: string) => (raw.prepare('SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id LIKE ?').get(`${matchId}%`) as { n: number }).n
const rowRevision = (matchId: string) => (raw.prepare('SELECT revision AS r FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { r: number }).r

function makeLobby(clock: ManualClock) {
  let invites: ReturnType<typeof createTableInviteService> | null = null
  const lobby = createSvaraLobby({
    persistence: store, clock, paidEconomy: economy, hasOtherGameCommitment: () => false,
    getPublicProfile: (id) => ({ displayName: `Ник ${id}`, avatarUrl: null }),
    onTableLeftLobby: (matchId) => invites?.clearTable('svara', matchId),
  })
  if (lobby.initializeRecovery() !== 'ready') throw new Error('recovery not ready')
  const frames = new Map<string, any[]>()
  const toProfile: Array<{ to: string; m: any }> = []
  invites = createTableInviteService({
    adapters: [{
      gameId: 'svara',
      findSeatedTable: (c, p) => lobby.getInviteTableForMember(c, p),
      getTable: (t) => lobby.getInviteTable(t),
      authorize: (t, p) => lobby.authorizeTableInvitee(t, p),
      canAccessGame: (p) => lobby.canProfileAccess(p),
    }],
    areFriends: () => true, isBlockedEitherWay: () => false, getPublicProfile: () => null,
    sendToProfile: (to, m) => toProfile.push({ to, m }), sendToConnection: (to, m) => toProfile.push({ to, m }),
    schedule: () => () => {},
  })
  const attach = (id: string) => {
    if (!frames.has(id)) profile(id)
    const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (f) => frames.get(id)!.push(typeof f === 'string' ? JSON.parse(f) : f) })
  }
  const create = (id: string, capacity: 2 | 3 | 4, startMode: 'auto' | 'manual', extra: Record<string, unknown> = {}) => {
    lobby.handle(id, { type: 'create_svara_table', requestId: randomUUID(), capacity, entryFee: FEE, entryPercent: 1, startMode, ...extra } as never)
    return lobby.findCommitment(id)?.matchId ?? null
  }
  const join = (id: string, matchId: string) => lobby.handle(id, { type: 'join_svara_table', matchId, requestId: randomUUID() } as never)
  const start = (id: string, matchId: string) => lobby.handle(id, { type: 'start_svara_table', matchId, requestId: randomUUID() } as never)
  const lastError = (id: string) => frames.get(id)!.findLast((f) => f.type === 'svara_lobby_error')
  const got = (id: string, type: string, matchId: string) => frames.get(id)!.some((f) => f.type === type && f.matchId === matchId)
  return { lobby, invites: invites!, toProfile, frames, attach, create, join, start, lastError, got }
}

try {
  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s1a', 's1b', 's1c', 's1d']) t.attach(id)
    const ids = TABLE_WAIT_MINUTES.map((minutes, i) => ({ minutes, matchId: t.create(['s1a', 's1b', 's1c', 's1d'][i]!, 4, 'manual', { waitMinutes: minutes })! }))
    check('[S1] всяка разрешена стойност: записан абсолютен срок = създаване + минути; revision 0', ids.every(({ minutes, matchId }) => {
      const s = store.load(matchId)!
      return s.waitingDeadline?.minutes === minutes && s.waitingDeadline.expiresAt === clock.now() + minutes * MIN && s.revision === 0
    }), ids.map(({ matchId }) => store.load(matchId)?.waitingDeadline))
    for (const [i, { matchId }] of ids.entries()) t.lobby.handle(['s1a', 's1b', 's1c', 's1d'][i]!, { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
    t.attach('s1e'); t.attach('s1g')
    const def = t.create('s1e', 2, 'manual')!
    check('[S1] стар клиент (без waitMinutes) → без срок в записа (без нови полета)', store.load(def)!.waitingDeadline === undefined
      && !('waitingDeadline' in JSON.parse((raw.prepare('SELECT snapshot_json AS j FROM svara_match_snapshots WHERE match_id = ?').get(def) as { j: string }).j)))
    t.join('s1g', def)
    clock.advance(24 * 60 * MIN)
    check('[S1] стар клиент: пълната ръчна маса чака и след 24 ч (без изтичане и известия)', store.load(def)!.state.phase === 'lobby' && !t.got('s1e', 'svara_table_expired', def))
    t.start('s1e', def)
    check('[S1] стар клиент: ръчният старт работи както досега', store.load(def)!.state.phase === 'in-progress')
    t.attach('s1f')
    t.lobby.handle('s1f', { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: FEE, entryPercent: 1, startMode: 'auto', waitMinutes: 20 } as never)
    check('[S1] невалидна стойност (20) → invalid_input, маса не се създава', t.lastError('s1f')?.code === 'invalid_input' && t.lobby.findCommitment('s1f') === null)
    t.lobby.shutdown()
  }

  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s2h', 's2g', 's2w']) t.attach(id)
    t.lobby.handle('s2w', { type: 'request_svara_tables_list' } as never)
    const m = t.create('s2h', 3, 'auto', { waitMinutes: 5 })!
    clock.advance(1 * MIN)
    t.join('s2g', m)
    const balances = [balance('s2h'), balance('s2g')]
    const revisionBefore = rowRevision(m)
    clock.advance(4 * MIN - 1)
    check('[S2] преди срока (сядането не рестартира срока) — масата чака', store.load(m)!.state.phase === 'lobby' && store.load(m)!.waitingDeadline!.expiresAt === 1_800_000_000_000 + 5 * MIN)
    clock.advance(1)
    const closed = store.load(m)!
    check('[S2] непълна маса: закрита точно в срока (освобождаване на мястото на създателя)', closed.state.phase === 'closed' && closed.state.seats.length === 0 && closed.revision === revisionBefore + 1)
    check('[S2] седналите получават svara_table_expired и svara_table_left (сегашните клиенти излизат)', ['s2h', 's2g'].every((id) => t.got(id, 'svara_table_expired', m) && t.got(id, 'svara_table_left', m)))
    check('[S2] без финансови операции при изтичане (баланс, регистър, финансов запис)', balance('s2h') === balances[0] && balance('s2g') === balances[1] && ledgerCount(m) === 0 && economy.getFinance(m) === null)
    check('[S2] масата изчезва от списъка; участниците са свободни (нова маса)', !t.frames.get('s2w')!.findLast((f) => f.type === 'svara_tables_list')?.tables.some((x: any) => x.matchId === m)
      && t.lobby.findCommitment('s2g') === null && t.create('s2g', 2, 'manual', { waitMinutes: 5 }) !== null)
    t.lobby.shutdown()
  }

  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s3h', 's3g']) t.attach(id)
    const m = t.create('s3h', 2, 'manual', { waitMinutes: 10 })!
    t.join('s3g', m)
    clock.advance(10 * MIN)
    check('[S3] пълна маса с ръчен старт: срокът продължава и я закрива; без удържане', store.load(m)!.state.phase === 'closed' && ledgerCount(m) === 0 && economy.getFinance(m) === null)
    t.start('s3h', m)
    check('[S3] „Старт“ след изтичането → отказ, без удържане', t.lastError('s3h') !== undefined && ledgerCount(m) === 0 && store.load(m)!.state.phase === 'closed')
    t.lobby.shutdown()
  }

  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s4h', 's4g']) t.attach(id)
    const m = t.create('s4h', 2, 'auto', { waitMinutes: 5 })!
    t.join('s4g', m)
    const startedRevision = rowRevision(m)
    check('[S4] авто старт преди срока: мачът започва с удържане на двата входа', store.load(m)!.state.phase === 'in-progress' && ledgerCount(m) >= 2)
    const ledgerAfterStart = ledgerCount(m)
    clock.jump(30 * MIN)
    t.lobby.handle('s4h', { type: 'request_svara_table_state', matchId: m } as never)
    check('[S4] след срока: започналият мач не е засегнат (без закриване/изтичане, без нови записи в регистъра)',
      store.load(m)!.state.phase !== 'closed' && !t.got('s4h', 'svara_table_expired', m) && ledgerCount(m) === ledgerAfterStart && rowRevision(m) >= startedRevision)
    t.lobby.shutdown()
  }

  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s5h', 's5g', 's5x', 's5y']) t.attach(id)
    // Ръчен старт след срока, таймерът закъснява.
    const m = t.create('s5h', 2, 'manual', { waitMinutes: 5 })!
    t.join('s5g', m)
    clock.jump(5 * MIN)
    t.start('s5h', m)
    check('[S5] „Старт“ в/след срока (таймерът още не е изпълнен) → table_expired; масата е закрита; без удържане',
      t.lastError('s5h')?.code === 'table_expired' && store.load(m)!.state.phase === 'closed' && ledgerCount(m) === 0 && economy.getFinance(m) === null)
    const rev = rowRevision(m)
    clock.advance(0)
    check('[S5] закъснелият таймер след това — без второ закриване (revision непроменена)', rowRevision(m) === rev)
    // Сядане, което би стартирало мача, в момента на срока.
    const a = t.create('s5x', 2, 'auto', { waitMinutes: 5 })!
    clock.jump(5 * MIN)
    const before = balance('s5y')
    t.join('s5y', a)
    check('[S5] сядане, което би стартирало авто старт, в момента на срока → table_expired, без удържане (едновременен старт и изтичане — срокът печели)',
      t.lastError('s5y')?.code === 'table_expired' && store.load(a)!.state.phase === 'closed' && ledgerCount(a) === 0 && balance('s5y') === before)
    t.lobby.shutdown()
  }

  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s6h', 's6a', 's6p']) t.attach(id)
    const m = t.create('s6h', 4, 'manual', { locked: true, waitMinutes: 5 })!
    t.invites.invite('s6h', 's6h', { gameId: 'svara', tableId: m, toProfileIds: ['s6a', 's6p'] })
    const acceptId = t.toProfile.find((x) => x.to === 's6a' && x.m.type === 'table_invite_received')!.m.inviteId
    const pendingId = t.toProfile.find((x) => x.to === 's6p' && x.m.type === 'table_invite_received')!.m.inviteId
    t.invites.respond('s6a', 's6a', { gameId: 'svara', inviteId: acceptId, accept: true })
    check('[S6] (подготовка) приетата покана е записана в access; срокът е в същия запис', store.load(m)!.access?.authorizedProfileIds.includes('s6a') === true && store.load(m)!.waitingDeadline?.minutes === 5)
    clock.advance(5 * MIN)
    check('[S6] заключена маса изтича: висящата покана е отменена', t.toProfile.some((x) => x.to === 's6p' && x.m.type === 'table_invite_cancelled' && x.m.inviteId === pendingId))
    t.join('s6a', m)
    t.invites.respond('s6p', 's6p', { gameId: 'svara', inviteId: pendingId, accept: true })
    check('[S6] приелият покана не може да седне; поканата не може да бъде приета; право не се дава', t.lobby.findCommitment('s6a') === null
      && t.toProfile.at(-1)?.m.code === 'invite_not_found' && t.lobby.authorizeTableInvitee(m, 'x') === false)
    t.lobby.shutdown()
  }

  {
    // Рестарт преди срока: оставащото време, без нови 15 минути.
    const clock = new ManualClock()
    const t = makeLobby(clock)
    t.attach('s7h')
    const m = t.create('s7h', 3, 'auto', { waitMinutes: 10 })!
    const expiresAt = store.load(m)!.waitingDeadline!.expiresAt
    t.lobby.shutdown()
    const later = new ManualClock(clock.now() + 4 * MIN)
    const r = makeLobby(later)
    r.attach('s7h'); r.attach('s7g')
    check('[S7] рестарт преди срока: масата е възстановена като чакаща със същия абсолютен срок', store.load(m)!.state.phase === 'lobby' && store.load(m)!.waitingDeadline!.expiresAt === expiresAt)
    r.join('s7g', m)
    later.advance(6 * MIN - 1)
    check('[S7] оставащото време (6 мин), не нови 15: 1 ms преди срока — още чака', store.load(m)!.state.phase === 'lobby')
    later.advance(1)
    check('[S7] … и се закрива в оригиналния срок', store.load(m)!.state.phase === 'closed' && ledgerCount(m) === 0)
    r.lobby.shutdown()
  }

  {
    // Рестарт след срока: масата се закрива при възстановяването.
    const clock = new ManualClock()
    const t = makeLobby(clock)
    for (const id of ['s8h', 's8g']) t.attach(id)
    const m = t.create('s8h', 2, 'manual', { waitMinutes: 5 })!
    t.join('s8g', m)
    t.lobby.shutdown()
    const r = makeLobby(new ManualClock(clock.now() + 20 * MIN))
    check('[S8] рестарт след срока: масата е закрита при възстановяването; без удържане; играчите са свободни',
      store.load(m)!.state.phase === 'closed' && ledgerCount(m) === 0 && economy.getFinance(m) === null && r.lobby.findCommitment('s8g') === null && r.lobby.findCommitment('s8h') === null)
    r.attach('s8g')
    r.join('s8g', m)
    check('[S8] сядане в закритата маса след рестарта → отказ', r.lobby.findCommitment('s8g') === null && r.lastError('s8g') !== undefined)
    r.lobby.shutdown()
  }

  {
    // Стар запис без срок (записан от по-старата версия, без waitingDeadline).
    const runtime = createSvaraMatchRuntime({ persistence: store })
    const legacyId = `legacy-${randomUUID()}`.slice(0, 40)
    profile('s9h'); profile('s9g')
    runtime.registerMatch({ matchId: legacyId, creator: { playerId: 's9h' }, capacity: 2, entryFee: FEE, startMode: 'manual' })
    check('[S9] (подготовка) стар запис: без waitingDeadline в записа', store.load(legacyId)!.waitingDeadline === undefined
      && !('waitingDeadline' in JSON.parse((raw.prepare('SELECT snapshot_json AS j FROM svara_match_snapshots WHERE match_id = ?').get(legacyId) as { j: string }).j)))
    const r = makeLobby(new ManualClock(1_800_000_000_000 + 365 * 24 * 60 * MIN))
    r.attach('s9h'); r.attach('s9g')
    check('[S9] стар запис след рестарт (дори година по-късно) → чакащ, без автоматични 15 мин', store.load(legacyId)!.state.phase === 'lobby' && store.load(legacyId)!.waitingDeadline === undefined)
    r.join('s9g', legacyId)
    check('[S9] стар запис: сядането работи както досега', store.load(legacyId)!.state.seats.includes('s9g'))
    r.lobby.handle('s9h', { type: 'leave_svara_table', matchId: legacyId, requestId: randomUUID() } as never)
    r.lobby.shutdown()
  }

  {
    const runtime = createSvaraMatchRuntime()
    const sampleId = `sample-${randomUUID()}`.slice(0, 40)
    runtime.registerMatch({ matchId: sampleId, creator: { playerId: 's10h' }, capacity: 2, entryFee: FEE, startMode: 'manual' })
    const sample = runtime.exportStoredMatchForServer(sampleId)
    const valid = (waitingDeadline: unknown): boolean => { try { validateSvaraStoredMatch({ ...sample, waitingDeadline } as never); return true } catch (e) { return !(e instanceof SvaraPersistenceError) } }
    check('[S10] валиден срок се приема (всички стойности)', TABLE_WAIT_MINUTES.every((minutes) => valid({ minutes, expiresAt: 1_800_000_000_000 })))
    check('[S10] невалиден срок → невалиден запис (минути 7, срок 0, низ, допълнително поле, null)', !valid({ minutes: 7, expiresAt: 1 }) && !valid({ minutes: 15, expiresAt: 0 })
      && !valid({ minutes: 15, expiresAt: '1' }) && !valid({ minutes: 15, expiresAt: 1, extra: true }) && !valid(null))
  }
} finally {
  store.close(); economy.close(); raw.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
