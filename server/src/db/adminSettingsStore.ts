import { catalogLockedFailure, isCatalogLockedError } from '../shopPromotions/catalogLock.js'
import {
  VIP_COMMUNICATION_RESTORE_AT_KEY,
  VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY,
  resolveVipCommunicationPolicy,
  validateVipCommunicationRestoreAt,
  type VipCommunicationPolicy,
} from '../core/vipCommunicationPolicy.js'
import {
  SERVER_ANTI_BAD_LUCK_DEFAULT_THRESHOLD,
  isServerAntiBadLuckThreshold,
  type ServerAntiBadLuckConfig,
  type ServerAntiBadLuckThreshold,
} from '../game/antiBadLuck/serverAntiBadLuckTypes.js'
import {
  SERVER_PHYSICAL_SHUFFLE_DEFAULT_MODE,
  isServerPhysicalShuffleMode,
  type ServerPhysicalShuffleMode,
} from '../game/physicalShuffle/serverPhysicalShuffleTypes.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

/**
 * Mirror на authStore.ts's RegistrationVerificationMode — декларирана
 * локално (не import-нат от authStore.ts) за да остане adminSettingsStore.ts
 * decoupled от authStore.ts (established convention тук — двата store-а
 * никога не се import-ват директно един друг, само wire-нати заедно чрез
 * callback-и в index.ts, виж getSignupBonusYellowCoins pattern-а). Двата
 * литерала трябва да останат структурно идентични.
 */
export type RegistrationVerificationMode = 'email_code' | 'direct'

export type AdminSettingsSnapshot = {
  signupBonusYellowCoins: number
  profileNameChangePrice: number
  vipPrice30DaysCents: number
  vipPrice180DaysCents: number
  vipPrice365DaysCents: number
  /**
   * Дневен лимит (календарен ден, Europe/Sofia) за подаряване на жълтици от
   * профили с роля pika_team — прилага се ОТДЕЛНО за всеки такъв профил
   * (виж yellowCoinGiftStore.ts). 0 = подаряването е забранено за pika_team
   * (НЕ "unlimited"). Различен, независим механизъм от единствения-sender
   * rolling-24h DAILY_GIFT_LIMIT константа в yellowCoinGiftStore.ts.
   */
  pikaTeamDailyGiftLimit: number
  /**
   * Дневен лимит (календарен ден, Europe/Sofia) за подаряване на жълтици от
   * профили с роля marketing — ОТДЕЛЕН, независим pool от
   * pikaTeamDailyGiftLimit по-горе (marketing role permission model брифа
   * §3: "двете роли НЕ трябва да делят общ дневен consumption pool").
   * Прилага се ОТДЕЛНО за всеки marketing профил (виж §4.5-marketing блока в
   * yellowCoinGiftStore.ts). 0 = подаряването е забранено за marketing (НЕ
   * "unlimited"). Не засяга pika_team usage и обратно.
   */
  marketingDailyGiftLimit: number
  /**
   * Брой VIP дни, които профилът получава еднократно при първи опит за
   * писане в "Теми" (launch gift, виж vipStore.ts claimLaunchGift) — 0
   * изключва безплатния VIP и насочва потребителя към VIP офертите в
   * магазина (виж index.ts handleVipClaimLaunchGiftRequest).
   */
  freeTopicsVipDays: number
  /**
   * "Метод за регистрация" (Admin -> Настройки) — SERVER-AUTHORITATIVE,
   * четено live от authStore.ts's register() на ВСЯКА заявка (виж
   * getRegistrationVerificationMode wiring-а в index.ts). 'email_code'
   * (default) е СЪЩИЯТ pending-first email verification flow, непроменен.
   * 'direct' създава account/profile веднага, без verification код/email.
   * Клиентът НИКОГА не избира/подава тази стойност — виж
   * RegistrationVerificationMode doc коментара по-горе.
   */
  registrationVerificationMode: RegistrationVerificationMode
  /**
   * "Anti Bad Luck праг" (Admin -> Настройки) — SERVER-AUTHORITATIVE.
   * Allowlist 0|5|6|7|8|9|10, default 5 (= поведението преди настройката).
   * Seat става pending след N поредни BAD първи 5 → rescue най-рано на
   * (N + 1)-вото BAD; 0 = системата е напълно изключена. Стига до game
   * worker-а само през getAntiBadLuckRuntimeConfig() (main thread cache в
   * index.ts) — никога в game/lobby snapshot към клиент.
   */
  antiBadLuckThreshold: ServerAntiBadLuckThreshold
  /**
   * "Метод на размесване" (Admin -> Настройки) — SERVER-AUTHORITATIVE.
   * 'RANDOM_INSERT' (default, „Случайно вмъкване“) | 'ALTERNATING_ENDS'
   * („Редуване горе–долу“). Прилага се САМО при antiBadLuckThreshold 0 —
   * физическо размесване на събраната камара от предишното раздаване (виж
   * server/src/game/physicalShuffle/). Стига до game worker-а през
   * getAntiBadLuckRuntimeConfig() (main thread cache в index.ts) и важи от
   * следващото раздаване, без restart. Никога в snapshot към клиент.
   */
  physicalShuffleMode: ServerPhysicalShuffleMode
  /**
   * "Белот — изчакване на случайна маса" (Admin -> Настройки) —
   * SERVER-AUTHORITATIVE, цели секунди 20..600, default 180. Чете се САМО при
   * създаване на нова случайна маса (join_matchmaking в index.ts) — вече
   * чакащите маси пазят своя expiresAt/waitDurationMs. Не засяга стаите с
   * ниво > 7 (60 сек, без ботове), частните маси и другите игри.
   */
  belotRandomTableWaitSeconds: number
  /**
   * „Свара“ — интервал за увеличаване на антето (Етап 4Б), цели минути 1..30,
   * default 10. Чете се САМО при създаване на нова маса; започнатите мачове
   * пазят интервала в собственото си състояние.
   */
  svaraAnteIncreaseIntervalMinutes: number
  /**
   * „Свара — Достъпна за всички“ — SERVER-AUTHORITATIVE, default false
   * (затворен режим: само служебните роли). true → всички регистрирани
   * профили. index.ts кешира стойността (setSvaraPublicAccessProvider) и я
   * обновява при запис — важи веднага, без deploy/рестарт.
   */
  svaraPublicAccessEnabled: boolean
  /**
   * „Свара — стратегия на заместващите ботове“ (Етап 5) — SERVER-AUTHORITATIVE, default 'aggressive'.
   * Чете се САМО при РЕАЛНОТО стартиране на мач по новите правила и се фиксира в състоянието му (R10); промяната важи
   * само за новозапочнати мачове. Клиентът не я избира.
   */
  svaraBotStrategy: SvaraBotStrategySetting
  /**
   * „Свара — нови правила със заместващи ботове“ (Етап 7, О5) — ИЗКЛЮЧВАТЕЛ, SERVER-AUTHORITATIVE, default false. Чете се САМО при
   * реалното стартиране на мач; започнатите мачове пазят версията си. Админ изключвател и за production: стойността
   * по подразбиране е изключено; промяната засяга само новостартиращите мачове.
   */
  svaraBotRulesEnabled: boolean
  /**
   * „Домино — нови мачове“ (Етап 9А, раздел 53) — SERVER-AUTHORITATIVE авариен превключвател, default true (разрешени). false → нови маси, сядане и старт се отказват и чакащите маси
   * се затварят безопасно (без удръжка — входът се удържа едва при реалния старт); започналите мачове продължават и се довършват. Само точно '0' го изключва. Важи веднага (кеш в index.ts).
   */
  dominoNewMatchesEnabled: boolean
  /**
   * „Домино — Достъпно за всички“ (Етап 9А) — SERVER-AUTHORITATIVE, default false (затворен режим: само служебните роли и флагът DOMINO_TEST_ENABLED). Само точно '1' го включва (fail-closed).
   * Включването НЕ активира платени мачове (преградата DOMINO_PAID_MATCHES_AVAILABLE е отделно решение).
   */
  dominoPublicAccessEnabled: boolean
  /**
   * „Домино — платени мачове“ (Етап 10, подготовка за затворено тестване) — SERVER-AUTHORITATIVE, default false (преградата за платени мачове е затворена). true → нови платени маси, сядане и старт са позволени
   * САМО за профилите с достъп (служебните роли, а при публичен достъп — всички); реални удръжки, награди и статистика. false → нови платени маси/сядане/старт се отказват; започналите мачове продължават и се уреждат.
   * Само точно '1' отваря (fail-closed). Важи веднага (без рестарт).
   */
  dominoPaidMatchesEnabled: boolean
  /**
   * „Домино — цел в точки“ (раздел 4; Етап 9А): цели числа от DOMINO_TARGET_SCORE_MIN до DOMINO_TARGET_SCORE_MAX (10..1000), default 50 (2 играчи) и 100 (4 играчи). Четат се САМО при реалния старт на мач
   * и се фиксират в състоянието му — започналите мачове запазват първоначалните си параметри.
   */
  dominoTargetScore2Players: number
  dominoTargetScore4Players: number
  /**
   * „VIP ограничения за общуване“ — EФЕКТИВНАТА стойност (виж core/vipCommunicationPolicy.ts), default true
   * (ограниченията действат). false = всички регистрирани без VIP пишат в Лафче/Теми и говорят в гласови маси;
   * създаването на гласова маса, „Гледай“ и останалите VIP привилегии не се променят. Липсващ/невалиден ред → true.
   * Изтекла дата за автоматично възстановяване също дава true (изчислява се при четене — без таймер и без запис).
   */
  vipCommunicationRestrictionsEnabled: boolean
  /** UTC ISO на автоматичното възстановяване (само при изключени ограничения и валидна бъдеща дата); иначе null. */
  vipCommunicationRestoreAt: string | null
}

