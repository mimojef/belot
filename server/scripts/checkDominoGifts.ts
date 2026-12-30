/**
 * checkDominoGifts — подаръци между играчите по време на мач в Домино (СЪРВЪРНАТА част). Реалният канал на мача, реалният регистър на зрителите и реалният runtime/хранилище (същият свят като 5Е/7В/„Гледай“);
 * общата услуга за подаръци е фалшива (модел на правилата ѝ) в [2]–[13] и РЕАЛНАТА `giftItemStore` над изолирана база в [14] (удържане на жълтиците, идемпотентност, блокиране).
 *
 *   [1]  Протокол: `send_domino_gift` — точен набор от ключове, ЗАДЪЛЖИТЕЛЕН requestId, идентификатори; през общия парсер на сървъра.
 *   [2]  Успех при двама: един запис в услугата (подател от сесията), `domino_gift_sent` към двамата, отговор към подателя с баланса; 60 s срок.
 *   [3]  Повторен requestId: успех без втори запис и без втори полет.
 *   [4]  Откази (до услугата не стига нищо): сам на себе си, чужд/липсващ получател, външен, зрител, напуснал получател, приключил мач, липсваща услуга, сграда без право; всеки със същия requestId.
 *   [5]  Отказ на услугата (баланс, блокиране) и изключение на услугата: без `domino_gift_sent`; каналът продължава да работи.
 *   [6]  Четирима: всеки към всеки; едновременни подаръци върху различни аватари; замяна на подарък върху същия аватар освобождава старото изображение.
 *   [7]  Зрители: виждат `domino_gift_sent` и `domino_active_gifts` при начало на наблюдение; не могат да подаряват; нищо скрито в съобщенията.
 *   [8]  Reconnect/заявка за състояние: `domino_active_gifts` без нов полет; изтекъл подарък не се праща.
 *   [9]  Изтичане (60 s) и край на мача: изображението се освобождава; активен подарък се познава от `isGiftImageActive`.
 *   [10] Изолация: подаръкът не променя ревизията на мача, снапшотите, outbox и ledger на Домино.
 *   [11] Спиране на сървъра: отказ със същия requestId; таймерите се отменят.
 *   [12] Профил без право на Домино: само в собствения си активен мач.
 *   [13] Пълнота на пътя: протоколът, каналът и index.ts са свързани (структурна проверка).
 *   [14] РЕАЛНА услуга: едно удържане при повторен requestId, две при различни, недостатъчен баланс/блокиране — без промяна, контекст „domino“ и roomId = matchId.
 *
 * Пускане: npm run check:domino-gifts (от папка server).
 */
import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import type { DominoChannelGiftsPort, DominoGiftSendOutcome } from '../src/games/domino/integration/dominoMatchChannel.js'
import { DOMINO_GIFT_OVERLAY_DURATION_MS, DOMINO_MATCH_MESSAGE_TYPES, parseDominoMatchMessage } from '../src/games/domino/protocol/dominoMatchProtocol.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { createGiftItemStore } from '../src/db/giftItemStore.js'
import type { PlayerProgressStore } from '../src/db/playerProgressStore.js'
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

type Call = { senderProfileId: string; recipientProfileId: string; giftItemId: string; requestId: string; matchId: string }

/** Модел на общата услуга (giftItemStore.sendGiftItem): идемпотентност по requestId, дебит от баланса, блокиране в двете посоки, цена от каталога. */
class FakeGifts implements DominoChannelGiftsPort {
  calls: Call[] = []
  released: string[] = []
  balances = new Map<string, number>()
  transactions = new Map<string, { transactionId: string; giftItemId: string; price: number }>()
  catalog: Record<string, { name: string; imageUrl: string; price: number }> = {
    g1: { name: 'Роза', imageUrl: '/uploads/gift-items/rose.webp', price: 3000 },
    g2: { name: 'Купа', imageUrl: '/uploads/gift-items/cup.webp', price: 5000 },
  }
  blocked = new Set<string>()
  throwNext = false
  private sequence = 0
  setBalance(profileId: string, amount: number): void { this.balances.set(profileId, amount) }
  balanceOf(profileId: string): number { return this.balances.get(profileId) ?? 0 }
  send = (input: Call): DominoGiftSendOutcome => {
    this.calls.push(input)
    if (this.throwNext) { this.throwNext = false; throw new Error('gift service exploded') }
    const existing = this.transactions.get(input.requestId)
    if (existing !== undefined) {
      const item = this.catalog[existing.giftItemId]!
      return { ok: true, isReplay: true, transactionId: existing.transactionId, giftItemId: existing.giftItemId, giftName: item.name, imageUrl: item.imageUrl, chargedPrice: existing.price, senderBalanceAfter: this.balanceOf(input.senderProfileId) }
    }
    const item = this.catalog[input.giftItemId]
    if (item === undefined) return { ok: false, message: 'Подаръкът не е наличен.' }
    if (this.blocked.has(`${input.senderProfileId}>${input.recipientProfileId}`)) return { ok: false, message: 'Блокирал си този играч.', code: 'profile_blocked_by_viewer' }
    if (this.blocked.has(`${input.recipientProfileId}>${input.senderProfileId}`)) return { ok: false, message: 'Този играч те е блокирал.', code: 'profile_blocked_viewer' }
    if (this.balanceOf(input.senderProfileId) < item.price) return { ok: false, message: 'Нямаш достатъчно жълтици.' }
    this.balances.set(input.senderProfileId, this.balanceOf(input.senderProfileId) - item.price)
    this.sequence += 1
    const transactionId = `tx-${this.sequence}`
    this.transactions.set(input.requestId, { transactionId, giftItemId: input.giftItemId, price: item.price })
    return { ok: true, isReplay: false, transactionId, giftItemId: input.giftItemId, giftName: item.name, imageUrl: item.imageUrl, chargedPrice: item.price, senderBalanceAfter: this.balanceOf(input.senderProfileId) }
  }
  onImageReleased = (imageUrl: string): void => { this.released.push(imageUrl) }
}

