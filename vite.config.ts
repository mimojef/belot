import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv, type InlineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

function resolveBuildId(): string {
  if (process.env.VITE_BUILD_ID) {
    return process.env.VITE_BUILD_ID
  }
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return `t${Date.now()}`
  }
}

function disableServiceWorkerCodeSplitting(options: InlineConfig): void {
  const output = options.build?.rollupOptions?.output
  if (!output) {
    return
  }

  const outputs = Array.isArray(output) ? output : [output]
  for (const swOutput of outputs) {
    if (!swOutput || typeof swOutput !== 'object') {
      continue
    }

    const mutableOutput = swOutput as Record<string, unknown>
    delete mutableOutput.inlineDynamicImports
    mutableOutput.codeSplitting = false
  }
}

// Свара: всички chunks с модули от src/app/games/svara/demo (споделеното
// ядро на движенията на сцената) получават префикс "svara-", за да се изключат
// от PWA precache-а (виж globIgnores по-долу) — свалят се само при отваряне на
// Свара, не от всеки посетител чрез service worker-а.
const SVARA_CHUNK_MODULE_PATTERN = /[\\/]src[\\/]app[\\/]games[\\/]svara[\\/]demo[\\/]/

function isSvaraChunk(moduleIds: readonly string[]): boolean {
  return moduleIds.some((id) => SVARA_CHUNK_MODULE_PATTERN.test(id))
}

// Гласов чат (Етап 3): voice runtime-ът (controller + LiveKit адаптер +
// livekit-client/@livekit/*) се зарежда САМО с dynamic import от voiceFacade
// -> chunks с префикс "voice-", изключени от PWA precache-а (globIgnores) —
// потребител, който не включва гласа, не ги изтегля нито при отваряне, нито
// през service worker-а. voiceFacade.ts е единственият гласов модул в
// основния bundle.
const VOICE_CHUNK_MODULE_PATTERN = /[\\/](?:node_modules[\\/](?:livekit-client|@livekit)[\\/]|src[\\/]app[\\/]voice[\\/](?!voiceFacade\.ts))/

function isVoiceChunk(moduleIds: readonly string[]): boolean {
  return moduleIds.some((id) => VOICE_CHUNK_MODULE_PATTERN.test(id))
}

// ── Native (Capacitor) билд — `vite build --mode native` ────────────────────
// Етап 1А: същият клиентски код, пакетиран ЛОКАЛНО в мобилното приложение
// (webDir = dist-native), без Service Worker/PWA и с абсолютен адрес на сървъра.
// Уеб билдът (всеки друг mode) не се променя: `__PIKA_NATIVE__` е false и
// native клоновете се изрязват. Виж src/platform/runtimeConfig.ts и mobile/README.md.
const NATIVE_MODE = 'native'
const PRODUCTION_HOSTNAMES = new Set(['pika.bg', 'www.pika.bg'])

function isNativeMode(mode: string): boolean {
  return mode === NATIVE_MODE
}

// Само native билд: добавя `viewport-fit=cover` към viewport мета тага, за да получава страницата
// `env(safe-area-inset-*)` (изрез, островче, лента за жестове) — компонентите вече ги ползват. Capacitor
// SystemBars чете мета тага при зареждане на страницата, затова трябва да е статично в HTML-а, а не
// добавен от скрипт. Уеб билдът не използва този плъгин и index.html остава непроменен.
function nativeViewportFitCover(): Plugin {
  const VIEWPORT_META = /(<meta\s+name="viewport"\s+content=")([^"]*)(")/i
  return {
    name: 'pika-native-viewport-fit-cover',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace(VIEWPORT_META, (whole, open: string, content: string, close: string) =>
          /viewport-fit\s*=/.test(content) ? whole : `${open}${content}, viewport-fit=cover${close}`,
        )
      },
    },
  }
}

