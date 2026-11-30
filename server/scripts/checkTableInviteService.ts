/**
 * checkTableInviteService.ts — Етап 3А: общите покани за заключени маси (чиста логика).
 *
 * Фалшиви адаптери за две игри със СЪЩИЯ tableId (изолация), ръчни таймери.
 *  [S1] покана към приятел: received/result, срок 60 s, висяща покана
 *  [S2] откази по цел: не приятел, блокиран, без достъп, седнал, вече поканен,
 *       себе си, таван (забраната за съвместна игра е само за Белот — не тук)
 *  [S3] откази за заявката: непозната игра, без профил, не седи, чужда маса,
 *       отключена, започнала, пълна
 *  [S4] приемане → право само за ТАЗИ маса/игра; не сяда; потвърждения
 *  [S5] отказ (decline) → без право; известие към поканилия
 *  [S6] изтичане (таймер и срок при отговор) → без право
 *  [S7] отмяна: участник в масата / външен → invite_not_found
 *  [S8] чужда покана, друга игра, повторно приемане → invite_not_found
 *  [S9] повторна проверка на достъпа при приемане пази поканата
 *  [S10] clearTable (старт/закриване) и shutdown
 *  [S11] Етап 5: table_invite_state (refresh) — само собствените още валидни
 *        покани и собствените права; без чужди; обновяване след
 *        приемане/отказ/изтичане/отмяна; без промяна на състоянието;
 *        получателят вижда своите още неотговорени покани (incoming)
 *
 * Пускане (от server/): npx tsx scripts/checkTableInviteService.ts
 */
import { createTableInviteService, TABLE_INVITE_MAX_PENDING_PER_TABLE, TABLE_INVITE_TTL_MS, type TableInviteTableView } from '../src/tables/tableInviteService.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 1200)}`}`) }
}

type Table = { locked: boolean; waiting: boolean; seated: string[]; authorized: Set<string>; capacity: number; seatOf: Map<string, string> }