/**
 * Стратегиите на ботовете в „Свара“ — огледало на SVARA_BOT_STRATEGIES (engine/svaraMatch.ts), декларирано локално, за да
 * остане този store отделен от двигателя; еднаквостта е пазена от тест.
 */
export type SvaraBotStrategySetting = 'cautious' | 'normal' | 'aggressive'
export const SVARA_BOT_STRATEGY_SETTING_VALUES: readonly SvaraBotStrategySetting[] = Object.freeze(['cautious', 'normal', 'aggressive'])
export const SVARA_BOT_STRATEGY_SETTING_DEFAULT: SvaraBotStrategySetting = 'aggressive'
const isSvaraBotStrategySetting = (value: unknown): value is SvaraBotStrategySetting =>
  typeof value === 'string' && (SVARA_BOT_STRATEGY_SETTING_VALUES as readonly string[]).includes(value)

export type AdminSettingsStore = {
  getSettings: () => AdminSettingsSnapshot
  /**
   * Runtime config за game worker-а: прагът + вътрешната reset generation
   * (увеличава се атомарно при всяко превключване към 0, виж updateSettings).
   * Generation-ът НЕ е част от AdminSettingsSnapshot (не се показва/приема
   * през admin API). Носи и physicalShuffleMode („Метод на размесване“) —
   * прилага се само при праг 0, виж resolveServerNextRoundDeck.
   */
  getAntiBadLuckRuntimeConfig: () => ServerAntiBadLuckConfig
  updateSettings: (
    input: Partial<AdminSettingsSnapshot>,
    options?: { nowMs?: number },
  ) => { ok: true; settings: AdminSettingsSnapshot } | { ok: false; message: string }
  /**
   * Ефективната политика „VIP ограничения за общуване“ в момента `nowMs` (по подразбиране — часовникът).
   * Евтино четене на два реда по ключ (без кеш → верен и между инстанции); липсващ/невалиден ред → ограниченията действат.
   */
  getVipCommunicationPolicy: (nowMs?: number) => VipCommunicationPolicy
  /**
   * Persistent cutoff за "Публикации от Pika.bg" — seq на последното
   * съобщение от СТАРИЯ общ Live Chat в момента на cutover-а (seed-нато
   * ЕДНАГА от migration 20260817_001, никога не се преизчислява при
   * restart). Съобщения с seq <= тази стойност НЕ се показват в новата
   * секция (виж lobbyChatStore.listRecentMessages/pollNewMessages
   * извикванията в index.ts). Не е admin-editable — само read.
   */
  getLobbyChatPikaAnnouncementCutoffSeq: () => number
  close: () => void
}

