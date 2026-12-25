/**
 * Общ тестов стенд на Етап 5Б на Домино (фалшив часовник, хранилище с подменени зависимости, помощници за маси). Не е проверка сам по себе си.
 * Ползва се от checkDominoTablesStage5B.ts и checkTableInviteAdapterStage5B.ts. Без реален часовник, без мрежа, без база.
 */
import {
  createDominoWaitingRoomsStore,
  parseDominoTableRequest,
  type DominoParticipationCheck,
  type DominoParticipationInput,
  type DominoTableRequest,
  type DominoVoicePort,
  type DominoVoiceReservation,
  type DominoWaitingRoom,
  type DominoWaitingRoomEvent,
  type DominoWaitingRoomLimits,
} from '../src/games/domino/tables/index.js'

// ── Фалшив часовник ─────────────────────────────────────────────────────────

export function createClock(start = 1_700_000_000_000) {
  let now = start
  let seq = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  const earliestDue = (limit: number): [number, { at: number; callback: () => void }] | undefined =>
    [...timers.entries()].filter(([, timer]) => timer.at <= limit).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
  const guard = (() => { let steps = 0; return () => { steps += 1; if (steps > 100_000) throw new Error('timer storm: a timer keeps rescheduling itself without time passing') } })()
  const runDue = (): void => {
    for (;;) {
      const due = earliestDue(now)
      if (due === undefined) return
      guard()
      timers.delete(due[0])
      due[1].callback()
    }
  }
  return {
    now: (): number => now,
    schedule: (callback: () => void, delayMs: number): (() => void) => {
      const id = (seq += 1)
      timers.set(id, { at: now + Math.max(0, delayMs), callback })
      return () => { timers.delete(id) }
    },
    /** Времето тече, таймерите се изпълняват в реда на срока. */
    advance(ms: number): void {
      const target = now + ms
      for (;;) {
        const due = earliestDue(target)
        if (due === undefined) break
        now = Math.max(now, due[1].at)
        runDue()
      }
      now = target
      runDue()
    },
    /** Времето минава, но таймерите закъсняват (не се изпълняват) — закъснял таймер. */
    jump(ms: number): void { now += ms },
    runDue,
    /** Изпълнява най-ранния таймер независимо от часа (ранно задействан таймер). */
    fireEarliest(): boolean {
      const first = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (first === undefined) return false
      timers.delete(first[0])
      first[1].callback()
      return true
    },
    pending: (): number => timers.size,
  }
}

// ── Стенд ───────────────────────────────────────────────────────────────────

export function describeEvent(event: DominoWaitingRoomEvent): string {
  switch (event.type) {
    case 'room_created': return `created:${event.room.creatorProfileId}`
    case 'member_joined': return `joined:${event.member.profileId}`
    case 'member_left': return `left:${event.member.profileId}:${event.reason}${event.cause === undefined ? '' : `:${event.cause}`}`
    case 'room_closed': return `closed:${event.reason}`
    case 'start_state_changed': return `start:${event.from}>${event.to}`
  }
}

export type Ctx = ReturnType<typeof makeCtx>