function makeHarness(options: { noAccess?: Set<string> } = {}) {
  let clock = 1_000_000
  const timers = new Map<number, { at: number; run: () => void }>()
  let timerSeq = 0
  const toProfile: Array<{ profileId: string; message: any }> = []
  const toConnection: Array<{ connectionId: string; message: any }> = []
  const friends = new Set<string>()
  const blocked = new Set<string>()
  const noAccess = options.noAccess ?? new Set<string>()
  /** gameId -> tableId -> Table */
  const games = new Map<string, Map<string, Table>>([['svara', new Map()], ['ludo', new Map()]])
  const authorizeCalls: string[] = []

  const view = (tableId: string, table: Table): TableInviteTableView => ({
    tableId, locked: table.locked, waiting: table.waiting, seatedProfileIds: [...table.seated],
    authorizedProfileIds: [...table.authorized], freeSeats: table.capacity - table.seated.length,
  })
  const adapter = (gameId: string, withAccess: boolean) => ({
    gameId,
    findSeatedTable: (connectionId: string, profileId: string) => {
      for (const [tableId, table] of games.get(gameId)!) {
        if (table.seatOf.get(connectionId) === profileId && table.seated.includes(profileId)) return view(tableId, table)
      }
      return null
    },
    getTable: (tableId: string) => {
      const table = games.get(gameId)!.get(tableId)
      return table ? view(tableId, table) : null
    },
    authorize: (tableId: string, profileId: string) => {
      authorizeCalls.push(`${gameId}:${tableId}:${profileId}`)
      const table = games.get(gameId)!.get(tableId)
      if (!table || !table.locked || !table.waiting) return false
      table.authorized.add(profileId)
      return true
    },
    ...(withAccess ? { canAccessGame: (profileId: string) => !noAccess.has(profileId) } : {}),
    listTables: () => [...games.get(gameId)!].map(([tableId, table]) => view(tableId, table)),
  })

  const service = createTableInviteService({
    adapters: [adapter('svara', true), adapter('ludo', false)],
    areFriends: (a, b) => friends.has([a, b].sort().join('|')),
    isBlockedEitherWay: (a, b) => blocked.has(`${a}>${b}`) || blocked.has(`${b}>${a}`),
    getPublicProfile: (profileId) => ({ displayName: `Ник ${profileId}`, avatarUrl: null }),
    sendToProfile: (profileId, message) => toProfile.push({ profileId, message }),
    sendToConnection: (connectionId, message) => toConnection.push({ connectionId, message }),
    now: () => clock,
    schedule: (run, delay) => {
      const id = ++timerSeq
      timers.set(id, { at: clock + delay, run })
      return () => { timers.delete(id) }
    },
    createId: (() => { let n = 0; return () => `inv-${++n}` })(),
  })

  return {
    service, toProfile, toConnection, authorizeCalls,
    befriend: (a: string, b: string) => friends.add([a, b].sort().join('|')),
    block: (a: string, b: string) => blocked.add(`${a}>${b}`),
    table: (gameId: string, tableId: string, init: { locked?: boolean; waiting?: boolean; capacity?: number; seated: Array<[connectionId: string, profileId: string]> }) => {
      const table: Table = {
        locked: init.locked ?? true, waiting: init.waiting ?? true, capacity: init.capacity ?? 4,
        seated: init.seated.map(([, p]) => p), authorized: new Set([init.seated[0]![1]]),
        seatOf: new Map(init.seated),
      }
      games.get(gameId)!.set(tableId, table)
      return table
    },
    advance: (ms: number) => {
      clock += ms
      for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); timer.run() }
    },
    pendingTimers: () => timers.size,
    lastTo: (connectionId: string) => toConnection.filter((f) => f.connectionId === connectionId).at(-1)?.message,
    receivedBy: (profileId: string, type: string) => toProfile.filter((f) => f.profileId === profileId && f.message.type === type).map((f) => f.message),
  }
}

console.log('\ncheckTableInviteService\n')

console.log('[S1] Покана към приятел')
{
  const h = makeHarness()
  h.table('svara', 'T1', { seated: [['cHost', 'host']] })
  h.befriend('host', 'friend')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T1', toProfileIds: ['friend'] })
  const result = h.lastTo('cHost')
  check('result: sent=[friend], без откази', result?.type === 'table_invite_result' && result.sent.length === 1 && result.sent[0].toProfileId === 'friend' && result.rejected.length === 0, result)
  const received = h.receivedBy('friend', 'table_invite_received')
  check('поканеният получава table_invite_received с gameId/tableId, срок 60 s и името на поканилия',
    received.length === 1 && received[0].gameId === 'svara' && received[0].tableId === 'T1' && received[0].expiresAt === 1_000_000 + TABLE_INVITE_TTL_MS
      && received[0].fromDisplayName === 'Ник host' && received[0].fromProfileId === 'host', received)
  check('една висяща покана и един таймер', h.service.listPendingForTable('svara', 'T1').length === 1 && h.pendingTimers() === 1)
  check('поканата не дава право сама по себе си', h.authorizeCalls.length === 0)
}

