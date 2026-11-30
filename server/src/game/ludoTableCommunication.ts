// Етап 7: текстов чат в чакалнята и VIP гласов чат в „Не се сърди човече“.
//
// Тънък слой над ОБЩИТЕ услуги (tableChatService и voiceChatService в
// index.ts) — без нов регистър, лимит или LiveKit. Само съобщава авторитетните
// промени на стаята/мача и отговаря на адаптерите им от същото състояние:
//
//  - Текстовият чат е САМО в чакащата стая (ludoRoomsStore). След старта
//    стаята вече не съществува → няма членство → сървърът отказва (not_member);
//    историята на чата приключва, когато стаята излезе от чакалнята.
//  - Гласът е една и съща гласова маса в чакалнята и в мача (voiceTableId в
//    стаята, после в записа на мача — оцелява рестарт). Право на глас имат
//    реалните участници; поетият от бота (прекъсната връзка) остава участник;
//    напусналият (leftColors) губи правото; край на мача → масата се освобождава.
//  - Чакащите стаи не се възстановяват след рестарт → гласовите им маси не се
//    изброяват и общата услуга ги освобождава при своя boot.
//
// Всяко извикване на гласа е защитено — грешка в чата/гласа никога не спира
// играта, старта, уреждането или изплащането.

import type { LudoRoom } from './ludoRoomsStore.js'

export type LudoVoiceHooks = {
  reserve: (profileId: string) => { ok: true; voiceTableId: string } | { ok: false; message: string }
  abortReservation: (voiceTableId: string) => void
  attachWaitingTable: (voiceTableId: string, roomId: string, creatorProfileId: string) => void
  memberSeated: (voiceTableId: string, profileId: string) => void
  memberRemoved: (voiceTableId: string, profileId: string, reason: 'left_waiting_room' | 'kicked' | 'permanently_left') => void
  waitingEnded: (voiceTableId: string, reason: 'waiting_room_closed' | 'waiting_room_expired' | 'waiting_room_empty') => void
  matchStarted: (voiceTableId: string, matchId: string) => void
  matchRemoved: (voiceTableId: string) => void
  /** Само четене: решението за говорене преди включване (към самия участник). */
  describeSpeak?: (voiceTableId: string, profileId: string) => LudoVoiceSpeak | null
}

export type LudoVoiceSpeak = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }

/** Мястото на профила спрямо гласовата маса (формата на VoiceSeatLookup от voiceChatService). */
export type LudoVoiceSeat =
  | { relation: 'player'; permanentlyLeft: boolean; seatConnectionId: string | null }
  | { relation: 'none' }

/** Минималният изглед на мача, нужен на чата/гласа (от ludoMatchRuntime). */
export type LudoCommunicationMatch = {
  matchId: string
  voiceTableId?: string
  players: ReadonlyArray<{ profileId: string; color: string }>
  state: { status: string; leftColors: readonly string[] }
}

export type LudoRoomRemovedReason = 'started' | 'expired' | 'empty'

