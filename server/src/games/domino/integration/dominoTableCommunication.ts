// Домино — гласов чат на масата (Етап 5Г). Тънък слой над ОБЩАТА гласова услуга (voiceChatService в index.ts): без нов регистър, лимит, LiveKit или VIP проверка.
//
// Принцип (38.6): Домино НЕ добавя собствена VIP проверка. Правилата („VIP ограничения за общуване“, режим, бан, мют, общият лимит на гласовите маси за всички игри, временното право `open`,
// което никога не се записва като придобито) са в общата услуга и се наследяват само защото Домино (а) резервира САМО през `reserveVoiceTable({ gameId: 'domino' })`, (б) има коректен адаптер
// (`resolveVoiceSeat`) и (в) съобщава авторитетните промени на масата/мача. Този модул само превежда потока известия на хранилището на масите в куки към гласовата услуга.
//
// Жизнен цикъл на гласовата маса (всяка стъпка е ТОЧНО веднъж — следи се в `tracked`):
//   reserved ──room_created──▶ waiting ──room_closed(started)──▶ match ──matchRemoved──▶ освободена
//       │                         │
//       └─ abort (неуспешно       └─ изход на създателя / изтичане → waitingEnded → освободена
//          създаване)                (изход/премахване на ДРУГ участник → само memberRemoved)
//   Освобождаване винаги става през `tracked`: втори опит (или опит за непроследена маса) се игнорира — „точно веднъж“.
//
// Предаване чакалня → мач (Етап 5Д): хранилището емитира `room_closed('started')` САМО от `finalizeStart` (т.е. след доказан COMMIT на мача); снимката носи `voiceTableId`, `startMatchId` и пълния
// състав. Затова гласовата маса минава в мача в СЪЩАТА синхронна стъпка (`onMatchStarted(voiceTableId, matchId)` — същият ред, без второ резервиране, без освобождаване между двете):
// участниците не прекъсват; страницата с гласа остава със същия `clientInstanceId`. Предпоставка за 5Д: мачът е регистриран в runtime ПРЕДИ `finalizeStart` (иначе `resolveVoiceSeat` отказва — fail-closed);
// идентификаторът се записва в настройките на мача (`dominoVoiceTableSettings(claim.voiceTableId)`), за да оцелее рестарт.
//
// Край на мача: докато мачът не е „removed“, масата остава (като Белот: финалният екран с резултата е с глас; `isAtMatchEnd` обединява ротациите при напускане). 5Д вика `matchRemoved`,
// когато приключилият мач се премахва; при рестарт приключил мач не се възстановява и общото `boot()` освобождава масата. Чакащите маси не се възстановяват (решение 27.10) — и гласът им се освобождава при `boot()`.
//
// Всяко извикване на гласа е защитено — грешка в гласа никога не спира масата, старта или играта.

import type { DominoVoicePort, DominoVoiceReservation, DominoWaitingRoom, DominoWaitingRoomEvent } from '../tables/dominoWaitingRoomsStore.js'

/** Решението за говорене преди включване (към самия участник); формата на `describeSpeakPreview` на общата услуга. */
export type DominoVoiceSpeak = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }

/** Куките към общата гласова услуга (index.ts ги свързва към `voiceChatService`). */
export type DominoVoiceHooks = {
  reserve: (profileId: string) => DominoVoiceReservation
  abortReservation: (voiceTableId: string) => void
  attachWaitingTable: (voiceTableId: string, roomId: string, creatorProfileId: string) => void
  memberSeated: (voiceTableId: string, profileId: string) => void
  memberRemoved: (voiceTableId: string, profileId: string, reason: 'left_waiting_room' | 'kicked' | 'permanently_left') => void
  waitingEnded: (voiceTableId: string, reason: 'waiting_room_closed' | 'waiting_room_expired' | 'waiting_room_empty') => void
  matchStarted: (voiceTableId: string, matchId: string) => void
  matchRemoved: (voiceTableId: string) => void
  /** Само четене: решението за говорене преди включване (към самия участник). */
  describeSpeak?: (voiceTableId: string, profileId: string) => DominoVoiceSpeak | null
}

/** Мястото на профила спрямо гласовата маса (формата на `VoiceSeatLookup` от общата услуга). */
export type DominoVoiceSeat =
  | { relation: 'player'; permanentlyLeft: boolean; seatConnectionId: string | null }
  | { relation: 'none' }

/**
 * Минималният изглед на мача, нужен на гласа (структурно подмножество на `DominoMatchState` — доказва се при компилация в проверката на 5Г). Участник, чийто мач е поет от бот
 * (`control: 'bot'`, статус 'active'), остава участник и пази гласа; доброволно напусналият ('leaving') и отпадналият ('eliminated') са окончателно напуснали.
 */
