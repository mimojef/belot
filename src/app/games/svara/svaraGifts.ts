// Свара — подаръци в играта: СЪЩАТА система като в „Не се сърди човече“
// (createLudoFlowController.ts) и Белот — общият прозорец за избор
// (createGiftPickerModal), проверката за блокиране преди отварянето
// (giftRecipientPrecheck) и полетът (playGiftFlightAnimation). Плащането,
// баланса и идемпотентността са на сървъра (send_svara_gift → общата услуга).
//
// Изпращат САМО участниците в течащия мач (canSendTo от контролера — същото
// правило като на сървъра); зрителите виждат полета и подаръка върху аватара,
// без икона и без прозорец (като в „Човече“).

import { createGiftPickerModal, type GiftPickerCatalogLoadResult, type GiftPickerModal } from '../../gifts/createGiftPickerModal'
import { isProfileAccessBlockCode, precheckGiftRecipient, setGiftPrecheckPending, type GiftRecipientProfileLoader } from '../../gifts/giftRecipientPrecheck'
import { playGiftFlightAnimation } from '../../gifts/playGiftFlightAnimation'
import { attachProfileAccessBlockPopupListeners, renderProfileAccessBlockPopup, type ProfileAccessBlockCode } from '../../../ui/overlays/renderProfileAccessBlockPopup'
import type { SvaraActiveGift, SvaraGiftSendResultMessage } from '../../network/createGameServerClient'

export type SvaraGiftOptions = {
  onSend: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => void
  onCatalogLoad: () => Promise<GiftPickerCatalogLoadResult>
  onRecipientProfileLoad?: GiftRecipientProfileLoader
  /**
   * Получателят е блокиран (в която и да е посока) — общото известие на лобито.
   * action — избраното от известието на цял екран („Блокирай“/„Отблокирай“):
   * лобито го изпълнява веднага със съществуващите си обработчици.
   */
  onRecipientBlocked?: (profileId: string, code: ProfileAccessBlockCode, action?: 'block' | 'unblock') => void
  isConnected: () => boolean
  getWalletBalance: () => number | null
  onBalanceUpdate?: (newBalance: number) => void
}

/** Подаръкът върху аватара на получателя (за рисуването на карето). */
export type SvaraGiftOverlay = { transactionId: string; imageUrl: string; giftName: string }

/** Над масата на Свара и прозорците ѝ; под известието за недостатъчен баланс (100001). */
export const SVARA_GIFT_MODAL_Z_INDEX = 100_000
const SVARA_GIFT_FLIGHT_Z_INDEX = 99_990
const GIFT_TRANSACTION_DEDUP_LIMIT = 64
const PRECHECK_OWNER = 'svara-gift'
/** Известието за блокиране на цял екран — в елемента на масата (виж showBlocked). */
export const SVARA_GIFT_BLOCK_POPUP_ATTR = 'data-svara-gift-block-popup'

