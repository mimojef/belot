/**
 * checkDominoMatchSocial7V — Етап 7В на Домино: общуване в мача (текстов чат, емотикони, гласов чат) — СЪРВЪРНАТА част. Реалният канал на мача върху реалното лоби/хранилище/runtime/трайна база с фалшиво
 * време и фалшива гласова услуга (същият свят като 5Д/5Е), реалната обща услуга за чат (мют, лимит за честота, валидиране) и реалният адаптер на регистъра на масите. Нищо в двигателя, runtime,
 * хранилището, финансите и трайността не е променяно.
 *
 *   [1] Протокол: `send_domino_emoji_reaction` — точен набор от ключове, общият каталог „01“…„24“; през общия парсер на сървъра; без идентичност в съобщението
 *   [2] Емотикони: към всички активни участници (вкл. подателя); не променят мача (без нова ревизия/запис); ограничение за честота; не-участник, напуснал, изместена връзка, приключил мач → тихо отпадане
 *   [3] Глас: `voiceTableId`/`voiceSpeak` в състоянието на мача — същата маса като в чакалнята, само към активен участник; без глас при напуснал/приключил; грешка на гласовия слой не спира състоянието
 *   [4] Чат на мача през общата услуга: членство само за активен участник през живата си връзка; мют; препращане към участниците; чатът на чакалнята остава; край на мача; повторно свързване
 *   [5] Изолация: двигателят, runtime, хранилището, финансите, трайността и възстановяването не споменават общуване; документация
 *
 * Пускане: npm run check:domino-match-social-7v (от папка server).
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDominoMatchChannel } from '../src/games/domino/integration/dominoMatchChannel.js'
import { DOMINO_EMOJI_ID_PATTERN, DOMINO_MATCH_MESSAGE_TYPES, parseDominoMatchMessage } from '../src/games/domino/protocol/dominoMatchProtocol.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { createPrivateRoomChatStore } from '../src/game/privateRoomChatStore.js'
import { createGameTableRegistry } from '../src/tables/gameTableRegistry.js'
import { createTableChatService, type TableChatOutgoingMessage } from '../src/tables/tableChatService.js'
import { P, createStartWorld, type Frame, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const startedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

const framesOn = (w: StartWorld, connectionId: string, type: string): Frame[] => w.framesOfConnection(connectionId, type)
const lastOf = (frames: Frame[]): Frame | undefined => frames[frames.length - 1]
const snapshots = (w: StartWorld): number => Number((w.peek.prepare('SELECT COUNT(*) AS n FROM domino_match_snapshots').get() as { n: number }).n)

/** Двама (или четирима) играчи, връзките са отворени преди старта; мачът е стартиран и раздаването е минало. */
function startedMatch(w: StartWorld, players: 2 | 4, options: { voice?: boolean } = {}): { matchId: string; connections: string[]; roomId: string } {
  const connections = Array.from({ length: players }, (_, index) => w.openConnection(index + 1))
  const roomId = w.create(1, { capacity: players, turnSeconds: 5, voiceEnabled: options.voice === true })
  if (roomId === null) throw new Error('the table was not created')
  for (let index = 2; index <= players; index += 1) w.join(index, roomId)
  const matchId = w.activeMatchOf(1)
  if (matchId === null) throw new Error(`the match did not start: ${JSON.stringify(w.frames(1).slice(-3))}`)
  w.pump(1500)
  return { matchId, connections, roomId }
}

// ── [1] ─────────────────────────────────────────────────────────────────────

