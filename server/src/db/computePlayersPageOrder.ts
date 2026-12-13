/**
 * Server-side ordering/pagination за страница "Играчи".
 *
 * Чисти, DOM- и DB-независими функции — не зареждат нищо сами, само
 * подреждат вече заявени леки {profileId, isBot} записи. Използвани от
 * handlePlayersRequest (server/src/index.ts) заедно с playerProgressStore-
 * функциите listEligibleProfileKinds/getProfileSnapshotsByIds, за да не се
 * налага да се зарежда пълния профил (wallet/progress/gallery joins) за
 * ВСИЧКИ допустими профили — само подредба по ID, после detail lookup само
 * за текущата страница.
 *
 * Резултатът от computePlayersPageOrder се изчислява ЕДНЪЖ (при прясно
 * отваряне на директорията) и се замразява в playersPageSnapshotStore —
 * seed-ът тук е чисто вътрешен детайл на еднократното изчисление, никога
 * не се излага към клиента (виж playersPageSnapshotStore.ts).
 */

export type EligiblePlayerForOrdering = {
  profileId: string
  isBot: boolean
}

const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

/** Продължава FNV-1a състоянието `hash` със символите на `str`. */
function fnv1aContinue(hash: number, str: string): number {
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return hash
}

/**
 * FNV-1a 32-bit хеш на `${seed}:${profileId}` — детерминиран, стабилен за дадена
 * (seed, profileId) двойка. `seedState` е състоянието след `${seed}:` (изчислява
 * се веднъж на shuffle); FNV-1a е инкрементален, така че резултатът е бит по бит
 * същият като хеширането на целия низ.
 */
function seededSortHash(seedState: number, profileId: string): number {
  return fnv1aContinue(seedState, profileId) >>> 0
}

function shuffleBySeed<T extends EligiblePlayerForOrdering>(items: readonly T[], seed: string): T[] {
  // Хешът се смята ВЕДНЪЖ за елемент (не два пъти при всяко сравнение в sort —
  // при ~10 хил. профила това бяха стотици хиляди хеширания на ~60-символни
  // низове и ~150 ms в главната нишка). Сортира се масив от индекси със
  // стабилния Array.prototype.sort: равни хешове запазват първоначалния ред —
  // точно като при сортиране на самите елементи.
  const seedState = fnv1aContinue(FNV_OFFSET_BASIS, `${seed}:`)
  const count = items.length
  const hashes = new Uint32Array(count)
  const indexes = new Array<number>(count)
  for (let i = 0; i < count; i++) {
    hashes[i] = seededSortHash(seedState, items[i]!.profileId)
    indexes[i] = i
  }
  indexes.sort((a, b) => hashes[a]! - hashes[b]!)
  return indexes.map((index) => items[index]!)
}

/**
 * Връща пълния подреден списък от profileId-та (всички допустими профили,
 * не само текущата страница) — пагинацията (offset/limit slice) се прилага
 * от извикващия код върху резултата.
 *
 * Non-admin: реални играчи (разбъркани) → ботове (разбъркани).
 * Admin: СОБСТВЕНИЯТ профил (ако е сред допустимите) — винаги първи,
 *        изключен от останалите bucket-и → онлайн реални играчи
 *        (разбъркани) → офлайн реални играчи (разбъркани) → ботове
 *        (разбъркани).
 */
export function computePlayersPageOrder(
  eligible: readonly EligiblePlayerForOrdering[],
  opts: {
    isAdmin: boolean
    onlineProfileIds: ReadonlySet<string>
    seed: string
    ownProfileId?: string | null
  },
): string[] {
  if (!opts.isAdmin) {
    const humans = eligible.filter((p) => !p.isBot)
    const bots = eligible.filter((p) => p.isBot)
    return [
      ...shuffleBySeed(humans, opts.seed).map((p) => p.profileId),
      ...shuffleBySeed(bots, opts.seed).map((p) => p.profileId),
    ]
  }

  const ownProfileId = opts.ownProfileId ?? null
  const ownEntry = ownProfileId
    ? eligible.find((p) => p.profileId === ownProfileId && !p.isBot)
    : undefined

  // Изключваме own от останалите bucket-и, за да не се дублира.
  const rest = ownEntry ? eligible.filter((p) => p.profileId !== ownProfileId) : eligible

  const onlineHumans = rest.filter((p) => !p.isBot && opts.onlineProfileIds.has(p.profileId))
  const offlineHumans = rest.filter((p) => !p.isBot && !opts.onlineProfileIds.has(p.profileId))
  const bots = rest.filter((p) => p.isBot)

  return [
    ...(ownEntry ? [ownEntry.profileId] : []),
    ...shuffleBySeed(onlineHumans, opts.seed).map((p) => p.profileId),
    ...shuffleBySeed(offlineHumans, opts.seed).map((p) => p.profileId),
    ...shuffleBySeed(bots, opts.seed).map((p) => p.profileId),
  ]
}

/** Нов случаен seed за еднократното изчисление при създаване на нов snapshot. */
export function generatePlayersPageSeed(): string {
  return `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
}