type SettingRow = {
  setting_key: string
  setting_value: string
}

/** „Домино — цел в точки“ (Етап 9А): границите на настройката и стойностите по подразбиране (раздел 4 на docs/domino-architecture.md; съвпадат с DOMINO_DEFAULT_TARGET_SCORE_* на двигателя — пази ги тест). */
export const DOMINO_TARGET_SCORE_MIN = 10
export const DOMINO_TARGET_SCORE_MAX = 1000
export const DOMINO_TARGET_SCORE_2_PLAYERS_DEFAULT = 50
export const DOMINO_TARGET_SCORE_4_PLAYERS_DEFAULT = 100

const DEFAULT_SETTINGS: AdminSettingsSnapshot = {
  signupBonusYellowCoins: 100_000,
  profileNameChangePrice: 50_000,
  // Само fallback за база без seed-натата migration (20260818_006) — реалната
  // production стойност идва от admin_settings реда, seed-нат веднъж.
  vipPrice30DaysCents: 789,
  vipPrice180DaysCents: 3_989,
  vipPrice365DaysCents: 6_989,
  // Само fallback за база без seed-натата migration (20260825_001) — реалната
  // production стойност идва от admin_settings реда, seed-нат веднъж. Трябва
  // да остане РАВЕН на migration seed-натата стойност (200 000, умишлено
  // равна на legacy sender rolling-24h DAILY_GIFT_LIMIT в
  // yellowCoinGiftStore.ts — pika_team вече bypass-ва оня лимит изцяло и
  // разчита само на тази стойност, значи deploy-ът не трябва сам по себе си
  // да вдига ефективния economy лимит). Admin може да го промени от панела.
  pikaTeamDailyGiftLimit: 200_000,
  // Няма seed-ваща migration (admin_settings е key/value, няма нужда от
  // schema промяна за нов ключ) — marketing role permission model брифа §3,
  // default 200 000 mirror-ва pikaTeamDailyGiftLimit за консистентност, но
  // е ОТДЕЛЕН, независим pool (виж doc коментара на полето по-горе). Admin
  // може да го промени от панела независимо от pikaTeamDailyGiftLimit.
  marketingDailyGiftLimit: 200_000,
  // Само fallback за база без seed-натата migration (20260911_001) — реалната
  // production стойност идва от admin_settings реда, seed-нат веднъж. Трябва
  // да остане РАВЕН на предишната hardcoded VIP_LAUNCH_GIFT_INTERVAL
  // константа в index.ts, за да запази статуквото след deploy.
  freeTopicsVipDays: 30,
  // Само fallback за база без seed-натата migration
  // (20260926_001_seed_registration_verification_mode.sql) — реалната production
  // стойност идва от admin_settings реда, seed-нат веднъж. ЗАДЪЛЖИТЕЛНО
  // 'email_code' — backward compatibility (виж task-а §12): direct mode
  // никога не се активира автоматично при deploy, само explicit admin
  // превключване от панела.
  registrationVerificationMode: 'email_code',
  // Само fallback за база без seed-натата migration
  // (20261001_001_seed_anti_bad_luck_settings.sql) или при невалидна
  // запазена стойност — 5 запазва поведението отпреди настройката. Никога 0:
  // повредена стойност не бива тихо да изключва системата.
  antiBadLuckThreshold: SERVER_ANTI_BAD_LUCK_DEFAULT_THRESHOLD,
  // Липсващ ред (не е нужна seed migration) или невалидна запазена стойност
  // → RANDOM_INSERT („Случайно вмъкване“ е методът по подразбиране).
  physicalShuffleMode: SERVER_PHYSICAL_SHUFFLE_DEFAULT_MODE,
  // Липсващ ред (не е нужна seed migration) → 180 сек. Трябва да остане
  // РАВЕН на MATCHMAKING_WAIT_MS (matchmaking/matchmakingTypes.ts).
  belotRandomTableWaitSeconds: 180,
  // Липсващ ред (не е нужна seed migration) или невалидна стойност → 10 минути.
  svaraAnteIncreaseIntervalMinutes: 10,
  // Липсващ ред (не е нужна seed migration) или невалидна стойност → изключено.
  svaraPublicAccessEnabled: false,
  // Липсващ ред (не е нужна seed migration) или невалидна стойност → агресивна (R10).
  svaraBotStrategy: 'aggressive',
  // Само точно '1' включва новите правила (fail-closed).
  svaraBotRulesEnabled: false,
  // Домино (Етап 9А): липсващ ред → новите мачове са разрешени (само точно '0' ги изключва); публичният достъп е изключен (само точно '1' го включва); целите — раздел 4.
  dominoNewMatchesEnabled: true,
  dominoPublicAccessEnabled: false,
  dominoPaidMatchesEnabled: false,
  dominoTargetScore2Players: DOMINO_TARGET_SCORE_2_PLAYERS_DEFAULT,
  dominoTargetScore4Players: DOMINO_TARGET_SCORE_4_PLAYERS_DEFAULT,
  // Липсващ ред или невалидна стойност → ограниченията ДЕЙСТВАТ (само точно '0' ги изключва).
  vipCommunicationRestrictionsEnabled: true,
  vipCommunicationRestoreAt: null,
}

const SETTING_KEYS = {
  signupBonusYellowCoins: 'signup_bonus_yellow_coins',
  profileNameChangePrice: 'profile_name_change_price',
  vipPrice30DaysCents: 'vip_price_30_days_cents',
  vipPrice180DaysCents: 'vip_price_180_days_cents',
  vipPrice365DaysCents: 'vip_price_365_days_cents',
  pikaTeamDailyGiftLimit: 'pika_team_daily_gift_limit',
  marketingDailyGiftLimit: 'marketing_daily_gift_limit',
  freeTopicsVipDays: 'free_topics_vip_days',
  registrationVerificationMode: 'registration_verification_mode',
  antiBadLuckThreshold: 'anti_bad_luck_threshold',
  physicalShuffleMode: 'physical_shuffle_mode',
  belotRandomTableWaitSeconds: 'belot_random_table_wait_seconds',
  svaraAnteIncreaseIntervalMinutes: 'svara_ante_increase_interval_minutes',
  svaraPublicAccessEnabled: 'svara_public_access_enabled',
  svaraBotStrategy: 'svara_bot_strategy',
  svaraBotRulesEnabled: 'svara_bot_rules_enabled',
  dominoNewMatchesEnabled: 'domino_new_matches_enabled',
  dominoPublicAccessEnabled: 'domino_public_access_enabled',
  dominoPaidMatchesEnabled: 'domino_paid_matches_enabled',
  dominoTargetScore2Players: 'domino_target_score_2_players',
  dominoTargetScore4Players: 'domino_target_score_4_players',
  vipCommunicationRestrictionsEnabled: VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY,
  vipCommunicationRestoreAt: VIP_COMMUNICATION_RESTORE_AT_KEY,
} as const

