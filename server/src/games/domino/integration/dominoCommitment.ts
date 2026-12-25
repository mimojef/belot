// Домино — ангажимент на профила за общата защита между игрите (Етап 5Е): чакаща маса или активен мач. Чисти функции над портове; без състояние, без часовник, без база.
//
// Правила (D1 на собственика, двупосочно и fail-closed):
//   • активният мач има приоритет пред чакалнята; мач никога не се анулира заради конфликт — конфликтът само отказва нова маса/сядане/търсене в другите игри (и в самото Домино);
//   • „липсва ангажимент“ (`free`) е ПО ДОКАЗАН ПЪТ различно от „временно недостъпна информация“ (`unavailable`): недостъпно хранилище отказва, никога не разрешава;
//   • активният мач се открива по ПРОФИЛ в трайното хранилище (независимо от браузър, устройство, стара сесия и продължителност на прекъсването);
//   • при изключен флаг няма как профил да е в Домино — `free`, без достъп до базата; при липсваща схема (production без миграция) също няма мачове — `free`, а повреда на хранилището — `unavailable`
//     (решава се от модула през `findActiveMatchOf`);
//   • ГРЕШКА В ДОМИНО НЕ БЛОКИРА ДРУГИТЕ ИГРИ: „недостъпно“ важи само за профил с достъп до Домино (флаг + роля) — само той може да има ангажимент; за всички останали повреден модул на Домино е `free`
//     (иначе недостъпно хранилище би отказало Белот, „Човече“ и „Свара“ на всички потребители).

export type DominoCommitmentLocation =
  | { gameType: 'domino'; kind: 'waiting_room'; roomId: string }
  | { gameType: 'domino'; kind: 'active_match'; matchId: string }

export type DominoCommitmentFinding =
  | { status: 'free' }
  | { status: 'committed'; location: DominoCommitmentLocation }
  | { status: 'unavailable' }

export type DominoCommitmentDeps = {
  isFeatureEnabled: () => boolean
  /** Може ли профилът изобщо да е в Домино (флаг + роля): само за такъв „недостъпно“ отказва; иначе повредата на Домино не засяга профила. */
  canProfileAccess: (profileId: string) => boolean
  /** Чакаща маса на профила (в паметта); null — няма. */
  getWaitingRoomId: (profileId: string) => string | null
  /** Активният мач по профил от трайното хранилище; `unavailable` ≠ „няма“. */
  findActiveMatchOf: (profileId: string) => { status: 'ok'; matchId: string | null } | { status: 'unavailable' }
}

const FREE: DominoCommitmentFinding = Object.freeze({ status: 'free' as const })
const UNAVAILABLE: DominoCommitmentFinding = Object.freeze({ status: 'unavailable' as const })

export function createDominoCommitmentFinder(deps: DominoCommitmentDeps) {
  function enabled(): boolean {
    try { return deps.isFeatureEnabled() === true } catch { return false }
  }

  /** „Недостъпно“ е отказ само за профил, който може да е в Домино; за останалите — свободен (грешка в Домино не блокира другите игри). */
  function unavailableFor(profileId: string): DominoCommitmentFinding {
    let access = true // при съмнение — fail-closed
    try { access = deps.canProfileAccess(profileId) === true } catch { access = true }
    return access ? UNAVAILABLE : FREE
  }

  /** Само активният мач (за проверката на самото Домино при създаване/сядане/старт: седналите в тази чакалня не са „друг“ ангажимент). */
  function findActiveMatch(profileId: string): DominoCommitmentFinding {
    if (!enabled()) return FREE
    let found: ReturnType<DominoCommitmentDeps['findActiveMatchOf']>
    try { found = deps.findActiveMatchOf(profileId) } catch { return unavailableFor(profileId) }
    if (found.status !== 'ok') return unavailableFor(profileId)
    return found.matchId === null ? FREE : { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId: found.matchId } }
  }

  /** Чакаща маса или активен мач (за другите игри). Ангажимент има предимство пред „недостъпно“ (показва „Виж“). */
  function find(profileId: string): DominoCommitmentFinding {
    if (!enabled()) return FREE
    const active = findActiveMatch(profileId)
    if (active.status === 'committed') return active
    let roomId: string | null = null
    try { roomId = deps.getWaitingRoomId(profileId) } catch { return unavailableFor(profileId) }
    if (roomId !== null) return { status: 'committed', location: { gameType: 'domino', kind: 'waiting_room', roomId } }
    return active
  }

  return { find, findActiveMatch }
}

export type DominoCommitmentFinder = ReturnType<typeof createDominoCommitmentFinder>
