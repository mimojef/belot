// Край на мач на „Човече“ — състояния и повторни опити (net-recovery S1Б; ARCHITECTURE A§8.1).
//
// `ludo_match_not_found` за монтиран мач НЕ означава „приключила“. Тази машина решава какво се знае:
//   • `ended_confirmed` — само при B3 отговор `ended` или (без B3) при `ludo_games_list`, който показва мача във `finished`;
//   • `active`          — B3 казва `active`: мачът тече → нов resync (никога „приключила“);
//   • `left`            — заявителят вече не участва в още течащия мач (нито „приключила“);
//   • `unresolved`      — всичко останало (`pending`, `unknown`, липсва, таймаут, мълчание, неуспешна заявка).
//                         Повторни опити 1, 2, 4, 8 s (до 5 опита), после терминално „final“ до ръчен нов опит.
//
// Модулът е чист: без DOM и без импорти от игри; заявките, часовникът и таймерите се подават отвън. Отговор, който
// не отговаря на текущия matchId/опит (остарял), се игнорира.

export type LudoEndResolveState = 'idle' | 'checking' | 'active' | 'ended_confirmed' | 'unresolved' | 'left'

export type LudoMatchStatusReply = {
  matchId: string
  state: 'active' | 'left' | 'ended' | 'pending' | 'unknown'
  winnerProfileId?: string | null
  finishedAt?: number | null
}

export type LudoEndResolveSnapshot = {
  state: LudoEndResolveState
  matchId: string | null
  /** Номер на текущия/последния опит (1…LUDO_END_RESOLVE_MAX_ATTEMPTS). */
  attempt: number
  /** `unresolved` и опитите са изчерпани (чака ръчен нов опит). */
  final: boolean
  /** Само при `ended_confirmed`: победителят от B3 (null — неизвестен, напр. от списъка). */
  winnerProfileId: string | null
}

export const LUDO_END_RESOLVE_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000]
export const LUDO_END_RESOLVE_MAX_ATTEMPTS = LUDO_END_RESOLVE_BACKOFF_MS.length + 1
/** Срок за B3 отговор; без отговор (стар сървър) → резервният път през списъка. */
export const LUDO_END_RESOLVE_B3_TIMEOUT_MS = 4_000
export const LUDO_END_RESOLVE_LIST_TIMEOUT_MS = 4_000

export type LudoEndResolveDeps = {
  /** B3 заявка; false — сокетът не е OPEN (кадърът не е изпратен). */
  requestStatus: (matchId: string) => boolean
  /** Резервен път без B3; false — не е изпратено. */
  requestGamesList: () => boolean
  /** B3 казва `active`: ново искане на състоянието на мача (ludo_game_state_request). */
  requestResync: () => void
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (id: unknown) => void
  onChange: (snapshot: LudoEndResolveSnapshot) => void
}

export type LudoEndResolve = {
  /** Започва проверка за matchId; повторно извикване за същия matchId при активна проверка е без ефект. */
  start: (matchId: string) => void
  /** Нов цикъл от опити (бутон „Опитай пак“) — от `unresolved`. */
  retry: () => void
  /** Прекратява проверката (загуба на връзка, край, затваряне на мача). Безопасно при `idle`. */
  cancel: () => void
  onStatus: (reply: LudoMatchStatusReply) => void
  /** `ludo_games_list` (списъкът с игрите); приема се само докато се чака резервният път. */
  onGamesList: (list: { finishedMatchIds: readonly string[] }) => void
  getSnapshot: () => LudoEndResolveSnapshot
  /** Има ли чакащ таймер (за тестове за изтичане на таймери). */
  hasPendingTimer: () => boolean
}