const framesOn = (w: StartWorld, connectionId: string, type: string): Frame[] => w.framesOfConnection(connectionId, type)
const lastOf = (frames: Frame[]): Frame | undefined => frames[frames.length - 1]
const count = (w: StartWorld, table: string): number => Number((w.peek.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)

type Started = { matchId: string; connections: string[]; roomId: string }
/** Двама или четирима играчи; връзките са отворени преди старта; мачът е започнал и раздаването е минало. */
function startedMatch(w: StartWorld, players: 2 | 4): Started {
  const connections = Array.from({ length: players }, (_, index) => w.openConnection(index + 1))
  const roomId = w.create(1, { capacity: players, turnSeconds: 5 })
  if (roomId === null) throw new Error('the table was not created')
  for (let index = 2; index <= players; index += 1) w.join(index, roomId)
  const matchId = w.activeMatchOf(1)
  if (matchId === null) throw new Error(`the match did not start: ${JSON.stringify(w.frames(1).slice(-3))}`)
  w.pump(1500)
  return { matchId, connections, roomId }
}
const world = (gifts: FakeGifts | DominoChannelGiftsPort | undefined): StartWorld => {
  const created = createStartWorld({ spectators: true, social: true, ...(gifts === undefined ? {} : { gifts }) })
  created.boot()
  return created
}
const giftMessage = (matchId: string, to: number, requestId: string, giftItemId = 'g1') => ({ type: 'send_domino_gift', matchId, recipientProfileId: P(to), giftItemId, requestId })
const resultOf = (w: StartWorld, connectionId: string, requestId: string): Frame | undefined => framesOn(w, connectionId, 'domino_gift_send_result').find((frame) => frame.requestId === requestId)
const FORBIDDEN = /"(?:slotId|slotIds|drawSlotIds|seed|snapshot|boneyard|hand|hands|actions|voiceTableId|voiceSpeak|prizeAmount)"\s*:/

// ── [1] ──────────────────────────────────────────────────────────────

await check('[1] протокол: точен набор от ключове, задължителен requestId, идентификатори; през общия парсер', () => {
  ok(DOMINO_MATCH_MESSAGE_TYPES.has('send_domino_gift'), 'the type is a Domino match message')
  const good = { type: 'send_domino_gift', matchId: 'm1', recipientProfileId: 'p2', giftItemId: 'g1', requestId: 'r1' }
  eq(parseDominoMatchMessage(good), good as never)
  for (const bad of [
    { ...good, requestId: undefined },
    { type: 'send_domino_gift', matchId: 'm1', recipientProfileId: 'p2', giftItemId: 'g1' },
    { ...good, requestId: '' },
    { ...good, requestId: 'x'.repeat(65) },
    { ...good, requestId: ' r1' },
    { ...good, matchId: '' },
    { ...good, matchId: 7 },
    { ...good, recipientProfileId: '' },
    { ...good, recipientProfileId: ' p2' },
    { ...good, giftItemId: '' },
    { ...good, giftItemId: 'g'.repeat(129) },
    { ...good, extra: 1 },
    { ...good, senderProfileId: 'p9' },
    { ...good, price: 1 },
    { ...good, playerId: 'p1' },
  ]) eq(parseDominoMatchMessage(bad as never), null, `invalid ${JSON.stringify(bad)}`)
  eq(parseClientMessage(JSON.stringify(good)), good as never)
  eq(parseClientMessage(JSON.stringify({ ...good, requestId: undefined })), null)
  ok(DOMINO_GIFT_OVERLAY_DURATION_MS === 60_000, 'the overlay lasts 60 s, as in Belot, Svara and Ludo')
})

// ── [2] ──────────────────────────────────────────────────────────────

await check('[2] успех при двама: един запис в услугата, domino_gift_sent към двамата, отговор с баланса, 60 s срок', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1, c2] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 10_000)
    w.channelSend(c1, giftMessage(matchId, 2, 'r1'))
    eq(gifts.calls, [{ senderProfileId: P(1), recipientProfileId: P(2), giftItemId: 'g1', requestId: 'r1', matchId }])
    eq(gifts.balanceOf(P(1)), 7000)
    const result = resultOf(w, c1, 'r1')!
    eq({ ok: result.ok, isReplay: result.isReplay, chargedPrice: result.chargedPrice, senderBalanceAfter: result.senderBalanceAfter, matchId: result.matchId }, { ok: true, isReplay: false, chargedPrice: 3000, senderBalanceAfter: 7000, matchId })
    ok(typeof result.transactionId === 'string' && result.transactionId.length > 0)
    ok(framesOn(w, c2, 'domino_gift_send_result').length === 0, 'the personal result goes only to the sender')
    for (const connection of [c1, c2]) {
      const sent = framesOn(w, connection, 'domino_gift_sent')
      eq(sent.length, 1, `one gift_sent on ${connection}`)
      const gift = sent[0]!
      eq({ matchId: gift.matchId, giftItemId: gift.giftItemId, giftName: gift.giftName, imageUrl: gift.imageUrl, senderProfileId: gift.senderProfileId, senderDisplayName: gift.senderDisplayName, recipientProfileId: gift.recipientProfileId, transactionId: gift.transactionId },
        { matchId, giftItemId: 'g1', giftName: 'Роза', imageUrl: '/uploads/gift-items/rose.webp', senderProfileId: P(1), senderDisplayName: `Player ${P(1)}`, recipientProfileId: P(2), transactionId: result.transactionId })
      eq(Date.parse(gift.expiresAt) - Date.parse(gift.sentAt), DOMINO_GIFT_OVERLAY_DURATION_MS, '60 s on the avatar')
      ok(!FORBIDDEN.test(JSON.stringify(gift)), 'only public fields')
    }
  } finally { w.dispose() }
})

