// Домино — подаръци в играта: СЪЩАТА система като в Свара, „Не се сърди човече“
// и Белот — общият прозорец за избор (createGiftPickerModal), проверката за
// блокиране преди отварянето (giftRecipientPrecheck) и полетът
// (playGiftFlightAnimation). Плащането, баланса и идемпотентността са на сървъра
// (send_domino_gift → общата giftItemStore.sendGiftItem, контекст 'domino').
//
// Изпращат САМО участниците в течащия мач (canSendTo от екрана — същото правило
// като на сървъра); зрителите виждат полета и подаръка върху аватара, без икона
// и без прозорец.
//
// Модулът не знае нищо за правилата и анимациите на играта: пише само в свои
// слоеве (прозорец, полет — fixed + pointer-events:none) и вика onChange, за да
// се пренареди иконата/оверлеят върху аватара.

import { createGiftPickerModal, type GiftPickerCatalogLoadResult, type GiftPickerModal } from '../../gifts/createGiftPickerModal'
import { isProfileAccessBlockCode, precheckGiftRecipient, setGiftPrecheckPending, type GiftRecipientProfileLoader } from '../../gifts/giftRecipientPrecheck'
import { playGiftFlightAnimation } from '../../gifts/playGiftFlightAnimation'
import {
  mountStandaloneProfileAccessBlockPopup,
  unmountStandaloneProfileAccessBlockPopup,
  type ProfileAccessBlockPopupState,
} from '../../../ui/overlays/renderProfileAccessBlockPopup'
import type { DominoActiveGift, DominoGiftSendResultMessage } from '../../network/createGameServerClient'

/** Резултатът на общото блокиране на профил (като submitProfileBlock в main.ts). */
export type DominoGiftBlockResult =
  | { blocked: boolean }
  | { ok: false; message: string; limitReached?: true; protectedStaffProfile?: true }

export type DominoGiftOptions = {
  onSend: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => void
  onCatalogLoad: () => Promise<GiftPickerCatalogLoadResult>
  onRecipientProfileLoad?: GiftRecipientProfileLoader
  /** Общото блокиране/отблокиране на профил — от известието за блокиран получател. */
  onBlockProfile?: (profileId: string) => Promise<DominoGiftBlockResult>
  isConnected: () => boolean
  getWalletBalance: () => number | null
  onBalanceUpdate?: (newBalance: number) => void
}

/** Подаръкът върху аватара на получателя (за рисуването на оверлея). */
export type DominoGiftOverlay = { transactionId: string; imageUrl: string; giftName: string }

/** Над масата и нейните прозорци; под известието за недостатъчен баланс (100001). */
export const DOMINO_GIFT_MODAL_Z_INDEX = 100_000
const DOMINO_GIFT_FLIGHT_Z_INDEX = 99_990
const GIFT_TRANSACTION_DEDUP_LIMIT = 64
const PRECHECK_OWNER = 'domino-gift'
const BLOCK_POPUP_AUTOCLOSE_MS = 900

/** Селекторът на иконата за получател — за „чакащото“ състояние на проверката. */
export function dominoGiftButtonSelector(playerId: string): string {
  return `[data-dm-gift-button="${CSS.escape(playerId)}"]`
}