export type DominoCommunicationMatch = {
  matchId: string
  /** Гласовата маса на мача (от настройките на масата — `readDominoVoiceTableId`); липсва → мач без глас. */
  voiceTableId?: string | null
  state: {
    playerOrder: readonly string[]
    statuses: Readonly<Record<string, 'active' | 'leaving' | 'eliminated'>>
    phase: 'round-active' | 'round-pause' | 'finished'
  }
}

/** Данните за седнал участник: гласовата маса и решението за говорене (поканата за включване на микрофона — по същия механизъм като в останалите игри). */
export type DominoRoomVoiceView = { voiceTableId: string; voiceSpeak: DominoVoiceSpeak | null }

type Tracked =
  | { phase: 'reserved' }
  | { phase: 'waiting'; roomId: string }
  | { phase: 'match'; matchId: string; members: Set<string>; finished: boolean }

export type DominoTableCommunicationDeps = {
  /** Липсва → без гласови маси за Домино (резервацията се отказва; нищо друго не се променя). */
  voice?: DominoVoiceHooks
  getRoomById: (roomId: string) => DominoWaitingRoom | null
  /** Мачът по идентификатор (runtime на 5Д); до 5Д — винаги `undefined`. */
  getMatch: (matchId: string) => DominoCommunicationMatch | undefined
  /** Живата връзка на профила (една на профил — по-старите се изместват); за седналите в мач. */
  liveConnectionIdOf: (profileId: string) => string | null
  /** Достъпът на профила до Домино (флаг + роля): седнал в чакалня без достъп не използва гласа (като чата); липсва → проверка няма. */
  canProfileAccess?: (profileId: string) => boolean
  onError: (cause: unknown) => void
}

const VOICE_UNAVAILABLE_MESSAGE = 'Гласовият чат не е достъпен за тази игра.'
const VOICE_FAILED_MESSAGE = 'Гласовият чат временно не е наличен. Можете да създадете масата без гласов чат.'

