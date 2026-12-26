// Домино и общият каталог на входовете и комисионите match_rooms — САМО ЧЕТЕНЕ (Етап 5А; решение D2 на собственика).
//
// Каталогът е единственият общ източник за входове, минимално ниво, активност и комисиона (db/matchRoomsStore.ts, economy/entryLevelCatalog.ts, economy/entryLevelCatalogReader.ts).
// Тук НЕ се пише в match_rooms, не се променя комисионата и не се създава нов каталог. Реални удръжки, награди и връщане са Етап 6 (R3) — тук само преглед и проверка за допустимост.
//
// Формати на наградата: списъкът на Домино е СОБСТВЕН и се подава изрично на previewPrizes(entryFee, formats). Той НЕ е добавен в общия GAME_PRIZE_FORMATS, защото
// buildPublicEntryCatalogPayload го публикува в публичния `entryCatalog` на GET /api/rooms — Домино не бива да се появява там преди да бъде пуснато. Формулата е общата
// (prizeFormula.ts): наградата е по първоначалния брой платени входове, един победител взема цялата награда (раздел 7).

import type { EntryLevel, GamePrizeFormat } from '../../../economy/entryLevelCatalog.js'
import type { EntryLevelCatalogReader } from '../../../economy/entryLevelCatalogReader.js'
import {
  evaluatePrivateRoomStakeEligibility,
  PRIVATE_ROOM_STAKE_UNAVAILABLE_MESSAGE,
  type PrivateRoomStakeEligibilityDeps,
  type PrivateRoomStakeEligibilityResult,
} from '../../../economy/privateRoomStakeEligibility.js'
import { computePrizeBreakdown } from '../../../economy/prizeFormula.js'
import { checkCommissionBpsPolicy } from '../../../economy/entryLevelPolicy.js'
import { DOMINO_GAME_ID, type DominoTableCapacity } from './dominoTableConfig.js'
import { evaluateDominoPaidMatchGate, type DominoPaidMatchGateDecision } from './dominoPaidMatchGate.js'

/** Форматите за преглед на наградата: 2 и 4 платени входа, един победител. */
export const DOMINO_PRIZE_FORMATS: readonly GamePrizeFormat[] = Object.freeze([
  Object.freeze({ gameKey: DOMINO_GAME_ID, label: 'Домино — 2 играча', paidEntries: 2, winners: 1 }),
  Object.freeze({ gameKey: DOMINO_GAME_ID, label: 'Домино — 4 играча', paidEntries: 4, winners: 1 }),
])

// ── Преглед на нивата (за формата „Нова маса“; само информация, никога финансово правило) ──

export type DominoPrizePreview =
  | { capacity: DominoTableCapacity; status: 'ok'; pot: number; prizePerWinner: number; totalPrize: number; siteCommission: number }
  | { capacity: DominoTableCapacity; status: 'unavailable'; reason: string }

export type DominoEntryLevelDescription = Readonly<{
  entryFee: number
  minLevel: number
  siteCommissionBps: number
  /** true — комисионата е изрично зададена за нивото; false — предполагаема стойност по подразбиране (както в публичния каталог). */
  commissionConfigured: boolean
  /** Винаги true: наградите са примерни, не финансово правило (реалните изплащания са Етап 6). */
  illustrative: true
  previews: readonly DominoPrizePreview[]
}>

/**
 * Етап 9А: наградата на победителя за вход от ОБЩИЯ каталог, по ОБЩАТА формула (раздел 7): `capacity` платени входа, един победител, комисионата на нивото. Нищо ново не се пази — само преглед за админ панела
 * („Домино продължава да използва общия каталог на залозите и комисионите“; няма отделен каталог). null — невалидна комисиона/вход (fail-closed).
 */
export function computeDominoFormulaPrize(entryFee: number, capacity: DominoTableCapacity, siteCommissionBps: number): number | null {
  if (checkCommissionBpsPolicy(siteCommissionBps).length > 0) return null
  const result = computePrizeBreakdown({ entryFee, paidEntries: capacity, winners: 1, siteCommissionBps })
  return result.ok ? result.breakdown.prizePerWinner : null
}

