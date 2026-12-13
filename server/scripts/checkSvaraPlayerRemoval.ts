/**
 * checkSvaraPlayerRemoval.ts — отстраняване на играч от чакаща маса в „Свара“ (реална временна SQLite база).
 *
 *  [R1] парсер на remove_svara_table_player
 *  [R2] създателят на маса с ръчен старт отстранява играч: съобщение за отстранения (преди svara_table_left, на ВСИЧКИ
 *       негови връзки), мястото е свободно, създателят и останалите получават актуалната маса, без commitment/запис
 *  [R3] отстраненият не може да се върне в СЪЩАТА маса: директна заявка (с и без място), нова връзка (презареждане),
 *       покана (изпращане, приемане, право за сядане) — но може да влезе в НОВА маса (и на същия създател)
 *  [R4] неоторизирано/невалидно: не-създател, сам себе си, непосегнал играч, авто старт, несъществуваща маса,
 *       след старта на играта — без промяна
 *  [R5] без загуба на монети: балансът е непроменен, няма финансов запис; входът се удържа само при реалния старт
 *  [R6] състезание: старт ↔ отстраняване ↔ повторно сядане в произволен ред
 *  [R7] забраната е вързана към масата: закриване на масата → нова маса на същия създател приема отстранения
 *
 * Само временна база. Пускане (от server/): npx tsx scripts/checkSvaraPlayerRemoval.ts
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
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { createTableInviteService } from '../src/tables/tableInviteService.js'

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
const dir = mkdtempSync(join(tmpdir(), 'svara-player-removal-'))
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

function makeLobby() {
  const lobby = createSvaraLobby({
    persistence: store, clock: new Clock(), paidEconomy: economy,
    hasOtherGameCommitment: () => false,
    getPublicProfile: (id) => ({ displayName: `Ник ${id}`, avatarUrl: null }),
    getProfileRole: () => 'admin',
  })
  if (lobby.initializeRecovery() !== 'ready') throw new Error('recovery not ready')
  const frames = new Map<string, any[]>()
  const toProfile: Array<{ profileId: string; message: any }> = []
  const toConnection: Array<{ connectionId: string; message: any }> = []
  const invites = createTableInviteService({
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
    schedule: () => () => {},
  })
  // connectionId може да е различен от profileId (втора връзка/презареждане на същия профил).
  const attach = (profileId: string, connectionId = profileId, balanceValue = 100_000) => {
    if (connectionId === profileId) profile(profileId, balanceValue)
    const session = { account: { role: 'admin' }, profile: { profileId } } as SvaraAccessSession
    frames.set(connectionId, [])
    lobby.attachConnection(connectionId, { profileId, getSession: () => session, send: (frame) => frames.get(connectionId)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) })
  }
  const create = (id: string, capacity: 2 | 3 | 4, startMode: 'auto' | 'manual', locked = false) => {
    lobby.handle(id, { type: 'create_svara_table', requestId: randomUUID(), capacity, entryFee: FEE, entryPercent: 1, startMode, ...(locked ? { locked: true } : {}) } as never)
    return lobby.findCommitment(id)?.matchId ?? null
  }
  const join = (connectionId: string, matchId: string, seat?: number) =>
    lobby.handle(connectionId, { type: 'join_svara_table', matchId, requestId: randomUUID(), ...(seat === undefined ? {} : { seat }) } as never)
  const remove = (connectionId: string, matchId: string, targetProfileId: string) =>
    lobby.handle(connectionId, { type: 'remove_svara_table_player', matchId, requestId: randomUUID(), targetProfileId } as never)
  const leave = (connectionId: string, matchId: string) => lobby.handle(connectionId, { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
  const start = (connectionId: string, matchId: string) => lobby.handle(connectionId, { type: 'start_svara_table', matchId, requestId: randomUUID() } as never)
  const lastError = (connectionId: string) => frames.get(connectionId)!.findLast((f) => f.type === 'svara_lobby_error')
  const seats = (matchId: string) => [...store.load(matchId)!.state.seats].sort()
  return { lobby, invites, frames, attach, create, join, remove, leave, start, lastError, seats, toProfile, toConnection }
}

try {
  console.log('\n[R1] Парсер')
  {
    const ok = parseSvaraLobbyMessage({ type: 'remove_svara_table_player', matchId: 'm1', requestId: 'r1', targetProfileId: ' p1 ' }) as any
    check('валидно съобщение се пази (targetProfileId е подрязан)', ok?.type === 'remove_svara_table_player' && ok.matchId === 'm1' && ok.targetProfileId === 'p1')
    check('липсващ/празен/прекалено дълъг targetProfileId или matchId → отказ',
      parseSvaraLobbyMessage({ type: 'remove_svara_table_player', matchId: 'm1', requestId: 'r1' }) === null
      && parseSvaraLobbyMessage({ type: 'remove_svara_table_player', matchId: 'm1', requestId: 'r1', targetProfileId: '  ' }) === null
      && parseSvaraLobbyMessage({ type: 'remove_svara_table_player', matchId: 'm1', requestId: 'r1', targetProfileId: 'x'.repeat(65) }) === null
      && parseSvaraLobbyMessage({ type: 'remove_svara_table_player', requestId: 'r1', targetProfileId: 'p1' }) === null)
  }

  console.log('\n[R2] Създателят отстранява играч (ръчен старт)')
  const t = makeLobby()
  {
    for (const id of ['r2h', 'r2a', 'r2b']) t.attach(id)
    t.attach('r2a', 'r2a-tab2') // втори таб на отстранения
    const m = t.create('r2h', 3, 'manual')!
    t.join('r2a', m, 1); t.join('r2b', m, 2)
    check('три седнали на чакаща маса с ръчен старт', t.seats(m).join() === 'r2a,r2b,r2h')
    const balancesBefore = ['r2h', 'r2a', 'r2b'].map(balance)
    t.frames.get('r2a')!.length = 0; t.frames.get('r2a-tab2')!.length = 0; t.frames.get('r2h')!.length = 0; t.frames.get('r2b')!.length = 0
    t.remove('r2h', m, 'r2a')
    const framesOfA = t.frames.get('r2a')!
    const removedAt = framesOfA.findIndex((f) => f.type === 'svara_table_removed')
    const leftAt = framesOfA.findIndex((f) => f.type === 'svara_table_left')
    check('отстраненият получава svara_table_removed, и то ПРЕДИ svara_table_left', removedAt >= 0 && leftAt > removedAt && framesOfA[removedAt].matchId === m, framesOfA.map((f) => f.type))
    const framesOfTab2 = t.frames.get('r2a-tab2')!
    check('и втората връзка на същия профил получава известието и излиза от масата', framesOfTab2.some((f) => f.type === 'svara_table_removed') && framesOfTab2.some((f) => f.type === 'svara_table_left'))
    check('мястото е освободено; масата остава чакаща със създателя', t.seats(m).join() === 'r2b,r2h' && store.load(m)!.state.phase === 'lobby')
    check('отстраненият вече няма commitment', t.lobby.findCommitment('r2a') === null)
    const framesOfH = t.frames.get('r2h')!
    check('създателят получава обновената маса (със заявката), без отстранения', framesOfH.some((f) => f.type === 'svara_table_updated' && f.requestId && !f.table.players.some((p: any) => p.playerId === 'r2a')))
    check('останалият участник получава обновената маса, не получава известие за отстраняване', t.frames.get('r2b')!.some((f) => f.type === 'svara_table_updated' && !f.table.players.some((p: any) => p.playerId === 'r2a'))
      && !t.frames.get('r2b')!.some((f) => f.type === 'svara_table_removed'))
    check('създателят не получава известие за отстраняване', !framesOfH.some((f) => f.type === 'svara_table_removed'))
    check('[R5] балансите са непроменени, няма финансов запис', ['r2h', 'r2a', 'r2b'].every((id, i) => balance(id) === balancesBefore[i]) && ledgerCount(m) === 0 && economy.getFinance(m) === null)

    console.log('\n[R3] Повторно присъединяване и нова маса')
    t.join('r2a', m)
    check('директна заявка (без място) → removed_from_table с точния текст', t.lastError('r2a')?.code === 'removed_from_table'
      && t.lastError('r2a')?.message === 'Създателят на масата Ви отстрани. Не можете да се присъедините повторно към тази маса.')
    t.join('r2a', m, 0)
    check('директна заявка с избрано място → removed_from_table', t.lastError('r2a')?.code === 'removed_from_table' && t.seats(m).join() === 'r2b,r2h')
    t.attach('r2a', 'r2a-reloaded') // презареждане / ново свързване
    t.join('r2a-reloaded', m, 0)
    check('презареждане/ново свързване → пак removed_from_table', t.lastError('r2a-reloaded')?.code === 'removed_from_table' && t.lobby.findCommitment('r2a') === null)
    check('нищо не е удържано и не е заето място', ledgerCount(m) === 0 && t.seats(m).join() === 'r2b,r2h' && balance('r2a') === balancesBefore[1])
    // Заявка за друг профил/маса не е засегната: непосегналият може да сяда.
    t.attach('r2c')
    t.join('r2c', m, 1)
    check('друг профил сяда на освободеното място (забраната е само за отстранения)', t.seats(m).join() === 'r2b,r2c,r2h' && t.lobby.findCommitment('r2c')?.matchId === m)

    // Нова маса: същият играч може (забраната е вързана към конкретната маса, не към създателя).
    t.leave('r2c', m)
    const m2 = (() => { t.lobby.handle('r2b', { type: 'leave_svara_table', matchId: m, requestId: randomUUID() } as never); return t.create('r2b', 2, 'manual') })()!
    t.join('r2a', m2)
    check('нова маса на друг създател → отстраненият сяда', t.lobby.findCommitment('r2a')?.matchId === m2)
    t.leave('r2a', m2)
    t.leave('r2b', m2)
    check('първата маса още е със създателя, който не е засегнат', t.lobby.findCommitment('r2h')?.matchId === m)
    t.leave('r2h', m) // създателят закрива масата (случай №7)
    check('създателят закри масата → фаза closed', ['closed', 'finished'].includes(store.load(m)?.state.phase ?? 'closed') || t.lobby.findCommitment('r2h') === null)
    const mNew = t.create('r2h', 3, 'manual')!
    t.join('r2a', mNew, 1)
    check('[R7] създателят създава нова маса → отстранираният по-рано влиза в нея', mNew !== m && t.lobby.findCommitment('r2a')?.matchId === mNew)
    t.leave('r2a', mNew); t.leave('r2h', mNew)
  }

  console.log('\n[R3б] Покана (заключена маса)')
  {
    for (const id of ['r3h', 'r3a', 'r3b']) t.attach(id)
    const m = t.create('r3h', 3, 'manual', true)!
    const sendInvite = (to: string) => {
      t.invites.invite('r3h', 'r3h', { gameId: 'svara', tableId: m, toProfileIds: [to] })
      return t.toProfile.filter((f) => f.profileId === to && f.message.type === 'table_invite_received').at(-1)?.message.inviteId as string | undefined
    }
    const inviteA = sendInvite('r3a')!
    t.invites.respond('r3a', 'r3a', { gameId: 'svara', inviteId: inviteA, accept: true })
    t.join('r3a', m, 1)
    check('поканеният (приел) седи на масата', t.seats(m).join() === 'r3a,r3h')
    // Висяща покана към втори играч, която ще бъде приета СЛЕД отстраняването на първия — не засяга първия.
    t.remove('r3h', m, 'r3a')
    check('отстранен (беше поканен и седеше)', t.seats(m).join() === 'r3h' && t.lobby.findCommitment('r3a') === null)
    check('правото за сядане е оттеглено от изгледа на масата (не е „Поканен си“)', !(t.lobby.getInviteTable(m)?.authorizedProfileIds ?? []).includes('r3a')
      && (t.lobby.getInviteTable(m)?.removedProfileIds ?? []).includes('r3a'))
    t.join('r3a', m)
    check('сядане с вече приета покана → removed_from_table', t.lastError('r3a')?.code === 'removed_from_table' && t.seats(m).join() === 'r3h')
    t.invites.invite('r3h', 'r3h', { gameId: 'svara', tableId: m, toProfileIds: ['r3a'] })
    const result = t.toConnection.filter((f) => f.connectionId === 'r3h' && f.message.type === 'table_invite_result').at(-1)?.message
    check('нова покана към отстранения се отхвърля от услугата (без изпращане)', result?.sent?.length === 0 && result?.rejected?.[0]?.toProfileId === 'r3a')
    check('услугата не връща отстранения в authorizedTableIds при запитване за състояние', (() => {
      t.invites.state('r3a', 'r3a', { gameId: 'svara' })
      const state = t.toConnection.filter((f) => f.connectionId === 'r3a' && f.message.type === 'table_invite_state').at(-1)?.message
      return Array.isArray(state?.authorizedTableIds) && !state.authorizedTableIds.includes(m)
    })())
    check('authorizeTableInvitee за отстранения → false (приемане на стара покана не дава право)', t.lobby.authorizeTableInvitee(m, 'r3a') === false)
    // Покана, изпратена ПРЕДИ отстраняването и приета СЛЕД него, също е безполезна.
    const pre = sendInvite('r3b')!
    t.remove('r3h', m, 'r3b') // r3b още не седи → не е участник
    check('отстраняване на непосегнал (само с покана) → not_a_participant, без забрана', t.lastError('r3h')?.code === 'not_a_participant')
    t.invites.respond('r3b', 'r3b', { gameId: 'svara', inviteId: pre, accept: true })
    t.join('r3b', m, 2)
    t.remove('r3h', m, 'r3b')
    t.invites.invite('r3h', 'r3h', { gameId: 'svara', tableId: m, toProfileIds: ['r3b'] })
    check('отстранен втори играч не може да бъде поканен отново', t.toConnection.filter((f) => f.connectionId === 'r3h' && f.message.type === 'table_invite_result').at(-1)?.message.rejected?.[0]?.toProfileId === 'r3b')
    t.leave('r3h', m)
  }

  console.log('\n[R4] Неоторизирано и невалидно отстраняване')
  {
    for (const id of ['r4h', 'r4a', 'r4b', 'r4x']) t.attach(id)
    const m = t.create('r4h', 3, 'manual')!
    t.join('r4a', m, 1); t.join('r4b', m, 2)
    const before = t.seats(m).join()
    t.remove('r4a', m, 'r4b')
    check('участник, който не е създател, не може да отстранява → not_allowed', t.lastError('r4a')?.code === 'not_allowed' && t.seats(m).join() === before)
    t.remove('r4x', m, 'r4b')
    check('външен профил (не участва на масата) не може да отстранява → not_allowed', t.lastError('r4x')?.code === 'not_allowed' && t.seats(m).join() === before)
    t.remove('r4h', m, 'r4h')
    check('създателят не може да отстрани себе си → not_allowed; масата е цяла', t.lastError('r4h')?.code === 'not_allowed' && t.seats(m).join() === before && store.load(m)!.state.phase === 'lobby')
    t.remove('r4h', m, 'r4x')
    check('отстраняване на непосегнал профил → not_a_participant', t.lastError('r4h')?.code === 'not_a_participant')
    t.remove('r4h', randomUUID(), 'r4a')
    check('несъществуваща маса → match_not_found', t.lastError('r4h')?.code === 'match_not_found')
    // След отказаното отстраняване отстраненият е свободен да седи/остава на масата.
    check('отказаните заявки не слагат забрани (r4x може да седне)', (() => { t.leave('r4b', m); t.join('r4x', m, 2); return t.seats(m).join() === 'r4a,r4h,r4x' })())
    // Авто старт: не се отстранява
    t.attach('r4d')
    const auto = t.create('r4b', 3, 'auto')!
    t.join('r4d', auto)
    t.remove('r4b', auto, 'r4d')
    check('маса с автоматичен старт → not_allowed (само при ръчен старт)', t.lastError('r4b')?.code === 'not_allowed' && t.seats(auto).join() === 'r4b,r4d')
    t.leave('r4d', auto); t.leave('r4b', auto)
    // След старта на играта
    t.join('r4b', m, 0) // 4-ти? capacity 3 → пълна
    t.leave('r4x', m); t.join('r4b', m, 2)
    check('масата е пълна (3) за старт', t.seats(m).length === 3)
    t.start('r4h', m)
    check('ръчен старт от създателя → играта започна', store.load(m)!.state.phase === 'in-progress')
    t.remove('r4h', m, 'r4a')
    check('отстраняване СЛЕД старта → wrong_phase; играчът остава', t.lastError('r4h')?.code === 'wrong_phase' && store.load(m)!.state.seats.includes('r4a') && store.load(m)!.state.phase === 'in-progress')
    check('започналата игра: няма забрани (join вече е wrong_phase/без removed_from_table)', (() => { t.join('r4x', m); return t.lastError('r4x')?.code !== 'removed_from_table' })())
  }

  console.log('\n[R5] Без загуба на монети; входът се удържа само при реалния старт')
  {
    for (const id of ['r5h', 'r5a', 'r5b']) t.attach(id)
    const m = t.create('r5h', 3, 'manual')!
    t.join('r5a', m, 1); t.join('r5b', m, 2)
    const b = ['r5h', 'r5a', 'r5b'].map(balance)
    t.remove('r5h', m, 'r5a')
    check('след отстраняване: балансите и финансовите записи са непроменени', ['r5h', 'r5a', 'r5b'].every((id, i) => balance(id) === b[i]) && ledgerCount(m) === 0 && economy.getFinance(m) === null)
    t.attach('r5c')
    t.join('r5c', m, 1)
    t.start('r5h', m)
    check('стартът удържа входовете точно веднъж за седналите (3 × вход); отстраненият не е таксуван',
      store.load(m)!.state.phase === 'in-progress' && ledgerCount(m) === 3 && balance('r5a') === b[1] && balance('r5h') === b[0] - FEE && balance('r5c') === 100_000 - FEE)
  }

  console.log('\n[R6] Състезание: старт, отстраняване, повторно сядане')
  {
    for (const id of ['r6h', 'r6a', 'r6b']) t.attach(id)
    const m = t.create('r6h', 3, 'manual')!
    t.join('r6a', m, 1); t.join('r6b', m, 2)
    // Отстраняване, веднага „Старт“ → масата не е пълна → старт отказан.
    t.remove('r6h', m, 'r6b')
    t.start('r6h', m)
    check('старт веднага след отстраняване → отказан (не всички места са заети); никой не е таксуван', store.load(m)!.state.phase === 'lobby' && ledgerCount(m) === 0 && t.lastError('r6h')?.code === 'not_allowed')
    // Отстранен се опитва веднага да седне, докато създателят вече е пуснал старт: сядането е отказано.
    t.join('r6b', m, 2)
    check('опит за сядане веднага след отстраняване → removed_from_table', t.lastError('r6b')?.code === 'removed_from_table')
    t.attach('r6c')
    t.join('r6c', m, 2)
    t.start('r6h', m)
    check('нов играч сяда → пълна маса → старт успява', store.load(m)!.state.phase === 'in-progress' && ledgerCount(m) === 3)
    t.remove('r6h', m, 'r6c')
    t.join('r6b', m, 2)
    check('отстраняване и сядане след старта не променят играта', store.load(m)!.state.seats.length === 3 && store.load(m)!.state.seats.includes('r6c') && !store.load(m)!.state.seats.includes('r6b'))
    // Двойно отстраняване на същия играч (повторна заявка)
    t.attach('r6e'); t.attach('r6d')
    const m2 = t.create('r6e', 3, 'manual')!
    t.join('r6d', m2, 1)
    t.remove('r6e', m2, 'r6d')
    t.remove('r6e', m2, 'r6d')
    check('повторна заявка за вече отстранения → not_a_participant (идемпотентно, без странични ефекти)', t.lastError('r6e')?.code === 'not_a_participant' && t.seats(m2).join() === 'r6e')
  }
  void t.lobby.shutdown()
} finally {
  store.close(); economy.close(); raw.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