export const SVARA_ANTE_INTERVAL_MIN_MINUTES = 1
export const SVARA_ANTE_INTERVAL_MAX_MINUTES = 30

const BELOT_RANDOM_TABLE_WAIT_MIN_SECONDS = 20
const BELOT_RANDOM_TABLE_WAIT_MAX_SECONDS = 600

// Вътрешен (не admin-editable) ключ — виж getAntiBadLuckRuntimeConfig.
const ANTI_BAD_LUCK_RESET_GENERATION_KEY = 'anti_bad_luck_reset_generation'

// VIP е платен пакет — 0 € не е валидна цена (би направило пакета безплатен
// без изричен "безплатен VIP" flow). Долна граница 1 цент.
const VIP_PRICE_MIN_CENTS = 1
// VIP цена upper bound — 1000,00 € е далеч над всякаква разумна admin цена,
// но пази от fat-finger вход (напр. случайно добавена нула).
const VIP_PRICE_MAX_CENTS = 100_000

const LOBBY_CHAT_PIKA_ANNOUNCEMENT_CUTOFF_SEQ_KEY = 'lobby_chat_pika_announcement_cutoff_seq'

function normalizeSettingNumber(
  value: unknown,
  min: number,
  max: number,
): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    return null
  }

  return value
}

function parseStoredInteger(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10)

  if (!Number.isFinite(parsed)) {
    return fallback
  }

  return parsed
}

const REGISTRATION_VERIFICATION_MODE_VALUES: readonly RegistrationVerificationMode[] = ['email_code', 'direct']

/** Strict enum validation — ЕДИНСТВЕНО 'email_code'/'direct' са допустими (виж task-а §11), всичко друго се отказва. */
function normalizeRegistrationVerificationMode(value: unknown): RegistrationVerificationMode | null {
  if (typeof value !== 'string') {
    return null
  }
  return (REGISTRATION_VERIFICATION_MODE_VALUES as readonly string[]).includes(value)
    ? (value as RegistrationVerificationMode)
    : null
}

/** Strict allowlist validation — само 0|5|6|7|8|9|10 (цели числа, не string-ове). */
function normalizeAntiBadLuckThreshold(value: unknown): ServerAntiBadLuckThreshold | null {
  return isServerAntiBadLuckThreshold(value) ? value : null
}

// Запазената стойност е TEXT — приема само точния десетичен запис на
// позволена стойност; всичко друго → default 5 (не 0).
function parseStoredAntiBadLuckThreshold(value: string): ServerAntiBadLuckThreshold {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN
  return isServerAntiBadLuckThreshold(parsed) ? parsed : SERVER_ANTI_BAD_LUCK_DEFAULT_THRESHOLD
}

/** Strict enum validation — само 'RANDOM_INSERT' | 'ALTERNATING_ENDS' (string). */
function normalizePhysicalShuffleMode(value: unknown): ServerPhysicalShuffleMode | null {
  return isServerPhysicalShuffleMode(value) ? value : null
}

function parseStoredPhysicalShuffleMode(value: string | undefined): ServerPhysicalShuffleMode {
  return isServerPhysicalShuffleMode(value) ? value : DEFAULT_SETTINGS.physicalShuffleMode
}

// Запазената стойност е TEXT — само точен десетичен запис в диапазона;
// всичко друго (повредена/ръчно редактирана стойност) → default 180.
function parseStoredBelotRandomTableWaitSeconds(value: string | undefined): number {
  const parsed = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN
  return normalizeSettingNumber(parsed, BELOT_RANDOM_TABLE_WAIT_MIN_SECONDS, BELOT_RANDOM_TABLE_WAIT_MAX_SECONDS)
    ?? DEFAULT_SETTINGS.belotRandomTableWaitSeconds
}

function parseStoredSvaraAnteIntervalMinutes(value: string | undefined): number {
  const parsed = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN
  return normalizeSettingNumber(parsed, SVARA_ANTE_INTERVAL_MIN_MINUTES, SVARA_ANTE_INTERVAL_MAX_MINUTES)
    ?? DEFAULT_SETTINGS.svaraAnteIncreaseIntervalMinutes
}

function parseStoredDominoTargetScore(value: string | undefined, fallback: number): number {
  const parsed = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN
  return normalizeSettingNumber(parsed, DOMINO_TARGET_SCORE_MIN, DOMINO_TARGET_SCORE_MAX) ?? fallback
}