export function createDominoGifts(config: {
  options: DominoGiftOptions | undefined
  /** Мачът, който се гледа в момента (собствен или наблюдаван); null — няма маса. */
  getMatchId: () => string | null
  /** Може ли локалният профил да подари на този играч СЕГА (участник ↔ участник в течащия мач). */
  canSendTo: (playerId: string) => boolean
  /** Аватарът на мястото — началото/краят на полета. */
  getAvatarElement: (playerId: string) => HTMLElement | null
  /** Контейнерът на полета/прозореца; null — document.body. */
  getContainer?: () => HTMLElement | null
  /** Промяна в подаръците върху аватарите → преподреждане на слоя. */
  onChange: () => void
}) {
  const options = config.options
  let overlayMatchId: string | null = null
  const overlays = new Map<string, { gift: DominoActiveGift; timerId: number }>()
  const processedTransactionIds = new Set<string>()
  // Докато подаръкът лети към аватара, той още не се показва върху него.
  const pendingLanding = new Map<string, string>()
  let pendingSubmit: { requestId: string; recipientProfileId: string } | null = null
  // Получателят на отворения прозорец (за затваряне, ако напусне/отпадне).
  let openRecipientId: string | null = null
  let precheck: { token: number; matchId: string; profileId: string } | null = null
  let precheckToken = 0
  let blockPopup: ProfileAccessBlockPopupState = null
  let blockPopupTimerId: number | null = null
  let destroyed = false

  const picker: GiftPickerModal | null = options
    ? createGiftPickerModal({
        hostAttribute: 'data-domino-gift-modal-host',
        toastAttribute: 'data-domino-gift-toast',
        zIndex: DOMINO_GIFT_MODAL_Z_INDEX,
        onCatalogLoad: () => options.onCatalogLoad(),
        getBalance: () => options.getWalletBalance(),
        isConnected: () => options.isConnected(),
        onSubmit: (_recipientKey, recipientProfileId, giftItemId, requestId) => {
          const matchId = config.getMatchId()
          // Мачът приключи/смени се или получателят вече не е валиден → без заявка.
          if (matchId === null || !config.canSendTo(recipientProfileId)) {
            picker?.handleSendResult(requestId, { ok: false, message: 'Играчът вече не е на масата.' })
            return
          }
          pendingSubmit = { requestId, recipientProfileId }
          options.onSend(matchId, recipientProfileId, giftItemId, requestId)
        },
        onBalanceUpdate: (newBalance) => options.onBalanceUpdate?.(newBalance),
        onClose: () => { pendingSubmit = null; openRecipientId = null },
        getContainer: () => config.getContainer?.() ?? null,
      })
    : null

  function remember(transactionId: string): void {
    processedTransactionIds.add(transactionId)
    if (processedTransactionIds.size > GIFT_TRANSACTION_DEDUP_LIMIT) {
      const oldest = processedTransactionIds.values().next().value
      if (oldest !== undefined) processedTransactionIds.delete(oldest)
    }
  }

  function clearOverlays(): void {
    for (const { timerId } of overlays.values()) window.clearTimeout(timerId)
    overlays.clear()
    pendingLanding.clear()
  }

  /** Подаръците са за конкретен мач — смяна на мача ги изчиства (без да вика onChange). */
  function syncMatch(matchId: string | null): void {
    if (overlayMatchId === matchId) return
    clearOverlays()
    overlayMatchId = matchId
  }

  function setOverlay(gift: DominoActiveGift): boolean {
    const remainingMs = Date.parse(gift.expiresAt) - Date.now()
    if (!(remainingMs > 0)) return false
    const previous = overlays.get(gift.recipientProfileId)
    if (previous) window.clearTimeout(previous.timerId)
    const timerId = window.setTimeout(() => {
      if (overlays.get(gift.recipientProfileId)?.gift.transactionId !== gift.transactionId) return
      overlays.delete(gift.recipientProfileId)
      pendingLanding.delete(gift.recipientProfileId)
      if (!destroyed) config.onChange()
    }, remainingMs)
    overlays.set(gift.recipientProfileId, { gift, timerId })
    return true
  }

  // ── Известие за блокиран получател (същата логика като в Белот) ──────────
  // Известието на лобито е в #app (под .dmx), затова се ползва самостоятелното
  // — закачено в document.body, над масата, прозореца за избор и полета.
  function renderBlockPopup(): void {
    mountStandaloneProfileAccessBlockPopup(blockPopup, {
      onClose: closeBlockPopup,
      onUnblock: (profileId) => { void toggleBlock(profileId, 'unblock') },
      onBlock: (profileId) => { void toggleBlock(profileId, 'block') },
    })
  }

  function closeBlockPopup(): void {
    if (blockPopupTimerId !== null) {
      window.clearTimeout(blockPopupTimerId)
      blockPopupTimerId = null
    }
    // Самостоятелното известие е общо за приложението — маха се само нашето.
    if (blockPopup === null) return
    blockPopup = null
    unmountStandaloneProfileAccessBlockPopup()
  }

  async function toggleBlock(profileId: string, action: 'block' | 'unblock'): Promise<void> {
    if (blockPopup === null || blockPopup.profileId !== profileId) return
    const block = options?.onBlockProfile
    if (block === undefined) { closeBlockPopup(); return }
    if (action === 'block') {
      blockPopup = { ...blockPopup, blockSubmitting: true, blockErrorText: null }
      renderBlockPopup()
    }
    const result = await block(profileId)
    if (destroyed || blockPopup === null || blockPopup.profileId !== profileId) return
    if ('ok' in result && !result.ok) {
      if (action === 'unblock') return
      blockPopup = {
        ...blockPopup,
        blockSubmitting: false,
        // Защитен профил: централното известие вече е показано от извикващия.
        blockErrorText: result.protectedStaffProfile
          ? null
          : result.limitReached
            ? 'Достигнахте лимита блокирани играчи.'
            : result.message,
      }
      renderBlockPopup()
      return
    }
    if (action === 'unblock') { closeBlockPopup(); return }
    blockPopup = { profileId, code: blockPopup.code, blockSuccess: true }
    renderBlockPopup()
    blockPopupTimerId = window.setTimeout(() => {
      blockPopupTimerId = null
      if (blockPopup?.profileId === profileId && blockPopup.blockSuccess) closeBlockPopup()
    }, BLOCK_POPUP_AUTOCLOSE_MS)
  }

  function showBlocked(profileId: string, code: 'profile_blocked_by_viewer' | 'profile_blocked_viewer'): void {
    if (blockPopupTimerId !== null) {
      window.clearTimeout(blockPopupTimerId)
      blockPopupTimerId = null
    }
    blockPopup = { profileId, code }
    renderBlockPopup()
  }

  function land(recipientProfileId: string, transactionId: string): void {
    if (pendingLanding.get(recipientProfileId) !== transactionId) return
    pendingLanding.delete(recipientProfileId)
    if (!destroyed) config.onChange()
  }

  return {
    /** Иконата до чуждо каре: проверка за блокиране → общият прозорец за избор. */
    open(playerId: string, displayName: string): void {
      const matchId = config.getMatchId()
      if (picker === null || destroyed || matchId === null || precheck !== null || !config.canSendTo(playerId)) return
      const token = ++precheckToken
      precheck = { token, matchId, profileId: playerId }
      setGiftPrecheckPending(PRECHECK_OWNER, dominoGiftButtonSelector(playerId))
      void (async () => {
        const result = await precheckGiftRecipient(options?.onRecipientProfileLoad, playerId)
        if (precheck?.token !== token) return
        precheck = null
        setGiftPrecheckPending(PRECHECK_OWNER, null)
        // Остарял резултат: друг/приключил мач или получателят вече не е валиден.
        if (destroyed || config.getMatchId() !== matchId || !config.canSendTo(playerId)) return
        if (result.status === 'blocked') { showBlocked(playerId, result.code); return }
        if (result.status === 'error') { picker.showToast(result.message); return }
        openRecipientId = playerId
        picker.open(playerId, playerId, displayName)
      })()
    },

    /** Нов подарък (domino_gift_sent): полет от изпращача към получателя, после подаръкът върху аватара. */
    applySent(matchId: string, gift: DominoActiveGift): void {
      if (destroyed || matchId !== config.getMatchId()) return
      syncMatch(matchId)
      if (processedTransactionIds.has(gift.transactionId)) return
      remember(gift.transactionId)
      if (!setOverlay(gift)) return
      pendingLanding.set(gift.recipientProfileId, gift.transactionId)
      const fromEl = config.getAvatarElement(gift.senderProfileId)
      const toEl = config.getAvatarElement(gift.recipientProfileId)
      if (!fromEl || !toEl) { land(gift.recipientProfileId, gift.transactionId); return }
      playGiftFlightAnimation({
        fromEl,
        toEl,
        imageUrl: gift.imageUrl,
        layerAttribute: 'data-domino-gift-flight-layer',
        zIndex: DOMINO_GIFT_FLIGHT_Z_INDEX,
        container: config.getContainer?.() ?? null,
        onLanded: () => land(gift.recipientProfileId, gift.transactionId),
        onCancelled: () => land(gift.recipientProfileId, gift.transactionId),
      })
      config.onChange()
    },

    /** Пресен изглед (domino_active_gifts / remount): активните подаръци върху аватарите, без полет. */
    setActive(matchId: string, gifts: readonly DominoActiveGift[]): void {
      if (destroyed || matchId !== config.getMatchId()) return
      syncMatch(matchId)
      let changed = false
      for (const gift of gifts) {
        if (processedTransactionIds.has(gift.transactionId) && overlays.get(gift.recipientProfileId)?.gift.transactionId === gift.transactionId) continue
        remember(gift.transactionId)
        if (setOverlay(gift)) changed = true
      }
      if (changed) config.onChange()
    },

    /** Личният отговор (domino_gift_send_result) — към отворения прозорец за същия requestId. */
    handleSendResult(message: DominoGiftSendResultMessage): void {
      if (picker === null) return
      // Блокиране, направено докато прозорецът е отворен → затваряне + известие за блокиране.
      if (!message.ok && isProfileAccessBlockCode(message.code)) {
        const pending = pendingSubmit
        if (pending === null || pending.requestId !== message.requestId) return
        picker.close()
        showBlocked(pending.recipientProfileId, message.code)
        return
      }
      // Отказ: прозорецът остава отворен за нов избор — заявката вече не чака.
      if (!message.ok && pendingSubmit?.requestId === message.requestId) pendingSubmit = null
      picker.handleSendResult(message.requestId, message)
    },

    /** Общ отказ (domino_match_error) на чакащия подарък — true, ако е бил за него. */
    failPending(requestId: string, text: string): boolean {
      if (picker === null || pendingSubmit?.requestId !== requestId) return false
      pendingSubmit = null
      picker.handleSendResult(requestId, { ok: false, message: text })
      return true
    },

    /** Подаръците за рисуване (по получател) — без летящите и изтеклите. */
    overlaysFor(matchId: string | null): Record<string, DominoGiftOverlay> {
      syncMatch(matchId)
      const out: Record<string, DominoGiftOverlay> = {}
      const now = Date.now()
      for (const [recipientId, { gift }] of overlays) {
        if (pendingLanding.get(recipientId) === gift.transactionId || Date.parse(gift.expiresAt) <= now) continue
        out[recipientId] = { transactionId: gift.transactionId, imageUrl: gift.imageUrl, giftName: gift.giftName }
      }
      return out
    },

    /** Получателят вече не е валиден (напусна/отпадна/мачът приключи) → затваря отворения прозорец за него. */
    closeIfInvalid(): void {
      if (picker === null || openRecipientId === null) return
      // Вече изпратена заявка чака отговора си (сървърът решава окончателно).
      if (pendingSubmit !== null) return
      if (!config.canSendTo(openRecipientId)) picker.close()
    },

    isPickerOpenFor(playerId: string): boolean {
      return picker?.isOpenFor(playerId) ?? false
    },

    destroy(): void {
      destroyed = true
      precheck = null
      setGiftPrecheckPending(PRECHECK_OWNER, null)
      clearOverlays()
      picker?.destroy()
      closeBlockPopup()
    },
  }
}

export type DominoGifts = ReturnType<typeof createDominoGifts>
