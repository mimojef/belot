# Mobile App (Capacitor) — Етап 1А: проверки, инструменти, тестова среда

Клон `feature/mobile-app` (worktree `D:\Project\Belot-V2-mobile-app`), база `479022a9`.
Резултатът от 1А е в checkpoint `746f6ffa`; Етап 1Б (реален тест на телефон и мобилен polish) е в §5.
Без merge в основния клон и без deploy. Свързано: `mobile/README.md`.

## 1. Резултат от `check:frontend-deploy-atomic` (НЕЗАВЪРШЕНА)

Пусната веднъж върху променения клон (`timeout 900`):

| | |
|---|---|
| PASS | **47** |
| FAIL | **0** |
| Лимит | 900 s |
| Изход | **exit=124 (timeout)** |
| Статус | **Проверката е незавършена** — няма краен ред „Passed/Failed“ |

Не е повтаряна и не е пускана върху baseline (по нареждане). Последният печатан
ред: `Тествам HTTP verification gate (VERIFY_BASE_URL)...`.

### Анализ на последната стъпка — [16] HTTP verification gate (само четене на кода)

Какво прави стъпка [16] (`scripts/checkFrontendDeployAtomic.ts:756-`):

1. Създава fixture проект: копира `package.json`, `vite.config.ts`, `tsconfig.json`,
   `index.html`, `src/`, `server/src/`, `public/` (≈28 MB), junction към `node_modules`,
   `git init` + commit.
2. Стартира локален mock „origin“ на `127.0.0.1:<случаен порт>` (в същия Node процес).
3. Пуска `deployFrontendAtomic.sh` **три пъти** с `VERIFY_BASE_URL=<mock>`:
   [16a] happy path, [16b] „инцидентът“ (блокиран asset → очаква се отказ), [16c] провал след switch.
4. Всяко пускане прави пълен `npx tsc` + `npx vite build` + `validatePrecacheClosure.mjs`,
   и чак тогава HTTP проверките (curl, `--max-time 15` на заявка).

Вероятна причина за изтичането: **натрупано време, не забиване на HTTP стъпката.**

* Банерът „Тествам HTTP verification gate…“ се печата ПРЕДИ създаването на fixture-а и
  преди каквато и да е заявка. Няма нито един [16a] резултат → времето е свършило по
  време на fixture-а или на първия build на [16a], преди да стигне до curl.
* Целият check прави 19 извиквания на deploy скрипта; ≈14 от тях изпълняват пълен
  build (11 преди [16] + 3 в [16]).
* Измерено на тази машина (warm): `tsc` ≈ 24 s, `vite build` ≈ 19 s → ≥ 43 s на deploy.
  14 × 43 s ≈ 600 s само за build; fixture build-овете са студени, плюс копията на
  `public/` (4 fixture-а), `git init` и `bash`/`curl` на Windows → реалният бюджет е
  около и над 900 s. [16] е последната стъпка, така че първа пада от лимита.
* HTTP частта е ограничена: всеки curl има `--max-time 15`, mock-ът е локален и в
  същия процес; дори напълно „мълчащ“ сървър би добавил най-много десетки секунди на deploy.

Недоказано (няма времеви отпечатъци в лога): точната секунда, в която е спряло.
Потвърждение без да се променя скриптът: само [16] с по-голям лимит и времеви
отпечатъци (изисква отделно одобрение). Изменения на deploy скрипта: няма.
Тази работа не добавя натоварване към уеб билда (+103 B в основния chunk).

## 2. Инсталирани инструменти (само в `D:\Android\`)

| Компонент | Източник | Проверка |
|---|---|---|
| JDK — Eclipse Temurin **21.0.13.1+2** (`D:\Android\jdk-21`) | GitHub releases на Adoptium (адресът идва от `api.adoptium.net`) | SHA-256 `bbebea14…d4fbf2` съвпада с API-то |
| Android cmdline-tools **r19** (`D:\Android\sdk\cmdline-tools\latest`) | `dl.google.com/android/repository/commandlinetools-win-13114758_latest.zip` | SHA-1 `54a582f3…5aac115` съвпада с `repository2-3.xml` |
| Gradle **9.8.2** (`D:\Android\gradle-home`) | `services.gradle.org` през wrapper-а | — |

* Ревизия 24 (най-новата) и 23 са с нов `android.exe`, който на тази Windows сборка (10.0.26300)
  не стартира — липсва API-set DLL `api-ms-win-core-delayload-l1-1-0` (`0xC0000135`).
  Затова е ползвана ревизия 19 с класическия Java `sdkmanager`.