console.log('\n[S2] Откази по цел')
{
  const h = makeHarness({ noAccess: new Set(['noaccess']) })
  h.table('svara', 'T1', { seated: [['cHost', 'host'], ['cSeat', 'seated']] })
  for (const id of ['seated', 'blockedF', 'noaccess', 'dup', 'okFriend']) h.befriend('host', id)
  h.block('blockedF', 'host')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T1', toProfileIds: ['dup'] })
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T1', toProfileIds: ['stranger', 'seated', 'blockedF', 'noaccess', 'dup', 'host', 'okFriend'] })
  const result = h.lastTo('cHost')
  const codes = Object.fromEntries((result?.rejected ?? []).map((r: any) => [r.toProfileId, r.code]))
  check('не приятел → not_friend', codes.stranger === 'not_friend', codes)
  check('седнал → already_seated', codes.seated === 'already_seated', codes)
  check('блокиране (в обратна посока) → blocked', codes.blockedF === 'blocked', codes)
  check('без достъп до играта → no_game_access', codes.noaccess === 'no_game_access', codes)
  check('вече поканен → already_invited', codes.dup === 'already_invited', codes)
  check('себе си → invalid_target', codes.host === 'invalid_target', codes)
  check('нито една от отказаните не получава покана', ['stranger', 'seated', 'blockedF', 'noaccess', 'host'].every((id) => h.receivedBy(id, 'table_invite_received').length === 0))
  check('валиден приятел в същата заявка → изпратена', result?.sent?.map((s: any) => s.toProfileId).join() === 'okFriend', result)
  const h2 = makeHarness()
  h2.table('ludo', 'L', { seated: [['c', 'host']] })
  const many = Array.from({ length: TABLE_INVITE_MAX_PENDING_PER_TABLE + 2 }, (_, i) => `f${i}`)
  for (const id of many) h2.befriend('host', id)
  h2.service.invite('c', 'host', { gameId: 'ludo', tableId: 'L', toProfileIds: many })
  const r = h2.lastTo('c')
  check(`таван ${TABLE_INVITE_MAX_PENDING_PER_TABLE} висящи покани на маса → invite_limit за останалите`, r.sent.length === TABLE_INVITE_MAX_PENDING_PER_TABLE && r.rejected.every((x: any) => x.code === 'invite_limit') && r.rejected.length === 2, r)
}

console.log('\n[S3] Откази за цялата заявка')
{
  const h = makeHarness()
  h.table('svara', 'T1', { seated: [['cHost', 'host']] })
  h.table('svara', 'OPEN', { locked: false, seated: [['cOpen', 'openHost']] })
  h.table('svara', 'RUN', { waiting: false, seated: [['cRun', 'runHost']] })
  h.table('svara', 'FULL', { capacity: 2, seated: [['cFull', 'fullHost'], ['cFull2', 'p2']] })
  for (const host of ['host', 'openHost', 'runHost', 'fullHost']) h.befriend(host, 'friend')
  const errorOf = (connectionId: string) => { const m = h.lastTo(connectionId); return m?.type === 'table_invite_error' ? m.code : m?.type }
  h.service.invite('cHost', 'host', { gameId: 'belot', tableId: 'T1', toProfileIds: ['friend'] })
  check('непозната игра (вкл. belot — Белот не е регистриран тук) → unsupported_game', errorOf('cHost') === 'unsupported_game')
  h.service.invite('cHost', null, { gameId: 'svara', tableId: 'T1', toProfileIds: ['friend'] })
  check('без профил → unauthenticated', errorOf('cHost') === 'unauthenticated')
  h.service.invite('cOther', 'host', { gameId: 'svara', tableId: 'T1', toProfileIds: ['friend'] })
  check('друга връзка на същия профил (не държи мястото) → not_seated', errorOf('cOther') === 'not_seated')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'OPEN', toProfileIds: ['friend'] })
  check('чужд tableId (покана за друга маса) → not_seated', errorOf('cHost') === 'not_seated')
  h.service.invite('cHost', 'host', { gameId: 'ludo', tableId: 'T1', toProfileIds: ['friend'] })
  check('същият tableId в друга игра → not_seated', errorOf('cHost') === 'not_seated')
  h.service.invite('cOpen', 'openHost', { gameId: 'svara', tableId: 'OPEN', toProfileIds: ['friend'] })
  check('отключена маса → table_not_locked', errorOf('cOpen') === 'table_not_locked')
  h.service.invite('cRun', 'runHost', { gameId: 'svara', tableId: 'RUN', toProfileIds: ['friend'] })
  check('започнала маса → table_not_waiting', errorOf('cRun') === 'table_not_waiting')
  h.service.invite('cFull', 'fullHost', { gameId: 'svara', tableId: 'FULL', toProfileIds: ['friend'] })
  check('пълна маса → table_full', errorOf('cFull') === 'table_full')
  check('нито една покана не е създадена', h.receivedBy('friend', 'table_invite_received').length === 0 && h.pendingTimers() === 0)
}

