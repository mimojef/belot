/**
 * checkDominoLobbyGames — „Играещи“ и „Приключили“ в лобито на Домино (целева проверка; без пълна регресия, без наблюдение на мачове).
 * Реални мачове чрез runtime и store върху ИЗОЛИРАНА SQLite база (фалшиво време); лобито — с фалшиви връзки (без WebSocket и без production база).
 *
 *   [1] store.listLobbyMatches: играещи / приключили (прозорец от 2 часа, граница включена), ред „най-новите първи“, победител, места, анулирани изключени, лимит, невалидни аргументи
 *   [2] протоколът: `request_domino_games_list` се парсира (с/без requestId), излишни полета/лош requestId се отхвърлят
 *   [3] лобито: достъп (без роля/сесия → отказ), отговор `domino_games_list` със същия requestId, прозорец = сега − 2 ч и лимит 100, имена от профилите, `deleted-` → без име, победител/край само при приключилите, глас само при играещите
 *   [4] разпращане: абонирани получават списъка при `notifyGamesChanged` (слят микротакт); без абонати не се чете; затворена връзка/загубен достъп отпадат; недостъпно хранилище → отказ, нищо не се разпраща; грешка се докладва
 *
 * Пускане: npm run check:domino-lobby-games (от папка server).
 */
import { strict as assert } from 'node:assert'
import { DOMINO_FINISHED_VISIBILITY_HOURS, DOMINO_LOBBY_GAMES_LIMIT, parseDominoLobbyMessage, type DominoLobbyServerMessage } from '../src/games/domino/protocol/dominoLobbyProtocol.js'
import { createDominoLobby, type DominoLobbyGameRecord, type DominoLobbyGamesSource } from '../src/games/domino/integration/dominoLobby.js'
import { DOMINO_ALLOWED_ROLES } from '../src/games/domino/tables/dominoAccess.js'
import { createDominoHistoryFixture, type DominoHistoryFixture } from './dominoHistoryFixture.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }
const tick = (): Promise<void> => new Promise((done) => setImmediate(done))
const HOUR = 3_600_000

// ── [1] store ──
async function storeChecks(): Promise<void> {
  const db: DominoTestDb = createIsolatedDominoTestDb()
  const fixture: DominoHistoryFixture = createDominoHistoryFixture(db.file)
  try {
    await check('[1] store.listLobbyMatches: играещи/приключили, прозорец, ред, победител, анулирани, лимит', () => {
      // Първият приключва (bob напуска → ann печели), после време, после вторият приключва (dan напуска → cid печели); третият тече; четвъртият се анулира.
      fixture.start('m-old', ['ann', 'bob'])
      fixture.leave('m-old', 'bob')
      fixture.advance(60_000)
      fixture.start('m-new', ['cid', 'dan'])
      fixture.leave('m-new', 'dan')
      fixture.advance(60_000)
      fixture.start('m-live', ['ann', 'bob'])
      fixture.start('m-cancel', ['cid', 'dan'])
      const cancelled = fixture.store.cancelMatch({ matchId: 'm-cancel', reason: 'unrecoverable', at: 1_700_000_200_000, detail: 'test' })
      eq(cancelled.status, 'cancelled', 'анулирането е записано')

      const playing = fixture.store.listLobbyMatches({ status: 'in-progress' }, 100)
      ok(playing.status === 'ok', 'играещите се четат')
      if (playing.status !== 'ok') return
      eq(playing.value.map((match) => match.matchId), ['m-live'], 'играещи: само тези в ход (приключилите и анулираните не са)')
      eq(playing.value[0]!.finishedAt, null, 'играещият няма край')
      eq(playing.value[0]!.winnerProfileId, null, 'играещият няма победител')
      eq(playing.value[0]!.capacity, 2)
      eq(playing.value[0]!.players, [{ profileId: 'ann', seat: 0 }, { profileId: 'bob', seat: 1 }].map((player) => player), 'играчите по места')

      const all = fixture.store.listLobbyMatches({ status: 'finished', finishedSince: 0 }, 100)
      ok(all.status === 'ok')
      if (all.status !== 'ok') return
      eq(all.value.map((match) => match.matchId), ['m-new', 'm-old'], 'приключили: най-новите първи; анулираният не е между тях')
      const [newer, older] = all.value
      eq(newer!.winnerProfileId, 'cid', 'победителят е от резултата')
      eq(older!.winnerProfileId, 'ann')
      ok(newer!.finishedAt !== null && older!.finishedAt !== null && newer!.finishedAt! > older!.finishedAt!, 'края е различен и подреден')
      eq(newer!.players.map((player) => player.profileId).sort(), ['cid', 'dan'], 'участниците остават и след края')

      // Прозорецът: границата е ВКЛЮЧЕНА; един милисекунд след края изключва мача.
      const atNewer = fixture.store.listLobbyMatches({ status: 'finished', finishedSince: newer!.finishedAt! }, 100)
      ok(atNewer.status === 'ok')
      if (atNewer.status === 'ok') eq(atNewer.value.map((match) => match.matchId), ['m-new'], 'граница включена: само по-новият')
      const pastNewer = fixture.store.listLobbyMatches({ status: 'finished', finishedSince: newer!.finishedAt! + 1 }, 100)
      ok(pastNewer.status === 'ok')
      if (pastNewer.status === 'ok') eq(pastNewer.value, [], 'един милисекунд след края — извън прозореца')

      const limited = fixture.store.listLobbyMatches({ status: 'finished', finishedSince: 0 }, 1)
      ok(limited.status === 'ok')
      if (limited.status === 'ok') eq(limited.value.map((match) => match.matchId), ['m-new'], 'лимитът пази най-новия (не най-стария)')

      // Невалиден аргумент е програмна грешка: хвърля се (както в останалите методи на хранилището), не се маскира като „недостъпно“.
      for (const bad of [0, 1001, 1.5, -1, Number.NaN]) assert.throws(() => fixture.store.listLobbyMatches({ status: 'in-progress' }, bad), /invalid-argument/, `невалиден лимит ${bad}`)
      assert.throws(() => fixture.store.listLobbyMatches({ status: 'finished', finishedSince: -1 }, 10), /invalid-argument/, 'невалиден прозорец')
      assertions += 6
    })
  } finally {
    fixture.close()
    db.dispose()
  }
}