await check('[1] протокол: емотиконът е с точен набор от ключове и идентификатор от общия каталог; през общия парсер; без идентичност и requestId', () => {
  ok(DOMINO_MATCH_MESSAGE_TYPES.has('send_domino_emoji_reaction'), 'the type is a Domino match message')
  for (const id of ['01', '05', '09', '10', '19', '20', '24']) {
    eq(parseDominoMatchMessage({ type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: id }), { type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: id }, `valid id ${id}`)
    ok(DOMINO_EMOJI_ID_PATTERN.test(id))
  }
  for (const id of ['00', '25', '99', '1', '001', '2a', 'ab', ' 01', '01 ', '']) eq(parseDominoMatchMessage({ type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: id }), null, `invalid id ${JSON.stringify(id)}`)
  for (const bad of [
    { type: 'send_domino_emoji_reaction', matchId: 'm1' },
    { type: 'send_domino_emoji_reaction', emojiId: '01' },
    { type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: 1 },
    { type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: '01', requestId: 'r' },
    { type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: '01', playerId: 'p2' },
    { type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: '01', profileId: 'p2' },
    { type: 'send_domino_emoji_reaction', matchId: '', emojiId: '01' },
    { type: 'send_domino_emoji_reaction', matchId: 'x'.repeat(129), emojiId: '01' },
    { type: 'send_domino_emoji_reaction', matchId: ' m1', emojiId: '01' },
  ]) eq(parseDominoMatchMessage(bad as never), null, `rejected: ${JSON.stringify(bad)}`)
  // Общият парсер на сървъра го маршрутизира към протокола на мача.
  eq(parseClientMessage(JSON.stringify({ type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: '07' })), { type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: '07' } as never)
  eq(parseClientMessage(JSON.stringify({ type: 'send_domino_emoji_reaction', matchId: 'm1', emojiId: '77' })), null)
  // Другите съобщения на мача не са променени (нито типът, нито формата).
  eq([...DOMINO_MATCH_MESSAGE_TYPES].sort(), ['acknowledge_domino_cancellation', 'acknowledge_domino_result', 'request_domino_cancellations', 'request_domino_match_state', 'request_domino_results', 'send_domino_emoji_reaction', 'send_domino_gift', 'submit_domino_command'])
})

// ── [2] ─────────────────────────────────────────────────────────────────────

await check('[2] емотикони: към всички активни (вкл. подателя); без промяна на мача; ограничение за честота; не-участник, напуснал, изместена връзка, приключил мач → тихо отпадане', () => {
  const w = createStartWorld({ social: true })
  try {
    w.boot()
    const { matchId, connections } = startedMatch(w, 4)
    const [c1, c2, c3, c4] = connections as [string, string, string, string]
    const c9 = w.openConnection(9) // не е участник
    const before = { snapshots: snapshots(w), frames: connections.map((connection) => framesOn(w, connection, 'domino_match_state').length) }
    const reactions = (connection: string): Frame[] => framesOn(w, connection, 'domino_emoji_reaction')

    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId, emojiId: '05' })
    for (const connection of connections) eq(reactions(connection).map((frame) => [frame.matchId, frame.playerId, frame.emojiId]), [[matchId, P(1), '05']], `every active participant (and the sender) got the emoji (${connection})`)
    eq(reactions(c9), [], 'a non-participant gets nothing')
    // Мимолетно: нищо не се записва и мачът не получава нова ревизия/състояние.
    eq(snapshots(w), before.snapshots, 'no durable write')
    eq(connections.map((connection) => framesOn(w, connection, 'domino_match_state').length), before.frames, 'no new match state is sent')
    eq(w.proc.frames.get(c1)?.filter((frame) => frame.type === 'domino_match_error') ?? [], [], 'no error')

    // Ограничение за честота: втори емотикон от същия профил веднага се отпада; след интервала — минава.
    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId, emojiId: '06' })
    eq(reactions(c2).length, 1, 'a too frequent emoji is dropped silently')
    w.pump(800)
    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId, emojiId: '06' })
    eq(reactions(c2).map((frame) => frame.emojiId), ['05', '06'], 'after the interval the next emoji passes')
    // Друг профил има свое ограничение (не се влияе от първия).
    w.channelSend(c2, { type: 'send_domino_emoji_reaction', matchId, emojiId: '07' })
    eq(reactions(c1).map((frame) => [frame.playerId, frame.emojiId]).slice(-1), [[P(2), '07']], 'another profile is limited independently')

    // Не-участник и непознат мач → тихо (без отговор и без разпращане).
    const total = (): number => [...connections, c9].reduce((sum, connection) => sum + reactions(connection).length, 0)
    const sentBefore = total()
    w.channelSend(c9, { type: 'send_domino_emoji_reaction', matchId, emojiId: '08' })
    w.channelSend(c3, { type: 'send_domino_emoji_reaction', matchId: 'unknown-match', emojiId: '08' })
    eq(total(), sentBefore, 'a non-participant and an unknown match send nothing')
    eq((w.proc.frames.get(c9) ?? []).filter((frame) => frame.type !== 'domino_active_match' && frame.type !== 'domino_results').length, 0, 'and get no reply')

    // Изместена връзка (status ≠ connected) се игнорира без отговор.
    w.pump(800)
    w.displace(c3)
    w.channelSend(c3, { type: 'send_domino_emoji_reaction', matchId, emojiId: '09' })
    eq(total(), sentBefore, 'a displaced connection is ignored')
    w.proc.conns.get(c3)!.status = 'connected'

    // Идентичността е от сесията: полето `playerId` в съобщението не се приема (парсерът го отхвърля) — каналът пак не позволява „чужд“ подател.
    w.pump(800)
    w.channelSend(c3, { type: 'send_domino_emoji_reaction', matchId, emojiId: '09', playerId: P(1) })
    eq(reactions(c1).filter((frame) => frame.emojiId === '09').map((frame) => frame.playerId), [P(3)], 'the sender is always the profile of the connection — a claimed identity in the message is ignored')

    // Напуснал играч (status leaving): не получава и не праща.
    w.pump(800)
    w.channelSend(c4, { type: 'submit_domino_command', matchId, requestId: 'leave4', command: { type: 'leave' } })
    const view4 = w.proc.module.parts().runtime!.getDelivery(matchId, P(4))!.view
    ok(view4.players.find((player) => player.playerId === P(4))!.status !== 'active', 'p4 is no longer active')
    const got4 = reactions(c4).length
    w.pump(800)
    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId, emojiId: '10' })
    eq(reactions(c4).length, got4, 'a leaver no longer receives')
    ok(reactions(c2).some((frame) => frame.emojiId === '10') && reactions(c3).some((frame) => frame.emojiId === '10'), 'the others still receive')
    w.pump(800)
    w.channelSend(c4, { type: 'send_domino_emoji_reaction', matchId, emojiId: '11' })
    eq(reactions(c1).filter((frame) => frame.emojiId === '11').length, 0, 'a leaver cannot send')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