// ── [3] ──────────────────────────────────────────────────────────────

await check('[3] повторен requestId: успех без втори запис и без втори полет; нов requestId = нов запис', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1, c2] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 10_000)
    w.channelSend(c1, giftMessage(matchId, 2, 'r1'))
    const transactionId = resultOf(w, c1, 'r1')!.transactionId
    w.channelSend(c1, giftMessage(matchId, 2, 'r1'))
    w.channelSend(c1, giftMessage(matchId, 2, 'r1'))
    eq(gifts.balanceOf(P(1)), 7000, 'one debit only')
    eq(gifts.transactions.size, 1)
    const results = framesOn(w, c1, 'domino_gift_send_result').filter((frame) => frame.requestId === 'r1')
    eq(results.map((frame) => [frame.ok, frame.isReplay, frame.transactionId]), [[true, false, transactionId], [true, true, transactionId], [true, true, transactionId]])
    eq(framesOn(w, c1, 'domino_gift_sent').length, 1, 'no second flight on the sender')
    eq(framesOn(w, c2, 'domino_gift_sent').length, 1, 'no second flight on the recipient')
    w.channelSend(c1, giftMessage(matchId, 2, 'r2'))
    eq(gifts.balanceOf(P(1)), 4000, 'a new request charges again')
    eq(framesOn(w, c2, 'domino_gift_sent').length, 2)
  } finally { w.dispose() }
})

// ── [4] ──────────────────────────────────────────────────────────────