export function createLudoEndResolve(deps: LudoEndResolveDeps): LudoEndResolve {
  let state: LudoEndResolveState = 'idle'
  let matchId: string | null = null
  let attempt = 0
  let final = false
  let winnerProfileId: string | null = null
  /** Какво се чака в момента; нараства при всяко ново чакане → закъснели таймери/отговори не действат. */
  let waiting: 'b3' | 'list' | null = null
  let token = 0
  let timerId: unknown = null
  let hasTimer = false

  function snapshot(): LudoEndResolveSnapshot {
    return { state, matchId, attempt, final, winnerProfileId }
  }

  function emit(): void {
    deps.onChange(snapshot())
  }

  function clearTimer(): void {
    if (hasTimer) {
      deps.clearTimeout(timerId)
      hasTimer = false
      timerId = null
    }
  }

  function arm(delayMs: number, callback: () => void): void {
    clearTimer()
    const mine = token
    hasTimer = true
    timerId = deps.setTimeout(() => {
      hasTimer = false
      timerId = null
      if (mine !== token) return
      callback()
    }, delayMs)
  }

  function enter(next: LudoEndResolveState): void {
    state = next
    waiting = null
    token += 1
    clearTimer()
  }

  function failAttempt(): void {
    // `unresolved` — никога „приключила“. Следващ опит с нарастваща пауза или терминално състояние.
    waiting = null
    token += 1
    clearTimer()
    if (attempt >= LUDO_END_RESOLVE_MAX_ATTEMPTS) {
      state = 'unresolved'
      final = true
      emit()
      return
    }
    state = 'unresolved'
    final = false
    emit()
    arm(LUDO_END_RESOLVE_BACKOFF_MS[attempt - 1] ?? LUDO_END_RESOLVE_BACKOFF_MS[LUDO_END_RESOLVE_BACKOFF_MS.length - 1]!, runAttempt)
  }

  function runAttempt(): void {
    if (matchId === null) return
    attempt += 1
    state = 'checking'
    final = false
    waiting = 'b3'
    token += 1
    clearTimer()
    emit()
    if (!deps.requestStatus(matchId)) {
      failAttempt()
      return
    }
    arm(LUDO_END_RESOLVE_B3_TIMEOUT_MS, fallbackToList)
  }

  /** Няма B3 отговор (стар сървър / мълчание): резервният път през `ludo_games_list`. */
  function fallbackToList(): void {
    waiting = 'list'
    token += 1
    if (!deps.requestGamesList()) {
      failAttempt()
      return
    }
    arm(LUDO_END_RESOLVE_LIST_TIMEOUT_MS, failAttempt)
  }

  return {
    start(id) {
      // Вече тече/решено за същия мач → без ефект (ended_confirmed и left са крайни); само терминалното
      // `unresolved` (изчерпани опити) позволява нов цикъл при ново основание.
      if (matchId === id && state !== 'idle' && !(state === 'unresolved' && final)) return
      matchId = id
      attempt = 0
      final = false
      winnerProfileId = null
      runAttempt()
    },
    retry() {
      if (matchId === null) return
      attempt = 0
      final = false
      runAttempt()
    },
    cancel() {
      if (state === 'idle') return
      enter('idle')
      matchId = null
      attempt = 0
      final = false
      winnerProfileId = null
      emit()
    },
    onStatus(reply) {
      if (waiting !== 'b3' || matchId === null || reply.matchId !== matchId) return
      switch (reply.state) {
        case 'ended':
          enter('ended_confirmed')
          winnerProfileId = typeof reply.winnerProfileId === 'string' ? reply.winnerProfileId : null
          final = false
          emit()
          return
        case 'active':
          enter('active')
          emit()
          deps.requestResync()
          return
        case 'left':
          enter('left')
          final = true
          emit()
          return
        default:
          // pending / unknown (вкл. лимит, не-участник, липса на профил) → не се твърди нищо.
          failAttempt()
      }
    },
    onGamesList(list) {
      if (waiting !== 'list' || matchId === null) return
      if (list.finishedMatchIds.includes(matchId)) {
        enter('ended_confirmed')
        winnerProfileId = null
        final = false
        emit()
        return
      }
      failAttempt()
    },
    getSnapshot: snapshot,
    hasPendingTimer: () => hasTimer,
  }
}