* Глобално НЕ е променено нищо: `PATH`, `JAVA_HOME` и регистърът са непроменени.
  Променливите се задават само в процеса — `D:\Android\scripts\env-android.ps1`
  (локални скриптове на тази машина: `env-android.ps1`, `accept-sdk-licenses.ps1`, `build-debug-apk.ps1`; не са в репото).
  `ANDROID_USER_HOME` и `GRADLE_USER_HOME` също са в `D:\Android\`.
* Android Studio не е инсталирана. `platform-tools` (adb) не е инсталиран — не е нужен за build,
  нужен е за инсталиране на APK по кабел (Етап 1Б).
* Node.js и Git не са докосвани; конфигурацията на основния проект не е променяна.

### Блокер: лицензи на Android SDK

Билдът стигна до SDK стъпката и спря с:

```
Failed to install the following Android SDK packages as some licences have not been accepted.
  build-tools;36.0.0     Android SDK Build-Tools 36
  platforms;android-37.0 Android SDK Platform 37.0
```

Лицензите НЕ са приети (`D:\Android\sdk\licenses` не съществува). Автоматичното им
приемане от мое име беше отказано от системата за сигурност и не е заобикаляно.
Нужни компоненти: **`build-tools;36.0.0`** (не 37 — така иска AGP 9.4.1) и **`platforms;android-37.0`**.

Какво прави потребителят (интерактивно, в обикновен PowerShell):

```powershell
D:\Android\scripts\accept-sdk-licenses.ps1        # чете лицензите и пита y/N
D:\Android\scripts\build-debug-apk.ps1            # prepare:android + gradlew assembleDebug
```

След приемане AGP сам сваля двата пакета (или: `sdkmanager --sdk_root=D:\Android\sdk "platforms;android-37.0" "build-tools;36.0.0"`).

## 3. Тестова среда — конкретна конфигурация (предложение, НЕ е стартирана)

Принципи: нищо от production (сървър, база, .env, акаунти); отделна празна база; HTTPS/WSS;
хост под `pika.bg`, защото origin guard-ът приема само `*.pika.bg` (Вариант А; защитите не се отслабват).

**Компоненти**

| Какво | Стойност |
|---|---|
| Код на сървъра | `D:\Project\Belot-V2-mobile-app\server` (същия HEAD), веднъж `npm ci` там |
| Старт | `cd server && npx tsx src/index.ts` (без `watch`, за стабилна сесия) |
| Порт | `PORT=3101` (не 3001 — да не се засича с обичайния dev сървър) |
| База | `server/database/data/` **в това worktree** (gitignored, нова празна; миграциите се прилагат при старт). Не се споделя с `D:\Project\belot-v2` |
| `.env` | НОВ `server/.env` само с `PORT=3101` и `CLIENT_ORIGIN=https://app.pika.bg`. **Не се копира** `.env` от основния checkout. Без Stripe, Brevo, LiveKit ключове; всички feature флагове празни |
| Хост за приложението | `mobile-test.pika.bg` (една build константа: `PIKA_NATIVE_SERVER_ORIGIN`) |
| HTTPS/WSS | Cloudflare Tunnel (именуван): `cloudflared tunnel login` (еднократно, браузър) → `tunnel create pika-mobile-test` → `tunnel route dns pika-mobile-test mobile-test.pika.bg` → `config.yml`: `ingress: hostname mobile-test.pika.bg → http://localhost:3101` → `tunnel run`. `cloudflared` 2026.12.2 е инсталиран, няма вход |
| Регистрация | По подразбиране `email_code` иска Brevo → в тестовата база: `UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'` (`node:sqlite`, след първия старт) и рестарт |

**Защо тунел, а не чисто локално HTTPS:** реален сертификат без доверие към собствен CA в APK,
работи от всякаква мрежа, и повтаря production пътя (сървърът вече чете `cf-connecting-ip`).
`Host` се запазва (`mobile-test.pika.bg`), WebSocket минава без допълнителна настройка.

**Рискове и смекчения**

* Сървърът слуша на `0.0.0.0` (`HOST` е константа в `index.ts`). При Windows Firewall
  подканата за достъп: откажете за Public/Private — тунелът се връща през `localhost`, не иска входящо правило.
* Публичен URL + `direct` регистрация → кой да е може да създаде акаунт. База е безценна и изхвърляема;
  смекчения: тунел само по време на тест; по желание Cloudflare WAF правило „разреши само моя IP“ за този хост;
  след теста — спиране на тунела и изтриване на `server/database/data/`.
* `mobile-test.pika.bg` е предложение; смяната е само преглобяване на APK.

**Резервен вариант (без излизане в интернет):** `A` запис `mobile-test.pika.bg` → LAN IP на PC-то
(с резервация), локален TLS (Caddy `tls internal`), и debug-only `network_security_config`
с доверие към този CA в APK. По-сложен; не е препоръчан за 1А.