console.log('\n[S4] Приемане')
{
  const h = makeHarness()
  const svaraT = h.table('svara', 'SAME', { seated: [['cHost', 'host']] })
  const ludoT = h.table('ludo', 'SAME', { seated: [['cLudo', 'ludoHost']] })
  h.befriend('host', 'friend')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'SAME', toProfileIds: ['friend'] })
  const inviteId = h.receivedBy('friend', 'table_invite_received')[0].inviteId
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('право само за svara:SAME (не за ludo:SAME със същия id)', svaraT.authorized.has('friend') && !ludoT.authorized.has('friend') && h.authorizeCalls.join() === 'svara:SAME:friend')
  check('приемането НЕ сяда', !svaraT.seated.includes('friend'))
  check('потвърждение към приелия', h.lastTo('cFriend')?.type === 'table_invite_accept_confirmed' && h.lastTo('cFriend').tableId === 'SAME')
  check('известие към поканилия с името', h.receivedBy('host', 'table_invite_accepted')[0]?.toDisplayName === 'Ник friend')
  check('поканата е консумирана, таймерът — спрян', h.service.listPendingForTable('svara', 'SAME').length === 0 && h.pendingTimers() === 0)
}

console.log('\n[S5] Отказ')
{
  const h = makeHarness()
  const t = h.table('svara', 'T', { seated: [['cHost', 'host']] })
  h.befriend('host', 'friend')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['friend'] })
  const inviteId = h.receivedBy('friend', 'table_invite_received')[0].inviteId
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: false })
  check('без право; поканилият получава table_invite_declined', !t.authorized.has('friend') && h.receivedBy('host', 'table_invite_declined').length === 1 && h.authorizeCalls.length === 0)
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('приемане след отказ → invite_not_found, без право', h.lastTo('cFriend')?.code === 'invite_not_found' && !t.authorized.has('friend'))
}

console.log('\n[S6] Изтичане')
{
  const h = makeHarness()
  const t = h.table('svara', 'T', { seated: [['cHost', 'host']] })
  h.befriend('host', 'friend')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['friend'] })
  const inviteId = h.receivedBy('friend', 'table_invite_received')[0].inviteId
  h.advance(TABLE_INVITE_TTL_MS - 1)
  check('преди срока поканата е висяща', h.service.listPendingForTable('svara', 'T').length === 1)
  h.advance(1)
  check('след 60 s: table_invite_expired към двамата, без висяща покана', h.receivedBy('friend', 'table_invite_expired').length === 1 && h.receivedBy('host', 'table_invite_expired').length === 1
    && h.service.listPendingForTable('svara', 'T').length === 0)
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('приемане на изтекла покана → invite_not_found, без право', h.lastTo('cFriend')?.code === 'invite_not_found' && !t.authorized.has('friend'))
}

console.log('\n[S6b] Срок при отговор без изпълнен таймер')
{
  let clock = 0
  const toConnection: any[] = []
  const authorized = new Set<string>()
  const service = createTableInviteService({
    adapters: [{
      gameId: 'svara',
      findSeatedTable: (c, p) => (c === 'cHost' && p === 'host' ? { tableId: 'T', locked: true, waiting: true, seatedProfileIds: ['host'], authorizedProfileIds: ['host'], freeSeats: 1 } : null),
      getTable: () => ({ tableId: 'T', locked: true, waiting: true, seatedProfileIds: ['host'], authorizedProfileIds: ['host'], freeSeats: 1 }),
      authorize: (_t, p) => { authorized.add(p); return true },
    }],
    areFriends: () => true, isBlockedEitherWay: () => false,
    getPublicProfile: () => null, sendToProfile: () => {}, sendToConnection: (_c, m) => toConnection.push(m),
    now: () => clock, schedule: () => () => {}, // таймерът никога не се изпълнява
  })
  service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['friend'] })
  const inviteId = toConnection.at(-1).sent[0].inviteId
  clock = TABLE_INVITE_TTL_MS
  service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('срокът изтекъл при отговора → invite_expired, без право', toConnection.at(-1)?.code === 'invite_expired' && !authorized.has('friend'))
}

