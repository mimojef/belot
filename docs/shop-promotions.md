# Празнични оферти — документация и статус

Последна актуализация: 2026-12-17. Клон: `feature/shop-promotions` (от `v2-clean-architecture` e67c0e56).

## Статус

| Етап | Съдържание | Статус |
|---|---|---|
| 1 | DB + ценово ядро + жизнен цикъл + admin/public API + преглед + изображения | Завършен, commit `c290b961` |
| 2 | Stripe checkout, webhook, кредитиране, история, Admin → Плащания | **РЕАЛИЗИРАН, ПУБЛИКУВАН, ОЧАКВАЩ OPUS ОДИТ** (работен checkpoint, БЕЗ окончателно финансово одобрение) |
| 3 | Визуален админ панел | Не е започнат |
| 4 | Визуални банери и магазин (клиентски UI) | Не е започнат |

Функцията е изключена: `SHOP_PROMOTIONS_ENABLED` не е зададена (по подразбиране изключено). Промоциите НЕ са активирани, нищо не е deploy-нато.

## Одобрени продуктови решения

- Два независими модула: **намаления в магазина** (кампании) и **банер оферти**. Обикновените цени (`coin_packages`, `admin_settings`, `shop_bundle_packages`) никога не се презаписват.
- **Намаления:** най-много една активна кампания (уникален индекс в DB). Правила: общ процент, процент по категория (`coins`/`vip`/`bundle`), по продукт (процент или ръчна крайна цена), изрично изключване. Приоритет: ръчна цена > процент на продукт > процент на категория > общ процент; намаленията не се натрупват. Процент само цяло число 1..90; минимална продажна цена 50 цента; продажната цена трябва да е строго по-ниска от редовната; закръгляне `floor((regular × (100 − p) + 50) / 100)`. Парите са цели евроценти.
- **Банер оферти:** само жълтици, само VIP или комбинирана; без подаръци (наградата е винаги за купувача); неограничен брой покупки на профил, като нова покупка на същата оферта е позволена след приключила; приоритет и честота на показване (веднъж за профил / дневно по София / всяка сесия); **само карта** (вкл. Apple/Google Pay през `card`).
- Само администратор управлява промоциите. Активирането изисква изрично потвърждение (`confirm: true`).
- Режим „Преглед“: администраторът вижда непубликувани елементи само за преглед и **не може да купува** в този режим.
- Изображенията са обработен WebP в базата; достъп само през удостоверен Node маршрут, без публичен файл.
- Историята на цените започва от деня на миграцията (2026-12-17); минала цена не се измисля.
- Клиентската сума (`expectedPriceCents`) е само потвърждение и никога не определя цената. Остаряла или липсваща при намаление → HTTP 409 `price_changed`, без Stripe сесия.
- Флагът спира показването, промо цените и новите промо сесии, но **не** спира webhook-а, кредитирането на стартирани покупки, историята и възстановяването.
- Статистика по промоция = брой успешни платени покупки + брутен приход в EUR. Без показвания, кликове и конверсии.
- Финансовите записи се запазват при изтриване на профил (`profile_id` става NULL, снимка на идентификатора).
- Не се разширяват refund/dispute обработките за целия сайт; не се изгражда паралелна платежна система.

## Етап 2 — какво е реализирано

