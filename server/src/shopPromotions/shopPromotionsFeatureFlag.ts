// Централен feature flag за „Празнични оферти“. ЕДИНСТВЕНОТО място, което чете
// SHOP_PROMOTIONS_ENABLED (по модела на campaignsFeatureFlag.ts).
//
// Изключен по подразбиране: активен САМО при точно "1". Чете се при всяко
// извикване (не се кешира), за да могат тестовите сървъри да го сменят.
//
// ГАРАНЦИЯ (Етап 1 → Етап 2): флагът решава САМО дали се прилагат промоции —
// нови намалени цени и нови покупки на банер оферти. Той НИКОГА не бива да
// се проверява от webhook/начисляването на вече започнати плащания: тези
// покупки носят собствена моментна снимка на цената и съдържанието в ledger-а
// и се начисляват независимо от флага (също и след rollback на кода).

export const SHOP_PROMOTIONS_FEATURE_ENV = 'SHOP_PROMOTIONS_ENABLED'

export function isShopPromotionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[SHOP_PROMOTIONS_FEATURE_ENV] === '1'
}
