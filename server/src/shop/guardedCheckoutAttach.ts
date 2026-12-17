import type Stripe from 'stripe'

// Записване на Stripe сесията към pending реда — само ако редът още е в
// състоянието, което хендлърът е видял. Преди тази защита хендлърът връщаше URL
// към сесия, която записът не беше приел (ред вече платен/canceled/скрит или
// друга сесия, записана от конкурентна заявка) — клиентът плащаше по сесия без
// гарантиран кредит.
//
// Гаранции:
//   * Store-овете записват с CAS: status='pending' И hidden_at IS NULL И
//     (текущата сесия = очакваната предишна ИЛИ вече е точно тази).
//   * Хендлърът НИКОГА не връща URL към непотвърдена сесия.
//   * Само новосъздадена (не преизползвана) сесия, която редът не е приел и
//     която не е закачена към реда, се прекратява в Stripe — валидна сесия,
//     закачена от конкурентна заявка, не се пипа.

export type GuardedAttachFailureReason =
  /** Редът не съществува. */
  | 'not_found'
  /** Платен / canceled / failed или скрит (retired) ред. */
  | 'not_pending'
  /** Друга сесия е записана конкурентно (не е очакваната предишна). */
  | 'session_conflict'

export type GuardedAttachResult<P> =
  | { ok: true; purchase: P }
  | { ok: false; reason: GuardedAttachFailureReason; purchase: P | null }

type AttachableSnapshot = { status: string; providerCheckoutSessionId: string | null }

/**
 * Класифицира неуспешен CAS по текущия ред. expectedPreviousSessionId е
 * сесията, която хендлърът е очаквал в реда (null = без сесия).
 */
export function classifyFailedAttach<P extends AttachableSnapshot>(
  row: P | null,
  expectedPreviousSessionId: string | null,
): GuardedAttachResult<P> {
  if (row === null) return { ok: false, reason: 'not_found', purchase: null }
  if (row.status !== 'pending') return { ok: false, reason: 'not_pending', purchase: row }
  const current = row.providerCheckoutSessionId
  if (current !== null && current !== expectedPreviousSessionId) {
    return { ok: false, reason: 'session_conflict', purchase: row }
  }
  // pending, сесията е очакваната, а CAS пак не мина → редът е скрит (retired).
  return { ok: false, reason: 'not_pending', purchase: row }
}

export type SettleGuardedAttachParams<P extends AttachableSnapshot> = {
  stripe: Pick<Stripe, 'checkout'>
  session: Pick<Stripe.Checkout.Session, 'id'>
  /** true = отворена сесия, върната от Stripe/реда (не е създадена в тази заявка). */
  reused: boolean
  attach: () => GuardedAttachResult<P>
  purchaseId: string
  logLabel: string
}

export type SettleGuardedAttachResult<P> =
  | { ok: true; purchase: P }
  | { ok: false; status: 409; code: 'checkout_session_not_recorded'; message: string }

const NOT_RECORDED_MESSAGE = 'Плащането не можа да бъде стартирано, защото покупката се е променила междувременно. Обнови магазина и опитай отново.'
const CONFLICT_MESSAGE = 'Друга заявка започна плащане за същата покупка. Опитай отново след малко.'

export async function settleGuardedCheckoutAttach<P extends AttachableSnapshot>(
  params: SettleGuardedAttachParams<P>,
): Promise<SettleGuardedAttachResult<P>> {
  const { stripe, session, reused, attach, purchaseId, logLabel } = params
  const attached = attach()

  if (attached.ok) return { ok: true, purchase: attached.purchase }

  // Редът държи точно тази сесия (напр. конкурентна заявка със същия
  // idempotency key я е закачила първа и после редът е сменил състояние) →
  // не е „наша“ за прекратяване.
  const ownedByRow = attached.purchase?.providerCheckoutSessionId === session.id

  if (!reused && !ownedByRow) {
    try {
      await stripe.checkout.sessions.expire(session.id)
    } catch {
      // Неизползвана сесия, която клиентът никога не е получил; без payload в логовете.
      console.error(`[${logLabel}] Stripe expire of unrecorded session failed`, { purchaseId })
    }
  }

  return {
    ok: false,
    status: 409,
    code: 'checkout_session_not_recorded',
    message: attached.reason === 'session_conflict' ? CONFLICT_MESSAGE : NOT_RECORDED_MESSAGE,
  }
}
