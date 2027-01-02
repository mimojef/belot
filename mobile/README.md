# Pika.bg Mobile (Capacitor) — Етап 1А, Android прототип

Тънка Capacitor обвивка около СЪЩИЯ клиентски код (`src/`). Тук няма бизнес
логика: играта, протоколът и сървърът са непроменени, а клиентът само се
пакетира локално в приложението (`webDir = ../dist-native`).

> Статус: прототип за проверка на съвместимостта (вариант А за удостоверяване).
> Не е за публикуване. Без плащания, реклами, Meta Pixel и PWA/Service Worker.

## Какво е различно в native билда

| Област | Поведение в native (`vite build --mode native`) |
|---|---|
| Ресурси | Пакетирани в приложението (`dist-native`), без отдалечен URL |
| Сървър | Абсолютен `https://` адрес от `PIKA_NATIVE_SERVER_ORIGIN` (HTTP → `getApiBaseUrl`, WS → `wss://…/ws`) |
| PWA / Service Worker | Изключени (`vite-plugin-pwa` не участва, `initPwa` е no-op) |
| AdSense, Meta Pixel | Не се зареждат (`initializeAnalytics` и двата инжектора излизат рано) |
| Плащания | Всяка POST заявка към `…/checkout` се отказва локално с 403 (`nativePaymentsGuard`) |
| Уеб лендинг при старт | Не се показва (`isRunningAsStandalone()` е `true` в native) |

Уеб билдът е непроменен: константите `__PIKA_NATIVE__`/`__PIKA_NATIVE_SERVER_ORIGIN__`
са `false`/`null` и native клоновете се изрязват (+103 B в основния chunk).

Код: `src/platform/` (`runtimeConfig.ts`, `nativePaymentsGuard.ts`,
`nativeBootstrap.ts`, `pwaRegisterNativeStub.ts`), `vite.config.ts`,
проверка: `npm run check:native-platform`.

## Вариант А за удостоверяване (без промени по сървъра)

Приложението се сервира от `https://app.pika.bg` (виртуален hostname, който
Capacitor прихваща локално, не достига до DNS). Така origin-ът е same-site с
тестовия сървър под `*.pika.bg`, и:

* `SameSite=Lax` бисквитката се праща (включително на WebSocket upgrade);
* origin guard-ът (`isPikaHostname`) и CORS остават непроменени.

Затова тестовият сървър ТРЯБВА да е на хост под `pika.bg` (напр.
`mobile-test.pika.bg`). Хост извън `pika.bg` няма да мине през origin guard-а
и това е умишлено — защитите не се отслабват.

## Сглобяване

Изисквания (към 1А): Node ≥ 24 (Capacitor 9), **JDK 21**, Android SDK
(Platform **37**, Build-Tools, Platform-Tools), Gradle 9.8.2 (сваля се от wrapper-а).

```bash
# от корена на репозиторито — веднъж
npm ci
cd mobile && npm ci

# при всяка промяна на клиента (build + копиране в android/)
cd mobile
export PIKA_NATIVE_SERVER_ORIGIN=https://<тестов-хост>.pika.bg   # PowerShell: $env:PIKA_NATIVE_SERVER_ORIGIN='…'
npm run prepare:android

# debug APK
cd android
./gradlew assembleDebug          # Windows: .\gradlew.bat assembleDebug
# → mobile/android/app/build/outputs/apk/debug/app-debug.apk   (applicationId bg.pika.app.debug)
```

Билдът отказва да тръгне, ако `PIKA_NATIVE_SERVER_ORIGIN` липсва, не е `https://`,
не е чист origin, или сочи към `pika.bg` / `www.pika.bg` (production).
Замяна само с изричен `PIKA_NATIVE_ALLOW_PRODUCTION=1` — не се ползва в 1А.

## Известни ограничения на прототипа (очаквани, не са поправени в 1А)