await check('[2] емотикони: приключил мач → отпада; профил без право на Домино (изключен флаг) ползва само собствения си активен мач', () => {
  const w = createStartWorld({ social: true })
  try {
    w.boot()
    const { matchId, connections } = startedMatch(w, 2)
    const [c1, c2] = connections as [string, string]
    // Флагът е изключен: започнатият мач продължава; участникът ползва емотикони само в собствения си мач.
    w.ports.flagOff = true
    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId, emojiId: '03' })
    eq(framesOn(w, c2, 'domino_emoji_reaction').length, 1, 'a started match is finished regardless of the flag — emoji included')
    w.pump(800)
    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId: 'not-my-match', emojiId: '03' })
    eq(framesOn(w, c2, 'domino_emoji_reaction').length, 1, 'another match is not available without the right')
    w.ports.flagOff = false
    // Краят на мача: 2-ма играчи, p2 напуска → мачът приключва → емотиконите отпадат.
    w.channelSend(c2, { type: 'submit_domino_command', matchId, requestId: 'leave2', command: { type: 'leave' } })
    w.pump(2000)
    const info = w.matchInfo(matchId)
    ok(info === null || info.lifecycle === 'finished' || info.phase === 'finished', `the match finished: ${JSON.stringify(info)}`)
    w.pump(800)
    const before = framesOn(w, c1, 'domino_emoji_reaction').length
    w.channelSend(c1, { type: 'send_domino_emoji_reaction', matchId, emojiId: '04' })
    eq(framesOn(w, c1, 'domino_emoji_reaction').length, before, 'no emoji after the match ended')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [3] ─────────────────────────────────────────────────────────────────────