// ── [2] протокол ──
async function protocolChecks(): Promise<void> {
  await check('[2] протокол: request_domino_games_list', () => {
    eq(parseDominoLobbyMessage({ type: 'request_domino_games_list' }), { type: 'request_domino_games_list' })
    eq(parseDominoLobbyMessage({ type: 'request_domino_games_list', requestId: 'r-1' }), { type: 'request_domino_games_list', requestId: 'r-1' })
    eq(parseDominoLobbyMessage({ type: 'request_domino_games_list', extra: 1 }), null, 'излишно поле')
    eq(parseDominoLobbyMessage({ type: 'request_domino_games_list', requestId: 5 }), null, 'requestId не е низ')
    eq(parseDominoLobbyMessage({ type: 'request_domino_games_list', requestId: 'x'.repeat(65) }), null, 'requestId твърде дълъг')
    eq(parseDominoLobbyMessage({ type: 'request_domino_rooms_list' }), { type: 'request_domino_rooms_list' }, 'списъкът с маси е непроменен')
    eq(DOMINO_FINISHED_VISIBILITY_HOURS, 2, 'прозорецът е 2 часа като при Свара и Човече')
    eq(DOMINO_LOBBY_GAMES_LIMIT, 100)
  })
}

// ── [3] + [4] лоби ──
type Harness = ReturnType<typeof makeHarness>
function makeHarness(options: { source?: () => DominoLobbyGamesSource } = {}) {
  const now = { value: 1_800_000_000_000 }
  const sent: Array<{ to: string; message: DominoLobbyServerMessage }> = []
  const errors: unknown[] = []
  const listCalls: Array<{ finishedSince: number; limit: number }> = []
  const connections = new Map<string, { profileId: string | null; status: string }>()
  const roles = new Map<string, string>()
  const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>([
    ['ann', { displayName: 'Ана', avatarUrl: '/a.png' }], ['bob', { displayName: 'Боб', avatarUrl: null }], ['cid', { displayName: 'Цвети', avatarUrl: '/c.png' }],
  ])
  const profileReads: string[] = []
  const state = { source: options.source ?? ((): DominoLobbyGamesSource => ({ available: true, playing: [], finished: [] })), flag: true }
  /** Връзка → профил, чиято сесия е върната (подмяна: сесия на друг профил от този на връзката). */
  const sessionProfile = new Map<string, string>()
  const lobby = createDominoLobby({
    createStore: () => ({ detachConnection: () => undefined, shutdown: () => undefined } as never),
    getConnection: (id) => connections.get(id) ?? null,
    getSession: (id) => {
      const connection = connections.get(id)
      if (connection === undefined || connection.profileId === null) return null
      const owner = sessionProfile.get(id) ?? connection.profileId
      const role = roles.get(owner)
      return role === undefined ? null : { account: { role }, profile: { profileId: owner } }
    },
    getProfileRole: (profileId) => roles.get(profileId) ?? null,
    getProfile: (profileId) => { profileReads.push(profileId); return profiles.get(profileId) ?? null },
    send: (to, message) => { sent.push({ to, message }) },
    games: { list: (finishedSince, limit) => { listCalls.push({ finishedSince, limit }); return state.source() }, now: () => now.value },
    isFeatureEnabled: () => state.flag,
    onError: (error) => { errors.push(error) },
  })
  const connect =(id: string, profileId: string | null, role: string | null, status = 'connected'): void => {
    connections.set(id, { profileId, status })
    if (profileId !== null && role !== null) roles.set(profileId, role)
  }
  const to = (id: string): DominoLobbyServerMessage[] => sent.filter((item) => item.to === id).map((item) => item.message)
  return { lobby, now, sent, errors, listCalls, connections, roles, profiles, profileReads, state, sessionProfile, connect, to }
}
const game = (overrides: Partial<DominoLobbyGameRecord> & { matchId: string }): DominoLobbyGameRecord => ({
  capacity: 2, entryFee: 5000, startedAt: 1_799_999_000_000, finishedAt: null, winnerProfileId: null, voice: false,
  players: [{ profileId: 'bob', seat: 1 }, { profileId: 'ann', seat: 0 }], ...overrides,
})