* Аватари и галерия: сървърът връща относителни `/uploads/…` и `/api/profiles/…/gallery/…`,
  които в WebView не стигат до game сървъра. Поправено на входа на данните (виж „Мобилен
  polish“ по-долу); галерията е защитена с бисквитката, така че се вижда само ако сесията
  е налична (same-site `*.pika.bg`). Проверено с тестове, не и на устройство.
* Микрофон/глас: манифестът съдържа само `INTERNET` — няма `RECORD_AUDIO` / `MODIFY_AUDIO_SETTINGS`.
* `viewport-fit=cover` е включен само в native билда; поведението на изреза/лентите е
  непроверено на устройство (особено сцената на масата в пейзажна ориентация).
* Бутон „Назад“ на Android: поведение по подразбиране на Capacitor, без `@capacitor/app`.
* WebView debugging (`chrome://inspect`): конфигурацията НЕ задава `webContentsDebuggingEnabled`, а Capacitor го следва от
  флага `debuggable` на приложението → включен в debug билда, изключен в release (проверява се от `check:android-release`).
* GDPR банерът за бисквитки остава видим (не е докосван).
* iOS: схемата `capacitor://` е cross-site спрямо `https://…pika.bg` → Вариант А за iOS е недоказан.

## Мобилен polish

| Област | Какво е направено |
|---|---|
| Икона | Adaptive + legacy launcher икони, изведени от `public/icons/pwa-512x512.png` (байт по байт същият файл като `pwa-maskable-512x512.png`): кръгла изрезка около пиката върху плътен фон `#0C0C07`. Оригиналните PWA файлове не се променят. Генератор: `node mobile/tools/generate-android-assets.mjs` (ползва `sharp` от `server/node_modules`). |
| Име | `Pika.bg` (`app_name`, `capacitor.config.json`). |
| Splash | Тъмен фон + същата икона. Android 12+: `windowSplashScreenBackground/AnimatedIcon` на launch темата; преди 12: `drawable/splash.xml` (слой без разтягане; старите `splash.png` са премахнати). |
| Safe-area | `viewport-fit=cover` се добавя само в native билда (Vite плъгин `pika-native-viewport-fit-cover`; уеб `index.html` е непроменен). Компонентите вече ползват `env(safe-area-inset-*)`. Capacitor `SystemBars`: `style: DARK`, `initialViewportFitValueHint: cover`; зад WebView-а прозорецът е тъмен. |
| Медия | `src/platform/nativeMediaUrls.ts`: относителните медийни адреси в HTTP JSON отговорите и WS съобщенията стават абсолютни към game сървъра (само цели JSON низове, само `/uploads/…` и галерия; `/assets/…` остават локални). Уеб билдът не съдържа този код. |

Проверки: `npm run check:native-platform` (A8–A11, B6, C6–C7 покриват полиша).

## Release (Google Play AAB) — Етап 1: hardening и pipeline

Само подготовка: Етап 1 **не** добавя push (FCM), Google Play Billing, гласов чат, `google-services.json` и не променя
плащанията, логин логиката или production адреса. Нищо тук не качва, не комитва и не deploy-ва.

### Какво е различно за release
| Област | Настройка |
|---|---|
| WebView debugging | изключен (следва `debuggable`); debug остава инспектируем |
| Backup | `allowBackup=false` (сесийният кеш не излиза от устройството); `usesCleartextTraffic=false` |
| Разрешения | само `INTERNET` (списъкът е в `mobile/tools/release-policy.json`; промяна = умишлено решение) |
| Версия | `mobile/android/version.properties` (`VERSION_CODE` расте при всяко качване; `VERSION_NAME` = `x.y[.z]`) |
| Подпис | само от ВЪНШЕН `keystore.properties`; без него `bundleRelease`/`assembleRelease` отказват да се изградят |
| Origin | задава се при билд (`-ServerOrigin`); канал `production` → само `https://www.pika.bg` или `https://pika.bg`; `staging` → `https://<име>.pika.bg` |