await check('[3] глас: същата гласова маса в състоянието на мача (само към активен участник); решението за говорене; без глас при напуснал/приключил; без полета, когато мачът няма глас', () => {
  const w = createStartWorld({ social: true })
  try {
    w.boot()
    const { matchId, connections, roomId } = startedMatch(w, 4, { voice: true })
    const [c1, c2, c3, c4] = connections as [string, string, string, string]
    const roomVoice = lastOf(framesOn(w, c1, 'domino_room_updated').filter((frame) => frame.voiceTableId !== undefined))?.voiceTableId as string | undefined
    ok(typeof roomVoice === 'string' && roomVoice !== '', `the waiting room had a voice table (${String(roomVoice)})`)
    void roomId
    // Първото състояние при старта носи ТАЗИ гласова маса (чакалня → мач без нова резервация).
    for (const connection of connections) {
      const state = framesOn(w, connection, 'domino_match_state')[0]!
      eq(state.voiceTableId, roomVoice, `the first state carries the same voice table (${connection})`)
      eq(state.voiceSpeak, { canSpeak: true, blockedReason: null, mutedUntil: null }, 'and the speak decision')
    }
    eq(w.voice.tables.size, 1, 'one voice table only — no second reservation')
    eq(w.voice.tables.get(roomVoice!)!.status, 'in_game')
    // Състоянието при заявка и при възстановяване (нова връзка) — също.
    const c1b = w.openConnection(1, 'c1b')
    w.channelSend(c1b, { type: 'request_domino_match_state', requestId: 'rq1' })
    eq(lastOf(framesOn(w, c1b, 'domino_match_state'))!.voiceTableId, roomVoice, 'a requested state carries the voice table')
    // Всеки следващ приет преход — също.
    w.pump(1000)
    const latest = lastOf(framesOn(w, c2, 'domino_match_state'))!
    eq(latest.voiceTableId, roomVoice)
    // p4 напуска: губи гласа (изгледът към него е null; сървърът не му праща състояние — екранът му се затваря с резултата на командата), другите го пазят.
    eq(w.proc.comm.matchVoiceFor(matchId, P(4))?.voiceTableId, roomVoice, 'an active participant has the voice')
    w.channelSend(c4, { type: 'submit_domino_command', matchId, requestId: 'leave4', command: { type: 'leave' } })
    eq(w.proc.comm.matchVoiceFor(matchId, P(4)), null, 'a leaver has no voice')
    eq(w.proc.comm.matchVoiceFor(matchId, P(9)), null, 'a stranger has no voice')
    eq(w.proc.comm.matchVoiceFor('unknown', P(1)), null, 'an unknown match has no voice')
    eq(framesOn(w, c4, 'domino_match_state').filter((frame) => frame.revision > 2).length, 0, 'a leaver is not sent later states')
    w.pump(500)
    eq(lastOf(framesOn(w, c3, 'domino_match_state'))!.voiceTableId, roomVoice, 'the others keep the voice table')
    eq(lastOf(framesOn(w, c1, 'domino_match_state'))!.voiceTableId, roomVoice)
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }

  // Мач без глас и свят без общуване: полетата изобщо не се пращат (формата на състоянието е непроменена).
  const plain = createStartWorld({ social: true })
  try {
    plain.boot()
    const { connections } = startedMatch(plain, 2, { voice: false })
    for (const connection of connections) {
      const state = framesOn(plain, connection, 'domino_match_state')[0]!
      ok(!('voiceTableId' in state) && !('voiceSpeak' in state), 'a match without voice has no voice fields')
    }
  } finally { plain.dispose() }
  const legacy = createStartWorld()
  try {
    legacy.boot()
    const { connections } = startedMatch(legacy, 2, { voice: true })
    for (const connection of connections) ok(!('voiceTableId' in framesOn(legacy, connection, 'domino_match_state')[0]!), 'a channel without the communication port sends the previous shape')
  } finally { legacy.dispose() }
})