function parseStoredResetGeneration(value: string | undefined): number {
  const parsed = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function parseStoredRegistrationVerificationMode(
  value: string,
  fallback: RegistrationVerificationMode,
): RegistrationVerificationMode {
  return normalizeRegistrationVerificationMode(value) ?? fallback
}

export async function createAdminSettingsStore(
  databaseFilePath: string,
): Promise<AdminSettingsStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  // updateSettings пише в BEGIN IMMEDIATE транзакция — mirror на другите
  // write store-ове (5000).
  database.exec('PRAGMA busy_timeout = 5000;')

  const selectSettingsStatement = database.prepare(`
    SELECT setting_key, setting_value
    FROM admin_settings
    WHERE setting_key IN (
      'signup_bonus_yellow_coins',
      'profile_name_change_price',
      'vip_price_30_days_cents',
      'vip_price_180_days_cents',
      'vip_price_365_days_cents',
      'pika_team_daily_gift_limit',
      'marketing_daily_gift_limit',
      'free_topics_vip_days',
      'registration_verification_mode',
      'anti_bad_luck_threshold',
      'physical_shuffle_mode',
      'belot_random_table_wait_seconds',
      'svara_ante_increase_interval_minutes',
      'svara_public_access_enabled',
      'svara_bot_strategy',
      'svara_bot_rules_enabled',
      'domino_new_matches_enabled',
      'domino_public_access_enabled',
      'domino_paid_matches_enabled',
      'domino_target_score_2_players',
      'domino_target_score_4_players',
      'vip_communication_restrictions_enabled',
      'vip_communication_restore_at'
    );
  `)

  // Само двата реда на политиката „VIP ограничения за общуване“ — гореща пътека (всяко писане в Теми и всяко
  // решение за говорене), затова не се чете целият набор от настройки.
  const selectVipCommunicationPolicyStatement = database.prepare(`
    SELECT setting_key, setting_value
    FROM admin_settings
    WHERE setting_key IN ('vip_communication_restrictions_enabled', 'vip_communication_restore_at');
  `)

  const selectAntiBadLuckRuntimeStatement = database.prepare(`
    SELECT setting_key, setting_value
    FROM admin_settings
    WHERE setting_key IN ('anti_bad_luck_threshold', 'anti_bad_luck_reset_generation', 'physical_shuffle_mode');
  `)

  const upsertSettingStatement = database.prepare(`
    INSERT INTO admin_settings (
      setting_key,
      setting_value
    ) VALUES (
      ?,
      ?
    )
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      updated_at = CURRENT_TIMESTAMP;
  `)

  const selectLobbyChatCutoffSeqStatement = database.prepare(`
    SELECT setting_value
    FROM admin_settings
    WHERE setting_key = ?
    LIMIT 1;
  `)

  function getSettings(): AdminSettingsSnapshot {
    const rows = selectSettingsStatement.all() as SettingRow[]
    const values = new Map(rows.map((row) => [row.setting_key, row.setting_value]))

    return {
      signupBonusYellowCoins: parseStoredInteger(
        values.get(SETTING_KEYS.signupBonusYellowCoins) ?? '',
        DEFAULT_SETTINGS.signupBonusYellowCoins,
      ),
      profileNameChangePrice: parseStoredInteger(
        values.get(SETTING_KEYS.profileNameChangePrice) ?? '',
        DEFAULT_SETTINGS.profileNameChangePrice,
      ),
      vipPrice30DaysCents: parseStoredInteger(
        values.get(SETTING_KEYS.vipPrice30DaysCents) ?? '',
        DEFAULT_SETTINGS.vipPrice30DaysCents,
      ),
      vipPrice180DaysCents: parseStoredInteger(
        values.get(SETTING_KEYS.vipPrice180DaysCents) ?? '',
        DEFAULT_SETTINGS.vipPrice180DaysCents,
      ),
      vipPrice365DaysCents: parseStoredInteger(
        values.get(SETTING_KEYS.vipPrice365DaysCents) ?? '',
        DEFAULT_SETTINGS.vipPrice365DaysCents,
      ),
      pikaTeamDailyGiftLimit: parseStoredInteger(
        values.get(SETTING_KEYS.pikaTeamDailyGiftLimit) ?? '',
        DEFAULT_SETTINGS.pikaTeamDailyGiftLimit,
      ),
      marketingDailyGiftLimit: parseStoredInteger(
        values.get(SETTING_KEYS.marketingDailyGiftLimit) ?? '',
        DEFAULT_SETTINGS.marketingDailyGiftLimit,
      ),
      freeTopicsVipDays: parseStoredInteger(
        values.get(SETTING_KEYS.freeTopicsVipDays) ?? '',
        DEFAULT_SETTINGS.freeTopicsVipDays,
      ),
      registrationVerificationMode: parseStoredRegistrationVerificationMode(
        values.get(SETTING_KEYS.registrationVerificationMode) ?? '',
        DEFAULT_SETTINGS.registrationVerificationMode,
      ),
      antiBadLuckThreshold: parseStoredAntiBadLuckThreshold(values.get(SETTING_KEYS.antiBadLuckThreshold) ?? ''),
      physicalShuffleMode: parseStoredPhysicalShuffleMode(values.get(SETTING_KEYS.physicalShuffleMode)),
      belotRandomTableWaitSeconds: parseStoredBelotRandomTableWaitSeconds(
        values.get(SETTING_KEYS.belotRandomTableWaitSeconds),
      ),
      svaraAnteIncreaseIntervalMinutes: parseStoredSvaraAnteIntervalMinutes(
        values.get(SETTING_KEYS.svaraAnteIncreaseIntervalMinutes),
      ),
      // Само точно '1' включва публичния достъп (fail-closed).
      svaraPublicAccessEnabled: values.get(SETTING_KEYS.svaraPublicAccessEnabled) === '1',
      // Само точните три стойности; всичко друго (повреда, ръчна редакция) → агресивна, не тихо различна стратегия.
      svaraBotStrategy: ((value) => (isSvaraBotStrategySetting(value) ? value : DEFAULT_SETTINGS.svaraBotStrategy))(values.get(SETTING_KEYS.svaraBotStrategy)),
      svaraBotRulesEnabled: values.get(SETTING_KEYS.svaraBotRulesEnabled) === '1',
      // Домино (Етап 9А): само точно '0' спира новите мачове; само точно '1' отваря публичния достъп; целите — само цели числа в границите, иначе стойността по подразбиране.
      dominoNewMatchesEnabled: values.get(SETTING_KEYS.dominoNewMatchesEnabled) !== '0',
      dominoPublicAccessEnabled: values.get(SETTING_KEYS.dominoPublicAccessEnabled) === '1',
      dominoPaidMatchesEnabled: values.get(SETTING_KEYS.dominoPaidMatchesEnabled) === '1',
      dominoTargetScore2Players: parseStoredDominoTargetScore(values.get(SETTING_KEYS.dominoTargetScore2Players), DEFAULT_SETTINGS.dominoTargetScore2Players),
      dominoTargetScore4Players: parseStoredDominoTargetScore(values.get(SETTING_KEYS.dominoTargetScore4Players), DEFAULT_SETTINGS.dominoTargetScore4Players),
      ...((policy) => ({ vipCommunicationRestrictionsEnabled: policy.restrictionsEnabled, vipCommunicationRestoreAt: policy.restoreAt }))(
        resolveVipCommunicationPolicy({
          enabledRaw: values.get(SETTING_KEYS.vipCommunicationRestrictionsEnabled),
          restoreAtRaw: values.get(SETTING_KEYS.vipCommunicationRestoreAt),
          nowMs: Date.now(),
        }),
      ),
    }
  }

  function getVipCommunicationPolicy(nowMs: number = Date.now()): VipCommunicationPolicy {
    const rows = selectVipCommunicationPolicyStatement.all() as SettingRow[]
    const values = new Map(rows.map((row) => [row.setting_key, row.setting_value]))
    return resolveVipCommunicationPolicy({
      enabledRaw: values.get(SETTING_KEYS.vipCommunicationRestrictionsEnabled),
      restoreAtRaw: values.get(SETTING_KEYS.vipCommunicationRestoreAt),
      nowMs,
    })
  }

  function getAntiBadLuckRuntimeConfig(): ServerAntiBadLuckConfig {
    const rows = selectAntiBadLuckRuntimeStatement.all() as SettingRow[]
    const values = new Map(rows.map((row) => [row.setting_key, row.setting_value]))
    return {
      threshold: parseStoredAntiBadLuckThreshold(values.get(SETTING_KEYS.antiBadLuckThreshold) ?? ''),
      resetGeneration: parseStoredResetGeneration(values.get(ANTI_BAD_LUCK_RESET_GENERATION_KEY)),
      physicalShuffleMode: parseStoredPhysicalShuffleMode(values.get(SETTING_KEYS.physicalShuffleMode)),
    }
  }

  function updateSettings(
    input: Partial<AdminSettingsSnapshot>,
    options?: { nowMs?: number },
  ): { ok: true; settings: AdminSettingsSnapshot } | { ok: false; message: string } {
    const nextSignupBonus =
      input.signupBonusYellowCoins === undefined
        ? undefined
        : normalizeSettingNumber(input.signupBonusYellowCoins, 0, 10_000_000)
    const nextNameChangePrice =
      input.profileNameChangePrice === undefined
        ? undefined
        : normalizeSettingNumber(input.profileNameChangePrice, 0, 10_000_000)
    const nextVipPrice30 =
      input.vipPrice30DaysCents === undefined
        ? undefined
        : normalizeSettingNumber(input.vipPrice30DaysCents, VIP_PRICE_MIN_CENTS, VIP_PRICE_MAX_CENTS)
    const nextVipPrice180 =
      input.vipPrice180DaysCents === undefined
        ? undefined
        : normalizeSettingNumber(input.vipPrice180DaysCents, VIP_PRICE_MIN_CENTS, VIP_PRICE_MAX_CENTS)
    const nextVipPrice365 =
      input.vipPrice365DaysCents === undefined
        ? undefined
        : normalizeSettingNumber(input.vipPrice365DaysCents, VIP_PRICE_MIN_CENTS, VIP_PRICE_MAX_CENTS)
    const nextPikaTeamDailyGiftLimit =
      input.pikaTeamDailyGiftLimit === undefined
        ? undefined
        : normalizeSettingNumber(input.pikaTeamDailyGiftLimit, 0, 100_000_000)
    const nextMarketingDailyGiftLimit =
      input.marketingDailyGiftLimit === undefined
        ? undefined
        : normalizeSettingNumber(input.marketingDailyGiftLimit, 0, 100_000_000)
    const nextFreeTopicsVipDays =
      input.freeTopicsVipDays === undefined
        ? undefined
        : normalizeSettingNumber(input.freeTopicsVipDays, 0, 3_650)
    const nextRegistrationVerificationMode =
      input.registrationVerificationMode === undefined
        ? undefined
        : normalizeRegistrationVerificationMode(input.registrationVerificationMode)
    const nextAntiBadLuckThreshold =
      input.antiBadLuckThreshold === undefined
        ? undefined
        : normalizeAntiBadLuckThreshold(input.antiBadLuckThreshold)
    const nextPhysicalShuffleMode =
      input.physicalShuffleMode === undefined
        ? undefined
        : normalizePhysicalShuffleMode(input.physicalShuffleMode)
    const nextBelotRandomTableWaitSeconds =
      input.belotRandomTableWaitSeconds === undefined
        ? undefined
        : normalizeSettingNumber(
            input.belotRandomTableWaitSeconds,
            BELOT_RANDOM_TABLE_WAIT_MIN_SECONDS,
            BELOT_RANDOM_TABLE_WAIT_MAX_SECONDS,
          )

    if (input.signupBonusYellowCoins !== undefined && nextSignupBonus === null) {
      return {
        ok: false,
        message: 'Signup bonus трябва да е цяло число между 0 и 10 000 000.',
      }
    }

    if (input.profileNameChangePrice !== undefined && nextNameChangePrice === null) {
      return {
        ok: false,
        message: 'Цената за смяна на име трябва да е цяло число между 0 и 10 000 000.',
      }
    }

    if (input.vipPrice30DaysCents !== undefined && nextVipPrice30 === null) {
      return {
        ok: false,
        message: 'Цената за VIP 30 дни трябва да е между 0,01 € и 1000 € (макс. 2 знака след запетая).',
      }
    }

    if (input.vipPrice180DaysCents !== undefined && nextVipPrice180 === null) {
      return {
        ok: false,
        message: 'Цената за VIP 180 дни трябва да е между 0,01 € и 1000 € (макс. 2 знака след запетая).',
      }
    }

    if (input.vipPrice365DaysCents !== undefined && nextVipPrice365 === null) {
      return {
        ok: false,
        message: 'Цената за VIP 365 дни трябва да е между 0,01 € и 1000 € (макс. 2 знака след запетая).',
      }
    }

    if (input.pikaTeamDailyGiftLimit !== undefined && nextPikaTeamDailyGiftLimit === null) {
      return {
        ok: false,
        message: 'Дневният лимит за подаряване от Екип Pika.bg трябва да е цяло число между 0 и 100 000 000.',
      }
    }

    if (input.marketingDailyGiftLimit !== undefined && nextMarketingDailyGiftLimit === null) {
      return {
        ok: false,
        message: 'Дневният лимит за подаряване от Marketing трябва да е цяло число между 0 и 100 000 000.',
      }
    }

    if (input.freeTopicsVipDays !== undefined && nextFreeTopicsVipDays === null) {
      return {
        ok: false,
        message: 'Безплатният VIP при писане в „Теми“ трябва да е цяло число между 0 и 3650 дни.',
      }
    }

    if (input.registrationVerificationMode !== undefined && nextRegistrationVerificationMode === null) {
      return {
        ok: false,
        message: 'Методът за регистрация трябва да е "email_code" или "direct".',
      }
    }

    if (input.antiBadLuckThreshold !== undefined && nextAntiBadLuckThreshold === null) {
      return {
        ok: false,
        message: 'Anti Bad Luck прагът трябва да е 0, 5, 6, 7, 8, 9 или 10.',
      }
    }

    if (input.physicalShuffleMode !== undefined && nextPhysicalShuffleMode === null) {
      return {
        ok: false,
        message: 'Методът на размесване трябва да е "RANDOM_INSERT" или "ALTERNATING_ENDS".',
      }
    }

    const nextSvaraAnteIntervalMinutes =
      input.svaraAnteIncreaseIntervalMinutes === undefined
        ? undefined
        : normalizeSettingNumber(input.svaraAnteIncreaseIntervalMinutes, SVARA_ANTE_INTERVAL_MIN_MINUTES, SVARA_ANTE_INTERVAL_MAX_MINUTES)
    if (input.svaraPublicAccessEnabled !== undefined && typeof input.svaraPublicAccessEnabled !== 'boolean') {
      return { ok: false, message: '„Свара — Достъпна за всички“ трябва да е включено или изключено.' }
    }
    if (input.svaraBotRulesEnabled !== undefined && typeof input.svaraBotRulesEnabled !== 'boolean') {
      return { ok: false, message: 'Новите правила на „Свара“ трябва да са включени или изключени.' }
    }
    if (input.svaraBotStrategy !== undefined && !isSvaraBotStrategySetting(input.svaraBotStrategy)) {
      return { ok: false, message: 'Стратегията на ботовете трябва да е „Предпазлива“, „Нормална“ или „Агресивна“.' }
    }
    // Домино (Етап 9А): булеви превключватели и цели числа в границите — всичко друго се отказва (нищо не се записва).
    if (input.dominoNewMatchesEnabled !== undefined && typeof input.dominoNewMatchesEnabled !== 'boolean') {
      return { ok: false, message: '„Домино — нови мачове“ трябва да е включено или изключено.' }
    }
    if (input.dominoPublicAccessEnabled !== undefined && typeof input.dominoPublicAccessEnabled !== 'boolean') {
      return { ok: false, message: '„Домино — Достъпно за всички“ трябва да е включено или изключено.' }
    }
    if (input.dominoPaidMatchesEnabled !== undefined && typeof input.dominoPaidMatchesEnabled !== 'boolean') {
      return { ok: false, message: '„Домино — платени мачове“ трябва да са включени или изключени.' }
    }
    const nextDominoTargetScore2 = input.dominoTargetScore2Players === undefined ? undefined : normalizeSettingNumber(input.dominoTargetScore2Players, DOMINO_TARGET_SCORE_MIN, DOMINO_TARGET_SCORE_MAX)
    const nextDominoTargetScore4 = input.dominoTargetScore4Players === undefined ? undefined : normalizeSettingNumber(input.dominoTargetScore4Players, DOMINO_TARGET_SCORE_MIN, DOMINO_TARGET_SCORE_MAX)
    if (input.dominoTargetScore2Players !== undefined && nextDominoTargetScore2 === null) {
      return { ok: false, message: `Целта в точки за 2 играчи трябва да е цяло число между ${DOMINO_TARGET_SCORE_MIN} и ${DOMINO_TARGET_SCORE_MAX}.` }
    }
    if (input.dominoTargetScore4Players !== undefined && nextDominoTargetScore4 === null) {
      return { ok: false, message: `Целта в точки за 4 играчи трябва да е цяло число между ${DOMINO_TARGET_SCORE_MIN} и ${DOMINO_TARGET_SCORE_MAX}.` }
    }
    // „VIP ограничения за общуване“: превключвателят и датата са ЕДНА двойка — записват се заедно (една транзакция).
    // Включване (true) винаги изчиства датата; изключване (false) е със или без дата (без дата = до ръчно включване).
    let nextVipCommunicationRestoreAtValue: string | undefined
    if (input.vipCommunicationRestrictionsEnabled !== undefined && typeof input.vipCommunicationRestrictionsEnabled !== 'boolean') {
      return { ok: false, message: '„VIP ограничения за общуване“ трябва да е включено или изключено.' }
    }
    if (input.vipCommunicationRestoreAt !== undefined && input.vipCommunicationRestrictionsEnabled === undefined) {
      return { ok: false, message: 'Датата за автоматично възстановяване се задава заедно с изключването на ограниченията.' }
    }
    if (input.vipCommunicationRestrictionsEnabled !== undefined) {
      const restoreAtInput = input.vipCommunicationRestoreAt ?? null
      if (input.vipCommunicationRestrictionsEnabled === true) {
        if (restoreAtInput !== null) {
          return { ok: false, message: 'Датата за автоматично възстановяване не се задава при включени ограничения.' }
        }
        nextVipCommunicationRestoreAtValue = ''
      } else if (restoreAtInput === null) {
        nextVipCommunicationRestoreAtValue = ''
      } else {
        const validation = validateVipCommunicationRestoreAt(restoreAtInput, options?.nowMs ?? Date.now())
        if (!validation.ok) return { ok: false, message: validation.message }
        nextVipCommunicationRestoreAtValue = validation.restoreAt
      }
    }
    if (input.svaraAnteIncreaseIntervalMinutes !== undefined && nextSvaraAnteIntervalMinutes === null) {
      return {
        ok: false,
        message: `Интервалът за увеличаване на антето трябва да е цяло число между ${SVARA_ANTE_INTERVAL_MIN_MINUTES} и ${SVARA_ANTE_INTERVAL_MAX_MINUTES} минути.`,
      }
    }

    if (input.belotRandomTableWaitSeconds !== undefined && nextBelotRandomTableWaitSeconds === null) {
      return {
        ok: false,
        message: `Времето за изчакване на случайна маса трябва да е цяло число между ${BELOT_RANDOM_TABLE_WAIT_MIN_SECONDS} и ${BELOT_RANDOM_TABLE_WAIT_MAX_SECONDS} секунди.`,
      }
    }

    // Всички записи на един PATCH — една BEGIN IMMEDIATE транзакция (atomic):
    // особено прагът + reset generation при превключване към 0 трябва да се
    // видят заедно или изобщо.
    database.exec('BEGIN IMMEDIATE;')
    try {
      if (nextSignupBonus !== undefined) {
        upsertSettingStatement.run(
          SETTING_KEYS.signupBonusYellowCoins,
          String(nextSignupBonus),
        )
      }

      if (nextNameChangePrice !== undefined) {
        upsertSettingStatement.run(
          SETTING_KEYS.profileNameChangePrice,
          String(nextNameChangePrice),
        )
      }

      if (nextVipPrice30 !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.vipPrice30DaysCents, String(nextVipPrice30))
      }

      if (nextVipPrice180 !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.vipPrice180DaysCents, String(nextVipPrice180))
      }

      if (nextVipPrice365 !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.vipPrice365DaysCents, String(nextVipPrice365))
      }

      if (nextPikaTeamDailyGiftLimit !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.pikaTeamDailyGiftLimit, String(nextPikaTeamDailyGiftLimit))
      }

      if (nextMarketingDailyGiftLimit !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.marketingDailyGiftLimit, String(nextMarketingDailyGiftLimit))
      }

      if (nextFreeTopicsVipDays !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.freeTopicsVipDays, String(nextFreeTopicsVipDays))
      }

      if (nextRegistrationVerificationMode !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.registrationVerificationMode, nextRegistrationVerificationMode)
      }

      if (nextAntiBadLuckThreshold !== undefined) {
        // Старата стойност се чете ВЪТРЕ в транзакцията (writer lock-ът вече е
        // взет) — превключване X → 0 (X ≠ 0) увеличава reset generation-а,
        // така че anti-bad-luck state-ът на всички активни мачове се изхвърля
        // при следващото им раздаване (виж applyServerAntiBadLuckToDeck).
        // 0 → 0 и X → Y (Y ≠ 0) НЕ пипат generation-а.
        const previous = getAntiBadLuckRuntimeConfig()
        upsertSettingStatement.run(SETTING_KEYS.antiBadLuckThreshold, String(nextAntiBadLuckThreshold))
        if (nextAntiBadLuckThreshold === 0 && previous.threshold !== 0) {
          upsertSettingStatement.run(ANTI_BAD_LUCK_RESET_GENERATION_KEY, String(previous.resetGeneration + 1))
        }
      }

      if (nextPhysicalShuffleMode !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.physicalShuffleMode, nextPhysicalShuffleMode)
      }

      if (nextBelotRandomTableWaitSeconds !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.belotRandomTableWaitSeconds, String(nextBelotRandomTableWaitSeconds))
      }

      if (nextSvaraAnteIntervalMinutes !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.svaraAnteIncreaseIntervalMinutes, String(nextSvaraAnteIntervalMinutes))
      }

      if (input.svaraPublicAccessEnabled !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.svaraPublicAccessEnabled, input.svaraPublicAccessEnabled ? '1' : '0')
      }

      if (input.svaraBotStrategy !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.svaraBotStrategy, input.svaraBotStrategy)
      }

      if (input.svaraBotRulesEnabled !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.svaraBotRulesEnabled, input.svaraBotRulesEnabled ? '1' : '0')
      }

      if (input.dominoNewMatchesEnabled !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.dominoNewMatchesEnabled, input.dominoNewMatchesEnabled ? '1' : '0')
      }

      if (input.dominoPublicAccessEnabled !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.dominoPublicAccessEnabled, input.dominoPublicAccessEnabled ? '1' : '0')
      }

      if (input.dominoPaidMatchesEnabled !== undefined) {
        upsertSettingStatement.run(SETTING_KEYS.dominoPaidMatchesEnabled, input.dominoPaidMatchesEnabled ? '1' : '0')
      }

      if (nextDominoTargetScore2 !== undefined && nextDominoTargetScore2 !== null) {
        upsertSettingStatement.run(SETTING_KEYS.dominoTargetScore2Players, String(nextDominoTargetScore2))
      }

      if (nextDominoTargetScore4 !== undefined && nextDominoTargetScore4 !== null) {
        upsertSettingStatement.run(SETTING_KEYS.dominoTargetScore4Players, String(nextDominoTargetScore4))
      }

      if (input.vipCommunicationRestrictionsEnabled !== undefined && nextVipCommunicationRestoreAtValue !== undefined) {
        // Флагът и датата — в ЕДНАТА транзакция: никога не се вижда „изключено“ със старата/липсваща дата.
        upsertSettingStatement.run(SETTING_KEYS.vipCommunicationRestoreAt, nextVipCommunicationRestoreAtValue)
        upsertSettingStatement.run(SETTING_KEYS.vipCommunicationRestrictionsEnabled, input.vipCommunicationRestrictionsEnabled ? '1' : '0')
      }

      database.exec('COMMIT;')
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // Preserve the original failure.
      }
      // Активна промоция обхваща VIP продукта: цената му е заключена. Целият
      // PATCH е върнат (rollback) — нищо от него не е записано частично.
      if (isCatalogLockedError(error)) return catalogLockedFailure()
      throw error
    }

    return {
      ok: true,
      settings: getSettings(),
    }
  }

  // Ако migration 20260817_001 по някаква причина не е приложена (напр.
  // изолирана тестова база, seed-ната преди тя да съществува) — fallback 0
  // означава "няма cutoff", т.е. цялата стара история би се показала. Това
  // е безопасно за нови/тестови бази (без стари съобщения за скриване), не
  // и заместител на реалната миграция за production базата.
  function getLobbyChatPikaAnnouncementCutoffSeq(): number {
    const row = selectLobbyChatCutoffSeqStatement.get(
      LOBBY_CHAT_PIKA_ANNOUNCEMENT_CUTOFF_SEQ_KEY,
    ) as SettingRow | undefined
    return parseStoredInteger(row?.setting_value ?? '', 0)
  }

  function close(): void {
    database.close()
  }

  return {
    getSettings,
    getAntiBadLuckRuntimeConfig,
    updateSettings,
    getVipCommunicationPolicy,
    getLobbyChatPikaAnnouncementCutoffSeq,
    close,
  }
}