**Проверка преди APK:** `https://mobile-test.pika.bg/health`; WSS (`wss://…/ws?tp=1`) от DevTools;
регистрация → вход → сесията оцелява след убиване на приложението.

## 4. APK — билднат (02.01.2027)

Лицензите на Android SDK са приети от собственика (`D:\Android\sdk\licenses`, 8 файла, 19:28).
Сървър в билда: `https://mobile-test.pika.bg` (тунел и DNS не са създавани; production не е ползван).

| | |
|---|---|
| Резултат | **BUILD SUCCESSFUL in 4m 15s** (62 задачи) |
| Файл | `D:\Project\Belot-V2-mobile-app\mobile\android\app\build\outputs\apk\debug\app-debug.apk` |
| Размер | 34 463 513 байта (32,87 MiB) |
| SHA-256 | `01F6FCEAACE6023C5A07DB8EC3C90FCCA4573EA365F2FE1CA7B3CFE5B4BD9F94` |
| applicationId | `bg.pika.app.debug` (versionName `1.0-debug`, versionCode 1) |
| minSdk / targetSdk / compileSdk | 26 / 37 / 37 |
| Разрешения | само `INTERNET` (+ вътрешното `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`); няма `RECORD_AUDIO` |
| Подпис | APK Signature Scheme v2, debug сертификат (`CN=Android Debug`); keystore в `D:\Android\user-home` |
| Съдържание | 445 web файла в `assets/public`; няма `sw.js`, manifest, workbox; вграден `https://mobile-test.pika.bg`; няма AdSense/Meta домейни; няма production API адрес |

AGP сам свали `build-tools;36.0.0`, `platforms;android-37.0` и `platform-tools` (adb); последният не е искан от мен,
но го доинсталира AGP след приемането на лицензите. Gradle daemon е спрян.
`%USERPROFILE%\.android\analytics.settings` (127 B) е създаден в 19:18 (най-вероятно от `sdkmanager --list` r19;
не е проверено) и не е пипан.

Към края на 1А APK-то не е инсталирано и не е стартирано на устройство; това е направено в Етап 1Б (§5).

> Забележка: §3 по-горе е оригиналното предложение. Два от предположенията му се оказаха
> неверни (виж „Корекции към §3“ в §5): `pika.bg` не е в Cloudflare и стартът на сървъра иска
> още две неща.

## 5. Етап 1Б — реален тест на телефон и мобилен polish (02.01.2027)

Устройство: Xiaomi M2101K6G, Android 13, ADB през USB. Инсталирането е с `adb install -r`
(`bg.pika.app.debug`, един и същ debug подпис → обновяване без деинсталиране).

### 5.1 Два различни APK (не са взаимозаменяеми)

| | Мрежов тест | Polish |
|---|---|---|
| SHA-256 | `20640A4D840065708FE4E59D2337097091E62E74DFC01BB540DD628227103C00` | `35D86442350A1988046A9DDC33906214E12C67A9437257BBB7ABABDF1F99D39D` |
| Размер | 35 289 043 B | 35 572 405 B |
| Вграден сървър | временен `trycloudflare.com` URL (вече спрян) | `https://mobile-test.pika.bg` (сега не резолвира) |
| Съдържание | 1А + само смяна на адреса | 1А + икона, splash, safe-area, абсолютни медийни адреси |
| Подпис | debug (`CN=Android Debug`, SHA-256 `7766dc12…afcd2e7`), `apksigner verify` → OK | същият |

APK файловете са локални артефакти: не са в Git (`*.apk`, `app/build/` са игнорирани). Хешовете са за справка.
Билд на polish APK: `BUILD SUCCESSFUL in 17s`; `check:native-platform` → 24 PASS, 0 FAIL.

### 5.2 Резултати

| Проверка | Резултат | Основание |
|---|---|---|
| APK инсталиран и стартиран | **Да** — и двата APK. Първите два опита за инсталация (1А APK) бяха отказани от телефона (`INSTALL_FAILED_USER_RESTRICTED`); третият успя след действие на собственика на телефона (причината не е записана — най-вероятно потвърждение или настройка за инсталиране през USB). | `adb install` → `Success`; `monkey` → `Events injected: 1` |
| Икона Pika.bg и splash | **Потвърдени визуално от собственика на телефона** (polish APK) | Не са наблюдавани от автора на записа; на компютъра са проверени само рендери (без нов дизайн, изведени от `public/icons/pwa-512x512.png`) |
| Safe-area (`viewport-fit=cover`) | **Потвърдена визуално от собственика на телефона** (polish APK) | Обхватът на огледа не е записан. Сцената на масата в пейзажна ориентация не е потвърдена отделно |
| API / WebSocket / регистрация | **Работят през временен quick tunnel** (мрежовия APK) | През тунела: `GET /health` → 200, `wss://…/ws` → 101. В тестовата база се появиха 1 акаунт и 2 сесии (регистрация и вход, `remember_me=1`) |
| Запазване на сесията (session persistence) | **Остава недоказана** | Виж 5.3 |
| Медийни адреси (аватари/галерия) | Поправено в кода и покрито с тестове; **не е проверено на устройство с жив сървър** | `src/platform/nativeMediaUrls.ts`, тестове A8–A11 |