await check('[4] откази (до услугата не стига нищо): себе си, чужд получател, външен, зрител, напуснал, приключил, без услуга', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1, c2, c3, c4] } = startedMatch(w, 4) as { matchId: string; connections: [string, string, string, string] }
    for (let index = 1; index <= 9; index += 1) gifts.setBalance(P(index), 100_000)
    const refused = (connectionId: string, requestId: string, text: string): void => {
      const result = resultOf(w, connectionId, requestId)
      ok(result !== undefined, `a result for ${requestId}`)
      eq({ ok: result!.ok, message: result!.message }, { ok: false, message: text }, requestId)
    }
    w.channelSend(c1, giftMessage(matchId, 1, 'self'))
    refused(c1, 'self', 'Не можеш да си изпратиш подарък сам на себе си.')
    w.channelSend(c1, giftMessage(matchId, 9, 'stranger'))
    refused(c1, 'stranger', 'Играчът вече не е на масата.')
    // външен играч (не участва в мача)
    const outsider = w.openConnection(9)
    w.channelSend(outsider, giftMessage(matchId, 2, 'outsider'))
    refused(outsider, 'outsider', 'Не участваш в тази игра.')
    // зрител (гледа мача): отказ, а не подарък
    w.openSpectatorConnection(8, 's8')
    w.spectatorSend('s8', { type: 'watch_domino_match', matchId, requestId: 'w8' })
    ok(framesOn(w, 's8', 'domino_spectator_update').length > 0, 'the spectator watches')
    w.channelSend('s8', giftMessage(matchId, 2, 'spectator'))
    refused('s8', 'spectator', 'Не участваш в тази игра.')
    // неизвестен мач
    w.channelSend(c1, { ...giftMessage(matchId, 2, 'nomatch'), matchId: 'no-such-match' })
    refused(c1, 'nomatch', 'Не участваш в тази игра.')
    eq(gifts.calls.length, 0, 'none of the refusals reached the gift service')
    for (let index = 1; index <= 9; index += 1) eq(gifts.balanceOf(P(index)), 100_000, `balance of ${index} untouched`)
    // напуснал получател: след `leave` мястото не е активно
    w.channelSend(c4, { type: 'submit_domino_command', matchId, requestId: 'leave4', command: { type: 'leave' } })
    w.pump(500)
    w.channelSend(c1, giftMessage(matchId, 4, 'left'))
    refused(c1, 'left', 'Играчът вече не е на масата.')
    // напусналият не изпраща
    w.channelSend(c4, giftMessage(matchId, 1, 'leftsender'))
    ok(resultOf(w, c4, 'leftsender')?.ok === false, 'a player who left cannot send')
    eq(gifts.calls.length, 0, 'still no calls')
    // а останалите продължават
    w.channelSend(c1, giftMessage(matchId, 3, 'fine'))
    eq(resultOf(w, c1, 'fine')?.ok, true)
    eq(gifts.calls.length, 1)
    void c2; void c3
  } finally { w.dispose() }

  // приключил мач
  const gifts2 = new FakeGifts()
  const w2 = world(gifts2)
  try {
    const { matchId, connections: [c1] } = startedMatch(w2, 2)
    gifts2.setBalance(P(1), 100_000)
    w2.playToEnd(matchId)
    w2.channelSend(c1!, giftMessage(matchId, 2, 'afterEnd'))
    const result = resultOf(w2, c1!, 'afterEnd')
    eq(result?.ok, false, 'no gifts after the match finished')
    eq(gifts2.calls.length, 0)
    eq(gifts2.balanceOf(P(1)), 100_000)
  } finally { w2.dispose() }

  // липсваща услуга
  const w3 = world(undefined)
  try {
    const { matchId, connections: [c1] } = startedMatch(w3, 2)
    w3.channelSend(c1!, giftMessage(matchId, 2, 'noservice'))
    eq(resultOf(w3, c1!, 'noservice')?.message, 'Подаряването временно не е налично.')
  } finally { w3.dispose() }
})

// ── [5] ──────────────────────────────────────────────────────────────

await check('[5] отказ на услугата (баланс, блокиране) и изключение: без domino_gift_sent; каналът продължава', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1, c2] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 1000)
    w.channelSend(c1, giftMessage(matchId, 2, 'poor'))
    eq(resultOf(w, c1, 'poor')?.message, 'Нямаш достатъчно жълтици.')
    eq(gifts.balanceOf(P(1)), 1000, 'insufficient balance: nothing debited')
    gifts.setBalance(P(1), 50_000)
    gifts.blocked.add(`${P(2)}>${P(1)}`)
    w.channelSend(c1, giftMessage(matchId, 2, 'blocked'))
    const blocked = resultOf(w, c1, 'blocked')!
    eq({ ok: blocked.ok, code: blocked.code }, { ok: false, code: 'profile_blocked_viewer' })
    gifts.blocked.clear()
    gifts.blocked.add(`${P(1)}>${P(2)}`)
    w.channelSend(c1, giftMessage(matchId, 2, 'blocked2'))
    eq(resultOf(w, c1, 'blocked2')?.code, 'profile_blocked_by_viewer')
    gifts.blocked.clear()
    w.channelSend(c1, giftMessage(matchId, 2, 'unknown', 'g-none'))
    eq(resultOf(w, c1, 'unknown')?.ok, false)
    eq(gifts.balanceOf(P(1)), 50_000, 'no debit on any refusal')
    eq(framesOn(w, c1, 'domino_gift_sent').length + framesOn(w, c2, 'domino_gift_sent').length, 0, 'nothing was presented')
    // изключение от услугата
    const errorsBefore = w.proc.errors.length
    gifts.throwNext = true
    w.channelSend(c1, giftMessage(matchId, 2, 'boom'))
    eq(resultOf(w, c1, 'boom')?.message, 'Подаряването временно не е налично.')
    ok(w.proc.errors.length > errorsBefore, 'the failure is reported')
    w.channelSend(c1, giftMessage(matchId, 2, 'after-boom'))
    eq(resultOf(w, c1, 'after-boom')?.ok, true, 'the channel keeps working')
  } finally { w.dispose() }
})

