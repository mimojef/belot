import { createSvaraMatchSnapshotStore } from '../../db/svaraMatchSnapshotStore.js'
import { createSvaraLobby, type SvaraGiftHooks, type SvaraVoiceHooks } from './createSvaraLobby.js'
import { SvaraPersistenceError, type SvaraMatchPersistence } from './runtime/svaraPersistence.js'
import type { SvaraClock } from './runtime/createSvaraLifecycle.js'
import type { SvaraTestBotsFactory } from './testBots/createSvaraTestBots.js' // ВРЕМЕННО — тестови ботове
import { createSvaraEconomyStore } from '../../db/svaraEconomyStore.js'
import { isSvaraPaidMatchesEnabled, type SvaraPaidEconomy } from './svaraPaidEconomy.js'
import type { SvaraProgression } from './svaraProgression.js'

/** Isolate Svara startup failures from the rest of the platform. No migrations here. */
export async function createPersistentSvaraLobby(deps: {
  databaseFilePath: string
  /** purpose 'recovery' — бариерата при рестарт (виж initializeRecovery). */
  hasOtherGameCommitment: (profileId: string, purpose?: 'admission' | 'recovery') => boolean
  getPublicProfile?: (profileId: string) => { displayName: string; avatarUrl: string | null; gender?: 'male' | 'female' | null } | null
  onError?: (error: unknown) => void
  onSystemRetryRecovered?: (info: { matchId: string; failures: number; durationMs: number }) => void
  /** Етап 7Б: диагностика на траен технически отказ (виж createSvaraLobby). */
  onStuck?: (event: import('./runtime/createSvaraLifecycle.js').SvaraStuckEvent) => void
  /** Диагностика на връзката на участник (ред `[svara-link]`, виж createSvaraLobby). */
  onLink?: (event: import('./createSvaraLobby.js').SvaraLinkEvent) => void
  onAdmission?: (profileId: string) => void
  /** Ролята по profileId — достъпът на всички участници при старт на нов мач. */
  getProfileRole?: (profileId: string) => string | null
  clock?: SvaraClock
  /** ВРЕМЕННО — тестови ботове (docs/svara-test-bots-local.md). */
  testBots?: SvaraTestBotsFactory
  /** Етап 4Б: интервалът за увеличаване на антето (ms) — от админ настройката. */
  getAnteIncreaseIntervalMs?: () => number
  /** Етап 5: стратегията на заместващите ботове (админ настройка) — само при реален старт на мач по новите правила. */
  getBotStrategy?: () => import('./engine/svaraMatch.js').SvaraBotStrategy
  /** Етап 7 (О5): изключвателят на новите правила; чете се в мига на старта на мач (виж createSvaraMatchRuntime). */
  getBotRulesEnabled?: () => boolean
  /** Нива и рангове при приключен мач (svaraProgression.ts). */
  progression?: SvaraProgression
  /** Кампании: успешно уреден (изплатен) платен мач (виж createSvaraLobby). */
  onPaidMatchSettled?: (matchId: string) => void
  /** Общото известие при създадена маса (виж createSvaraLobby). */
  onPrivateTableCreated?: (input: { matchId: string; creatorProfileId: string }) => void
  /** Етап 3А: масата излезе от лоби фазата → отмяна на висящите покани (виж createSvaraLobby). */
  onTableLeftLobby?: (matchId: string) => void
  /** Етап 6: общият гласов чат (voiceChatService) — виж createSvaraLobby. */
  voice?: SvaraVoiceHooks
  /** Етап 6: край на историята на текстовия чат на масата (tableChat.clearTable). */
  onTableChatEnded?: (matchId: string) => void
  /** Наблюдение („Гледай“) е VIP функция — виж createSvaraLobby. */
  isVipActive?: (profileId: string) => boolean
  /** Подаръци в играта — общата услуга (виж createSvaraLobby SvaraGiftHooks). */
  gifts?: SvaraGiftHooks
}) {
  let persistence: SvaraMatchPersistence
  let close = () => {}
  try {
    const store = await createSvaraMatchSnapshotStore(deps.databaseFilePath)
    persistence = store
    close = () => store.close()
  } catch (cause) {
    const safe = cause instanceof SvaraPersistenceError ? cause : new SvaraPersistenceError('write-failed')
    const unavailable = (): never => { throw safe }
    persistence = { save: unavailable, load: unavailable, loadActiveMatches: unavailable,
      // A positively missing table contains no commitments. An unreadable store
      // cannot prove absence: new cross-game admissions must fail closed.
      findActiveMatchId: safe.code === 'schema-missing' ? () => null : unavailable }
  }
  // Етап 4В: входовете и комисионите идват от общия каталог на масите
  // (match_rooms) → store-ът се създава винаги, и във виртуалния режим.
  // Етап 3В.2: финансовите операции — САМО при SVARA_PAID_MATCHES_ENABLED=1;
  // недостъпна икономика → 'unavailable'.
  let economy: Awaited<ReturnType<typeof createSvaraEconomyStore>> | null = null
  try {
    economy = await createSvaraEconomyStore(deps.databaseFilePath)
    const store = economy
    const closeSnapshots = close
    close = () => { closeSnapshots(); store.close() }
  } catch (cause) {
    deps.onError?.(cause)
    economy = null
  }
  const paidEconomy: SvaraPaidEconomy | 'unavailable' | undefined = isSvaraPaidMatchesEnabled() ? (economy ?? 'unavailable') : undefined
  const lobby = createSvaraLobby({ ...deps, persistence, svaraConfig: economy ?? 'unavailable', ...(paidEconomy !== undefined ? { paidEconomy } : {}) })
  /** Финансовият store (null — недостъпен) — за админ прегледа на задържаните изплащания. */
  return { lobby, close, finance: economy }
}