export function createSvaraGifts(config: {
  options: SvaraGiftOptions | undefined
  /** Мачът, който се гледа в момента (собствен или наблюдаван); null — няма маса. */
  getMatchId: () => string | null
  /** Може ли локалният профил да подари на този играч СЕГА (участник ↔ участник в течащия мач). */
  canSendTo: (playerId: string) => boolean
  /** Аватарът на мястото — началото/краят на полета. */
  getAvatarElement: (playerId: string) => HTMLElement | null
  /** Контейнерът при цял екран (елементът на масата); null — document.body. */
  getContainer: () => HTMLElement | null
  /** Промяна в подаръците върху аватарите → ново рисуване на масата. */
  onChange: () => void
}) {
  const options = config.options
  let overlayMatchId: string | null = null
  const overlays = new Map<string, { gift: SvaraActiveGift; timerId: number }>()
  const processedTransactionIds = new Set<string>()
  // Докато подаръкът лети към аватара, той още не се показва върху него.
  const pendingLanding = new Map<string, string>()
  let pendingSubmit: { requestId: string; recipientProfileId: string } | null = null
  // Получателят на отворения прозорец (за затваряне, ако напусне/отпадне).
  let openRecipientId: string | null = null
  let precheck: { token: number; matchId: string; profileId: string } | null = null
  let precheckToken = 0
  let destroyed = false

  const picker: GiftPickerModal | null = options
    ? createGiftPickerModal({
        hostAttribute: 'data-svara-gift-modal-host',
        toastAttribute: 'data-svara-gift-toast',
        zIndex: SVARA_GIFT_MODAL_Z_INDEX,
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
        getContainer: () => config.getContainer(),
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

  function setOverlay(gift: SvaraActiveGift): boolean {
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

  function removeBlockedPopup(): void {
    document.querySelector(`[${SVARA_GIFT_BLOCK_POPUP_ATTR}]`)?.remove()
  }

  /**
   * Блокиран получател. Извън цял екран — общото известие на лобито (без
   * промяна). На цял екран е видимо само поддървото на масата, а известието
   * на лобито е извън него (и пресъздаването на лобито би извело масата от
   * цял екран) — затова СЪЩОТО известие (renderProfileAccessBlockPopup) се
   * закача в масата и „Затвори“ го маха без нищо друго. „Блокирай“ /
   * „Отблокирай“ (действия по профила, не по играта) излизат от цял екран и
   * продължават през обработчиците на лобито — една реализация на блокирането.
   */
  function showBlocked(profileId: string, code: ProfileAccessBlockCode): void {
    const container = config.getContainer()
    if (container === null) { options?.onRecipientBlocked?.(profileId, code); return }
    removeBlockedPopup()
    const host = document.createElement('div')
    host.setAttribute(SVARA_GIFT_BLOCK_POPUP_ATTR, '1')
    // Над масата, прозореца за избор и полета (z-index на известието е 13600).
    host.style.cssText = `position:fixed;inset:0;z-index:${SVARA_GIFT_MODAL_Z_INDEX + 10};`
    host.innerHTML = renderProfileAccessBlockPopup({ profileId, code })
    const leaveFullscreenThen = (action: 'block' | 'unblock') => {
      removeBlockedPopup()
      const proceed = () => options?.onRecipientBlocked?.(profileId, code, action)
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}).finally(proceed)
      else proceed()
    }
    attachProfileAccessBlockPopupListeners(host, {
      onClose: removeBlockedPopup,
      onBlock: () => leaveFullscreenThen('block'),
      onUnblock: () => leaveFullscreenThen('unblock'),
    })
    container.appendChild(host)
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
      setGiftPrecheckPending(PRECHECK_OWNER, `[data-svara-gift-icon="${CSS.escape(playerId)}"]`)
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

    /** Нов подарък (svara_gift_sent): полет от изпращача към получателя, после подаръкът върху аватара. */
    applySent(matchId: string, gift: SvaraActiveGift): void {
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
        layerAttribute: 'data-svara-gift-flight-layer',
        zIndex: SVARA_GIFT_FLIGHT_Z_INDEX,
        container: config.getContainer(),
        onLanded: () => land(gift.recipientProfileId, gift.transactionId),
        onCancelled: () => land(gift.recipientProfileId, gift.transactionId),
      })
      config.onChange()
    },

    /** Пресен изглед (svara_active_gifts / remount): активните подаръци върху аватарите, без полет. */
    setActive(matchId: string, gifts: readonly SvaraActiveGift[]): void {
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

    /** Личният отговор (svara_gift_send_result) — към отворения прозорец за същия requestId. */
    handleSendResult(message: SvaraGiftSendResultMessage): void {
      if (picker === null) return
      // Блокиране, направено докато прозорецът е отворен → затваряне + прозорецът за блокиране.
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

    /** Общ отказ (svara_lobby_error) на чакащия подарък — true, ако е бил за него. */
    failPending(requestId: string, text: string): boolean {
      if (picker === null || pendingSubmit?.requestId !== requestId) return false
      pendingSubmit = null
      picker.handleSendResult(requestId, { ok: false, message: text })
      return true
    },

    /** Подаръците за рисуване (по получател) — без летящите и изтеклите. */
    overlaysFor(matchId: string | null): Record<string, SvaraGiftOverlay> {
      syncMatch(matchId)
      const out: Record<string, SvaraGiftOverlay> = {}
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
      removeBlockedPopup()
    },
  }
}

export type SvaraGifts = ReturnType<typeof createSvaraGifts>