- Единно ценово ядро `server/src/shopPromotions/purchasePricing.ts`; `resolvePurchasePricing` в `shopPromotionService.ts` (резолюция преди `BEGIN IMMEDIATE`, без държане на SQLite транзакция по време на Stripe).
- Ledger-ите за монети, VIP и пакети имат `promotion_id` и `regular_price_cents` (NULL = редовна цена). `isPendingSnapshotCurrent`/`isPurchaseOfferCurrent` сравняват цена, `promotion_id` и съдържание; остарелият pending ред се скрива (`hidden_at`), не се отказва.
- `shopOfferPurchaseStore.ts` + `shop_offer_purchase_ledger`; `POST /api/shop/offer-checkout`, `GET /api/shop/offer-purchases`; unique индекс за един неприключен ред на (профил, оферта); idempotency ключ за Stripe.
- Webhook: клон `shop_offer` преди coin fallback-а, независим от флага; непознат изричен `purchaseType` → `payment_review_issues` тип `unknown` (миграция `20261217_004`); атомарно кредитиране (CAS `pending→paid` + портфейл + VIP grant + VIP статус в една транзакция); VIP се удължава от `max(сега, active_until)`; присъединяване на „осиротяла“ сесия по `purchaseId` (само за оферти, само към ред без сесия, със съвпадение на сума/валута).
- `server/src/shop/createStripeClient.ts` — единствено място за Stripe клиент; тестов хук (`sk_test_` + `STRIPE_TEST_API_BASE_URL`) към локален mock.
- Admin → Плащания: `source: 'offer'` в списъка, сумите и детайла; клиентският тип `AdminPaymentSource` е разширен (без визуална промяна).

## Резултати от тестовете (2026-12-17)

Всички на временни бази и локален Stripe mock (`sk_test_`, без мрежа, без реални плащания, без production ключове/база).

Нови проверки — всички минават:
- `check:shop-promotion-purchase-pricing` 18/0
- `check:shop-offer-purchase-store` 25/0 (включително 4 отделни процеса едновременно)
- `check:shop-offers-http` 38/0 (реалният `index.ts` + Stripe mock + рестарт на сървъра за „флаг изключен“)
- `check:shop-promotions-migration-upgrade` 9/0 (чиста база + надграждане на представителна база; идемпотентно)

Регресия (31 от 33 минават): Етап 1 (pricing 17, store 38, catalog-guard 16, http 18); `payment-migrations-upgrade`; `vip-purchase-store` 21; `bundle-purchase-store` 26; `bundle-package-visual-key` 8; `bundle-payer-migration` 16; `shop-purchase-flow` 45; `paid-gift-*` 26+12; `gift-*` 20+7+11; `admin-payments` 142; `admin-payments-vip-aggregation` 54; `admin-info-payment-stats-http` 15; `admin-vip-price-settings` 12; `payment-retry-checkout-names` 24; `stale-pending-purchase-offer` 32; `stripe-old-session-and-payment-review` 23; `campaign-purchase-hooks` 21; `profile-deletion-financial-attribution` 20; `stripe-webhook-payment-review-http` 14; `shop-bundle-checkout-http` 22; `vip-checkout-http` 20; `profile-customization-checkout-webhook-http` 41. `tsc` е чист за `server/src`, за новите скриптове и за клиента.

### Двата оставащи неуспешни регресионни теста

1. `check:vip-price-refresh-bug` — ръчно изградената схема в скрипта няма `recipient_profile_id`, а `vipPurchaseStore` я ползва още от e67c0e56 (17 обръщения; скриптът ѝ при e67c0e56 има 0). Реалната грешка (`no such column: recipient_profile_id`) е маскирана от EBUSY при изтриване на временната база. Не е свързан с Етап 2 по причина, установена от кода; не е изпълняван на чист HEAD.
2. `checkAdminPaymentsCombinedPagination` — `admin register status=400`: скриптът регистрира без verification flow (`visitorId` + потвърждение на имейл). Файлът е непроменен; auth кодът не е пипан. Причината е изведена от кода, не е доказана на чист HEAD. Виж паметта „HTTP harness регистрация“.

## Установени финансови рискове

