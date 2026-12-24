// „Празнични оферти“ — банер оферти в реално време през СЪЩЕСТВУВАЩАТА WebSocket връзка.
//
// Преди: клиентът питаше за банер оферти САМО веднъж — 2,5 s след зареждане на страницата — и затова
// активирана (или насрочена и стартирала) оферта не стигаше до вече онлайн потребителите до презареждане.
//
// Сега: услугата за промоции вече следи границите (насрочен старт/край през ЕДИН таймер до най-близката
// граница) и вика onChange след всяка административна промяна. Тук се слуша onChange и, САМО ако наборът
// от публични банер оферти реално се е променил, всеки онлайн профил получава `shop_banner_offers` с
// неговия персонален списък (честота, приоритет, „в игра“ — решени на сървъра). Без нов таймер, без
// периодично запитване, без HTTP от клиентите.
//
// Натоварване: изпращането е на порции (setImmediate между тях), за да не блокира event loop-а при много
// връзки; персоналното съобщение се строи веднъж на профил (няколко раздела получават едно и също).

import type { ShopBannerOffersMessage } from '../protocol/messageTypes.js'
import type { ShopPromotionService } from './shopPromotionService.js'

export type ShopBannerOffersBroadcasterDeps = {
  service: Pick<ShopPromotionService, 'getPublicState' | 'getBannerOffersPush' | 'onChange'>
  /** Свързани връзки с удостоверен профил (гостите не получават банери). */
  listConnections: () => Array<{ connectionId: string; profileId: string }>
  send: (connectionId: string, message: ShopBannerOffersMessage) => void
  /** По подразбиране setImmediate. */
  defer?: (fn: () => void) => void
  batchSize?: number
  logError?: (message: string, error: unknown) => void
}

export type ShopBannerOffersBroadcaster = {
  /** Изпраща на всички (на порции) — за тестове и ръчно извикване. */
  broadcastNow(): void
  dispose(): void
}

const DEFAULT_BATCH_SIZE = 50

export function createShopBannerOffersBroadcaster(deps: ShopBannerOffersBroadcasterDeps): ShopBannerOffersBroadcaster {
  const defer = deps.defer ?? ((fn: () => void) => { setImmediate(fn) })
  const batchSize = Math.max(1, deps.batchSize ?? DEFAULT_BATCH_SIZE)
  const logError = deps.logError ?? ((message: string, error: unknown) => console.error(message, error))

  let generation = 0
  let disposed = false

  /**
   * Подпис на публичния набор оферти: промяна само на кампания за намаление не е причина за съобщение.
   * Включва пълното публично състояние на офертите (вкл. `frequency`), затова смяна НА ЧЕСТОТАТА на активна оферта
   * при непроменен набор от оферти също води до нов push (виж `updateBannerOfferFrequency`).
   */
  function readSignature(): string {
    return JSON.stringify(deps.service.getPublicState().offers)
  }
  let lastSignature = readSignature()

  function broadcastNow(): void {
    if (disposed) return
    const myGeneration = ++generation
    const targets = deps.listConnections()
    const memo = new Map<string, ShopBannerOffersMessage>()
    let index = 0

    const step = (): void => {
      // Нова промяна е стартирала по-нов цикъл (обхваща всички) — този спира.
      if (disposed || myGeneration !== generation) return
      const end = Math.min(index + batchSize, targets.length)
      for (; index < end; index += 1) {
        const target = targets[index] as { connectionId: string; profileId: string }
        let message = memo.get(target.profileId)
        if (message === undefined) {
          try {
            message = { type: 'shop_banner_offers', ...deps.service.getBannerOffersPush(target.profileId) }
          } catch (error) {
            logError('[shop-banner-offers] build push failed', error)
            continue
          }
          memo.set(target.profileId, message)
        }
        try {
          deps.send(target.connectionId, message)
        } catch (error) {
          logError('[shop-banner-offers] send failed', error)
        }
      }
      if (index < targets.length) defer(step)
    }
    step()
  }

  const unsubscribe = deps.service.onChange(() => {
    try {
      const signature = readSignature()
      if (signature === lastSignature) return
      lastSignature = signature
      broadcastNow()
    } catch (error) {
      logError('[shop-banner-offers] change handling failed', error)
    }
  })

  return {
    broadcastNow,
    dispose(): void {
      disposed = true
      unsubscribe()
    },
  }
}