function capacityOf(format: GamePrizeFormat): DominoTableCapacity {
  return format.paidEntries === 2 ? 2 : 4
}

/** Активните нива на каталога с примерна награда и комисиона за 2 и 4 играча. Нива с невалидни данни не влизат (fail-closed — решава самият каталог). */
export function describeDominoEntryLevels(reader: Pick<EntryLevelCatalogReader, 'getCatalog'>): readonly DominoEntryLevelDescription[] {
  const catalog = reader.getCatalog()
  return catalog.enabledLevels.map((level): DominoEntryLevelDescription => {
    const previews = (catalog.previewPrizes(level.entryFee, DOMINO_PRIZE_FORMATS) ?? []).map((preview): DominoPrizePreview => {
      const capacity = capacityOf(preview.format)
      if (preview.status === 'ok') {
        const breakdown = preview.breakdown
        return { capacity, status: 'ok', pot: breakdown.pot, prizePerWinner: breakdown.prizePerWinner, totalPrize: breakdown.totalPrize, siteCommission: breakdown.siteCommission }
      }
      return { capacity, status: 'unavailable', reason: preview.status === 'incompatible' ? preview.reason : preview.code }
    })
    return Object.freeze({
      entryFee: level.entryFee,
      minLevel: level.minLevel,
      siteCommissionBps: level.siteCommissionBps,
      commissionConfigured: level.commissionSource === 'override',
      illustrative: true,
      previews: Object.freeze(previews),
    })
  })
}

// ── Допустимост на профила за маса с този вход ──────────────────────────────────────────

export type DominoTableAdmissionDeps = {
  /** Общият четец на каталога (createEntryLevelCatalogReader върху matchRoomsStore). */
  catalog: Pick<EntryLevelCatalogReader, 'getActiveLevel'>
  /** Същите зависимости като общата проверка на Белот, „Свара“ и „Човече“ (getRoom + hasEnoughBalance). */
  eligibility: PrivateRoomStakeEligibilityDeps
  /** Само за изолирани тестове на следващите подетапи. Продукционното свързване НЕ го подава → DOMINO_PAID_MATCHES_AVAILABLE (false до Етап 6). */
  paidMatchesAvailable?: boolean
}

export type DominoTableAdmissionInput = { profileId: string; playerLevel: number | null; entryFee: number }

export type DominoTableAdmissionResult =
  | { ok: true; level: EntryLevel }
  | Exclude<PrivateRoomStakeEligibilityResult, { ok: true }>
  | Extract<DominoPaidMatchGateDecision, { ok: false }>

/**
 * Може ли профилът да създаде/заеме/стартира маса на Домино с този вход. Ред (твърд):
 *   1. преграда за платени мачове (до Етап 6 всеки вход от каталога е платен → отказ);
 *   2. общата проверка: активен вход в match_rooms → минимално ниво → достатъчен баланс (същият код и същите съобщения като другите игри);
 *   3. строгият каталог: нивото да е валидно и активно (вкл. валидна комисиона) — иначе fail-closed „залогът не е наличен“.
 * Чисто четене: нищо не се удържа, не се записва и не се променя.
 */
export function evaluateDominoTableAdmission(deps: DominoTableAdmissionDeps, input: DominoTableAdmissionInput): DominoTableAdmissionResult {
  const gate = evaluateDominoPaidMatchGate(input.entryFee, deps.paidMatchesAvailable)
  if (!gate.ok) return gate
  const eligibility = evaluatePrivateRoomStakeEligibility(deps.eligibility, input.profileId, input.playerLevel, input.entryFee)
  if (!eligibility.ok) return eligibility
  const level = deps.catalog.getActiveLevel(input.entryFee)
  if (level === null) return { ok: false, code: 'private_room_stake_unavailable', message: PRIVATE_ROOM_STAKE_UNAVAILABLE_MESSAGE }
  return { ok: true, level }
}