console.log('\n[S7] Отмяна')
{
  const h = makeHarness()
  h.table('svara', 'T', { seated: [['cHost', 'host'], ['cMate', 'mate']] })
  h.table('svara', 'OTHER', { seated: [['cOther', 'otherHost']] })
  h.befriend('host', 'friend')
  h.befriend('host', 'friend2')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['friend', 'friend2'] })
  const [first, second] = h.receivedBy('friend', 'table_invite_received').concat(h.receivedBy('friend2', 'table_invite_received')).map((m) => m.inviteId)
  h.service.cancel('cOther', 'otherHost', { gameId: 'svara', inviteId: first })
  check('участник в друга маса → invite_not_found, поканата остава', h.lastTo('cOther')?.code === 'invite_not_found' && h.service.listPendingForTable('svara', 'T').length === 2)
  h.service.cancel('cHost', 'host', { gameId: 'ludo', inviteId: first })
  check('с друг gameId → invite_not_found', h.lastTo('cHost')?.code === 'invite_not_found')
  h.service.cancel('cMate', 'mate', { gameId: 'svara', inviteId: first })
  check('участник в същата маса отменя (както в Белот); поканеният — table_invite_cancelled', h.receivedBy('friend', 'table_invite_cancelled').length === 1 && h.service.listPendingForTable('svara', 'T').length === 1)
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId: first, accept: true })
  check('отменена покана не дава право', h.lastTo('cFriend')?.code === 'invite_not_found' && h.authorizeCalls.length === 0)
  void second
}

console.log('\n[S8] Чужда покана, друга игра, повторно приемане')
{
  const h = makeHarness()
  const t = h.table('svara', 'T', { seated: [['cHost', 'host']] })
  h.befriend('host', 'friend')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['friend'] })
  const inviteId = h.receivedBy('friend', 'table_invite_received')[0].inviteId
  h.service.respond('cThief', 'thief', { gameId: 'svara', inviteId, accept: true })
  check('чужд профил приема чужда покана → invite_not_found, без право', h.lastTo('cThief')?.code === 'invite_not_found' && !t.authorized.has('thief'))
  h.service.respond('cFriend', 'friend', { gameId: 'ludo', inviteId, accept: true })
  check('правилният профил, но друга игра → invite_not_found', h.lastTo('cFriend')?.code === 'invite_not_found' && !t.authorized.has('friend'))
  check('поканата остава за поканения', h.service.listPendingForTable('svara', 'T').length === 1)
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('повторно приемане → invite_not_found; authorize е извикан веднъж', h.lastTo('cFriend')?.code === 'invite_not_found' && h.authorizeCalls.length === 1)
}

console.log('\n[S9] Повторни проверки при приемане')
{
  const noAccess = new Set<string>()
  const h = makeHarness({ noAccess })
  const t = h.table('svara', 'T', { seated: [['cHost', 'host']] })
  h.befriend('host', 'friend')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['friend'] })
  const inviteId = h.receivedBy('friend', 'table_invite_received')[0].inviteId
  noAccess.add('friend') // напр. публичният достъп до Свара е изключен междувременно
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('достъпът е отнет → no_game_access; поканата остава, без право', h.lastTo('cFriend')?.code === 'no_game_access' && !t.authorized.has('friend') && h.service.listPendingForTable('svara', 'T').length === 1)
  noAccess.delete('friend')
  t.waiting = false
  h.service.respond('cFriend', 'friend', { gameId: 'svara', inviteId, accept: true })
  check('масата започна → table_unavailable; поканата е премахната', h.lastTo('cFriend')?.code === 'table_unavailable' && !t.authorized.has('friend') && h.service.listPendingForTable('svara', 'T').length === 0)
}

