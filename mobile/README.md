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
* `webContentsDebuggingEnabled: true` (chrome://inspect) — само за прототипа.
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