export function createLudoTableCommunication(deps: {
  voice?: LudoVoiceHooks
  getRoomById: (roomId: string) => LudoRoom | null
  getRoomByConnectionId: (connectionId: string) => LudoRoom | null
  getMatch: (matchId: string) => LudoCommunicationMatch | undefined
  /** Живата връзка на профила (една на профил — по-старите се изместват). */
  liveConnectionIdOf: (profileId: string) => string | null
  /** Историята на текстовия чат на стаята приключва (tableChat.clearTable). */
  onTableChatEnded: (roomId: string) => void
  onError: (cause: unknown) => void
}) {
  /** Текущите мачове с глас: участниците с право на глас (за разликата при напускане). */
  const matchVoiceMembers = new Map<string, { voiceTableId: string; members: Set<string> }>()

  function voiceCall(action: (voice: LudoVoiceHooks) => void): void {
    if (!deps.voice) return
    try { action(deps.voice) } catch (cause) { deps.onError(cause) }
  }

  function activeMatchProfileIds(match: LudoCommunicationMatch): Set<string> {
    return new Set(match.players.filter((player) => !match.state.leftColors.includes(player.color)).map((player) => player.profileId))
  }

  return {
    // ── Създаване: гласовата маса се резервира АТОМАРНО преди стаята ──
    /** Общият лимит и правата са в voiceChatService; без услуга → отказ (стаята не се създава). */
    reserveVoice(profileId: string): { ok: true; voiceTableId: string } | { ok: false; message: string } {
      if (!deps.voice) return { ok: false, message: 'Гласовият чат не е достъпен за тази игра.' }
      try {
        return deps.voice.reserve(profileId)
      } catch (cause) {
        deps.onError(cause)
        return { ok: false, message: 'Гласовият чат временно не е наличен. Можете да създадете масата без гласов чат.' }
      }
    },
    /** Неуспешно създаване → резервираният слот не остава зает. */
    abortVoice(voiceTableId: string): void {
      voiceCall((voice) => voice.abortReservation(voiceTableId))
    },
    roomCreated(room: LudoRoom): void {
      const voiceTableId = room.voiceTableId
      if (voiceTableId) voiceCall((voice) => voice.attachWaitingTable(voiceTableId, room.id, room.hostProfileId))
    },

    // ── Чакалнята ──
    memberJoined(room: LudoRoom, profileId: string): void {
      const voiceTableId = room.voiceTableId
      if (voiceTableId) voiceCall((voice) => voice.memberSeated(voiceTableId, profileId))
    },
    memberLeft(room: LudoRoom, profileId: string, reason: 'left_waiting_room' | 'kicked'): void {
      const voiceTableId = room.voiceTableId
      if (voiceTableId) voiceCall((voice) => voice.memberRemoved(voiceTableId, profileId, reason))
    },
    /**
     * Стаята излезе от чакалнята. Чатът приключва винаги (след старта няма
     * текстов чат). Гласът: при старт продължава в мача (matchStarted);
     * изтекла/празна стая → масата се освобождава.
     */
    roomRemoved(room: LudoRoom, reason: LudoRoomRemovedReason): void {
      try { deps.onTableChatEnded(room.id) } catch (cause) { deps.onError(cause) }
      const voiceTableId = room.voiceTableId
      if (!voiceTableId || reason === 'started') return
      voiceCall((voice) => voice.waitingEnded(voiceTableId, reason === 'expired' ? 'waiting_room_expired' : 'waiting_room_empty'))
    },

    // ── Мачът ──
    /** Същата гласова маса продължава в мача (без второ резервиране). */
    matchStarted(room: LudoRoom, matchId: string): void {
      const voiceTableId = room.voiceTableId
      if (!voiceTableId) return
      matchVoiceMembers.set(matchId, { voiceTableId, members: new Set(room.players.map((player) => player.profileId)) })
      voiceCall((voice) => voice.matchStarted(voiceTableId, matchId))
    },
    /** Всеки snapshot на мача: напуснал → губи гласа; край → масата се освобождава. */
    matchChanged(match: LudoCommunicationMatch): void {
      const tracked = matchVoiceMembers.get(match.matchId)
      if (!tracked) return
      const { voiceTableId } = tracked
      if (match.state.status === 'finished') {
        matchVoiceMembers.delete(match.matchId)
        voiceCall((voice) => voice.matchRemoved(voiceTableId))
        return
      }
      const next = activeMatchProfileIds(match)
      for (const profileId of tracked.members) {
        if (!next.has(profileId)) voiceCall((voice) => voice.memberRemoved(voiceTableId, profileId, 'permanently_left'))
      }
      tracked.members = next
    },
    /** Boot: възстановен мач с глас (без събития — общата услуга сверява при своя boot). */
    matchRestored(match: LudoCommunicationMatch): void {
      if (!match.voiceTableId || match.state.status === 'finished') return
      matchVoiceMembers.set(match.matchId, { voiceTableId: match.voiceTableId, members: activeMatchProfileIds(match) })
    },

    // ── Адаптерите на общите услуги (index.ts) ──
    /** Текстовият чат: само седнал участник в чакаща стая, чиято връзка е текущата. */
    findChatMembership(connectionId: string): { tableId: string; member: { profileId: string; displayName: string }; recipientConnectionIds: string[] } | null {
      try {
        const room = deps.getRoomByConnectionId(connectionId)
        const player = room?.players.find((candidate) => candidate.connectionId === connectionId)
        if (!room || !player) return null
        return {
          tableId: room.id,
          member: { profileId: player.profileId, displayName: player.displayName },
          recipientConnectionIds: room.players.map((candidate) => candidate.connectionId),
        }
      } catch (cause) { deps.onError(cause); return null }
    },
    /** Гласът: чакалнята (стаята) и мачът са с една и съща гласова маса. */
    resolveVoiceSeat(profileId: string, table: { voiceTableId: string; phase: string; privateRoomId: string | null; serverRoomId: string | null }): LudoVoiceSeat {
      try {
        if (table.phase === 'waiting') {
          const room = table.privateRoomId ? deps.getRoomById(table.privateRoomId) : null
          if (!room || room.voiceTableId !== table.voiceTableId) return { relation: 'none' }
          if (!room.players.some((player) => player.profileId === profileId)) return { relation: 'none' }
          return { relation: 'player', permanentlyLeft: false, seatConnectionId: deps.liveConnectionIdOf(profileId) }
        }
        const match = table.serverRoomId ? deps.getMatch(table.serverRoomId) : undefined
        if (!match || match.voiceTableId !== table.voiceTableId || match.state.status === 'finished') return { relation: 'none' }
        const player = match.players.find((candidate) => candidate.profileId === profileId)
        if (!player) return { relation: 'none' }
        if (match.state.leftColors.includes(player.color)) return { relation: 'player', permanentlyLeft: true, seatConnectionId: null }
        return { relation: 'player', permanentlyLeft: false, seatConnectionId: deps.liveConnectionIdOf(profileId) }
      } catch (cause) { deps.onError(cause); return { relation: 'none' } }
    },
    /** Гласът след рестарт: само текущите мачове с глас (чакащите стаи не се възстановяват). */
    listVoiceRestoredTables(): Array<{ phase: 'in_game'; roomId: string; voiceTableId: string; activeProfileIds: string[] }> {
      return [...matchVoiceMembers].map(([matchId, tracked]) => ({ phase: 'in_game' as const, roomId: matchId, voiceTableId: tracked.voiceTableId, activeProfileIds: [...tracked.members] }))
    },
    /** voiceTableId за ТОЗИ участник в чакащата стая (само седнал участник). */
    roomVoiceTableIdFor(room: LudoRoom, profileId: string | null): string | null {
      if (!room.voiceTableId || profileId === null || !room.players.some((player) => player.profileId === profileId)) return null
      return room.voiceTableId
    },
    /** voiceTableId за ТОЗИ участник в мача (активен, не напуснал; не приключил мач). */
    matchVoiceTableIdFor(match: LudoCommunicationMatch, profileId: string): string | null {
      if (!match.voiceTableId || match.state.status === 'finished') return null
      const player = match.players.find((candidate) => candidate.profileId === profileId)
      if (!player || match.state.leftColors.includes(player.color)) return null
      return match.voiceTableId
    },
    describeSpeak(voiceTableId: string, profileId: string): LudoVoiceSpeak | null {
      if (!deps.voice?.describeSpeak) return null
      try { return deps.voice.describeSpeak(voiceTableId, profileId) } catch (cause) { deps.onError(cause); return null }
    },
  }
}

export type LudoTableCommunication = ReturnType<typeof createLudoTableCommunication>