console.log('\n[S10] clearTable и shutdown')
{
  const h = makeHarness()
  h.table('svara', 'SAME', { seated: [['cA', 'a']] })
  h.table('ludo', 'SAME', { seated: [['cB', 'b']] })
  h.befriend('a', 'x'); h.befriend('b', 'y')
  h.service.invite('cA', 'a', { gameId: 'svara', tableId: 'SAME', toProfileIds: ['x'] })
  h.service.invite('cB', 'b', { gameId: 'ludo', tableId: 'SAME', toProfileIds: ['y'] })
  h.service.clearTable('svara', 'SAME')
  check('clearTable(svara) отменя само поканата на Свара (поканеният — cancelled)', h.receivedBy('x', 'table_invite_cancelled').length === 1 && h.receivedBy('y', 'table_invite_cancelled').length === 0
    && h.service.listPendingForTable('ludo', 'SAME').length === 1 && h.pendingTimers() === 1)
  h.service.clearTable('svara', 'SAME')
  check('повторен clearTable — без нови известия', h.receivedBy('x', 'table_invite_cancelled').length === 1)
  h.service.shutdown()
  check('shutdown спира таймерите и чисти поканите', h.pendingTimers() === 0 && h.service.listPendingForTable('ludo', 'SAME').length === 0)
  let threw = false
  try { createTableInviteService({ adapters: [{ gameId: 'svara', findSeatedTable: () => null, getTable: () => null, authorize: () => false }, { gameId: 'svara', findSeatedTable: () => null, getTable: () => null, authorize: () => false }],
    areFriends: () => true, isBlockedEitherWay: () => false, getPublicProfile: () => null, sendToProfile: () => {}, sendToConnection: () => {} }) } catch { threw = true }
  check('двойна регистрация на игра → грешка при създаване', threw)
}