1. Стара промо Stripe сесия остава платима до изтичането си в Stripe (по подразбиране 24 часа) по договорената цена — дори след спиране на кампанията.
2. Монети, VIP и пакети не задават `payment_method_types` (методите се управляват от Stripe Dashboard); асинхронните събития за тях и досега не се обработват. Само офертите са ограничени до карта.
3. Присъединяване на „осиротяла“ сесия по `purchaseId` има само за оферти; при монети/VIP/пакети такова плащане отива в `payment_review_issues`.
4. При присъединяване със грешна сума сесията остава записана на реда (който остава `pending`) и се вижда за ръчен преглед — присъединяването става преди проверката на сумата.
5. `regular_change` в ценовата история се записва с реалното време, не с часа на store-а (проявява се само със симулиран часовник).
6. Нищо не е изпитвано с реален Stripe, реални карти, production данни или натоварване; всичко е на mock.
7. Няма HTTP тест за подарък с намаление (покрит само на store ниво; HTTP пътят споделя кода, но изисква приятелство).
8. Rollback: само изключване на флага. НЕ връщай към backend без клона `shop_offer` докато има неприключени сесии — платена сесия би останала без кредит.
9. Ред на deploy: първо код + миграции с изключен флаг, проверка на webhook-а, една реална тестова покупка, и чак тогава флагът.

## Задачи за независимия Opus одит

1. `shopOfferPurchaseStore.fulfillPaidPurchase` и кредитната транзакция; риск 4 (присъединяване преди проверка на сумата).
2. `obtainPendingPurchaseCheckoutSession`, `resumeCoinPurchaseCheckout` и всички пътища за повторно отваряне: може ли нова сесия да получи стара цена или стар `promotion_id`?
3. Момент на приемане във всеки от четирите handler-а (монети, VIP, пакет, оферта): резолюция → проверка на очакваната цена → COMMIT без `await` между тях.
4. `index.ts`: непознат изричен `purchaseType` никога не се кредитира; `reportUncreditedPaidCheckout('offer'|'unknown')` връща 500 само при неуспешен запис.
5. Метаданни/методи на плащане за монети/VIP/пакети (риск 2): нужда от асинхронни методи или от ограничение до карта.
6. Профилно изтриване и `profileDeletionExecutor`: снимката за оферти и поведението при късен webhook за изтрит купувач.
7. Дали си струва HTTP тест за подарък с намаление (риск 7).
8. Двата оставащи неуспешни теста — потвърждение, че не са причинени от Етап 2 (изпълнение на чист HEAD).

## Оставащи етапи

1. Независим Opus одит на Етап 2 (поправки по констатациите).
2. Етап 3 — визуален админ панел (създаване/планиране/активиране/спиране на кампании и оферти, преглед, журнал, статистика).
3. Етап 4 — визуални банери и магазин (клиентски UI: промо цени, зачертана цена, банер офертите, потвърждение на промяна на цената при 409 `price_changed`).
4. Преди production: чеклист за Stripe Dashboard (webhook събития `checkout.session.completed` и `checkout.session.expired`; съвпадение на `STRIPE_WEBHOOK_SECRET`; кои методи на плащане са включени — препоръка само карти/портфейли; валута EUR), deploy по реда по-горе, едва тогава `SHOP_PROMOTIONS_ENABLED=1`.

## Продължаване от домашния компютър

1. `git fetch origin && git checkout feature/shop-promotions && git pull --ff-only`. Очакван HEAD: commit „feat(shop-promotions): implement Stripe payments and fulfillment“ върху `c290b961`. Не прави merge, rebase или deploy.
2. Не пипай `feature/domino` (4a11c3eb), `v2-clean-architecture` (e67c0e56), `main`, stash-овете и diagnostics worktree.
3. Зависимости: `npm i` в корена трие `sharp`/`ws` — възстанови с `--no-save` (виж паметта „Dev среда“). За сървъра: `cd server && npm i` при нужда. Работното дърво е CRLF на Windows (commit-нато като LF); предупрежденията „LF will be replaced by CRLF“ са нормални.
4. Проверка (само ако е нужно; без реален Stripe и без production DB): `cd server && npm run check:shop-promotions` (включва новите проверки); `npx tsc --noEmit -p tsconfig.json`.
5. Не активирай промоциите и не задавай `SHOP_PROMOTIONS_ENABLED`. Не започвай Етап 3 преди одита на Етап 2.
6. Файлове: ценово ядро `server/src/shopPromotions/`; checkout/Stripe `server/src/shop/`; ledger-и `server/src/db/`; тестове `server/scripts/checkShop*.ts`, `shopHttpHarness.ts`, `stripeMockServer.ts`.
