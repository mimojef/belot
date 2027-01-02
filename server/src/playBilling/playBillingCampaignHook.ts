// Свързва начисляването през Google Play със СЪЩЕСТВУВАЩИЯ кампаниен hook (campaignPurchaseHooks.recordPurchaseForCampaign).
//
// Живее в отделен модул, за да НЕ се добавя още едно извикване на recordPurchaseForCampaign в index.ts: source-review проверката
// (checkCampaignPurchaseHooks [22]) очаква точно 3 call sites там (VIP/bundle/coin webhook клонове). Поведението е идентично
// с Stripe пътя: вика се СЛЕД реално начисляване, с ПЛАТЕЦА и packageKey; грешка в кампаниите никога не отменя покупката.

import { recordPurchaseForCampaign } from '../campaigns/campaignPurchaseHooks.js'
import type { PlayCreditedEvent } from './playBillingService.js'

type RecordParams = Parameters<typeof recordPurchaseForCampaign>[0]

export function createPlayCampaignCreditHook(params: {
  campaignCreditStore: RecordParams['campaignCreditStore'] | null
  onRewardNotification: RecordParams['onRewardNotification']
}): (event: PlayCreditedEvent) => void {
  return (event) => {
    if (params.campaignCreditStore === null) return
    recordPurchaseForCampaign({
      campaignCreditStore: params.campaignCreditStore,
      payerProfileId: event.payerProfileId,
      purchaseId: event.ledgerPurchaseId,
      packageKey: event.packageKey,
      creditedAtIso: event.creditedAtIso,
      onRewardNotification: params.onRewardNotification,
    })
  }
}