export function makeCtx(options: { paid?: boolean; limits?: Partial<DominoWaitingRoomLimits>; open?: boolean; voice?: boolean; voicePort?: DominoVoicePort } = {}) {
  const clock = createClock()
  const events: DominoWaitingRoomEvent[] = []
  const errors: unknown[] = []
  const calls: string[] = []
  const state = {
    open: options.open !== false,
    /** Шевът на Етап 5А (само в тестове): undefined → продукционната преграда (затворена до Етап 6). Хранилището го чете при всяко използване, затова тестът може да го затвори, след като масата вече съществува. */
    paid: options.paid === false ? (undefined as boolean | undefined) : true,
    verdict: (_input: DominoParticipationInput): ReturnType<DominoParticipationCheck> => ({ ok: true }),
    listener: undefined as ((event: DominoWaitingRoomEvent) => void) | undefined,
  }
  // Фалшив порт към гласовата услуга (Етап 5Г): записва всяко извикване; режимът задава поведението му.
  const voiceState = {
    mode: 'ok' as 'ok' | 'refuse' | 'throw' | 'bad-id' | 'bad-shape',
    nextId: undefined as string | undefined,
    abortThrows: false,
    reserved: [] as string[],
    aborted: [] as string[],
  }
  let voiceSeq = 0
  const voicePort: DominoVoicePort = {
    reserve: (profileId): DominoVoiceReservation => {
      voiceState.reserved.push(profileId)
      switch (voiceState.mode) {
        case 'refuse': return { ok: false, message: 'Гласовите маси са заети.', voiceCode: 'voice_chat_capacity_reached' }
        case 'throw': throw new Error('voice reserve exploded')
        case 'bad-id': return { ok: true, voiceTableId: 'v'.repeat(129) }
        case 'bad-shape': return null as unknown as DominoVoiceReservation
        default: { const id = voiceState.nextId ?? `v${(voiceSeq += 1)}`; voiceState.nextId = undefined; return { ok: true, voiceTableId: id } }
      }
    },
    abort: (voiceTableId) => { voiceState.aborted.push(voiceTableId); if (voiceState.abortThrows) throw new Error('voice abort exploded') },
  }
  let seq = 0
  const store = createDominoWaitingRoomsStore({
    clock,
    createId: () => `id${(seq += 1)}`,
    isAdmissionOpen: () => state.open,
    checkParticipation: (input) => { calls.push(`check:${input.profileId}:${input.entryFee}`); return state.verdict(input) },
    onEvent: (event) => { events.push(event); state.listener?.(event) },
    onError: (error) => { errors.push(error) },
    ...(options.voice === false ? {} : { voice: options.voicePort ?? voicePort }),
    get paidMatchesAvailable(): boolean | undefined { return state.paid },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
  return {
    store, clock, events, errors, calls, state, voice: voiceState,
    take(): string[] { const out = events.map(describeEvent); events.length = 0; return out },
  }
}

export const P = (i: number): string => `p${i}`
export const C = (i: number): string => `c${i}`

export function request(extra: Record<string, unknown> = {}): DominoTableRequest {
  const parsed = parseDominoTableRequest({ capacity: 2, entryFee: 5000, startMode: 'manual', waitMinutes: 15, ...extra })
  if (!parsed.ok) throw new Error(`bad test request ${JSON.stringify(extra)}: ${parsed.code}`)
  return parsed.request
}

/** `voiceTableId` (по избор) — идентификаторът, който фалшивият гласов порт връща при следващата резервация (резервацията е вътре в хранилището от Етап 5Г). */
export function create(ctx: Ctx, i: number, extra: Record<string, unknown> = {}, voiceTableId?: string) {
  if (voiceTableId !== undefined) ctx.voice.nextId = voiceTableId
  return ctx.store.createRoom({ connectionId: C(i), profileId: P(i), displayName: `Player ${i}`, avatarUrl: null, request: request(extra) })
}

export function join(ctx: Ctx, roomId: string, i: number, connection: string = C(i)) {
  return ctx.store.joinRoom({ roomId, connectionId: connection, profileId: P(i), displayName: `Player ${i}`, avatarUrl: null })
}

/** Маса с създател p1; останалите места се заемат от p2…; връща id и последния резултат. Неуспешно създаване е грешка на теста. */
export function table(ctx: Ctx, extra: Record<string, unknown>, seated: number): { id: string; last: ReturnType<typeof join> | null } {
  const created = create(ctx, 1, extra)
  if (!created.ok) throw new Error(`table(): the creator was refused: ${created.code}`)
  const id = created.room.id
  let last: ReturnType<typeof join> | null = null
  for (let i = 2; i <= seated; i += 1) last = join(ctx, id, i)
  return { id, last }
}

export const memberIds = (room: DominoWaitingRoom | null): string[] => (room === null ? [] : room.members.map((member) => member.profileId))