// Абсолютният origin на game сървъра за native билда. Задължителен (без
// подразбиране — никога мълчаливо към production), само https (Вариант А за
// удостоверяване изисква HTTPS/WSS), чист origin без път.
function resolveNativeServerOrigin(mode: string): string | null {
  if (!isNativeMode(mode)) return null

  const env = loadEnv(mode, process.cwd(), 'PIKA_NATIVE_')
  const raw = (env.PIKA_NATIVE_SERVER_ORIGIN ?? '').trim()
  if (raw.length === 0) {
    throw new Error('[native build] PIKA_NATIVE_SERVER_ORIGIN е задължителна (напр. https://mobile-test.example.bg) — native билдът няма подразбиращ се сървър.')
  }

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`[native build] PIKA_NATIVE_SERVER_ORIGIN не е валиден адрес: ${raw}`)
  }
  if (url.protocol !== 'https:') {
    throw new Error('[native build] PIKA_NATIVE_SERVER_ORIGIN трябва да е https:// (HTTPS/WSS е условие за удостоверяването).')
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error('[native build] PIKA_NATIVE_SERVER_ORIGIN трябва да е чист origin (без път, query, hash или credentials).')
  }
  if (PRODUCTION_HOSTNAMES.has(url.hostname.toLowerCase()) && env.PIKA_NATIVE_ALLOW_PRODUCTION !== '1') {
    throw new Error('[native build] PIKA_NATIVE_SERVER_ORIGIN сочи към production сървъра — тестовият native билд е забранен срещу production.')
  }
  return url.origin
}

export default defineConfig(({ mode }) => ({
  build: {
    ...(isNativeMode(mode) ? { outDir: 'dist-native' } : {}),
    rolldownOptions: {
      output: {
        // facadeModuleId покрива и фасадните re-export chunks без собствени модули.
        chunkFileNames: (chunk) => {
          const moduleIds = [...chunk.moduleIds, chunk.facadeModuleId ?? '']
          if (isSvaraChunk(moduleIds)) return 'assets/svara-[name]-[hash].js'
          if (isVoiceChunk(moduleIds)) return 'assets/voice-[name]-[hash].js'
          return 'assets/[name]-[hash].js'
        },
      },
    },
  },
  define: {
    __PWA_BUILD_ID__: JSON.stringify(resolveBuildId()),
    __PIKA_NATIVE__: JSON.stringify(isNativeMode(mode)),
    __PIKA_NATIVE_SERVER_ORIGIN__: JSON.stringify(resolveNativeServerOrigin(mode)),
  },
  // Native: няма vite-plugin-pwa → виртуалният модул се заменя със заглушка (pwa.ts не регистрира SW в native).
  ...(isNativeMode(mode)
    ? { resolve: { alias: { 'virtual:pwa-register': fileURLToPath(new URL('./src/platform/pwaRegisterNativeStub.ts', import.meta.url)) } } }
    : {}),
  server: {
    proxy: {
      '/uploads': 'http://localhost:3001',
      // Снимките от профилната галерия идват само от удостоверения маршрут
      // (относителен /api/... URL в galleryImages[].imageUrl).
      '^/api/profiles/[^/]+/gallery/': 'http://localhost:3001',
    },
  },
  plugins: isNativeMode(mode) ? [nativeViewportFitCover()] : [
    VitePWA({
      registerType: 'prompt',
      injectRegister: null,
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      manifest: {
        name: 'Pika.bg - Белот Онлайн',
        short_name: 'Пика',
        description: 'Играй белот онлайн с приятели',
        start_url: '/',
        display: 'standalone',
        background_color: '#0a0a0a',
        theme_color: '#d4a520',
        lang: 'bg',
        icons: [
          {
            src: '/icons/pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/icons/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: '/icons/pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,svg,png,webp,mp3,woff2}'],
        globIgnores: ['index.html', 'assets/svara-*', 'assets/voice-*'],
        injectionPoint: 'self.__WB_MANIFEST',
        // "Подари авоари" feature добавка бутна главния bundle леко над
        // default 2 MiB precache лимита (2095KB baseline -> 2100KB). Вдигнат
        // с margin (3 MiB), не премахнат — все още предпазва от неконтролируем
        // растеж занапред, само отразява текущия реален размер.
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
      integration: {
        configureCustomSWViteBuild: disableServiceWorkerCodeSplitting,
      },
      devOptions: {
        enabled: true,
      },
    }),
  ],
}))