async function lobbyChecks(): Promise<void> {
  await check('[3] лоби: достъп и отговор (requestId, прозорец 2 ч, лимит, имена, deleted-, победител/край/глас)', () => {
    const h: Harness = makeHarness({
      source: () => ({
        available: true,
        playing: [game({ matchId: 'p1', voice: true })],
        finished: [
          game({ matchId: 'f1', finishedAt: 1_799_999_500_000, winnerProfileId: 'ann', voice: true }),
          game({ matchId: 'f2', finishedAt: 1_799_999_400_000, winnerProfileId: 'deleted-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', capacity: 4, players: [
            { profileId: 'deleted-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', seat: 0 }, { profileId: 'cid', seat: 1 }, { profileId: 'ghost', seat: 2 }, { profileId: 'ann', seat: 3 },
          ] }),
        ],
      }),
    })
    h.connect('c-ok', 'ann', 'admin')
    h.connect('c-guest', 'zed', null)
    h.connect('c-role', 'ivo', 'user')
    h.connect('c-nobody', null, null)

    h.lobby.handle('c-guest', { type: 'request_domino_games_list', requestId: 'g0' })
    h.lobby.handle('c-role', { type: 'request_domino_games_list', requestId: 'g1' })
    h.lobby.handle('c-nobody', { type: 'request_domino_games_list' })
    eq(h.listCalls.length, 0, 'без достъп хранилището не се чете')
    for (const id of ['c-guest', 'c-role', 'c-nobody']) {
      const messages = h.to(id)
      eq(messages.length, 1, `${id}: един отказ`)
      eq(messages[0]!.type, 'domino_error')
      ok(['unauthenticated', 'domino_not_available'].includes((messages[0] as { code: string }).code), `${id}: код на отказ`)
    }
    eq((h.to('c-role')[0] as { requestId?: string }).requestId, 'g1', 'отказът носи requestId')

    h.lobby.handle('c-ok', { type: 'request_domino_games_list', requestId: 'g2' })
    eq(h.listCalls, [{ finishedSince: h.now.value - DOMINO_FINISHED_VISIBILITY_HOURS * HOUR, limit: DOMINO_LOBBY_GAMES_LIMIT }], 'прозорец = сега − 2 ч, лимит 100')
    const message = h.to('c-ok')[0] as Extract<DominoLobbyServerMessage, { type: 'domino_games_list' }>
    eq(message.type, 'domino_games_list')
    eq(message.requestId, 'g2')
    eq(message.serverNow, h.now.value, 'сървърното „сега“ е в списъка (от него клиентът смята кога приключилите изтичат)')
    eq(message.playing.length, 1)
    eq(message.finished.map((item) => item.matchId), ['f1', 'f2'], 'редът от хранилището се пази')
    const p1 = message.playing[0]!
    eq(p1.status, 'playing')
    eq(p1.voice, true, 'глас при играещ мач')
    eq(p1.winnerProfileId, null)
    eq(p1.finishedAt, null)
    eq(p1.players.map((player) => player.profileId), ['ann', 'bob'], 'играчите по места (seat), не по реда от хранилището')
    eq(p1.players[0], { profileId: 'ann', displayName: 'Ана', avatarUrl: '/a.png' })
    eq(p1.players[1], { profileId: 'bob', displayName: 'Боб', avatarUrl: null })
    const [f1, f2] = message.finished
    eq(f1!.status, 'finished')
    eq('voice' in f1!, false, 'глас НЕ се показва при приключил мач')
    eq(f1!.winnerProfileId, 'ann')
    eq(f1!.finishedAt, 1_799_999_500_000)
    eq(f2!.capacity, 4)
    eq(f2!.players.map((player) => player.displayName), [null, 'Цвети', null, 'Ана'], 'изтрит и непознат профил → без име (клиентът показва „Профилът не е достъпен“)')
    eq(f2!.players[0]!.avatarUrl, null)
    ok(!h.profileReads.includes('deleted-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'за изтритите профили не се чете профил')
    eq(h.profileReads.filter((id) => id === 'ann').length, 1, 'профилът се чете веднъж на разпращане (memo)')
    eq(h.errors.length, 0)
  })

  await check('[4] разпращане: микротакт, абонати, отпадане, недостъпно хранилище, грешка', async () => {
    const h: Harness = makeHarness()
    h.connect('c1', 'ann', 'admin')
    h.connect('c2', 'bob', 'admin')
    h.connect('c-gone', 'cid', 'admin')

    // Без абонати нищо не се чете.
    h.lobby.notifyGamesChanged()
    await tick()
    eq(h.listCalls.length, 0, 'без абонати няма четене')

    h.lobby.handle('c1', { type: 'request_domino_games_list' })
    h.lobby.handle('c2', { type: 'request_domino_games_list' })
    h.lobby.handle('c-gone', { type: 'request_domino_games_list' })
    eq(h.listCalls.length, 3, 'всяка заявка чете веднъж')
    h.sent.length = 0
    h.listCalls.length = 0

    // Няколко известия в един цикъл → едно четене и едно съобщение на абонат.
    h.state.source = () => ({ available: true, playing: [game({ matchId: 'x' })], finished: [] })
    h.lobby.notifyGamesChanged()
    h.lobby.notifyGamesChanged()
    h.lobby.notifyGamesChanged()
    eq(h.sent.length, 0, 'не се праща синхронно (слят микротакт)')
    await tick()
    eq(h.listCalls.length, 1, 'три известия → едно четене')
    for (const id of ['c1', 'c2', 'c-gone']) {
      const received = h.to(id).filter((message) => message.type === 'domino_games_list')
      eq(received.length, 1, `${id}: един списък`)
      eq((received[0] as { requestId?: string }).requestId, undefined, 'разпращането няма requestId')
    }

    // Затворена връзка и загубен достъп отпадат.
    h.lobby.onConnectionClosed('c-gone')
    h.roles.delete('bob')
    h.sent.length = 0
    h.lobby.notifyGamesChanged()
    await tick()
    eq(h.to('c-gone').length, 0, 'затворената връзка не получава')
    eq(h.to('c2').length, 0, 'връзка без вече достъп не получава')
    eq(h.to('c1').length, 1, 'останалият абонат получава')
    h.roles.set('bob', 'admin')

    // Недостъпно хранилище: заявката получава отказ, разпращането мълчи (празен списък би подвел); абонаментът остава.
    h.state.source = () => ({ available: false, playing: [], finished: [] })
    h.sent.length = 0
    h.lobby.handle('c1', { type: 'request_domino_games_list', requestId: 'u1' })
    const refused = h.to('c1')
    eq(refused.length, 1)
    eq(refused[0]!.type, 'domino_error')
    eq((refused[0] as { code: string }).code, 'server_unavailable')
    eq((refused[0] as { requestId?: string }).requestId, 'u1')
    h.sent.length = 0
    h.lobby.notifyGamesChanged()
    await tick()
    eq(h.sent.length, 0, 'при недостъпно хранилище нищо не се разпраща')
    h.state.source = () => ({ available: true, playing: [], finished: [] })
    h.lobby.notifyGamesChanged()
    await tick()
    eq(h.to('c1').filter((message) => message.type === 'domino_games_list').length, 1, 'след възстановяване абонатът получава списъка без нова заявка')

    // Грешка при четене: докладва се, заявката получава отказ, разпращането мълчи, лобито остава живо.
    h.state.source = () => { throw new Error('boom') }
    h.sent.length = 0
    h.lobby.handle('c1', { type: 'request_domino_games_list' })
    eq((h.to('c1')[0] as { code?: string }).code, 'server_unavailable')
    h.sent.length = 0
    h.lobby.notifyGamesChanged()
    await tick()
    eq(h.sent.length, 0)
    ok(h.errors.length >= 2, 'грешката се докладва')

    // Изключване: след `shutdown` няма разпращане; по време на изключване заявката се отказва.
    h.state.source = () => ({ available: true, playing: [], finished: [] })
    h.sent.length = 0
    h.lobby.handle('c1', { type: 'request_domino_games_list' }, true)
    eq((h.to('c1')[0] as { code?: string }).code, 'server_unavailable', 'по време на изключване — отказ')
    h.lobby.shutdown()
    h.sent.length = 0
    h.lobby.notifyGamesChanged()
    await tick()
    eq(h.sent.length, 0, 'след shutdown няма разпращане')
  })

  await check('[5] получатели: списъкът (първоначален и push) отива САМО при профили с разрешен достъп', async () => {
    const withGames = (): Harness => makeHarness({ source: () => ({ available: true, playing: [game({ matchId: 'p1' })], finished: [game({ matchId: 'f1', finishedAt: 1_799_999_500_000, winnerProfileId: 'ann' })] }) })
    const lists = (h: Harness, id: string): number => h.to(id).filter((message) => message.type === 'domino_games_list').length
    const errorCodes = (h: Harness, id: string): string[] => h.to(id).filter((message) => message.type === 'domino_error').map((message) => (message as { code: string }).code)

    // (а) Всяка служебна роля получава; всичко останало — отказ и НИКАКЪВ списък (нито при заявката, нито при push).
    const h = withGames()
    const allowed = DOMINO_ALLOWED_ROLES.map((role, index) => ({ id: `c-${role}`, profile: `staff${index}`, role }))
    for (const entry of allowed) h.connect(entry.id, entry.profile, entry.role)
    h.connect('c-user', 'u1', 'user') // обикновен профил
    h.connect('c-vip', 'u2', 'vip') // непозната роля
    h.connect('c-guest', null, null) // гост (без профил)
    h.connect('c-nosession', 'ghost1', null) // профил без авторитетна сесия (изтекла/отнета)
    h.connect('c-mismatch', 'u3', 'user'); h.connect('c-owner', 'staff-owner', 'admin'); h.sessionProfile.set('c-mismatch', 'staff-owner') // сесия на друг профил
    h.connect('c-displaced', 'staff-d', 'admin', 'disconnected') // изместена връзка
    const everyone = [...allowed.map((entry) => entry.id), 'c-user', 'c-vip', 'c-guest', 'c-nosession', 'c-mismatch', 'c-displaced']
    for (const id of everyone) h.lobby.handle(id, { type: 'request_domino_games_list' })
    for (const entry of allowed) eq(lists(h, entry.id), 1, `${entry.role}: получава списъка`)
    for (const id of ['c-user', 'c-vip', 'c-guest', 'c-nosession', 'c-mismatch']) {
      eq(lists(h, id), 0, `${id}: без списък`)
      eq(errorCodes(h, id).length, 1, `${id}: един отказ`)
      ok(['domino_not_available', 'unauthenticated'].includes(errorCodes(h, id)[0]!), `${id}: код на отказ`)
    }
    eq(h.to('c-displaced'), [], 'изместена връзка: без отговор и без списък')
    eq(h.listCalls.length, allowed.length, 'хранилището се чете само за разрешените заявки')
    h.sent.length = 0
    h.lobby.notifyGamesChanged()
    await tick()
    for (const entry of allowed) eq(lists(h, entry.id), 1, `${entry.role}: получава push`)
    for (const id of ['c-user', 'c-vip', 'c-guest', 'c-nosession', 'c-mismatch', 'c-displaced']) eq(h.to(id), [], `${id}: нищо при push`)
    eq(new Set(h.sent.map((item) => item.to)), new Set(allowed.map((entry) => entry.id)), 'push само към разрешените връзки')

    // (б) Връзка, която е абонирана и после се изтласка (status ≠ connected), вече не получава.
    const displaced = allowed[0]!.id
    h.connections.set(displaced, { profileId: allowed[0]!.profile, status: 'disconnected' })
    h.sent.length = 0
    h.lobby.notifyGamesChanged(); await tick()
    eq(h.to(displaced), [], 'изместена след абониране — не получава')
    eq(lists(h, allowed[1]!.id), 1, 'останалите получават')

    // (в) Изключен флаг: никой не получава (и заявките се отказват с един и същ код); след включване абонатите, отпаднали при изключването, трябва да поискат наново.
    const f = withGames()
    f.connect('c-a', 'a1', 'admin'); f.connect('c-b', 'b1', 'pika_team')
    f.lobby.handle('c-a', { type: 'request_domino_games_list' }); f.lobby.handle('c-b', { type: 'request_domino_games_list' })
    f.state.flag = false
    f.sent.length = 0
    f.lobby.notifyGamesChanged(); await tick()
    eq(f.sent.length, 0, 'флагът е изключен — нищо не се разпраща')
    f.lobby.handle('c-a', { type: 'request_domino_games_list', requestId: 'off' })
    eq(errorCodes(f, 'c-a'), ['domino_not_available'], 'при изключен флаг заявката се отказва')
    eq(lists(f, 'c-a'), 0)
    f.state.flag = true
    f.sent.length = 0
    f.lobby.notifyGamesChanged(); await tick()
    eq(f.sent.length, 0, 'отпадналите при изключването абонати не получават сами — искат наново')
    f.lobby.handle('c-b', { type: 'request_domino_games_list' })
    eq(lists(f, 'c-b'), 1, 'след ново искане получава')

    // (г) Загубена роля по средата на сесията: отпада при първия push и не получава повече дори ако ролята се върне.
    const g = withGames()
    g.connect('c-s', 's1', 'subadmin'); g.connect('c-t', 't1', 'admin')
    g.lobby.handle('c-s', { type: 'request_domino_games_list' }); g.lobby.handle('c-t', { type: 'request_domino_games_list' })
    g.roles.set('s1', 'user')
    g.sent.length = 0
    g.lobby.notifyGamesChanged(); await tick()
    eq(g.to('c-s'), [], 'без вече право — нищо')
    eq(lists(g, 'c-t'), 1, 'с право — получава')
    g.roles.set('s1', 'subadmin')
    g.sent.length = 0
    g.lobby.notifyGamesChanged(); await tick()
    eq(g.to('c-s'), [], 'върнатата роля не възстановява абонамента без ново искане')
  })

  await check('[4б] без `games` лобито връща празни списъци (разделите са празни, не грешка)', () => {
    const sent: DominoLobbyServerMessage[] = []
    const lobby = createDominoLobby({
      createStore: () => ({ detachConnection: () => undefined, shutdown: () => undefined } as never),
      getConnection: () => ({ profileId: 'ann', status: 'connected' }),
      getSession: () => ({ account: { role: 'admin' }, profile: { profileId: 'ann' } }),
      getProfileRole: () => 'admin',
      getProfile: () => null,
      send: (_to, message) => { sent.push(message) },
      isFeatureEnabled: () => true,
    })
    lobby.handle('c', { type: 'request_domino_games_list', requestId: 'e' })
    eq(sent, [{ type: 'domino_games_list', requestId: 'e', playing: [], finished: [] }])
  })
}

async function main(): Promise<void> {
  console.log('Domino lobby games (checkDominoLobbyGames)')
  await storeChecks()
  await protocolChecks()
  await lobbyChecks()
  console.log(`\nDomino lobby games: ${passedChecks} passed, ${failedChecks} failed (${assertions} assertions)`)
  if (failedChecks > 0) process.exitCode = 1
}
void main()