console.log('\n[S11] Състояние на поканите след refresh (table_invite_state)')
{
  const noAccess = new Set<string>()
  const h = makeHarness({ noAccess })
  const t = h.table('svara', 'T', { seated: [['cHost', 'host'], ['cMate', 'mate']] })
  h.table('svara', 'OPEN', { locked: false, seated: [['cOpen', 'opener']] })
  for (const id of ['f1', 'f2', 'f3', 'f4']) h.befriend('host', id)
  h.befriend('mate', 'm1')
  h.service.invite('cHost', 'host', { gameId: 'svara', tableId: 'T', toProfileIds: ['f1', 'f2', 'f3', 'f4'] })
  h.service.invite('cMate', 'mate', { gameId: 'svara', tableId: 'T', toProfileIds: ['m1'] })
  const ids = Object.fromEntries(h.service.listPendingForTable('svara', 'T').map((i) => [i.toProfileId, i.inviteId]))
  const state = (connectionId: string, profileId: string | null, gameId = 'svara') => {
    h.service.state(connectionId, profileId, { gameId })
    return h.lastTo(connectionId)
  }
  // „refresh“ на създателя: нова връзка, същият профил, същата маса
  t.seatOf.set('cHost2', 'host')
  const s1 = state('cHost2', 'host')
  check('създателят след refresh: само СОБСТВЕНИТЕ 4 покани (без тази на съотборника), с id и срок',
    s1?.type === 'table_invite_state' && s1.tableId === 'T' && s1.outgoing.length === 4
      && s1.outgoing.every((o: any) => ids[o.toProfileId] === o.inviteId && o.expiresAt === 1_000_000 + TABLE_INVITE_TTL_MS)
      && !s1.outgoing.some((o: any) => o.toProfileId === 'm1'), s1)
  check('съотборникът вижда само своята покана', state('cMate', 'mate')?.outgoing.map((o: any) => o.toProfileId).join() === 'm1')
  check('без промяна: висящите покани и таймерите са същите (без дубликати)', h.service.listPendingForTable('svara', 'T').length === 5 && h.pendingTimers() === 5)
  const outsider = state('cOut', 'outsider')
  check('външен профил: tableId null, без покани, без права', outsider?.tableId === null && outsider.outgoing.length === 0 && outsider.authorizedTableIds.length === 0, outsider)
  check('поканен, още неприел: без право (поканата не е право)', state('cF1', 'f1')?.authorizedTableIds.length === 0)
  // Получателят след refresh: неотговорената покана към него се възстановява (само неговата, само тази игра).
  const r1 = state('cF1b', 'f1')
  check('получателят след refresh: само СВОЯТА неотговорена покана (id, маса, подател, срок)',
    r1?.incoming?.length === 1 && r1.incoming[0].inviteId === ids.f1 && r1.incoming[0].tableId === 'T' && r1.incoming[0].fromProfileId === 'host'
      && r1.incoming[0].expiresAt === 1_000_000 + TABLE_INVITE_TTL_MS, r1)
  check('външен профил / друга игра — без получени покани', state('cOut', 'outsider')?.incoming?.length === 0 && state('cF1b', 'f1', 'ludo')?.incoming?.length === 0)
  noAccess.add('f1')
  check('получател без достъп до играта — без получени покани', state('cF1b', 'f1')?.incoming?.length === 0)
  noAccess.delete('f1')
  h.service.respond('cF1', 'f1', { gameId: 'svara', inviteId: ids.f1, accept: true })
  check('приетата покана вече не е „получена“', state('cF1b', 'f1')?.incoming?.length === 0)
  h.service.respond('cF2', 'f2', { gameId: 'svara', inviteId: ids.f2, accept: false })
  h.service.cancel('cHost', 'host', { gameId: 'svara', inviteId: ids.f3 })
  const s2 = state('cHost2', 'host')
  check('след приемане/отказ/отмяна остава само f4', s2?.outgoing.map((o: any) => o.toProfileId).join() === 'f4', s2)
  check('приелият вижда правото си само за T (не и за отключената маса)', JSON.stringify(state('cF1', 'f1')?.authorizedTableIds) === JSON.stringify(['T']))
  check('отказалият — без право', state('cF2', 'f2')?.authorizedTableIds.length === 0)
  check('друга игра със същия профил — без права и покани', (() => { const s = state('cF1', 'f1', 'ludo'); return s?.authorizedTableIds.length === 0 && s.outgoing.length === 0 && s.tableId === null })())
  noAccess.add('f1')
  check('без достъп до играта → без права в отговора', state('cF1', 'f1')?.authorizedTableIds.length === 0)
  noAccess.delete('f1')
  t.seated.push('f1'); t.seatOf.set('cF1', 'f1')
  check('седналият вече не се води „право за сядане“', state('cF1', 'f1')?.authorizedTableIds.length === 0)
  h.advance(TABLE_INVITE_TTL_MS)
  check('след изтичане (60 s) — без висящи покани', state('cHost2', 'host')?.outgoing.length === 0 && h.service.listPendingForTable('svara', 'T').length === 0)
  t.waiting = false
  const started = state('cHost2', 'host')
  check('започнала маса — без покани (и без права)', started?.outgoing.length === 0 && started.authorizedTableIds.length === 0)
  h.service.state('cX', null, { gameId: 'svara' })
  check('без профил → unauthenticated', h.lastTo('cX')?.code === 'unauthenticated')
  h.service.state('cX', 'host', { gameId: 'belot' })
  check('непозната игра (вкл. Белот) → unsupported_game', h.lastTo('cX')?.code === 'unsupported_game')
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