export function createDominoTableCommunication(deps: DominoTableCommunicationDeps) {
  /** voiceTableId → къде е в жизнения цикъл. Освободена маса не е тук — оттам идва „точно веднъж“. */
  const tracked = new Map<string, Tracked>()
  /** matchId → voiceTableId (за мачовете с глас). */
  const matchVoice = new Map<string, string>()

  function report(cause: unknown): void {
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function voiceCall(action: (voice: DominoVoiceHooks) => void): void {
    if (deps.voice === undefined) return
    try { action(deps.voice) } catch (cause) { report(cause) }
  }

  // ── Резервация (порт на хранилището) ──
  function reserveVoice(profileId: string): DominoVoiceReservation {
    if (deps.voice === undefined) return { ok: false, message: VOICE_UNAVAILABLE_MESSAGE, voiceCode: 'voice_chat_unavailable' }
    let verdict: DominoVoiceReservation
    try {
      verdict = deps.voice.reserve(profileId)
    } catch (cause) {
      report(cause)
      return { ok: false, message: VOICE_FAILED_MESSAGE, voiceCode: 'voice_chat_unavailable' }
    }
    if (verdict.ok) {
      if (tracked.has(verdict.voiceTableId)) {
        // Невъзможно при нормална услуга: идентификаторът вече е жив. Не се презаписва — отказ и без освобождаване на чужда маса.
        report(new Error('domino voice: the reserved voiceTableId is already tracked'))
        return { ok: false, message: VOICE_FAILED_MESSAGE, voiceCode: 'voice_chat_unavailable' }
      }
      tracked.set(verdict.voiceTableId, { phase: 'reserved' })
    }
    return verdict
  }
  /** Връща резервация, която не е станала маса. Само от състояние 'reserved' и само веднъж. */
  function abortVoice(voiceTableId: string): void {
    const entry = tracked.get(voiceTableId)
    if (entry?.phase !== 'reserved') return
    tracked.delete(voiceTableId)
    voiceCall((voice) => voice.abortReservation(voiceTableId))
  }

  function releaseWaiting(voiceTableId: string, reason: 'waiting_room_closed' | 'waiting_room_expired'): void {
    const entry = tracked.get(voiceTableId)
    if (entry?.phase !== 'waiting') return
    tracked.delete(voiceTableId)
    voiceCall((voice) => voice.waitingEnded(voiceTableId, reason))
  }

  // ── Поток известия от хранилището на масите ──
  function onStoreEvent(event: DominoWaitingRoomEvent): void {
    const room = event.room
    const voiceTableId = room.voiceTableId
    if (voiceTableId === null) return
    switch (event.type) {
      case 'room_created': {
        const entry = tracked.get(voiceTableId)
        if (entry?.phase !== 'reserved') { report(new Error('domino voice: a room was created with a voiceTableId that is not a live reservation')); return }
        tracked.set(voiceTableId, { phase: 'waiting', roomId: room.id })
        voiceCall((voice) => voice.attachWaitingTable(voiceTableId, room.id, room.creatorProfileId))
        return
      }
      case 'member_joined': {
        if (tracked.get(voiceTableId)?.phase !== 'waiting') return
        voiceCall((voice) => voice.memberSeated(voiceTableId, event.member.profileId))
        return
      }
      case 'member_left': {
        if (tracked.get(voiceTableId)?.phase !== 'waiting') return
        // Закриването на масата: участниците излизат с 'room_closed', а създателят (при собствено напускане) с неговата причина — но масата ще бъде освободена цялата (room_closed следва).
        // Снимката при закриване е пълният състав (вкл. напусналия); при обикновено напускане напусналият вече не е в нея.
        if (event.reason === 'room_closed' || room.members.some((member) => member.profileId === event.member.profileId)) return
        const reason = event.reason === 'removed' ? 'kicked' : 'left_waiting_room'
        voiceCall((voice) => voice.memberRemoved(voiceTableId, event.member.profileId, reason))
        return
      }
      case 'room_closed': {
        if (event.reason === 'started') {
          handOver(room, voiceTableId)
          return
        }
        releaseWaiting(voiceTableId, event.reason === 'expired' ? 'waiting_room_expired' : 'waiting_room_closed')
        return
      }
      case 'start_state_changed':
        return
    }
  }

  /** Чакалня → мач: същата гласова маса, същата стъпка, без второ резервиране и без прекъсване. */
  function handOver(room: DominoWaitingRoom, voiceTableId: string): void {
    const entry = tracked.get(voiceTableId)
    if (entry?.phase !== 'waiting') return
    const matchId = room.startMatchId
    if (matchId === null) {
      // Невъзможно (затваряне с причина 'started' винаги е от доказана претенция): не оставяме маса без мач — освобождаваме я точно веднъж.
      report(new Error('domino voice: the room was closed as started without a match id'))
      releaseWaiting(voiceTableId, 'waiting_room_closed')
      return
    }
    tracked.set(voiceTableId, { phase: 'match', matchId, members: new Set(room.members.map((member) => member.profileId)), finished: false })
    matchVoice.set(matchId, voiceTableId)
    voiceCall((voice) => voice.matchStarted(voiceTableId, matchId))
  }

  // ── Мачът (5Д вика; тук е договорът) ──
  const activeMembers = (match: DominoCommunicationMatch): Set<string> =>
    new Set(match.state.playerOrder.filter((profileId) => match.state.statuses[profileId] === 'active'))

  /** Всеки приет преход на мача: напуснал/отпаднал губи гласа; приключил мач остава с глас до `matchRemoved`. */
  function matchChanged(match: DominoCommunicationMatch): void {
    const voiceTableId = matchVoice.get(match.matchId)
    const entry = voiceTableId === undefined ? undefined : tracked.get(voiceTableId)
    if (voiceTableId === undefined || entry?.phase !== 'match') return
    if (match.state.phase === 'finished') entry.finished = true
    const next = activeMembers(match)
    for (const profileId of entry.members) {
      if (!next.has(profileId)) voiceCall((voice) => voice.memberRemoved(voiceTableId, profileId, 'permanently_left'))
    }
    entry.members = next
  }

  /** Мачът е премахнат окончателно (5Д) → гласовата маса се освобождава точно веднъж. */
  function matchRemoved(matchId: string): void {
    const voiceTableId = matchVoice.get(matchId)
    if (voiceTableId === undefined) return
    matchVoice.delete(matchId)
    const entry = tracked.get(voiceTableId)
    if (entry?.phase !== 'match') return
    tracked.delete(voiceTableId)
    voiceCall((voice) => voice.matchRemoved(voiceTableId))
  }

  /** Boot: възстановен мач с глас (без събития — общата услуга сверява при своя boot). Приключил/без глас мач не се регистрира. */
  function matchRestored(match: DominoCommunicationMatch): void {
    const voiceTableId = match.voiceTableId
    if (typeof voiceTableId !== 'string' || voiceTableId.length === 0 || match.state.phase === 'finished') return
    if (tracked.has(voiceTableId)) return
    tracked.set(voiceTableId, { phase: 'match', matchId: match.matchId, members: activeMembers(match), finished: false })
    matchVoice.set(match.matchId, voiceTableId)
  }

  // ── Адаптерът към общата гласова услуга ──
  function resolveVoiceSeat(profileId: string, table: { voiceTableId: string; phase: string; privateRoomId: string | null; serverRoomId: string | null }): DominoVoiceSeat {
    try {
      if (table.phase === 'waiting') {
        const room = table.privateRoomId === null ? null : deps.getRoomById(table.privateRoomId)
        if (room === null || room.voiceTableId !== table.voiceTableId) return { relation: 'none' }
        const member = room.members.find((candidate) => candidate.profileId === profileId)
        if (member === undefined) return { relation: 'none' }
        // Седнал без достъп до Домино (флагът е изключен/ролята е отнета) не ползва гласа — като текстовия чат; мястото му остава до края на срока.
        if (deps.canProfileAccess !== undefined && !deps.canProfileAccess(profileId)) return { relation: 'none' }
        return { relation: 'player', permanentlyLeft: false, seatConnectionId: member.connectionId }
      }
      const match = table.serverRoomId === null ? undefined : deps.getMatch(table.serverRoomId)
      if (match === undefined || match.voiceTableId !== table.voiceTableId) return { relation: 'none' }
      if (!match.state.playerOrder.includes(profileId)) return { relation: 'none' }
      if (match.state.statuses[profileId] !== 'active') return { relation: 'player', permanentlyLeft: true, seatConnectionId: null }
      return { relation: 'player', permanentlyLeft: false, seatConnectionId: deps.liveConnectionIdOf(profileId) }
    } catch (cause) {
      report(cause)
      return { relation: 'none' }
    }
  }

  /** Финалният екран на мача: напусканията тук идват едно след друго и ротациите се обединяват. */
  function isAtMatchEnd(table: { voiceTableId: string; serverRoomId: string | null }): boolean {
    try {
      const match = table.serverRoomId === null ? undefined : deps.getMatch(table.serverRoomId)
      return match !== undefined && match.voiceTableId === table.voiceTableId && match.state.phase === 'finished'
    } catch (cause) {
      report(cause)
      return false
    }
  }

  /** Гласът след рестарт: само мачовете с глас, които не са приключили (чакащите маси не се възстановяват). */
  function listVoiceRestoredTables(): Array<{ phase: 'in_game'; roomId: string; voiceTableId: string; activeProfileIds: string[] }> {
    const restored: Array<{ phase: 'in_game'; roomId: string; voiceTableId: string; activeProfileIds: string[] }> = []
    for (const [voiceTableId, entry] of tracked) {
      if (entry.phase === 'match' && !entry.finished) restored.push({ phase: 'in_game', roomId: entry.matchId, voiceTableId, activeProfileIds: [...entry.members] })
    }
    return restored
  }

  // ── Изгледи към клиента ──
  function describeSpeak(voiceTableId: string, profileId: string): DominoVoiceSpeak | null {
    if (deps.voice?.describeSpeak === undefined) return null
    try { return deps.voice.describeSpeak(voiceTableId, profileId) } catch (cause) { report(cause); return null }
  }
  /** Гласовата маса и решението за говорене — САМО за седнал участник в чакащата маса (никога в публичния списък). */
  function roomVoiceFor(room: DominoWaitingRoom, profileId: string): DominoRoomVoiceView | null {
    const voiceTableId = room.voiceTableId
    if (voiceTableId === null || !room.members.some((member) => member.profileId === profileId)) return null
    return { voiceTableId, voiceSpeak: describeSpeak(voiceTableId, profileId) }
  }
  /** Гласовата маса за ТОЗИ участник в мача (активен участник; приключил мач — докато масата не е освободена). */
  function matchVoiceTableIdFor(match: DominoCommunicationMatch, profileId: string): string | null {
    const voiceTableId = match.voiceTableId
    if (typeof voiceTableId !== 'string' || tracked.get(voiceTableId)?.phase !== 'match') return null
    return match.state.playerOrder.includes(profileId) && match.state.statuses[profileId] === 'active' ? voiceTableId : null
  }

  const storePort: DominoVoicePort = { reserve: reserveVoice, abort: abortVoice }

  return {
    /** Портът за хранилището на масите (`createDominoWaitingRoomsStore({ voice })`). */
    storePort,
    reserveVoice,
    abortVoice,
    onStoreEvent,
    roomVoiceFor,
    matchChanged,
    matchRemoved,
    matchRestored,
    matchVoiceTableIdFor,
    resolveVoiceSeat,
    isAtMatchEnd,
    listVoiceRestoredTables,
    describeSpeak,
    /** Броячи за диагностика и тестове за течове: резервации, чакащи маси, мачове (вкл. приключили, чакащи премахване). */
    stats: () => {
      let reserved = 0
      let waiting = 0
      let matches = 0
      let finishedMatches = 0
      for (const entry of tracked.values()) {
        if (entry.phase === 'reserved') reserved += 1
        else if (entry.phase === 'waiting') waiting += 1
        else { matches += 1; if (entry.finished) finishedMatches += 1 }
      }
      return { reserved, waiting, matches, finishedMatches, matchIndex: matchVoice.size }
    },
  }
}

export type DominoTableCommunication = ReturnType<typeof createDominoTableCommunication>