### Keystore (извън репото — никога не се създава, копира или комитва от скриптовете)
Upload ключът се създава веднъж от собственика (извън репото, напр. в защитена папка) и се пази с резервно копие.
Файлът `keystore.properties` (също извън репото) съдържа 4 реда: `storeFile`, `storePassword`, `keyAlias`, `keyPassword`
(пътят в `storeFile` е абсолютен; във Windows ползвай `/` или `\`). Скриптът отказва файл вътре в репото, `debug.keystore`
и липсващи ключове; стойностите на паролите не се четат и не се печатат. `.gitignore` пази `*.jks`, `*.keystore`, `keystore.properties`.

### Команда (PowerShell, от корена на репото, чисто работно дърво)
```powershell
.\mobile\tools\build-release-aab.ps1 -Channel production -ServerOrigin https://www.pika.bg -ConfirmProduction `
    -KeystoreProperties C:\secure\pika\keystore.properties -LastUploadedVersionCode 0 `
    -EnvScript D:\Android\scripts\env-android.ps1     # JAVA_HOME/ANDROID_HOME, ако не са зададени
```
Стъпки: preflight (канал/origin, версия, keystore) → `check:android-release` + `check:native-platform` → `npm run prepare:android`
→ `gradlew bundleRelease` → проверка на AAB. Резултат: `mobile/android/app/build/outputs/bundle/release/app-release.aab`
(+ `release-report.json` без тайни). `-AllowDirty` е само за тест; `-TestOnlyAllowDebugSigning` е само за проверка на самия pipeline
(резултатът е с debug подпис и Google Play го отхвърля).

### Проверки
* `npm run check:android-release` — конфигурация (applicationId, версия, манифест, разрешения, `.gitignore`, тайни, Gradle подпис),
  guardrails на скрипта и поведение на верификатора върху синтетични данни (без keystore и без Android SDK).
* `node mobile/tools/verify-release-artifact.mjs --artifact <файл.aab> --channel <production|staging> --origin <https://…>` —
  applicationId, versionCode/versionName, targetSdk, разрешения, `allowBackup`/cleartext/`debuggable`, exported компоненти,
  `capacitor.config.json`, вграден origin (production: без чужди `*.pika.bg` адреси), забранени файлове, сканиране за тайни
  (резултатът никога не съдържа намерената стойност) и подпис (не е debug сертификат).

## Google Play Billing v1 (Android) — Етап 2

В Android се продават **жълтици, VIP дни и стандартни bundle-и** (еднократни, консумируеми продукти). Уеб (Stripe) е непроменен.
Отложени: подаряване, оферти (banner), персонализация, кошници и динамични отстъпки. Промоциите са **отделни фиксирани Play
продукти с бонус жълтици**. Библиотека: Play Billing Library **9.2.1** (`variables.gradle` → `playBillingVersion`).

### Поток
1. `POST /api/play/prepare` `{kind, packageId}` (или `{productId}`) — сървърът създава запис `prepared` в `play_purchases` и връща
   `productId`, `obfuscatedAccountId` (HMAC на профила, без лични данни) и `obfuscatedProfileId` (= id на записа).
2. Native: `isReady` → `queryProductDetails` → `launchPurchase` (Java мост `PikaBillingPlugin`; **никога** acknowledge/consume).
3. `POST /api/play/verify` `{productId, purchaseToken, playPurchaseId}` — сървърът пита Google Play Developer API
   (`purchases.productsv2`), проверява SKU, акаунт, токен и състояние; едва тогава начислява през **съществуващите**
   `fulfillPaidPurchase` на coin/vip/bundle магазините (ledger ред с `provider='google_play'`), после консумира покупката.
   Ledger редът **не** се създава при `prepare` и не е pending източник: единственият pending запис е `play_purchases`. Редът се
   вмъква едва при `verify`, в един синхронен блок (insert → начисляване → `paid`), и при неуспех се изтрива (виж „Изолация“).
4. `POST /api/play/recover` — при старт приложението праща непотребените покупки от Google Play (`queryUnconsumed`);
   прекъснати покупки се довършват идемпотентно. `PENDING` не начислява нищо.
5. Void/refund: таймерът `GOOGLE_PLAY_MAINTENANCE_INTERVAL_MS` чете Voided Purchases API и записва в **съществуващия** payment-review
   поток (`not_creditable`, `provider='google_play'`). Няма дълг, clawback, отрицателен баланс или блокиране.

### Изолация Stripe ↔ Google Play
Stripe SQL заявките в coin/vip/bundle магазините **не филтрират по `provider`** и не са променяни. Затова изолацията е двупластова:
1. **Код** (`playBillingService.ts`): `play_purchases` е единственият pending източник; pending Play ledger ред съществува само в
   синхронния блок на `verify` (без `await`), при неуспех/изключение се изтрива (rollback), остатъци от срив се чистят при
   стартиране и във всеки `runMaintenance`; ако `purchase_id` е зает от ред на друг доставчик, `verify` отказва, без да го пипа.
2. **База** (миграция `20270102_002_play_billing_isolation.sql`, 9 тригера + таблица `play_credit_gate`): `provider='google_play'` ⇔
   `provider_checkout_session_id` започва с `play:` (Stripe: `cs_…`); `provider` е неизменен; Play ред може да стане `paid` само докато
   Play service-ът е отворил gate за този `purchase_id`. Условията са неверни за всеки легитимен Stripe ред → Stripe е непроменен.
   Бъдеща миграция, която прекроява някоя от трите ledger таблици, губи тригерите — `check:play-billing-isolation` [K1] го хваща.
Доказателства: `npm run check:play-billing-isolation` (в `server/`).

### Product ID модел
`pika_vip_30 | pika_vip_180 | pika_vip_365`, `pika_coin_<съдържание>`, `pika_bundle_<съдържание>` — малки букви, цифри, `_`, ≤ 64 знака;
**никога не съдържат цена**. Ново съдържание/бонус = нов ID. Продуктите са в таблица `play_products` (няма seed): въвеждат се
оперативно (SQL/скрипт), заедно със същите продукти в Play Console. Пакет от уеб каталога се свързва по `package_ref`
(= `package_key`; за VIP — `vip_30|180|365`). Android-only промо продукт няма вход в текущия UI (достъпен е само по `productId`).

### Конфигурация (само променливи на средата; в репото няма стойности)
`GOOGLE_PLAY_BILLING_ENABLED`, `GOOGLE_PLAY_PACKAGE_NAME`, `GOOGLE_PLAY_SERVICE_ACCOUNT_FILE` (абсолютен път ИЗВЪН репото),
`GOOGLE_PLAY_OBFUSCATION_KEY`, `GOOGLE_PLAY_ACCEPT_TEST_PURCHASES`, `GOOGLE_PLAY_MAINTENANCE_INTERVAL_MS` — виж `server/.env.example`.
Без `GOOGLE_PLAY_BILLING_ENABLED=1` модулът не е активен и сървърът се държи както досега.

### Какво е проверено и какво НЕ
* Проверено: `npm run check:play-billing` и `npm run check:play-billing-isolation` (в `server/`, фалшив Google Play API върху
  реалната схема и реалните Stripe магазини), `npm run check:native-billing`
  (facade с фалшив native мост), `check:android-release`, `check:native-platform`; Java мостът се компилира срещу Billing 9.2.1.
* **Не е проверено срещу реален Google**: REST пътищата/отговорите следват официалната справка, но нито една заявка не е изпълнявана с
  реален service account; native потокът не е пускан на устройство. Нужни са Play Console акаунт, качен AAB и license testers.