### 5.3 Защо сесията не се запазва (недоказано за реалния адрес)

Сесията е бисквитка `belot_session` (`HttpOnly`, `SameSite=Lax`, host-only, 90 дни при `rememberMe`).
Със `trycloudflare.com` страницата (`https://app.pika.bg`, виртуален хост на Capacitor) и сървърът са
**различни сайтове**, затова WebView не приема бисквитката (`SameSite=Lax` + блокиране на third-party
бисквитки по подразбиране). Наблюдавано: сървърът е създал 2 сесии с persistent cookie, а `Cookies` базата
на WebView е с **0 записа**. При старт клиентът показва кешираната сесия (`pika_session_cache`), `/api/auth/me`
връща 401 и кешът се чисти → нов вход след всяко отваряне.

Очаква се да не се повтаря при `*.pika.bg` (same-site), но това **не е доказано**. Доказателство: вход през
реален `*.pika.bg` хост, след което четене на `Cookies` базата (`adb shell run-as bg.pika.app.debug`) и проверка за
ред `belot_session` с `persistent=1`, и повторно отваряне на приложението.
Отделен риск: Capacitor (`CapacitorCookies.load()`) изтрива **session** бисквитките при всеки старт, така че
при изключено „Запомни ме“ сесията се губи и на реалния адрес.

### 5.4 Промени по кода в Етап 1Б

* Иконата и splash: от `public/icons/pwa-512x512.png` (байт по байт същият като `pwa-maskable-512x512.png`); оригиналните
  PWA файлове не са променяни. Генератор: `mobile/tools/generate-android-assets.mjs`.
* Име на приложението: `Pika.bg` (беше вече зададено).
* `viewport-fit=cover` само в native билда (Vite плъгин); уеб `index.html` е непроменен.
* Относителните медийни адреси (`/uploads/…`, галерия) стават абсолютни в HTTP JSON и WS съобщенията, само в native.
* Не са променяни: login/session логика, production адреси, сървърът, DNS, firewall.

### 5.5 Корекции към §3 (тестова среда)

* **`pika.bg` не е в Cloudflare.** Authoritative NS са `redirns1.bgdns.net` и `redirns2.bgdns.net` (DNS при SuperHosting).
  Именуван Cloudflare Tunnel с `tunnel route dns …pika.bg` не е възможен без преместване на зоната (пълна настройка),
  Business/Enterprise (CNAME setup) или Enterprise (subdomain setup). `cloudflared tunnel login` не записа `cert.pem`.
  За мрежовия тест е ползван **quick tunnel** (`trycloudflare.com`) — без акаунт, сертификат или DNS. Той не е под `*.pika.bg`,
  затова не доказва Вариант А.
* **Старт на сървъра:** освен `npm ci` трябва `npm run build` в `server/` (иначе `game worker` не се намира:
  `server/dist/game/gameWorkerThread.js`).
* **`.env`:** освен `PORT` и `CLIENT_ORIGIN` е нужен `EMAIL_VERIFICATION_CODE_SECRET` (≥ 32 знака, генериран локално).
  Без него регистрацията връща „Регистрацията временно не е налична.“ и в режим `direct`.
* Твърдението, че тунелът „повтаря production пътя“ през `cf-connecting-ip`, не се потвърждава: `pika.bg` и `www.pika.bg`
  сочат директно към VPS, не през Cloudflare.
* Анализиран (не изпълнен) вариант за same-site тест в LAN: Caddy + локален DNS за `mobile-test.pika.bg`. Предусловия:
  телефонът на Wi-Fi (беше на мобилни данни), DHCP резервация за PC-то, TLS (Let's Encrypt DNS-01 с един TXT запис или
  `tls internal` + доверие в debug APK), правило за 443 само за LAN. Рутерът не блокира DNS отговори с частен IP;
  дали позволява собствени DNS записи не е установено.

### 5.6 Остава непроверено

* Запазване на сесията при same-site `*.pika.bg` (5.3) — основният отворен въпрос на Вариант А.
* Медийните адреси и галерията срещу жив сървър на устройство.
* Сцената на масата (1600×900) и изрезът в пейзажна ориентация.
* iOS (схемата `capacitor://` е cross-site спрямо `*.pika.bg`).
* Бутон „Назад“, микрофон/глас, GDPR банер — без промяна спрямо ограниченията в `mobile/README.md`.