// ── [6] ──────────────────────────────────────────────────────────────

await check('[6] четирима: всеки към всеки; едновременни подаръци върху различни аватари; замяна върху същия аватар освобождава старото изображение', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections } = startedMatch(w, 4)
    for (let index = 1; index <= 4; index += 1) gifts.setBalance(P(index), 100_000)
    w.channelSend(connections[0]!, giftMessage(matchId, 3, 'a'))
    w.channelSend(connections[3]!, giftMessage(matchId, 2, 'b', 'g2'))
    for (const connection of connections) eq(framesOn(w, connection, 'domino_gift_sent').map((frame) => frame.recipientProfileId), [P(3), P(2)], `all four see both flights (${connection})`)
    eq(gifts.balanceOf(P(1)), 97_000)
    eq(gifts.balanceOf(P(4)), 95_000)
    ok(w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'))
    ok(w.proc.channel.isGiftImageActive('/uploads/gift-items/cup.webp'))
    // замяна върху аватара на играч 3: розата отива в „освободени“, купата е активна
    w.channelSend(connections[1]!, giftMessage(matchId, 3, 'c', 'g2'))
    eq(gifts.released, ['/uploads/gift-items/rose.webp'], 'the replaced image is released')
    ok(!w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'), 'the rose is no longer on an avatar')
    ok(w.proc.channel.isGiftImageActive('/uploads/gift-items/cup.webp'))
    // всеки към всеки: 12 двойки, всички успешни
    let n = 0
    for (let from = 1; from <= 4; from += 1) for (let to = 1; to <= 4; to += 1) {
      if (from === to) continue
      n += 1
      w.channelSend(connections[from - 1]!, giftMessage(matchId, to, `all-${n}`))
      eq(resultOf(w, connections[from - 1]!, `all-${n}`)?.ok, true, `${from} -> ${to}`)
    }
  } finally { w.dispose() }
})

// ── [7] ──────────────────────────────────────────────────────────────

await check('[7] зрители: виждат полета и активните подаръци; не подаряват; нищо скрито; след изхода — нищо', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 100_000)
    w.channelSend(c1, giftMessage(matchId, 2, 'before-watch'))
    w.openSpectatorConnection(7, 's7')
    w.spectatorSend('s7', { type: 'watch_domino_match', matchId, requestId: 'w7' })
    const active = framesOn(w, 's7', 'domino_active_gifts')
    eq(active.length, 1, 'the spectator gets the active gifts on joining')
    eq(active[0]!.gifts.map((gift: Frame) => gift.recipientProfileId), [P(2)])
    eq(framesOn(w, 's7', 'domino_gift_sent').length, 0, 'no flight for an old gift')
    w.channelSend(c1, giftMessage(matchId, 2, 'live'))
    const live = framesOn(w, 's7', 'domino_gift_sent')
    eq(live.length, 1, 'the spectator sees a live flight')
    ok(!FORBIDDEN.test(JSON.stringify([...live, ...active])), 'gift messages carry only public data')
    w.channelSend('s7', giftMessage(matchId, 2, 'spec-try'))
    eq(resultOf(w, 's7', 'spec-try')?.ok, false)
    eq(gifts.calls.filter((call) => call.requestId === 'spec-try').length, 0, 'the spectator never reaches the service')
    w.spectatorSend('s7', { type: 'unwatch_domino_match', matchId })
    const before = framesOn(w, 's7', 'domino_gift_sent').length
    w.channelSend(c1, giftMessage(matchId, 2, 'after-unwatch'))
    eq(framesOn(w, 's7', 'domino_gift_sent').length, before, 'no gift frames after leaving the watch')
    // подаръкът не е сред публичните полета на състоянието на зрителя
    ok(!FORBIDDEN.test(JSON.stringify(framesOn(w, 's7', 'domino_spectator_update'))), 'the spectator view stays public')
  } finally { w.dispose() }
})

// ── [8] ──────────────────────────────────────────────────────────────