await check('[3] глас: приключване → гласът се освобождава точно веднъж и състоянието няма глас; грешка на гласовия слой не спира състоянието (юнит)', () => {
  const w = createStartWorld({ social: true })
  try {
    w.boot()
    const { matchId, connections } = startedMatch(w, 2, { voice: true })
    const [c1, c2] = connections as [string, string]
    const table = [...w.voice.tables.values()][0]!
    w.channelSend(c2, { type: 'submit_domino_command', matchId, requestId: 'leave2', command: { type: 'leave' } })
    w.pump(3000)
    eq(table.releaseCalls, 1, 'the voice table is released exactly once at the end of the match')
    const states = framesOn(w, c1, 'domino_match_state')
    const final = states.find((frame) => frame.view.phase === 'finished')
    ok(final !== undefined, 'the final state was delivered to the remaining player')
    ok(final!.voiceTableId === undefined && final!.voiceSpeak === undefined, 'the final state has no voice fields')
    ok(states.filter((frame) => frame.view.phase !== 'finished').every((frame) => typeof frame.voiceTableId === 'string'), 'the earlier states carried the voice table')
  } finally { w.dispose() }

  const errors: unknown[] = []
  const sent: Array<{ connectionId: string; message: Record<string, any> }> = []
  const channel = createDominoMatchChannel({
    getConnection: (id) => ({ profileId: id === 'c1' ? 'p1' : null, status: 'connected' }),
    getSession: (id) => (id === 'c1' ? { account: { role: 'admin' }, profile: { profileId: 'p1' } } : null),
    send: (connectionId, message) => { sent.push({ connectionId, message: message as unknown as Record<string, any> }) },
    module: {
      submitCommand: () => ({ status: 'accepted', revision: 1 }),
      getDelivery: (matchId: string) => ({ matchId, revision: 3, prevRevision: 2, audience: 'participant', view: { phase: 'round-active', players: [{ playerId: 'p1', status: 'active', control: 'human' }] }, events: [] }),
      getMatchPlayers: () => ['p1'],
      findActiveMatchOf: () => ({ status: 'ok', matchId: 'm1' }),
      findUnseenResults: () => ({ status: 'ok', value: [] }),
      findUnseenCancellations: () => ({ status: 'ok', value: [] }),
      markCancellationSeen: () => ({ status: 'done', value: 'marked' }),
      markResultSeen: () => ({ status: 'done', value: 'marked' }),
    } as never,
    communication: { matchVoiceFor: () => { throw new Error('the voice layer exploded') } },
    nowMs: () => 1,
    isFeatureEnabled: () => true,
    onError: (cause) => { errors.push(cause) },
  })
  channel.onConnectionOpened('c1')
  sent.length = 0
  channel.handle('c1', { type: 'request_domino_match_state', requestId: 'r' })
  const state = sent.find((item) => item.message.type === 'domino_match_state')?.message
  ok(state !== undefined && state.voiceTableId === undefined && state.revision === 3, 'the state is still sent when the voice layer fails')
  eq(errors.map(String), ['Error: the voice layer exploded'], 'and the failure is reported')
})

// ── [4] ─────────────────────────────────────────────────────────────────────