await check('[8] reconnect/заявка за състояние: domino_active_gifts без нов полет; изтекъл подарък не се праща', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 100_000)
    w.channelSend(c1, giftMessage(matchId, 2, 'r1'))
    const c2b = w.openConnection(2, 'c2-new')
    w.channelSend(c2b, { type: 'request_domino_match_state', matchId, requestId: 'st' })
    const active = framesOn(w, c2b, 'domino_active_gifts')
    eq(active.length, 1)
    eq(active[0]!.gifts.map((gift: Frame) => [gift.recipientProfileId, gift.senderProfileId]), [[P(2), P(1)]])
    eq(framesOn(w, c2b, 'domino_gift_sent').length, 0, 'the refresh does not replay the flight')
    w.pump(DOMINO_GIFT_OVERLAY_DURATION_MS + 1000)
    const c2c = w.openConnection(2, 'c2-late')
    w.channelSend(c2c, { type: 'request_domino_match_state', matchId, requestId: 'st2' })
    eq(framesOn(w, c2c, 'domino_active_gifts').length, 0, 'an expired gift is not sent')
  } finally { w.dispose() }
})

// ── [9] ──────────────────────────────────────────────────────────────

await check('[9] изтичане (60 s) и край на мача: изображението се освобождава', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 100_000)
    w.channelSend(c1, giftMessage(matchId, 2, 'exp'))
    ok(w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'))
    w.pump(DOMINO_GIFT_OVERLAY_DURATION_MS - 2000)
    ok(w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'), 'still on the avatar before 60 s')
    eq(gifts.released, [])
    w.pump(3000)
    ok(!w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'), 'gone after 60 s')
    eq(gifts.released, ['/uploads/gift-items/rose.webp'])
    // край на мача освобождава активните
    w.channelSend(c1, giftMessage(matchId, 2, 'end'))
    ok(w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'))
    w.playToEnd(matchId)
    ok(!w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'), 'the match ended: nothing stays active')
    eq(gifts.released, ['/uploads/gift-items/rose.webp', '/uploads/gift-items/rose.webp'])
  } finally { w.dispose() }
})

// ── [10] ─────────────────────────────────────────────────────────────

await check('[10] изолация: подаръкът не променя ревизията, снапшотите, outbox и ledger на Домино', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 100_000)
    const snapshot = () => ({
      revision: w.matchInfo(matchId)?.revision,
      snapshots: count(w, 'domino_match_snapshots'),
      outbox: count(w, 'domino_outbox'),
      ledger: count(w, 'domino_match_economy_ledger'),
    })
    const before = snapshot()
    for (let index = 0; index < 5; index += 1) w.channelSend(c1, giftMessage(matchId, 2, `iso-${index}`))
    eq(snapshot(), before, 'five gifts changed nothing in the match, its snapshots, outbox or ledger')
    eq(gifts.balanceOf(P(1)), 85_000, 'only the gift service charged the sender')
  } finally { w.dispose() }
})

// ── [11] ─────────────────────────────────────────────────────────────

await check('[11] спиране на сървъра: отказ със същия requestId; таймерите се отменят', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 100_000)
    w.channelSend(c1, giftMessage(matchId, 2, 'live'))
    w.proc.channel.handle(c1, giftMessage(matchId, 2, 'shutting') as never, true)
    const error = lastOf(framesOn(w, c1, 'domino_match_error'))!
    eq({ code: error.code, requestId: error.requestId }, { code: 'server_unavailable', requestId: 'shutting' })
    eq(gifts.calls.length, 1, 'the refused request never reached the service')
    w.proc.channel.shutdown()
    w.pump(DOMINO_GIFT_OVERLAY_DURATION_MS + 1000)
    eq(gifts.released, [], 'cancelled timers do not release after shutdown')
    ok(!w.proc.channel.isGiftImageActive('/uploads/gift-items/rose.webp'))
  } finally { w.dispose() }
  // грешна форма на познат тип → типизиран отказ със същия requestId
  const w2 = world(new FakeGifts())
  try {
    const { connections: [c1] } = startedMatch(w2, 2)
    w2.proc.channel.rejectInvalid(c1!, { type: 'send_domino_gift', matchId: 'm', requestId: 'bad-shape' })
    const error = lastOf(framesOn(w2, c1!, 'domino_match_error'))!
    eq({ code: error.code, requestId: error.requestId }, { code: 'invalid_input', requestId: 'bad-shape' })
  } finally { w2.dispose() }
})

// ── [12] ─────────────────────────────────────────────────────────────