await check('[4] чат на мача през общата услуга: членство само за активен участник през живата връзка; препращане; мют; чатът на чакалнята остава; край на мача; повторно свързване', () => {
  const w = createStartWorld({ social: true })
  try {
    w.boot()
    const store = createPrivateRoomChatStore()
    const delivered: Array<{ connectionId: string; message: TableChatOutgoingMessage }> = []
    const muted = new Set<string>()
    const registry = createGameTableRegistry([{
      gameId: 'domino',
      chatDelivery: 'table',
      // Точно както в index.ts: чакалнята първо, после мачът.
      findMembership: (connectionId) => w.proc.lobby.findChatMembership(connectionId) ?? w.proc.channel.findChatMembership(connectionId),
    }])
    const chat = createTableChatService({
      registry,
      store,
      getConnectionProfileId: (connectionId) => w.proc.conns.get(connectionId)?.profileId,
      getMuteSnapshot: (profileId) => ({ isMuted: muted.has(profileId), mutedUntil: null, reason: null }),
      send: (connectionId, message) => { delivered.push({ connectionId, message }) },
      mutedMessage: 'MUTED',
    })
    const to = (connection: string, type: string): TableChatOutgoingMessage[] => delivered.filter((item) => item.connectionId === connection && item.message.type === type).map((item) => item.message)
    const target = (tableId: string) => ({ protocol: 'table' as const, gameId: 'domino', tableId })

    // Чакалнята: чатът работи както досега (преди старта).
    const c1 = w.openConnection(1)
    const c2 = w.openConnection(2)
    const c3 = w.openConnection(3)
    const room = w.create(1, { capacity: 2, turnSeconds: 5, startMode: 'manual', voiceEnabled: false })!
    w.join(2, room)
    chat.subscribe(c1, target(room))
    eq(to(c1, 'table_chat_history').length, 1, 'the waiting-room chat still works before the start')
    chat.sendMessage(c2, { ...target(room), body: 'здравей от чакалнята', requestId: 'w1' })
    eq(to(c1, 'table_chat_message').length, 1, 'and delivers to the other seat')
    // Старт.
    w.start(1, room)
    const matchId = w.activeMatchOf(1)
    ok(matchId !== null, 'the match started')
    w.pump(1500)
    delivered.length = 0

    // Чат на мача: историята е празна, а подписът е по мача.
    chat.subscribe(c1, target(matchId!))
    eq((to(c1, 'table_chat_history')[0] as { messages: unknown[] }).messages, [], 'a new history for the match')
    chat.subscribe(c1, target(room))
    eq(to(c1, 'table_chat_error').map((message) => (message as { code: string }).code), ['not_member'], 'the old waiting table is no longer a chat table')
    chat.subscribe(c3, target(matchId!))
    eq(to(c3, 'table_chat_error').map((message) => (message as { code: string }).code), ['not_member'], 'a non-participant is not a member')

    // Изпращане: до двамата участници; ехото с requestId само при подателя; името е от профила.
    chat.sendMessage(c1, { ...target(matchId!), body: 'добра игра', requestId: 'q1' })
    const got1 = to(c1, 'table_chat_message') as Array<Record<string, unknown>>
    const got2 = to(c2, 'table_chat_message') as Array<Record<string, unknown>>
    eq([got1.length, got2.length], [1, 1], 'both active participants receive the message')
    eq([got1[0]!.senderProfileId, got1[0]!.senderDisplayName, got1[0]!.body, got1[0]!.requestId], [P(1), `Player ${P(1)}`, 'добра игра', 'q1'], 'the sender is from the session; the echo carries the requestId')
    ok(got2[0]!.requestId === undefined, 'the others get no requestId')
    eq(to(c3, 'table_chat_message').length, 0, 'a non-participant receives nothing')
    // Подадено чуждо tableId (на клиента) не заобикаля членството.
    chat.sendMessage(c3, { ...target(matchId!), body: 'аз не съм тук' })
    eq(to(c1, 'table_chat_message').length, 1, 'a non-member cannot send')

    // Единният мют на сървъра важи и в мача.
    muted.add(P(2))
    chat.sendMessage(c2, { ...target(matchId!), body: 'заглушен съм' })
    eq(to(c2, 'table_chat_error').map((message) => (message as { code: string }).code).slice(-1), ['muted'], 'a muted profile cannot write in the match chat')
    eq(to(c1, 'table_chat_message').length, 1, 'and nothing is delivered')
    muted.delete(P(2))
    // Валидиране на текста (общото) и повтарящо се съобщение.
    chat.sendMessage(c2, { ...target(matchId!), body: '   ' })
    chat.sendMessage(c1, { ...target(matchId!), body: 'добра игра' })
    eq(to(c2, 'table_chat_error').map((message) => (message as { code: string }).code).slice(-1), ['empty_body'])
    eq(to(c1, 'table_chat_error').map((message) => (message as { code: string }).code).slice(-1), ['duplicate_message'])

    // Повторно свързване: новата връзка е членът; старата (изместена) — не.
    w.displace(c1)
    const c1b = w.openConnection(1, 'c1b')
    chat.subscribe(c1b, target(matchId!))
    eq((to(c1b, 'table_chat_history')[0] as { messages: Array<{ body: string }> }).messages.map((message) => message.body), ['добра игра'], 'a new connection gets the history')
    chat.sendMessage(c1, { ...target(matchId!), body: 'от старата връзка' })
    eq(to(c1, 'table_chat_error').map((message) => (message as { code: string }).code).slice(-1), ['not_member'], 'a displaced connection is not a member')
    chat.sendMessage(c1b, { ...target(matchId!), body: 'от новата връзка' })
    eq(to(c2, 'table_chat_message').length, 2, 'the live connection of the profile receives and sends')
    eq(to(c1, 'table_chat_message').length, 1, 'the displaced one receives nothing more')

    // Край на мача: историята приключва, членство няма.
    w.channelSend(c2, { type: 'submit_domino_command', matchId: matchId!, requestId: 'leave2', command: { type: 'leave' } })
    w.pump(3000)
    ok(w.proc.chatEnded.includes(matchId!), 'the end of the match is announced to the chat (history cleared)')
    eq(w.proc.chatEnded.filter((id) => id === matchId).length, 1, 'exactly once')
    chat.clearTable('domino', matchId!)
    chat.subscribe(c1b, target(matchId!))
    eq(to(c1b, 'table_chat_error').map((message) => (message as { code: string }).code).slice(-1), ['not_member'], 'after the end there is no chat table')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

await check('[4] чат на мача: напуснал/отпаднал не е член и не получава; получателите са само живите връзки на активните; без име → без членство (fail-closed)', () => {
  const w = createStartWorld({ social: true })
  try {
    w.boot()
    const { matchId, connections } = startedMatch(w, 4)
    const [c1, c2, c3, c4] = connections as [string, string, string, string]
    const members = (connection: string) => w.proc.channel.findChatMembership(connection)
    eq(members(c1)!.tableId, matchId)
    eq(members(c1)!.member, { profileId: P(1), displayName: `Player ${P(1)}` })
    eq([...members(c1)!.recipientConnectionIds].sort(), [c1, c2, c3, c4].sort(), 'all four active participants are recipients')
    // Затворена връзка на един участник не е получател (но местото му остава).
    w.closeConnection(c3)
    eq([...members(c1)!.recipientConnectionIds].sort(), [c1, c2, c4].sort(), 'a closed connection is not a recipient')
    // Напуснал: не е член и не е получател.
    w.channelSend(c4, { type: 'submit_domino_command', matchId, requestId: 'leave4', command: { type: 'leave' } })
    eq(members(c4), null, 'a leaver is not a member')
    eq([...members(c1)!.recipientConnectionIds].sort(), [c1, c2].sort(), 'and not a recipient')
    // Връзка без профил/сесия, непозната връзка.
    eq(w.proc.channel.findChatMembership('nope'), null, 'an unknown connection')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
  // Без име на профила (липсва зависимост) → без членство.
  const bare = createStartWorld()
  try {
    bare.boot()
    const { connections } = startedMatch(bare, 2)
    eq(bare.proc.channel.findChatMembership(connections[0]!), null, 'a channel without a display-name source offers no chat (fail-closed)')
  } finally { bare.dispose() }
})

// ── [5] ─────────────────────────────────────────────────────────────────────

function listFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = join(directory, name)
    return statSync(full).isDirectory() ? listFiles(full) : full.endsWith('.ts') ? [full] : []
  })
}

await check('[5] изолация: двигателят, runtime, хранилището, финансите, трайността, възстановяването и спирането не споменават общуване; общуването е само в канала, протокола и комуникационния слой; документация', () => {
  const dominoRoot = join(serverRoot, 'src', 'games', 'domino')
  for (const folder of ['engine', 'runtime', 'store', 'persistence', 'finance', 'recovery', 'shutdown']) {
    for (const file of listFiles(join(dominoRoot, folder))) {
      const text = readFileSync(file, 'utf8')
      ok(!/emoji|table_chat|tableChat|send_domino_emoji|voiceSpeak/i.test(text), `${folder}/${file.slice(file.lastIndexOf('\\') + 1)} does not mention communication`)
    }
  }
  const channel = readFileSync(join(dominoRoot, 'integration', 'dominoMatchChannel.ts'), 'utf8')
  ok(channel.includes('send_domino_emoji_reaction') && channel.includes('findChatMembership') && channel.includes('matchVoiceFor'), 'the channel handles emoji, chat membership and the voice fields')
  ok(!/submitCommand\([^)]*emoji/i.test(channel), 'emoji never go through the engine command path')
  const index = readFileSync(join(serverRoot, 'src', 'index.ts'), 'utf8')
  ok(index.includes('dominoLobby.findChatMembership(connectionId) ?? dominoMatchChannel.findChatMembership(connectionId)'), 'the chat adapter: waiting table first, then the match')
  ok(index.includes("onMatchEnded: (matchId) => tableChat.clearTable('domino', matchId)"), 'the chat history ends with the match')
  ok(/communication: dominoComm,\s*getDisplayName/.test(index), 'the channel gets the voice from the shared communication layer')
  ok(index.includes("case 'send_domino_emoji_reaction':"), 'the shutdown-guard list is exhaustive')
  // Преградата за платени мачове остава затворена (не е докосната).
  ok(!/paidMatchesAvailable\s*:\s*true/.test(index), 'the paid-matches gate is still not passed from index.ts')
  const docs = readFileSync(resolve(serverRoot, '..', 'docs', 'domino-architecture.md'), 'utf8')
  ok(/## 50\. Етап 7В/.test(docs), 'documentation: section 50 (Stage 7V)')
})

console.log(`\nDomino match social 7V (checkDominoMatchSocial7V): ${passedChecks} passed, ${failedChecks} failed (${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)