await check('[12] профил без право на Домино: само в собствения си активен мач', () => {
  const gifts = new FakeGifts()
  const w = world(gifts)
  try {
    const { matchId, connections: [c1] } = startedMatch(w, 2) as { matchId: string; connections: [string, string] }
    gifts.setBalance(P(1), 100_000)
    gifts.setBalance(P(5), 100_000)
    w.ports.noRole.add(P(1))
    w.channelSend(c1, giftMessage(matchId, 2, 'own'))
    eq(resultOf(w, c1, 'own')?.ok, true, 'the own active match is still allowed after losing the role')
    const outsider = w.openConnection(5)
    w.ports.noRole.add(P(5))
    w.channelSend(outsider, giftMessage(matchId, 2, 'foreign'))
    eq(resultOf(w, outsider, 'foreign')?.ok, false)
    eq(gifts.calls.map((call) => call.requestId), ['own'])
  } finally { w.dispose() }
})

// ── [13] ─────────────────────────────────────────────────────────────

await check('[13] пълнота: протоколът, каналът, регистърът на зрителите и index.ts са свързани', () => {
  const read = (relative: string): string => readFileSync(resolve(serverRoot, relative), 'utf8')
  const index = read('src/index.ts')
  ok(/giftItemStore\.sendGiftItem\(senderProfileId, recipientProfileId, giftItemId, requestId, 'domino', matchId\)/.test(index), "index.ts uses the shared gift service with context 'domino' and roomId = matchId")
  ok(/case 'send_domino_gift':/.test(index), 'the shutdown classifier knows the wallet-mutating message')
  ok(/dominoMatchChannel\.isGiftImageActive\(trimmedUrl\)/.test(index), 'deleted gift images are protected while shown in Domino')
  ok(/onWatchStarted: \(connectionId, matchId\) => dominoMatchChannel\.deliverActiveGiftsTo\(connectionId, matchId\)/.test(index), 'spectators get active gifts on joining')
  const channel = read('src/games/domino/integration/dominoMatchChannel.ts')
  ok(!/finance|outbox|ledger/i.test(channel.slice(channel.indexOf('// ── Подаръци в играта ──'), channel.indexOf('Членство в текстовия чат на мача'))), 'the gift part of the channel never touches Domino finance')
  for (const file of ['src/games/domino/engine', 'src/games/domino/runtime', 'src/games/domino/store', 'src/games/domino/finance']) {
    ok(!/send_domino_gift|domino_gift_/.test(readDir(resolve(serverRoot, file))), `${file} does not know about gifts`)
  }
})

function readDir(directory: string): string {
  let text = ''
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) text += readDir(full)
    else if (entry.name.endsWith('.ts')) text += readFileSync(full, 'utf8')
  }
  return text
}

// ── [14] ─────────────────────────────────────────────────────────────

function makeProgressStore(known: Set<string>): PlayerProgressStore {
  return {
    getPublicProfile: (profileId: string) => (known.has(profileId) ? { profileId, displayName: profileId, avatarUrl: null, level: null, rankTitle: null, skillRating: null, completedGamesCount: null, wonGamesCount: null, currentRankGames: null, nextRankGames: null, gamesUntilNextRank: null, rankProgressRatio: null, averageRating: null, totalRatingsCount: null, yellowCoinsBalance: null, gender: null, galleryImages: [], likesCount: null, hasLikedByMe: null, isBlockedByMe: null } : null),
    getVisiblePublicProfile(profileId: string) { return (this as unknown as PlayerProgressStore).getPublicProfile(profileId) },
    isProfileHiddenForDeletion: () => false,
  } as unknown as PlayerProgressStore
}

await check('[14] РЕАЛНА услуга: едно удържане при повторен requestId, две при различни; баланс/блокиране без промяна; контекст „domino“, roomId = matchId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'belot-domino-gift-'))
  try {
    const dbPath = join(dir, 'gifts.sqlite')
    const db = new DatabaseSync(dbPath, { open: true })
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS profiles (profile_id TEXT PRIMARY KEY, account_id TEXT, display_name TEXT NOT NULL DEFAULT '', profile_kind TEXT NOT NULL DEFAULT 'human', status TEXT NOT NULL DEFAULT 'active', is_temporary INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS profile_wallets (profile_id TEXT PRIMARY KEY, yellow_coins_balance INTEGER NOT NULL DEFAULT 0 CHECK (yellow_coins_balance >= 0), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (profile_id) REFERENCES profiles(profile_id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS player_blocks (blocker_profile_id TEXT NOT NULL, blocked_profile_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (blocker_profile_id, blocked_profile_id));
    `)
    for (const migration of ['20260909_001_create_gift_item_catalog.sql', '20260910_001_add_gift_items_deleted_at.sql']) {
      db.exec('BEGIN;')
      db.exec(await readFile(resolve(serverRoot, 'database/migrations', migration), 'utf8'))
      db.exec('COMMIT;')
    }
    const seed = (profileId: string, balance: number): void => {
      db.exec(`INSERT OR IGNORE INTO profiles (profile_id, display_name) VALUES ('${profileId}', '${profileId}')`)
      db.exec(`INSERT OR IGNORE INTO profile_wallets (profile_id, yellow_coins_balance) VALUES ('${profileId}', ${balance})`)
    }
    seed('p1', 10_000); seed('p2', 0); seed('p3', 0); seed('poor', 500)
    db.exec(`INSERT INTO gift_items (gift_item_id, name, image_url, price, is_active, sort_order) VALUES ('g1', 'Роза', '/uploads/gift-items/rose.webp', 3000, 1, 0)`)
    db.close()
    const store = await createGiftItemStore(dbPath, makeProgressStore(new Set(['p1', 'p2', 'p3', 'poor'])))
    // Точно хукът от index.ts (същото съпоставяне на резултата).
    const hook: DominoChannelGiftsPort = {
      send: ({ senderProfileId, recipientProfileId, giftItemId, requestId, matchId }) => {
        const result = store.sendGiftItem(senderProfileId, recipientProfileId, giftItemId, requestId, 'domino', matchId)
        if (!result.ok) return { ok: false, message: result.message, ...(result.code ? { code: result.code } : {}) }
        return { ok: true, isReplay: result.isReplay, transactionId: result.transaction.transactionId, giftItemId: result.transaction.giftItemId, giftName: result.giftItem?.name ?? '', imageUrl: result.giftItem?.imageUrl ?? '', chargedPrice: result.transaction.chargedPrice, senderBalanceAfter: result.senderBalanceAfter }
      },
    }
    const world14 = world(hook)
    try {
      // Играчите на света са p1/p2 (P(i)): картите на баланс в реалната база са по същите идентификатори.
      const { matchId, connections: [c1] } = startedMatch(world14, 2) as { matchId: string; connections: [string, string] }
      const read = new DatabaseSync(dbPath, { open: true })
      const writer = new DatabaseSync(dbPath, { open: true })
      try {
      const balance = (profileId: string): number => (read.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number }).b
      const transactions = (): Array<{ context: string; room_id: string | null; sender_profile_id: string; recipient_profile_id: string; charged_price: number }> =>
        read.prepare('SELECT context, room_id, sender_profile_id, recipient_profile_id, charged_price FROM gift_item_transactions ORDER BY rowid').all() as never
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-1'))
      eq(resultOf(world14, c1!, 'real-1')?.ok, true)
      eq(balance('p1'), 7000, 'one debit of the DB price')
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-1'))
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-1'))
      eq(balance('p1'), 7000, 'the replays did not charge again')
      eq(transactions().length, 1, 'one transaction row')
      eq({ ...transactions()[0] }, { context: 'domino', room_id: matchId, sender_profile_id: 'p1', recipient_profile_id: 'p2', charged_price: 3000 })
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-2'))
      eq(balance('p1'), 4000, 'a different request id is a different gift')
      eq(transactions().length, 2)
      // блокиране в двете посоки
      writer.exec(`INSERT INTO player_blocks (blocker_profile_id, blocked_profile_id) VALUES ('p2', 'p1')`)
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-blocked'))
      eq(resultOf(world14, c1!, 'real-blocked')?.code, 'profile_blocked_viewer')
      writer.exec(`DELETE FROM player_blocks`)
      writer.exec(`INSERT INTO player_blocks (blocker_profile_id, blocked_profile_id) VALUES ('p1', 'p2')`)
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-blocked2'))
      eq(resultOf(world14, c1!, 'real-blocked2')?.code, 'profile_blocked_by_viewer')
      writer.exec(`DELETE FROM player_blocks`)
      eq(balance('p1'), 4000, 'blocked attempts did not charge')
      eq(transactions().length, 2, 'blocked attempts wrote nothing')
      // недостатъчен баланс (1000 < цена 3000)
      writer.exec(`UPDATE profile_wallets SET yellow_coins_balance = 1000 WHERE profile_id = 'p1'`)
      world14.channelSend(c1!, giftMessage(matchId, 2, 'real-poor'))
      eq(resultOf(world14, c1!, 'real-poor')?.message, 'Нямаш достатъчно жълтици.')
      eq(balance('p1'), 1000)
      eq(transactions().length, 2)
      // получателят получава жълтици? Не: подаръкът е виртуален предмет — портфейлът на получателя не се променя.
      eq(balance('p2'), 0, 'the recipient wallet is untouched')
      } finally { writer.close(); read.close() }
    } finally { world14.dispose(); store.close() }
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined) }
})

console.log(`\ncheckDominoGifts: ${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions`)
if (failedChecks > 0) process.exit(1)
