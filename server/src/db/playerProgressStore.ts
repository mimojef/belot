import { randomUUID } from 'node:crypto'
import type {
  PlayerGameStatsSnapshot,
  PlayerPublicProfileSnapshot,
  ProfileId,
  RoomParticipant,
  Seat,
  ServerRoom,
  Team,
} from '../core/serverTypes.js'
import {
  SERVER_SEAT_ORDER,
  SERVER_TEAM_A_SEATS,
} from '../core/serverTypes.js'
import { BOT_CATALOG_DISPLAY_NAMES } from './botCatalogDisplayNames.js'
import {
  escapeSqlLikePattern,
  normalizeProfileDisplayName,
  validateProfileDisplayName,
  type ProfileIdentityValidationCode,
} from './normalizeProfileIdentityText.js'
import { createRankProgressSnapshot, getRankTitleForLevel, computeEloChange } from '../progression/rankProgression.js'
import { getSofiaDayBoundsUtc } from './sofiaDayBounds.js'
// Фаза 6.2 — reuse на СЪЩИЯ established match-scope формат, вече доказан
// за real-money stake/payout ledger-а (виж matchEconomyStore.ts doc
// коментара) — belot_match_completion_ledger's PRIMARY KEY компонент.
import { getRoomStakeLedgerScope } from './matchEconomyStore.js'
import { failStopProcess, rollbackAfterFailure } from './sqliteTransactionGuard.js'
import { resolveBelotRoomTableKind } from '../campaigns/campaignTableKind.js'
import { isHumanSeatBotControlledAtMatchEnd } from '../game/belotSeatControlAtEnd.js'
import { createProfileDeletionVisibilityReader, sqlProfileVisibleForDeletion } from './profileDeletionVisibility.js'
import { buildProfileGalleryImageApiUrl } from '../uploads/profileGalleryImageAccess.js'
// Етап 4: същото определяне на дневния период като при останалите мисии (Europe/Sofia).
import { getTodayDate as getMissionDate } from './missionStore.js'
import { dbDateToUtc } from './dbDate.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

// Самоизтриване, Етап 2 — профил с активна заявка за изтриване не участва в
// публичните списъци (търсене, класации, players директория). Виж
// profileDeletionVisibility.ts.
const PUBLIC_PROFILE_VISIBLE_SQL = sqlProfileVisibleForDeletion('p.profile_id')

type ProfileDisplayNameMutationError = {
  ok: false
  message: string
  code?: ProfileIdentityValidationCode
}

export type LeaderboardCategory = 'balance' | 'rank' | 'wins' | 'rating'

export type LeaderboardsSnapshot = Record<
  LeaderboardCategory,
  PlayerPublicProfileSnapshot[]
>

export type HumanProfileCountStats = {
  total: number
  today: number
  yesterday: number
}

/** SQL на статистиката „Изиграни игри“ (по един диапазон [?, ?) на игра); експортиран и за проверка на query plans. */
export const GAMES_PLAYED_SQL = {
  belot: `SELECT COUNT(DISTINCT match_scope) AS count
          FROM belot_match_completion_ledger
          WHERE is_guest_trial = 0
            AND ended_at >= ? AND ended_at < ?`,
  svara: `SELECT COUNT(*) AS count
          FROM svara_match_snapshots
          WHERE match_status = 'finished'
            AND finished_at >= ? AND finished_at < ?`,
  // Етап 9Б: Домино — приключилите мачове (анулираните са със статус 'cancelled' и не се броят); finished_at_ms е Unix ms (целочислено),
  // затова границите се подават в милисекунди (виж getUserGamesPlayedStats). Частичен индекс не е нужен: таблицата е малка и ред има само за мач.
  domino: `SELECT COUNT(*) AS count
          FROM domino_match_snapshots
          WHERE match_status = 'finished'
            AND finished_at_ms >= ? AND finished_at_ms < ?`,
  ludo: `SELECT COUNT(*) AS count
         FROM ludo_room_matches
         WHERE status = 'finished'
           AND finished_at >= ? AND finished_at < ?`,
} as const

/** Завършени мачове за един ден: общо и по игра. */
export type UserGamesPlayedPeriod = {
  total: number
  belot: number
  svara: number
  ludo: number
  domino: number
}

export type UserGamesPlayedStats = {
  today: UserGamesPlayedPeriod
  yesterday: UserGamesPlayedPeriod
}

export type RegisteredProfileListRow = {
  profileId: ProfileId
  username: string | null
  displayName: string
  createdAt: string
  email: string | null
}

// Етап 1 (статистика по игри): ledger source -> игра за отделните броячи. Непознат source
// (напр. тестов) увеличава само общите броячи, както и преди.
export type ProfileStatsGame = 'belot' | 'svara' | 'ludo' | 'domino'
const PROFILE_STATS_GAME_BY_SOURCE: Readonly<Record<string, ProfileStatsGame>> = {
  belot_match: 'belot',
  svara_match: 'svara',
  ludo_match: 'ludo',
  // Етап 9Б: един приключил мач = +1 изигран мач за всеки участник (рундовете не се броят), source = 'domino_match', scope = matchId.
  domino_match: 'domino',
}
export const BELOT_MATCH_LEDGER_SOURCE = 'belot_match'
export const PROFILE_STATS_V2_CUTOVER_SETTING_KEY = 'profile_stats_v2_cutover_ms'

/** Резултат от отчитането на Белот мач: кампанийният журнал и (отделно) статистиката. */
export type BelotMatchRecordOutcome = {
  /** belot_match_completion_ledger (кампании) — непроменена семантика. */
  completionLedger: 'written' | 'skipped' | 'failed'
  /**
   * true = всички реални участници са трайно отчетени (сега или вече преди това) — безопасно е
   * да се махне маркерът на финала; false = транзакцията е откатена, нужен е нов опит.
   */
  statsRecorded: boolean
}

export type LudoMatchWinReconciliationPreview = {
  profiles: Array<{ profileId: ProfileId; displayName: string | null; missingWins: number }>
  totalProfiles: number
  totalMissingWins: number
}

// Кандидати за Ludo win reconciliation — САМО read-only диагностика (store-ът и
// scripts/reconcileLudoMatchWins.ts само ги показват). Решение на собственика: без корекции
// със задна дата — никой код не променя исторически did_win/won_games_count по тях.
// INNER JOIN към
// ledger-а: мач без ledger ред (отпреди 007130f) никога не е кандидат;
// winner_profile_id IS NULL не може да е равно на profile_id.
//
// Етап 1 (статистика по игри): от cutover границата (admin_settings
// 'profile_stats_v2_cutover_ms') нататък did_win = 0 е ПРАВИЛНОТО състояние — победител,
// управляван от заместващ бот при приключване, не получава победа, а ludo_room_matches
// .winner_profile_id пази само кой е бил победител по цвят, не кой го е управлявал. Затова
// кандидати са само редове, записани ПРЕДИ cutover (хардкоднатото didWin=false от 007130f).
// Липсваща граница -> подзаявката е NULL -> сравнението не е истина -> 0 кандидати (безопасно).
// recorded_at е UTC 'YYYY-MM-DD HH:MM:SS' (секундна точност): ред от същата секунда като
// границата се изключва — неточността е само в посока „не възстановявай“.
export const LUDO_MATCH_WIN_RECONCILIATION_CANDIDATES_SQL = `
  SELECT l.scope_id, l.profile_id
  FROM profile_completed_game_ledger l
  INNER JOIN ludo_room_matches m
    ON m.match_id = l.scope_id
  WHERE l.source = 'ludo_match'
    AND l.did_win = 0
    AND m.status = 'finished'
    AND m.winner_profile_id = l.profile_id
    AND l.recorded_at < strftime(
      '%Y-%m-%d %H:%M:%S',
      (SELECT CAST(setting_value AS INTEGER) FROM admin_settings WHERE setting_key = 'profile_stats_v2_cutover_ms') / 1000.0,
      'unixepoch'
    )
  ORDER BY l.profile_id, l.scope_id
`

export const LUDO_MATCH_WIN_RECONCILIATION_PREVIEW_SQL = `
  SELECT c.profile_id, p.display_name, COUNT(*) AS missing_wins
  FROM (${LUDO_MATCH_WIN_RECONCILIATION_CANDIDATES_SQL}) c
  LEFT JOIN profiles p
    ON p.profile_id = c.profile_id
  GROUP BY c.profile_id, p.display_name
  ORDER BY missing_wins DESC, c.profile_id
`

export function toLudoMatchWinReconciliationPreview(
  rows: Array<{ profile_id: string; display_name: string | null; missing_wins: number }>,
): LudoMatchWinReconciliationPreview {
  const profiles = rows.map((row) => ({
    profileId: row.profile_id,
    displayName: row.display_name,
    missingWins: Number(row.missing_wins),
  }))
  return {
    profiles,
    totalProfiles: profiles.length,
    totalMissingWins: profiles.reduce((sum, row) => sum + row.missingWins, 0),
  }
}

export type PlayerProgressStore = {
  createTemporaryHumanProfile: (
    displayName: string,
    stableKey: string,
  ) => PlayerPublicProfileSnapshot
  createTemporaryBotProfile: (
    profileId: string,
    baseName: string,
    completedGamesCount: number,
    wonGamesCount: number,
  ) => PlayerPublicProfileSnapshot
  deleteTemporaryBotProfile: (profileId: string) => void
  cleanupAllTemporaryBotProfiles: () => number
  isTemporaryProfile: (profileId: string) => boolean
  profileExists: (profileId: string) => boolean
  /**
   * ВЪТРЕШЕН достъп — връща профила независимо от заявка за изтриване
   * (admin, финанси, собствената сесия, диагностика). За показване на ДРУГ
   * потребител ползвай getVisiblePublicProfile.
   */
  getPublicProfile: (profileId: ProfileId) => PlayerPublicProfileSnapshot | null
  /** Записаният URL на файла (thumbnail_url, иначе image_url) на снимка от галерията на ТОЗИ профил; null = няма такава. */
  getProfileGalleryImageStoredUrl: (profileId: ProfileId, imageId: string) => string | null
  /**
   * ПУБЛИЧНА видимост — null и за несъществуващ профил, и за профил с
   * активна заявка за изтриване (неразличимо отвън). Самоизтриване, Етап 2.
   */
  getVisiblePublicProfile: (profileId: ProfileId) => PlayerPublicProfileSnapshot | null
  isProfileHiddenForDeletion: (profileId: string) => boolean
  listProfileIdsHiddenForDeletion: () => string[]
  isUploadPathHiddenForDeletion: (uploadPathname: string) => boolean
  // Batch вариант на getPublicProfile — СЪЩИЯТ SELECT (без допълнителни
  // филтри по status/is_temporary, за разлика от getProfileSnapshotsByIds),
  // само с IN (...). Липсващ id = профилът не съществува, точно както
  // getPublicProfile би върнал null.
  getPublicProfilesByIds: (profileIds: readonly ProfileId[]) => Map<ProfileId, PlayerPublicProfileSnapshot>
  listPublicHumanProfiles:(onlineProfileIds?: Set<string>) => PlayerPublicProfileSnapshot[]
  searchPublicProfiles: (
    normalizedTerm: string,
    onlineProfileIds?: Set<string>,
  ) => PlayerPublicProfileSnapshot[]
  listEligibleProfileKinds: () => Array<{ profileId: string; isBot: boolean }>
  getProfileSnapshotsByIds: (
    profileIds: string[],
    onlineProfileIds?: Set<string>,
  ) => PlayerPublicProfileSnapshot[]
  listLeaderboards: () => LeaderboardsSnapshot
  changeProfileDisplayName: (
    profileId: ProfileId,
    displayName: string,
    priceAmount: number,
  ) => { ok: true; profile: PlayerPublicProfileSnapshot } | ProfileDisplayNameMutationError
  adminRenameProfileDisplayName: (
    profileId: ProfileId,
    displayName: string,
  ) => { ok: true; profile: PlayerPublicProfileSnapshot } | ProfileDisplayNameMutationError
  updateProfileAvatar: (
    profileId: ProfileId,
    avatarUrl: string | null,
  ) => { ok: true; profile: PlayerPublicProfileSnapshot } | { ok: false; message: string }
  addProfileGalleryImage: (input: {
    profileId: ProfileId
    imageId: string
    imageUrl: string
    thumbnailUrl: string
  }) => { ok: true; profile: PlayerPublicProfileSnapshot } | { ok: false; message: string }
  deleteProfileGalleryImage: (
    profileId: ProfileId,
    imageId: string,
  ) =>
    | {
        ok: true
        profile: PlayerPublicProfileSnapshot
        deletedImageUrls: string[]
      }
    | { ok: false; message: string }
  isDisplayNameAvailable: (displayName: string, excludedProfileId?: ProfileId | null) => boolean
  countHumanProfiles: (now?: Date) => HumanProfileCountStats
  listRegisteredProfilesForPeriod: (period: 'today' | 'yesterday', now?: Date) => RegisteredProfileListRow[]
  /**
   * "Всички" вариант на drill-down списъка — 100 на страница, newest first,
   * плюс общ totalCount за pagination UI. reuse-ва СЪЩИЯ idx_profiles_profile_kind_status
   * индекс за profile_kind филтъра (вече потвърдено евтин чрез EXPLAIN
   * QUERY PLAN) — не е добавен нов индекс.
   */
  listAllRegisteredProfilesPaginated: (page: number) => { rows: RegisteredProfileListRow[]; totalCount: number }
  getUserGamesPlayedStats: (now?: Date) => UserGamesPlayedStats
  seedCatalogBotsIfNeeded: () => void
  refillCatalogBotWallets: () => void
  /**
   * Етап 9Д.4В: връща резултата за belot_match_completion_ledger —
   * 'written' (записан или вече наличен; идемпотентно), 'skipped' (умишлено
   * без ledger: невалиден залог / без участници), 'failed' (за нов опит).
   */
  recordCompletedMatch: (room: ServerRoom) => 'written' | 'skipped' | 'failed'
  /**
   * Същото отчитане като recordCompletedMatch, но връща и дали СТАТИСТИКАТА (profile_completed_game_ledger
   * / profile_match_results + общи и per-game броячи + ниво + ELO) е трайно записана за всички
   * участници. Всички участници на мача се отчитат в ЕДНА транзакция: ledger редът и броячите
   * никога не се разделят, а при грешка нищо не остава записано (statsRecorded:false -> нов опит).
   * Не хвърля при грешка в статистиката.
   */
  recordCompletedMatchWithStats: (room: ServerRoom) => BelotMatchRecordOutcome
  /**
   * Минимален, game-agnostic idempotent completed/won game helper (виж
   * task-а "Ludo -> level/rank progression" + "Ludo wins"). За разлика от
   * recordCompletedMatch() (Belot-specific: team/did_win/is_guest_trial,
   * пише profile_match_results), тук НЯМА game-specific колони — само
   * scopeId (caller-defined uniqueness key, за Ludo: matchId) + profileId.
   * Идемпотентно per (scopeId, profileId) чрез profile_completed_game_ledger
   * PRIMARY KEY + did_win флага:
   *   - няма ред -> insert, completed +1, won +1 ако didWin;
   *   - ред с did_win=0 и didWin=true -> did_win 0->1, само won +1;
   *   - всичко останало -> no-op.
   * ok = false САМО при DB грешка (транзакцията е rollback-ната, нищо не е
   * записано — caller-ът трябва да може да опита пак); no-op/несъществуващ
   * profile са ok:true. recorded = дали completed_games_count е увеличен;
   * winRecorded = дали won_games_count е увеличен.
   */
  recordCompletedGameForProfile: (
    scopeId: string,
    profileId: ProfileId,
    source: string,
    didWin: boolean,
  ) => { ok: boolean; recorded: boolean; winRecorded: boolean }
  /** Read-only: брой ledger редове за scopeId от даден source (напр. колко участници на мач вече са отчетени). */
  countCompletedGameLedgerRows: (scopeId: string, source: string) => number
  /** Read-only: момент (ms, UTC) на най-ранния ledger запис от даден source; null — няма. */
  getEarliestCompletedGameRecordedAt: (source: string) => number | null
  /**
   * Read-only диагностика (без запис — корекции със задна дата няма): Ludo ledger редове
   * ПРЕДИ cutover (source='ludo_match', did_win=0), чийто ludo_room_matches ред е finished с
   * winner_profile_id = ledger profile_id. Ludo мачове без ledger ред (отпреди 007130f)
   * структурно не влизат.
   */
  previewLudoMatchWinReconciliation: () => LudoMatchWinReconciliationPreview
  submitPartnerRating: (
    room: ServerRoom,
    raterSeat: Seat,
    ratingValue: number,
  ) => { ok: true } | { ok: false; message: string; alreadyRated: boolean }
  close: () => void
}

type ProfileRatingRow = {
  average_rating: number
  total_ratings_count: number
}

type ProfileGalleryImageRow = {
  image_id: string
  image_url: string
  thumbnail_url: string
  sort_order: number
}

function getTeamBySeat(seat: Seat): Team {
  return SERVER_TEAM_A_SEATS.includes(seat) ? 'A' : 'B'
}

function getPartnerSeat(seat: Seat): Seat {
  if (seat === 'bottom') return 'top'
  if (seat === 'top') return 'bottom'
  if (seat === 'left') return 'right'
  return 'left'
}

function toSafeProfileId(stableKey: string): ProfileId {
  const normalizedKey = stableKey.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `guest_${normalizedKey}`.slice(0, 96)
}

function hashStableKeyToDigits(value: string): string {
  let hash = 2166136261

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }

  return (hash >>> 0).toString(10).padStart(10, '0').slice(0, 10)
}

function createTemporaryGuestFallbackDisplayName(
  stableKey: string,
  profileId: string,
  attempt: number,
): string {
  const baseSuffix = hashStableKeyToDigits(`${stableKey}:${profileId}`)
  const suffix = attempt === 0 ? baseSuffix : `${baseSuffix}${attempt}`
  return `Гост ${suffix}`
}

function toGameStatsSnapshot(row: Parameters<typeof toPublicProfileSnapshot>[0]): PlayerGameStatsSnapshot {
  const count = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
  return {
    belot: { completedGamesCount: count(row.belot_completed_games_count), wonGamesCount: count(row.belot_won_games_count) },
    svara: { completedGamesCount: count(row.svara_completed_games_count), wonGamesCount: count(row.svara_won_games_count) },
    ludo: { completedGamesCount: count(row.ludo_completed_games_count), wonGamesCount: count(row.ludo_won_games_count) },
    domino: { completedGamesCount: count(row.domino_completed_games_count), wonGamesCount: count(row.domino_won_games_count) },
  }
}

function toPublicProfileSnapshot(row: {
  profile_id: string
  profile_kind?: string
  display_name: string
  avatar_url: string | null
  level: number
  rank_title: string | null
  skill_rating: number
  average_rating: number
  total_ratings_count: number
  yellow_coins_balance: number
  completed_games_count: number | null
  // Етап 2: ефективни игри за нивото = completed + offset (реалните броячи не се променят).
  rank_games_offset?: number | null
  // Етап 3: броячи по игра — идват от СЪЩИЯ ред на profile_progress (без допълнителна заявка).
  belot_completed_games_count?: number | null
  belot_won_games_count?: number | null
  svara_completed_games_count?: number | null
  svara_won_games_count?: number | null
  ludo_completed_games_count?: number | null
  ludo_won_games_count?: number | null
  // Етап 9Б: Домино — същият ред на profile_progress.
  domino_completed_games_count?: number | null
  domino_won_games_count?: number | null
  won_games_count: number | null
  gender: string | null
}, galleryImages: ProfileGalleryImageRow[] = []): PlayerPublicProfileSnapshot {
  const rankProgress = createRankProgressSnapshot(row.completed_games_count ?? 0, row.rank_games_offset ?? 0)
  const gender = row.gender === 'male' || row.gender === 'female' ? row.gender : null

  return {
    profileId: row.profile_id,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    level: row.level || rankProgress.rankLevel,
    rankTitle: getRankTitleForLevel(row.level || rankProgress.rankLevel),
    skillRating: row.skill_rating,
    completedGamesCount: rankProgress.completedGamesCount,
    wonGamesCount: row.won_games_count ?? 0,
    currentRankGames: rankProgress.currentRankGames,
    nextRankGames: rankProgress.nextRankGames,
    gamesUntilNextRank: rankProgress.gamesUntilNextRank,
    rankProgressRatio: rankProgress.progressRatio,
    gameStats: toGameStatsSnapshot(row),
    averageRating: row.average_rating,
    totalRatingsCount: row.total_ratings_count,
    yellowCoinsBalance: row.yellow_coins_balance,
    gender,
    isBot: row.profile_kind === 'bot',
    // Снимките от галерията се отдават само през удостоверения Node маршрут
    // (виж uploads/profileGalleryImageAccess.ts) — записаният /uploads/... URL
    // остава в базата (за изтриването на файла), но не стига до клиента.
    galleryImages: galleryImages.map((image) => ({
      imageId: image.image_id,
      imageUrl: buildProfileGalleryImageApiUrl(row.profile_id, image.image_id),
      sortOrder: image.sort_order,
    })),
    likesCount: null,
    hasLikedByMe: null,
    isBlockedByMe: null,
    isVip: null,
    vipActiveUntil: null,
  }
}

function getParticipantProfileId(
  participant: RoomParticipant | null,
): ProfileId | null {
  return participant?.identity.profileId ?? participant?.publicProfile?.profileId ?? null
}

function getRuntimeMatchEnded(room: ServerRoom): {
  winnerTeam: Team
  // Фаза 6.2 — belot_match_completion_ledger's authoritative ended_at
  // (виж recordCompletedMatch по-долу) идва оттук, не от CURRENT_TIMESTAMP
  // при INSERT момента (за разлика от profile_match_results.completed_at).
  endedAt: number
} | null {
  const authoritativeState = room.game.authoritativeState

  if (
    authoritativeState === null ||
    !('phase' in authoritativeState) ||
    authoritativeState.phase !== 'match-ended' ||
    authoritativeState.matchEnded === null
  ) {
    return null
  }

  return {
    winnerTeam: authoritativeState.matchEnded.winnerTeam,
    endedAt: authoritativeState.matchEnded.endedAt,
  }
}

export async function createPlayerProgressStore(
  databaseFilePath: string,
): Promise<PlayerProgressStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')

  const profileDeletionVisibility = createProfileDeletionVisibilityReader(database)

  const upsertTemporaryProfileStatement = database.prepare(`
    INSERT INTO profiles (
      profile_id,
      account_id,
      profile_kind,
      username,
      normalized_username,
      display_name,
      normalized_display_name,
      avatar_url,
      level,
      rank_title,
      skill_rating,
      status
    ) VALUES (
      ?,
      NULL,
      'human',
      ?,
      ?,
      ?,
      ?,
      NULL,
      1,
      'Ранг 1',
      1000,
      'active'
    )
    ON CONFLICT(profile_id) DO UPDATE SET
      display_name = excluded.display_name,
      normalized_display_name = excluded.normalized_display_name,
      updated_at = CURRENT_TIMESTAMP;
  `)

  const ensureWalletStatement = database.prepare(`
    INSERT INTO profile_wallets (
      profile_id,
      yellow_coins_balance
    ) VALUES (
      ?,
      0
    )
    ON CONFLICT(profile_id) DO NOTHING;
  `)

  const ensureProgressStatement = database.prepare(`
    INSERT INTO profile_progress (
      profile_id,
      completed_games_count,
      won_games_count,
      rank_level
    ) VALUES (
      ?,
      0,
      0,
      1
    )
    ON CONFLICT(profile_id) DO NOTHING;
  `)

  const insertTemporaryBotProfileStatement = database.prepare(`
    INSERT OR IGNORE INTO profiles (
      profile_id, account_id, profile_kind, username, normalized_username,
      display_name, normalized_display_name, avatar_url,
      level, rank_title, skill_rating, status, is_temporary
    ) VALUES (
      ?, NULL, 'bot', NULL, NULL,
      ?, ?, NULL,
      7, 'Новак', 1000, 'active', 1
    )
  `)

  const insertTemporaryBotWalletStatement = database.prepare(`
    INSERT OR IGNORE INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 55000)
  `)

  const insertTemporaryBotProgressStatement = database.prepare(`
    INSERT OR IGNORE INTO profile_progress (
      profile_id, completed_games_count, won_games_count, rank_level
    ) VALUES (?, ?, ?, 7)
  `)

  const deleteTemporaryBotStatement = database.prepare(`
    DELETE FROM profiles WHERE profile_id = ? AND is_temporary = 1
  `)

  const cleanupAllTemporaryBotsStatement = database.prepare(`
    DELETE FROM profiles WHERE is_temporary = 1
  `)

  const isTemporaryProfileStatement = database.prepare(`
    SELECT is_temporary FROM profiles WHERE profile_id = ? LIMIT 1
  `)

  const selectPublicProfileStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.profile_kind,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.profile_id = ?
    LIMIT 1;
  `)

  const selectProfileGalleryImageStoredUrlStatement = database.prepare(`
    SELECT image_url, thumbnail_url
    FROM profile_gallery_images
    WHERE profile_id = ? AND image_id = ?
    LIMIT 1;
  `)

  const selectProfileGalleryImagesStatement = database.prepare(`
    SELECT
      image_id,
      image_url,
      thumbnail_url,
      sort_order
    FROM profile_gallery_images
    WHERE profile_id = ?
    ORDER BY sort_order ASC, created_at ASC;
  `)

  const listPublicHumanProfilesStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.profile_kind,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      )
    ORDER BY p.updated_at DESC, p.created_at DESC
    LIMIT 500;
  `)

  // Отделен search statement — не наследява LIMIT 500 на browse списъка.
  // Проверява ВСИЧКИ допустими профили (същия WHERE филтър), за да могат
  // резултати извън първите 500 (по updated_at/created_at) да се намират.
  const searchPublicProfilesStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.profile_kind,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      )
      AND p.normalized_display_name LIKE ? ESCAPE '\\'
    ORDER BY
      CASE
        WHEN p.normalized_display_name = ? THEN 0
        WHEN p.normalized_display_name LIKE ? ESCAPE '\\' THEN 1
        ELSE 2
      END,
      p.normalized_display_name ASC,
      p.profile_id ASC
    LIMIT 50;
  `)

  // Лек statement (без joins/LIMIT) за server-side pagination на players
  // директорията — връща ID + категория за ВСИЧКИ допустими профили, за да
  // може подредбата (seeded shuffle + admin bucketing) да покрие всички,
  // не само първите 500. Пълните данни (wallet/progress/gallery) се теглят
  // отделно, само за profileId-тата от текущата заявена страница.
  const listEligibleProfileKindsStatement = database.prepare(`
    SELECT p.profile_id, p.profile_kind
    FROM profiles p
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      );
  `)

  const listLeaderboardByBalanceStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      )
    ORDER BY COALESCE(pw.yellow_coins_balance, 0) DESC,
      COALESCE(pp.completed_games_count, 0) DESC,
      p.display_name ASC
    LIMIT 50;
  `)

  const listLeaderboardByRankStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      )
    ORDER BY COALESCE(pp.completed_games_count, 0) DESC,
      p.level DESC,
      COALESCE(pp.won_games_count, 0) DESC,
      p.display_name ASC
    LIMIT 50;
  `)

  const listLeaderboardByWinsStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      )
    ORDER BY COALESCE(pp.won_games_count, 0) DESC,
      COALESCE(pp.completed_games_count, 0) DESC,
      p.display_name ASC
    LIMIT 50;
  `)

  const listLeaderboardByRatingStatement = database.prepare(`
    SELECT
      p.profile_id,
      p.display_name,
      p.avatar_url,
      p.level,
      p.rank_title,
      p.skill_rating,
      p.average_rating,
      p.total_ratings_count,
      COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
      pp.completed_games_count,
      pp.rank_games_offset,
      pp.belot_completed_games_count,
      pp.belot_won_games_count,
      pp.svara_completed_games_count,
      pp.svara_won_games_count,
      pp.ludo_completed_games_count,
      pp.ludo_won_games_count,
      pp.domino_completed_games_count,
      pp.domino_won_games_count,
      pp.won_games_count,
      p.gender
    FROM profiles p
    LEFT JOIN profile_wallets pw
      ON pw.profile_id = p.profile_id
    LEFT JOIN profile_progress pp
      ON pp.profile_id = p.profile_id
    WHERE p.status = 'active'
      AND ${PUBLIC_PROFILE_VISIBLE_SQL}
      AND p.is_temporary = 0
      AND (
        (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
        OR p.profile_kind = 'bot'
      )
      AND p.total_ratings_count > 0
    ORDER BY p.average_rating DESC,
      p.total_ratings_count DESC,
      COALESCE(pp.completed_games_count, 0) DESC,
      p.display_name ASC
    LIMIT 50;
  `)

  const refillCatalogBotWalletsStatement = database.prepare(`
    UPDATE profile_wallets
    SET
      yellow_coins_balance = 50000,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id IN (
      SELECT profile_id FROM profiles
      WHERE profile_kind = 'bot' AND status = 'active' AND is_temporary = 0
    )
    AND yellow_coins_balance < 5000;
  `)

  const updateProfileAvatarStatement = database.prepare(`
    UPDATE profiles
    SET
      avatar_url = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?
      AND profile_kind = 'human'
      AND status = 'active';
  `)

  const selectProfileDisplayNameStatement = database.prepare(`
    SELECT display_name
    FROM profiles
    WHERE profile_id = ?
      AND profile_kind = 'human'
      AND status = 'active'
    LIMIT 1;
  `)

  const selectProfileByNormalizedDisplayNameStatement = database.prepare(`
    SELECT profile_id
    FROM profiles
    WHERE normalized_display_name = ?
      AND status = 'active'
    LIMIT 1;
  `)

  const selectProfileByReservedIdentityNameStatement = database.prepare(`
    SELECT profile_id
    FROM profiles
    WHERE status = 'active'
      AND (
        normalized_display_name = ?
        OR normalized_username = ?
      )
      AND (? IS NULL OR profile_id <> ?)
    LIMIT 1;
  `)

  // FINAL PLAN v5 — Display Name Reservation. pending_registrations е
  // authStore.ts's таблица, но физически живее в СЪЩИЯ SQLite файл
  // (databaseFilePath, споделен между всички *Store модули, виж index.ts's
  // createPlayerProgressStore/createAuthStore извиквания) — директен нов
  // prepared statement тук е чист SQL cross-table read, БЕЗ нов dependency
  // към authStore.ts (dependency посоката си остава authStore -> playerProgressStore,
  // не обратното, точно съгласно одобрения план). excludePendingRegistrationId
  // не се ползва от нито един writer в ТОЗИ файл (paid/admin rename никога
  // не притежават свой собствен pending ред) — параметърът присъства само за
  // еднакъв statement shape с authStore.ts's огледален
  // selectActivePendingReservationConflictStatement, винаги извикан с null.
  const selectActivePendingReservationConflictStatement = database.prepare(`
    SELECT pending_registration_id
    FROM pending_registrations
    WHERE normalized_display_name = ?
      AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      AND (? IS NULL OR pending_registration_id <> ?)
    LIMIT 1;
  `)

  const selectWalletBalanceStatement = database.prepare(`
    SELECT yellow_coins_balance
    FROM profile_wallets
    WHERE profile_id = ?
    LIMIT 1;
  `)

  const debitWalletStatement = database.prepare(`
    UPDATE profile_wallets
    SET
      yellow_coins_balance = yellow_coins_balance - ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?
      AND yellow_coins_balance >= ?;
  `)

  // username/normalized_username се записват еднократно при регистрация
  // (authStore.register) като snapshot на първоначалното display name — ако
  // тук не се обновят заедно с display_name/normalized_display_name, старото
  // име остава завинаги "заето" в normalized_username (виж
  // selectProfileByReservedIdentityNameStatement по-долу, която проверява
  // И двете колони), макар вече никой активен профил да не го показва.
  // Държейки username синхронизиран с текущото display name при всяка смяна,
  // UNIQUE(normalized_username) продължава да пази текущото име, но старото
  // веднага се освобождава за нов собственик.
  const updateProfileDisplayNameStatement = database.prepare(`
    UPDATE profiles
    SET
      display_name = ?,
      normalized_display_name = ?,
      username = ?,
      normalized_username = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?
      AND profile_kind = 'human'
      AND status = 'active';
  `)

  const insertNameChangeLedgerStatement = database.prepare(`
    INSERT INTO profile_name_change_ledger (
      change_id,
      profile_id,
      old_display_name,
      new_display_name,
      price_amount,
      balance_after
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?,
      ?
    );
  `)

  const selectNextGallerySortOrderStatement = database.prepare(`
    SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_sort_order
    FROM profile_gallery_images
    WHERE profile_id = ?;
  `)

  const insertProfileGalleryImageStatement = database.prepare(`
    INSERT INTO profile_gallery_images (
      image_id,
      profile_id,
      image_url,
      thumbnail_url,
      sort_order
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?
    );
  `)

  const selectProfileGalleryImageStatement = database.prepare(`
    SELECT
      image_url,
      thumbnail_url
    FROM profile_gallery_images
    WHERE profile_id = ?
      AND image_id = ?
    LIMIT 1;
  `)

  const deleteProfileGalleryImageStatement = database.prepare(`
    DELETE FROM profile_gallery_images
    WHERE profile_id = ?
      AND image_id = ?;
  `)

  // Виж recordCompletedGameForProfile() по-долу — game-agnostic idempotency
  // guard (profile_completed_game_ledger, миграция 20260927_001), НЕ
  // profile_match_results (Belot-specific team/did_win/is_guest_trial
  // колони, неприложими за напр. Ludo free-for-all playerCount:4).
  const insertCompletedGameLedgerStatement = database.prepare(`
    INSERT INTO profile_completed_game_ledger (
      scope_id, profile_id, source, did_win
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope_id, profile_id) DO NOTHING;
  `)

  const countCompletedGameLedgerRowsStatement = database.prepare(`
    SELECT COUNT(*) AS row_count
    FROM profile_completed_game_ledger
    WHERE scope_id = ?
      AND source = ?;
  `)

  const selectEarliestCompletedGameRecordedAtStatement = database.prepare(`
    SELECT MIN(recorded_at) AS recorded_at
    FROM profile_completed_game_ledger
    WHERE source = ?;
  `)

  // did_win 0->1 guard (миграция 20260928_002) — changes=1 само при
  // първото маркиране; повторно извикване намира did_win=1 -> changes=0.
  // RETURNING source: per-game печалбата се добавя към играта на САМИЯ ledger ред.
  const markCompletedGameLedgerWinStatement = database.prepare(`
    UPDATE profile_completed_game_ledger
    SET did_win = 1
    WHERE scope_id = ?
      AND profile_id = ?
      AND did_win = 0
    RETURNING source, recorded_at;
  `)

  const incrementWonGamesStatement = database.prepare(`
    UPDATE profile_progress
    SET
      won_games_count = won_games_count + 1,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  // Етап 1: общ + per-game брояч в ЕДИН UPDATE (колоните идват само от фиксирания тип
  // ProfileStatsGame — никога от вход). Общите стойности остават абсолютни (както преди);
  // per-game са инкрементални.
  const profileStatsGames: readonly ProfileStatsGame[] = ['belot', 'svara', 'ludo', 'domino']
  const updateProgressForGameStatements = Object.fromEntries(
    profileStatsGames.map((game) => [
      game,
      database.prepare(`
        UPDATE profile_progress
        SET
          completed_games_count = ?,
          won_games_count = ?,
          rank_level = ?,
          ${game}_completed_games_count = ${game}_completed_games_count + 1,
          ${game}_won_games_count = ${game}_won_games_count + ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE profile_id = ?;
      `),
    ]),
  ) as Record<ProfileStatsGame, ReturnType<SqliteDatabase['prepare']>>
  const incrementWonGamesForGameStatements = Object.fromEntries(
    profileStatsGames.map((game) => [
      game,
      database.prepare(`
        UPDATE profile_progress
        SET
          won_games_count = won_games_count + 1,
          ${game}_won_games_count = ${game}_won_games_count + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE profile_id = ?;
      `),
    ]),
  ) as Record<ProfileStatsGame, ReturnType<SqliteDatabase['prepare']>>

  const selectStatsCutoverStatement = database.prepare(`
    SELECT setting_value FROM admin_settings WHERE setting_key = '${PROFILE_STATS_V2_CUTOVER_SETTING_KEY}' LIMIT 1;
  `)

  // Етап 4 (дневни мисии): общите play_games / win_games се начисляват от ЕДИНИЯ писач на
  // статистиката — през тази връзка и в същата транзакция, точно когато се вдига броячът на
  // играта (гейтът е ledger редът / profile_match_results, затова двойно начисляване няма).
  // Условието за „активна мисия“ е същото като на missionStore.listActiveMissions.
  const selectActiveGameMissionsStatement = database.prepare(`
    SELECT mission_id, mission_type
    FROM mission_templates
    WHERE is_active = 1 AND is_staged = 0 AND mission_type IN ('play_games', 'win_games')
    ORDER BY sort_order ASC, created_at ASC;
  `)

  const upsertGameMissionProgressStatement = database.prepare(`
    INSERT INTO player_mission_progress (progress_id, profile_id, mission_id, date, progress_count)
    VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(profile_id, mission_id, date) DO UPDATE SET
      progress_count = player_mission_progress.progress_count + 1,
      updated_at = CURRENT_TIMESTAMP;
  `)

  const selectLudoMatchWinReconciliationPreviewStatement = database.prepare(
    LUDO_MATCH_WIN_RECONCILIATION_PREVIEW_SQL,
  )

  const insertMatchResultStatement = database.prepare(`
    INSERT OR IGNORE INTO profile_match_results (
      room_id,
      profile_id,
      team,
      did_win,
      is_guest_trial
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?
    );
  `)

  // Фаза 6.2 — виж 20261016_001_create_belot_match_completion_ledger.sql doc
  // коментара за пълния design rationale. match_scope (ПЪРВИ параметър) е
  // getRoomStakeLedgerScope(room) — MATCH-unique (за разлика от
  // insertMatchResultStatement's голия room_id по-горе), затова replay
  // мачове в СЪЩАТА стая пишат ОТДЕЛНИ редове тук, никога колизия.
  // stake_amount е АВТОРИТЕТЕН room.config.stakeAmount В МОМЕНТА на
  // извикването — НЕ извеждан от match_economy_ledger наличие/липса (виж
  // task spec §1/§2 "не приемай липса на финансов запис за залог=0").
  const insertBelotMatchCompletionLedgerStatement = database.prepare(`
    INSERT OR IGNORE INTO belot_match_completion_ledger (
      match_scope,
      profile_id,
      room_id,
      team,
      did_win,
      stake_amount,
      ended_at,
      is_guest_trial,
      table_kind
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?
    );
  `)

  const selectProgressStatement = database.prepare(`
    SELECT completed_games_count, won_games_count, rank_games_offset
    FROM profile_progress
    WHERE profile_id = ?
    LIMIT 1;
  `)

  const updateProgressStatement = database.prepare(`
    UPDATE profile_progress
    SET
      completed_games_count = ?,
      won_games_count = ?,
      rank_level = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  const updateProfileRankStatement = database.prepare(`
    UPDATE profiles
    SET
      level = ?,
      rank_title = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  const selectSkillRatingStatement = database.prepare(`
    SELECT skill_rating FROM profiles WHERE profile_id = ? LIMIT 1;
  `)

  const updateSkillRatingStatement = database.prepare(`
    UPDATE profiles SET skill_rating = ?, updated_at = CURRENT_TIMESTAMP WHERE profile_id = ?;
  `)

  const insertPartnerRatingStatement = database.prepare(`
    INSERT INTO profile_partner_ratings (
      rating_id,
      room_id,
      rated_profile_id,
      rated_by_profile_id,
      rating_value
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?
    );
  `)

  const selectRatingAggregateStatement = database.prepare(`
    SELECT
      COALESCE(AVG(rating_value), 0) AS average_rating,
      COUNT(*) AS total_ratings_count
    FROM profile_partner_ratings
    WHERE rated_profile_id = ?;
  `)

  const updateProfileRatingStatement = database.prepare(`
    UPDATE profiles
    SET
      average_rating = ?,
      total_ratings_count = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  function createTemporaryHumanProfile(
    displayName: string,
    stableKey: string,
  ): PlayerPublicProfileSnapshot {
    const profileId = toSafeProfileId(stableKey)
    const publicNameResult = validateProfileDisplayName(displayName)
    let publicDisplayName = publicNameResult.ok ? publicNameResult.canonicalDisplayName : ''
    let normalizedDisplayName = publicNameResult.ok ? publicNameResult.normalizedKey : null

    if (
      normalizedDisplayName === null ||
      !isReservedIdentityNameAvailable(normalizedDisplayName, profileId)
    ) {
      publicDisplayName = ''
      normalizedDisplayName = null

      for (let attempt = 0; attempt < 20; attempt++) {
        const candidate = validateProfileDisplayName(
          createTemporaryGuestFallbackDisplayName(stableKey, profileId, attempt),
        )

        if (
          candidate.ok &&
          isReservedIdentityNameAvailable(candidate.normalizedKey, profileId)
        ) {
          publicDisplayName = candidate.canonicalDisplayName
          normalizedDisplayName = candidate.normalizedKey
          break
        }
      }
    }

    if (normalizedDisplayName === null || publicDisplayName.length === 0) {
      throw new Error(`Temporary profile "${profileId}" could not reserve a display name.`)
    }

    const username = profileId
    const normalizedUsername = profileId

    upsertTemporaryProfileStatement.run(
      profileId,
      username,
      normalizedUsername,
      publicDisplayName,
      normalizedDisplayName,
    )
    ensureWalletStatement.run(profileId)
    ensureProgressStatement.run(profileId)

    const row = selectPublicProfileStatement.get(profileId) as
      | Parameters<typeof toPublicProfileSnapshot>[0]
      | undefined

    if (!row) {
      throw new Error(`Temporary profile "${profileId}" was not created.`)
    }

    const galleryImages = selectProfileGalleryImagesStatement.all(profileId) as
      ProfileGalleryImageRow[]

    return toPublicProfileSnapshot(row, galleryImages)
  }

  function createTemporaryBotProfile(
    profileId: string,
    baseName: string,
    completedGamesCount: number,
    wonGamesCount: number,
  ): PlayerPublicProfileSnapshot {
    let displayName: string
    let normalizedDisplayName: string
    let attempts = 0
    do {
      const suffix = 100000 + Math.floor(Math.random() * 900000)
      displayName = `${baseName} ${suffix}`
      normalizedDisplayName = displayName.toLocaleLowerCase('bg-BG')
      attempts++
    } while (!isDisplayNameAvailable(displayName) && attempts < 20)

    insertTemporaryBotProfileStatement.run(profileId, displayName, normalizedDisplayName)
    insertTemporaryBotWalletStatement.run(profileId)
    insertTemporaryBotProgressStatement.run(profileId, completedGamesCount, wonGamesCount)

    const row = selectPublicProfileStatement.get(profileId) as
      | Parameters<typeof toPublicProfileSnapshot>[0]
      | undefined

    if (!row) {
      throw new Error(`Temporary bot profile "${profileId}" was not created.`)
    }

    return toPublicProfileSnapshot(row, [])
  }

  function deleteTemporaryBotProfile(profileId: string): void {
    deleteTemporaryBotStatement.run(profileId)
  }

  function cleanupAllTemporaryBotProfiles(): number {
    const result = cleanupAllTemporaryBotsStatement.run()
    return result.changes as number
  }

  function isTemporaryProfile(profileId: string): boolean {
    const row = isTemporaryProfileStatement.get(profileId) as { is_temporary: number } | undefined
    return (row?.is_temporary ?? 0) === 1
  }

  // Lightweight existence check — reuse-ва СЪЩИЯ prepared statement/row shape
  // като isTemporaryProfile (единствен SELECT ... WHERE profile_id = ?), само
  // различна интерпретация на резултата (row !== undefined). Нарочно НЕ прави
  // пълен profile read/enrichment (getPublicProfile) — block authorization
  // трябва да работи независимо дали profile access/read би бил разрешен
  // (виж handleProfileBlockRequest в index.ts: target да съществува, без да
  // изисква successful profile read преди block).
  function profileExists(profileId: string): boolean {
    return isTemporaryProfileStatement.get(profileId) !== undefined
  }

  function getPublicProfile(profileId: ProfileId): PlayerPublicProfileSnapshot | null {
    const row = selectPublicProfileStatement.get(profileId) as
      | Parameters<typeof toPublicProfileSnapshot>[0]
      | undefined

    if (!row) {
      return null
    }

    const galleryImages = selectProfileGalleryImagesStatement.all(profileId) as
      ProfileGalleryImageRow[]

    return toPublicProfileSnapshot(row, galleryImages)
  }

  function getVisiblePublicProfile(profileId: ProfileId): PlayerPublicProfileSnapshot | null {
    if (profileId !== null && profileDeletionVisibility.isProfileHidden(profileId)) {
      return null
    }
    return getPublicProfile(profileId)
  }

  const PUBLIC_PROFILES_BATCH_CHUNK_SIZE = 200

  function getPublicProfilesByIds(
    profileIds: readonly ProfileId[],
  ): Map<ProfileId, PlayerPublicProfileSnapshot> {
    const result = new Map<ProfileId, PlayerPublicProfileSnapshot>()
    const uniqueIds = [...new Set(profileIds)]

    for (let offset = 0; offset < uniqueIds.length; offset += PUBLIC_PROFILES_BATCH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + PUBLIC_PROFILES_BATCH_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      // Динамична arity — statement-ите се строят прясно (както в
      // getProfileSnapshotsByIds). Колоните/JOIN-ите са 1:1 с
      // selectPublicProfileStatement; gallery редът е 1:1 със
      // selectProfileGalleryImagesStatement (sort_order, created_at) в
      // рамките на всеки профил.
      const rows = database.prepare(`
        SELECT
          p.profile_id,
          p.profile_kind,
          p.display_name,
          p.avatar_url,
          p.level,
          p.rank_title,
          p.skill_rating,
          p.average_rating,
          p.total_ratings_count,
          COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
          pp.completed_games_count,
          pp.rank_games_offset,
          pp.belot_completed_games_count,
          pp.belot_won_games_count,
          pp.svara_completed_games_count,
          pp.svara_won_games_count,
          pp.ludo_completed_games_count,
          pp.ludo_won_games_count,
          pp.domino_completed_games_count,
          pp.domino_won_games_count,
          pp.won_games_count,
          p.gender
        FROM profiles p
        LEFT JOIN profile_wallets pw
          ON pw.profile_id = p.profile_id
        LEFT JOIN profile_progress pp
          ON pp.profile_id = p.profile_id
        WHERE p.profile_id IN (${placeholders});
      `).all(...chunk) as Array<Parameters<typeof toPublicProfileSnapshot>[0]>

      const galleryRows = database.prepare(`
        SELECT
          profile_id,
          image_id,
          image_url,
          thumbnail_url,
          sort_order
        FROM profile_gallery_images
        WHERE profile_id IN (${placeholders})
        ORDER BY profile_id ASC, sort_order ASC, created_at ASC;
      `).all(...chunk) as Array<ProfileGalleryImageRow & { profile_id: string }>

      const galleryByProfileId = new Map<string, ProfileGalleryImageRow[]>()
      for (const galleryRow of galleryRows) {
        const list = galleryByProfileId.get(galleryRow.profile_id) ?? []
        list.push(galleryRow)
        galleryByProfileId.set(galleryRow.profile_id, list)
      }

      for (const row of rows) {
        result.set(row.profile_id, toPublicProfileSnapshot(row, galleryByProfileId.get(row.profile_id) ?? []))
      }
    }

    return result
  }

  function mapProfileRowsToSnapshots(
    rows: Array<Parameters<typeof toPublicProfileSnapshot>[0] & { profile_kind: string }>,
    onlineProfileIds?: Set<string>,
  ): PlayerPublicProfileSnapshot[] {
    return rows.map((row) => {
      const galleryImages = selectProfileGalleryImagesStatement.all(
        row.profile_id,
      ) as ProfileGalleryImageRow[]

      const snapshot = toPublicProfileSnapshot(row, galleryImages)
      const isCatalogBot = row.profile_kind === 'bot'
      if (onlineProfileIds !== undefined || isCatalogBot) {
        snapshot.isOnline = isCatalogBot || (onlineProfileIds?.has(row.profile_id) ?? false)
      }
      return snapshot
    })
  }

  function listPublicHumanProfiles(onlineProfileIds?: Set<string>): PlayerPublicProfileSnapshot[] {
    const rows = listPublicHumanProfilesStatement.all() as Array<
      Parameters<typeof toPublicProfileSnapshot>[0] & { profile_kind: string }
    >

    return mapProfileRowsToSnapshots(rows, onlineProfileIds)
  }

  function searchPublicProfiles(
    normalizedTerm: string,
    onlineProfileIds?: Set<string>,
  ): PlayerPublicProfileSnapshot[] {
    if (normalizedTerm.length === 0) {
      return []
    }

    const escapedTerm = escapeSqlLikePattern(normalizedTerm)
    const containsPattern = `%${escapedTerm}%`
    const prefixPattern = `${escapedTerm}%`

    const rows = searchPublicProfilesStatement.all(
      containsPattern,
      normalizedTerm,
      prefixPattern,
    ) as Array<Parameters<typeof toPublicProfileSnapshot>[0] & { profile_kind: string }>

    return mapProfileRowsToSnapshots(rows, onlineProfileIds)
  }

  function listEligibleProfileKinds(): Array<{ profileId: string; isBot: boolean }> {
    const rows = listEligibleProfileKindsStatement.all() as Array<{
      profile_id: string
      profile_kind: string
    }>
    return rows.map((row) => ({ profileId: row.profile_id, isBot: row.profile_kind === 'bot' }))
  }

  function getProfileSnapshotsByIds(
    profileIds: string[],
    onlineProfileIds?: Set<string>,
  ): PlayerPublicProfileSnapshot[] {
    if (profileIds.length === 0) {
      return []
    }

    // Динамична arity (варира по страница) — statement-ът се строи прясно
    // за тази заявка, не се кешира като останалите (фиксирани) statements.
    const placeholders = profileIds.map(() => '?').join(', ')
    const statement = database.prepare(`
      SELECT
        p.profile_id,
        p.profile_kind,
        p.display_name,
        p.avatar_url,
        p.level,
        p.rank_title,
        p.skill_rating,
        p.average_rating,
        p.total_ratings_count,
        COALESCE(pw.yellow_coins_balance, 0) AS yellow_coins_balance,
        pp.completed_games_count,
        pp.rank_games_offset,
        pp.belot_completed_games_count,
        pp.belot_won_games_count,
        pp.svara_completed_games_count,
        pp.svara_won_games_count,
        pp.ludo_completed_games_count,
        pp.ludo_won_games_count,
        pp.domino_completed_games_count,
        pp.domino_won_games_count,
        pp.won_games_count,
        p.gender
      FROM profiles p
      LEFT JOIN profile_wallets pw
        ON pw.profile_id = p.profile_id
      LEFT JOIN profile_progress pp
        ON pp.profile_id = p.profile_id
      WHERE p.status = 'active'
        AND ${PUBLIC_PROFILE_VISIBLE_SQL}
        AND p.is_temporary = 0
        AND (
          (p.profile_kind = 'human' AND p.account_id IS NOT NULL)
          OR p.profile_kind = 'bot'
        )
        AND p.profile_id IN (${placeholders});
    `)

    const rows = statement.all(...profileIds) as Array<
      Parameters<typeof toPublicProfileSnapshot>[0] & { profile_kind: string }
    >

    const snapshots = mapProfileRowsToSnapshots(rows, onlineProfileIds)
    const byId = new Map(snapshots.map((s) => [s.profileId, s]))

    // IN (...) не гарантира ред — пресъздаваме точно подадения ред
    // (вече определен от computePlayersPageOrder + slice за страницата).
    return profileIds
      .map((id) => byId.get(id))
      .filter((s): s is PlayerPublicProfileSnapshot => s !== undefined)
  }

  function listProfilesFromStatement(
    statement: ReturnType<SqliteDatabase['prepare']>,
  ): PlayerPublicProfileSnapshot[] {
    const rows = statement.all() as Array<
      Parameters<typeof toPublicProfileSnapshot>[0]
    >

    return rows.map((row) => {
      const galleryImages = selectProfileGalleryImagesStatement.all(
        row.profile_id,
      ) as ProfileGalleryImageRow[]

      return toPublicProfileSnapshot(row, galleryImages)
    })
  }

  function listLeaderboards(): LeaderboardsSnapshot {
    return {
      balance: listProfilesFromStatement(listLeaderboardByBalanceStatement),
      rank: listProfilesFromStatement(listLeaderboardByRankStatement),
      wins: listProfilesFromStatement(listLeaderboardByWinsStatement),
      rating: listProfilesFromStatement(listLeaderboardByRatingStatement),
    }
  }

  function getWalletBalance(profileId: ProfileId): number {
    const row = selectWalletBalanceStatement.get(profileId) as
      | { yellow_coins_balance: number }
      | undefined

    return row?.yellow_coins_balance ?? 0
  }

  function changeProfileDisplayName(
    profileId: ProfileId,
    displayNameRaw: string,
    priceAmountRaw: number,
  ): { ok: true; profile: PlayerPublicProfileSnapshot } | ProfileDisplayNameMutationError {
    const displayNameResult = validateProfileDisplayName(displayNameRaw, { profileId })

    if (!displayNameResult.ok) {
      return {
        ok: false,
        message: displayNameResult.message,
        code: displayNameResult.code,
      }
    }

    const displayName = displayNameResult.canonicalDisplayName
    const normalizedDisplayName = displayNameResult.normalizedKey

    if (!Number.isInteger(priceAmountRaw) || priceAmountRaw < 0) {
      return {
        ok: false,
        message: 'Невалидна цена за смяна на име.',
      }
    }

    const existingProfile = selectProfileDisplayNameStatement.get(profileId) as
      | { display_name: string }
      | undefined

    if (!existingProfile) {
      return {
        ok: false,
        message: 'Профилът не беше намерен.',
      }
    }

    if (normalizeProfileDisplayName(existingProfile.display_name, { profileId }) === normalizedDisplayName) {
      return {
        ok: false,
        message: 'Новото име трябва да е различно от текущото.',
      }
    }

    try {
      database.exec('BEGIN IMMEDIATE;')
      ensureWalletStatement.run(profileId)

      const nameConflict = selectProfileByReservedIdentityNameStatement.get(
        normalizedDisplayName,
        normalizedDisplayName,
        profileId,
        profileId,
      ) as { profile_id: string } | undefined

      if (nameConflict !== undefined) {
        database.exec('ROLLBACK;')
        return {
          ok: false,
          message: 'Това име вече е заето.',
        }
      }

      // FINAL PLAN v5 — Display Name Reservation. Check + write в СЪЩАТА
      // BEGIN IMMEDIATE транзакция (не TOCTOU-уязвим pre-check в отделен
      // повикване) — paid rename не бива да може да заграби име, което в
      // момента е reserved от активна pending регистрация.
      const pendingConflict = selectActivePendingReservationConflictStatement.get(
        normalizedDisplayName,
        null,
        null,
      ) as { pending_registration_id: string } | undefined

      if (pendingConflict !== undefined) {
        database.exec('ROLLBACK;')
        return {
          ok: false,
          message: 'Това име вече е заето.',
        }
      }

      const debitResult = debitWalletStatement.run(
        priceAmountRaw,
        profileId,
        priceAmountRaw,
      ) as { changes?: number }

      if ((debitResult.changes ?? 0) === 0) {
        database.exec('ROLLBACK;')
        return {
          ok: false,
          message: 'Нямаш достатъчно жълтици за смяна на име.',
        }
      }

      const updateResult = updateProfileDisplayNameStatement.run(
        displayName,
        normalizedDisplayName,
        displayName,
        normalizedDisplayName,
        profileId,
      ) as { changes?: number }

      if ((updateResult.changes ?? 0) === 0) {
        database.exec('ROLLBACK;')
        return {
          ok: false,
          message: 'Профилът не беше намерен.',
        }
      }

      insertNameChangeLedgerStatement.run(
        randomUUID(),
        profileId,
        existingProfile.display_name,
        displayName,
        priceAmountRaw,
        getWalletBalance(profileId),
      )
      database.exec('COMMIT;')
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface the original failure
      }

      const message = error instanceof Error ? error.message : String(error)

      if (message.includes('normalized_display_name') || message.includes('normalized_username')) {
        return {
          ok: false,
          message: 'Това име вече е заето.',
        }
      }

      return {
        ok: false,
        message: 'Името не беше сменено.',
      }
    }

    const profile = getPublicProfile(profileId)

    if (profile === null) {
      return {
        ok: false,
        message: 'Профилът не беше намерен след смяната.',
      }
    }

    return {
      ok: true,
      profile,
    }
  }

  function normalizeAvatarUrl(value: string | null): string | null {
    const trimmed = value?.trim() ?? ''

    if (trimmed.length === 0) {
      return null
    }

    if (trimmed.length > 2048) {
      return ''
    }

    if (trimmed.startsWith('/')) {
      return trimmed
    }

    try {
      const parsedUrl = new URL(trimmed)

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return ''
      }

      return parsedUrl.toString()
    } catch {
      return ''
    }
  }

  function adminRenameProfileDisplayName(
    profileId: ProfileId,
    displayNameRaw: string,
  ): { ok: true; profile: PlayerPublicProfileSnapshot } | ProfileDisplayNameMutationError {
    const displayNameResult = validateProfileDisplayName(displayNameRaw, { profileId })

    if (!displayNameResult.ok) {
      return {
        ok: false,
        message: displayNameResult.message,
        code: displayNameResult.code,
      }
    }

    const displayName = displayNameResult.canonicalDisplayName
    const normalizedDisplayName = displayNameResult.normalizedKey

    const existingProfile = selectProfileDisplayNameStatement.get(profileId) as
      | { display_name: string }
      | undefined

    if (!existingProfile) {
      return { ok: false, message: 'Профилът не беше намерен.' }
    }

    if (normalizeProfileDisplayName(existingProfile.display_name, { profileId }) === normalizedDisplayName) {
      const profile = getPublicProfile(profileId)
      if (profile === null) return { ok: false, message: 'Профилът не беше намерен.' }
      return { ok: true, profile }
    }

    // FINAL PLAN v5 — цялата conflict-check + write последователност се
    // премества ВЪТРЕ в нова BEGIN IMMEDIATE транзакция (преди тази задача
    // функцията НЯМАШЕ никаква транзакция — SELECT и UPDATE бяха отделни
    // auto-commit statement-и, реален TOCTOU gap, независим от pending
    // reservation темата, но поправен тук като част от същата промяна,
    // защото directно я засяга).
    try {
      database.exec('BEGIN IMMEDIATE;')

      const nameConflict = selectProfileByReservedIdentityNameStatement.get(
        normalizedDisplayName,
        normalizedDisplayName,
        profileId,
        profileId,
      ) as { profile_id: string } | undefined

      if (nameConflict !== undefined) {
        database.exec('ROLLBACK;')
        return { ok: false, message: 'Това име вече е заето.' }
      }

      // Check + write в СЪЩАТА транзакция — admin rename не бива да може да
      // заграби име, което в момента е reserved от активна pending регистрация.
      const pendingConflict = selectActivePendingReservationConflictStatement.get(
        normalizedDisplayName,
        null,
        null,
      ) as { pending_registration_id: string } | undefined

      if (pendingConflict !== undefined) {
        database.exec('ROLLBACK;')
        return { ok: false, message: 'Това име вече е заето.' }
      }

      const updateResult = updateProfileDisplayNameStatement.run(
        displayName,
        normalizedDisplayName,
        displayName,
        normalizedDisplayName,
        profileId,
      ) as { changes?: number }

      if ((updateResult.changes ?? 0) === 0) {
        database.exec('ROLLBACK;')
        return { ok: false, message: 'Профилът не беше намерен.' }
      }

      database.exec('COMMIT;')
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // keep original error
      }
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('normalized_display_name') || message.includes('normalized_username')) {
        return { ok: false, message: 'Това име вече е заето.' }
      }
      throw error
    }

    const profile = getPublicProfile(profileId)
    if (profile === null) {
      return { ok: false, message: 'Профилът не беше намерен.' }
    }
    return { ok: true, profile }
  }

  function updateProfileAvatar(
    profileId: ProfileId,
    avatarUrl: string | null,
  ): { ok: true; profile: PlayerPublicProfileSnapshot } | { ok: false; message: string } {
    const normalizedAvatarUrl = normalizeAvatarUrl(avatarUrl)

    if (normalizedAvatarUrl === '') {
      return {
        ok: false,
        message: 'Невалиден адрес за аватар.',
      }
    }

    const result = updateProfileAvatarStatement.run(
      normalizedAvatarUrl,
      profileId,
    ) as { changes?: number }

    if ((result.changes ?? 0) === 0) {
      return {
        ok: false,
        message: 'Профилът не беше намерен.',
      }
    }

    const profile = getPublicProfile(profileId)

    if (profile === null) {
      return {
        ok: false,
        message: 'Профилът не беше намерен.',
      }
    }

    return {
      ok: true,
      profile,
    }
  }

  function addProfileGalleryImage(input: {
    profileId: ProfileId
    imageId: string
    imageUrl: string
    thumbnailUrl: string
  }): { ok: true; profile: PlayerPublicProfileSnapshot } | { ok: false; message: string } {
    if (getPublicProfile(input.profileId) === null) {
      return {
        ok: false,
        message: 'Профилът не беше намерен.',
      }
    }

    const nextSortOrderRow = selectNextGallerySortOrderStatement.get(
      input.profileId,
    ) as { next_sort_order: number } | undefined

    insertProfileGalleryImageStatement.run(
      input.imageId,
      input.profileId,
      input.imageUrl,
      input.thumbnailUrl,
      nextSortOrderRow?.next_sort_order ?? 0,
    )

    const profile = getPublicProfile(input.profileId)

    if (profile === null) {
      return {
        ok: false,
        message: 'Профилът не беше намерен.',
      }
    }

    return {
      ok: true,
      profile,
    }
  }

  function deleteProfileGalleryImage(
    profileId: ProfileId,
    imageId: string,
  ):
    | {
        ok: true
        profile: PlayerPublicProfileSnapshot
        deletedImageUrls: string[]
      }
    | { ok: false; message: string } {
    const existingImage = selectProfileGalleryImageStatement.get(
      profileId,
      imageId,
    ) as
      | {
          image_url: string
          thumbnail_url: string
        }
      | undefined

    if (!existingImage) {
      return {
        ok: false,
        message: 'Снимката не беше намерена.',
      }
    }

    deleteProfileGalleryImageStatement.run(profileId, imageId)

    const profile = getPublicProfile(profileId)

    if (profile === null) {
      return {
        ok: false,
        message: 'Профилът не беше намерен.',
      }
    }

    return {
      ok: true,
      profile,
      deletedImageUrls: [
        existingImage.image_url,
        existingImage.thumbnail_url,
      ].filter((url, index, urls) => url.trim().length > 0 && urls.indexOf(url) === index),
    }
  }

  // Етап 4: защита срещу мисии със задна дата за Свара и Човече. Мач, приключил ПРЕДИ cutover (финал,
  // довършван от възстановяване след рестарт, или късно маркирана победа върху стар ledger ред), се
  // отчита в статистиката както досега, но не дава дневни мисии. Моментът на приключване се чете от
  // ТРАЙНИЯ ред на мача (finished_at = UTC CURRENT_TIMESTAMP, записва се веднъж при приключването и
  // оцелява рестарт) — защитата не зависи от нито един извикващ код. Не е известно (няма ред/таблица/
  // време) → жив път: мачът приключва сега и дава мисии.
  let svaraFinishedAtStatement: ReturnType<SqliteDatabase['prepare']> | null = null
  let ludoFinishedAtStatement: ReturnType<SqliteDatabase['prepare']> | null = null
  let dominoFinishedAtStatement: ReturnType<SqliteDatabase['prepare']> | null = null

  function parseDbTimestampMs(value: string | null | undefined): number | null {
    if (typeof value !== 'string' || value.length === 0) return null
    const parsed = Date.parse(dbDateToUtc(value.replace(' ', 'T')))
    return Number.isFinite(parsed) ? parsed : null
  }

  function readMatchFinishedAtMs(game: ProfileStatsGame | null, scopeId: string): number | null {
    try {
      if (game === 'svara') {
        svaraFinishedAtStatement ??= database.prepare(
          `SELECT finished_at FROM svara_match_snapshots WHERE match_id = ? LIMIT 1;`,
        )
        const row = svaraFinishedAtStatement.get(scopeId) as { finished_at: string | null } | undefined
        return parseDbTimestampMs(row?.finished_at)
      }
      if (game === 'domino') {
        // Етап 9Б: finished_at_ms е Unix ms (записва се веднъж при приключването и оцелява рестарт); липсва таблица/ред → „не се знае“ (жив път).
        dominoFinishedAtStatement ??= database.prepare(`SELECT finished_at_ms FROM domino_match_snapshots WHERE match_id = ? LIMIT 1;`)
        const row = dominoFinishedAtStatement.get(scopeId) as { finished_at_ms: number | null } | undefined
        const value = row?.finished_at_ms
        return typeof value === 'number' && Number.isFinite(value) ? value : null
      }
      if (game === 'ludo') {
        ludoFinishedAtStatement ??= database.prepare(`
          SELECT COALESCE(
            (SELECT finished_at FROM ludo_room_matches WHERE match_id = ?),
            (SELECT finished_at FROM active_ludo_match_snapshots WHERE match_id = ?)
          ) AS finished_at;
        `)
        const row = ludoFinishedAtStatement.get(scopeId, scopeId) as { finished_at: string | null } | undefined
        return parseDbTimestampMs(row?.finished_at)
      }
    } catch {
      // липсваща таблица / грешка при четене → „не се знае“ (виж по-горе)
    }
    return null
  }

  // true = мач, приключил в endedAtMs, може да дава дневни мисии. Границата е по секунди (finished_at
  // и recorded_at са CURRENT_TIMESTAMP, без милисекунди); липсваща граница → без мисии (както Белот).
  function endedAfterMissionCutover(endedAtMs: number | null): boolean {
    if (endedAtMs === null) return true
    const cutoverMs = getStatsCutoverMs()
    return cutoverMs !== null && endedAtMs >= Math.floor(cutoverMs / 1000) * 1000
  }

  // Начислява общите дневни мисии play_games (+1 за изиграна игра) и/или win_games (+1 за победа)
  // за дадения профил. Дневният период е текущият (Europe/Sofia) — както при останалите мисии,
  // без начисляване със задна дата. Извиква се САМО вътре в отворена транзакция на писача:
  // грешка тук връща обратно и статистиката (всичко или нищо).
  function accrueGameMissions(profileId: ProfileId, played: boolean, won: boolean): void {
    if (!played && !won) return
    const missions = selectActiveGameMissionsStatement.all() as Array<{ mission_id: string; mission_type: string }>
    if (missions.length === 0) return
    const missionDate = getMissionDate()
    for (const mission of missions) {
      if (!(mission.mission_type === 'play_games' ? played : won)) continue
      upsertGameMissionProgressStatement.run(randomUUID(), profileId, mission.mission_id, missionDate)
    }
  }

  // Единствената точка, която увеличава „изиграна игра“: общият брояч, per-game броячът (ако
  // играта е позната), нивото и званието — заедно, а при accrueMissions и общите дневни мисии.
  // Извиква се САМО вътре в отворена транзакция след успешен идемпотентен гейт (ledger ред /
  // profile_match_results), затова никога не се вижда „гейт казва записано, броячът не е вдигнат“.
  // accrueMissions решава викащият: допустим участник (виж recordCompletedMatchWithStats) и
  // мач, отчетен по новите правила.
  function incrementCompletedGame(
    profileId: ProfileId,
    didWin: boolean,
    game: ProfileStatsGame | null,
    accrueMissions: boolean,
  ): void {
    ensureProgressStatement.run(profileId)

    const row = selectProgressStatement.get(profileId) as
      | { completed_games_count: number; won_games_count: number; rank_games_offset: number }
      | undefined
    const completedGamesCount = (row?.completed_games_count ?? 0) + 1
    const wonGamesCount = (row?.won_games_count ?? 0) + (didWin ? 1 : 0)
    // Етап 2: нивото е от ефективните игри (реални + rank_games_offset); реалният брояч расте с 1.
    const rankLevel = createRankProgressSnapshot(completedGamesCount, row?.rank_games_offset ?? 0).rankLevel

    if (game === null) {
      updateProgressStatement.run(
        completedGamesCount,
        wonGamesCount,
        rankLevel,
        profileId,
      )
    } else {
      updateProgressForGameStatements[game].run(
        completedGamesCount,
        wonGamesCount,
        rankLevel,
        didWin ? 1 : 0,
        profileId,
      )
    }
    updateProfileRankStatement.run(rankLevel, getRankTitleForLevel(rankLevel), profileId)

    if (accrueMissions) {
      accrueGameMissions(profileId, true, didWin)
    }
  }

  // did_win 0->1 + won_games_count +1 за вече съществуващ ledger ред.
  // Извиква се САМО вътре в отворена транзакция на recordCompletedGameForProfile
  // (повторно отчитане на СЪЩИЯ мач) — UPDATE-ът с `did_win = 0` guard е
  // idempotency-то: втори път няма върнат ред и won_games_count не се пипа.
  // completed_games_count/rank НЕ се пипат (рангът зависи само от completed).
  // Per-game печалбата следва source-а на самия ledger ред.
  function markExistingLedgerRowAsWin(scopeId: string, profileId: ProfileId): boolean {
    const marked = markCompletedGameLedgerWinStatement.get(scopeId, profileId) as
      | { source: string; recorded_at: string | null }
      | undefined

    if (marked === undefined) {
      return false
    }

    ensureProgressStatement.run(profileId)
    const game = PROFILE_STATS_GAME_BY_SOURCE[marked.source]
    if (game === undefined) {
      incrementWonGamesStatement.run(profileId)
    } else {
      incrementWonGamesForGameStatements[game].run(profileId)
      // Етап 4: същата победа (и само тя — играта вече е начислена) върви и към win_games, но
      // само ако и ledger редът, и самият мач са след cutover (късна победа върху стар мач не
      // дава мисия със задна дата).
      if (
        endedAfterMissionCutover(parseDbTimestampMs(marked.recorded_at))
        && endedAfterMissionCutover(readMatchFinishedAtMs(game, scopeId))
      ) {
        accrueGameMissions(profileId, false, true)
      }
    }
    return true
  }

  // Виж task-а "Ludo -> level/rank progression" §3 IDEMPOTENCY. Единствен
  // writer, който Ludo (или бъдещ трети game mode) може безопасно да вика за
  // completed/won game, БЕЗ да пипа Belot-specific profile_match_results
  // schema и БЕЗ fake team данни. scopeId е caller-defined uniqueness key
  // (за Ludo: matchId) — profile_completed_game_ledger PRIMARY KEY
  // (scope_id, profile_id) гарантира максимум едно completed +1 на profile
  // за даден scopeId, а did_win колоната — максимум едно won +1, дори при
  // повторно извикване на hook-а (normal finish + boot recovery, duplicate
  // snapshot) — mirror на ludoEconomyStore.ts's ledger pattern.
  //
  // BEGIN IMMEDIATE обвива ledger insert/update-а И брояч update-ите в ЕДНА
  // atomic транзакция — никога "ledger казва recorded/did_win, но брояча
  // не е повишен" partial state.
  //
  // ok:false (само catch клона) казва на Ludo caller-а да НЕ маха finished
  // snapshot-а, за да може boot recovery да опита пак. Изтрит (hard delete)
  // profile е ok:true no-op — иначе FK грешката би задържала snapshot-а
  // завинаги и recovery би я повтарял при всеки boot.
  function recordCompletedGameForProfile(
    scopeId: string,
    profileId: ProfileId,
    source: string,
    didWin: boolean,
  ): { ok: boolean; recorded: boolean; winRecorded: boolean } {
    try {
      database.exec('BEGIN IMMEDIATE;')
      if (!profileExists(profileId)) {
        database.exec('COMMIT;')
        return { ok: true, recorded: false, winRecorded: false }
      }

      const insertResult = insertCompletedGameLedgerStatement.run(
        scopeId,
        profileId,
        source,
        didWin ? 1 : 0,
      ) as { changes?: number }

      if ((insertResult.changes ?? 0) > 0) {
        const game = PROFILE_STATS_GAME_BY_SOURCE[source] ?? null
        // Мисиите се начисляват само за познатите игри (Белот/Свара/Човече); участниците тук са
        // реални профили (Свара/Човече нямат каталожни ботове в списъка си) и само ако мачът не е
        // приключил преди cutover (възстановяване на стар финал не начислява със задна дата).
        incrementCompletedGame(
          profileId,
          didWin,
          game,
          game !== null && endedAfterMissionCutover(readMatchFinishedAtMs(game, scopeId)),
        )
        database.exec('COMMIT;')
        return { ok: true, recorded: true, winRecorded: didWin }
      }

      const winRecorded = didWin ? markExistingLedgerRowAsWin(scopeId, profileId) : false
      database.exec('COMMIT;')
      return { ok: true, recorded: false, winRecorded }
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface the original failure
      }
      console.error(
        `[profile-progress] failed to record completed game scopeId=${scopeId} profileId=${profileId} source=${source} didWin=${didWin}`,
        error,
      )
      return { ok: false, recorded: false, winRecorded: false }
    }
  }

  function countCompletedGameLedgerRows(scopeId: string, source: string): number {
    const row = countCompletedGameLedgerRowsStatement.get(scopeId, source) as { row_count: number } | undefined
    return row?.row_count ?? 0
  }

  // recorded_at е CURRENT_TIMESTAMP (UTC, 'YYYY-MM-DD HH:MM:SS').
  function getEarliestCompletedGameRecordedAt(source: string): number | null {
    const row = selectEarliestCompletedGameRecordedAtStatement.get(source) as { recorded_at: string | null } | undefined
    if (!row?.recorded_at) return null
    const parsed = Date.parse(`${row.recorded_at.replace(' ', 'T')}Z`)
    return Number.isFinite(parsed) ? parsed : null
  }

  function previewLudoMatchWinReconciliation(): LudoMatchWinReconciliationPreview {
    const rows = selectLudoMatchWinReconciliationPreviewStatement.all() as Array<{
      profile_id: string
      display_name: string | null
      missing_wins: number
    }>
    return toLudoMatchWinReconciliationPreview(rows)
  }

  function getParticipantSkillRating(participant: ServerRoom['seats'][Seat]['participant']): number {
    if (participant === null) return 1000
    if (participant.kind === 'bot') return participant.identity.skillRating ?? 1000
    const profileId = getParticipantProfileId(participant)
    if (profileId === null) return 1000
    const row = selectSkillRatingStatement.get(profileId) as { skill_rating: number } | undefined
    return row?.skill_rating ?? 1000
  }

  const countCompletionRowsStatement = database.prepare('SELECT COUNT(*) AS n FROM belot_match_completion_ledger WHERE match_scope = ?;')

  function recordCompletedMatch(room: ServerRoom): 'written' | 'skipped' | 'failed' {
    return recordCompletedMatchWithStats(room).completionLedger
  }

  // Границата между старото и новото отчитане (виж миграция 20261214_001). Кешира се щом е
  // прочетена; липсваща/невалидна -> null (caller-ът пада на старите правила и логва).
  let cachedStatsCutoverMs: number | null = null
  let missingStatsCutoverLogged = false
  function getStatsCutoverMs(): number | null {
    if (cachedStatsCutoverMs !== null) return cachedStatsCutoverMs
    const row = selectStatsCutoverStatement.get() as { setting_value: string } | undefined
    const parsed = row === undefined ? Number.NaN : Number(row.setting_value)
    if (Number.isFinite(parsed) && parsed > 0) {
      cachedStatsCutoverMs = parsed
      return parsed
    }
    if (!missingStatsCutoverLogged) {
      missingStatsCutoverLogged = true
      console.error(
        `[player-progress] admin_settings.${PROFILE_STATS_V2_CUTOVER_SETTING_KEY} липсва/е невалидна — Белот мачовете се отчитат по старите правила (profile_match_results)`,
      )
    }
    return null
  }

  function recordCompletedMatchWithStats(room: ServerRoom): BelotMatchRecordOutcome {
    const matchEnded = getRuntimeMatchEnded(room)

    if (matchEnded === null) {
      return { completionLedger: 'skipped', statsRecorded: true }
    }
    let completionLedger: 'written' | 'skipped' | 'failed' = 'skipped'

    // Collect ratings per team for ELO — exclude temporary bots (fake rating)
    const teamRatings: Record<'A' | 'B', number[]> = { A: [], B: [] }
    for (const seat of SERVER_SEAT_ORDER) {
      const participant = room.seats[seat].participant
      if (participant === null) continue
      if (participant.kind === 'bot' && participant.botProfileId?.startsWith('temp-bot-')) continue
      const team = getTeamBySeat(seat)
      teamRatings[team].push(getParticipantSkillRating(participant))
    }
    const avgA = teamRatings.A.length > 0 ? teamRatings.A.reduce((s, r) => s + r, 0) / teamRatings.A.length : 1000
    const avgB = teamRatings.B.length > 0 ? teamRatings.B.reduce((s, r) => s + r, 0) / teamRatings.B.length : 1000

    // Фаза 6.2 (одит-поправка #2, "атомарност на целия мач, не само на
    // един участник") — belot_match_completion_ledger's редове за ВСИЧКИ
    // seats на тоя мач се пишат в ЕДНА SQLite транзакция, НЕЗАВИСИМО от
    // profile_match_results's собствен per-seat loop по-долу (който остава
    // 100% непроменен спрямо pre-Фаза-6.2 кода — виж коментара там).
    // Причина за decoupling-а (вместо per-seat pairing, предишния опит):
    // ако seat 3 от 4 се провали ПОСЛЕ seat 1/2 вече са commit-нати
    // поотделно, belot_match_completion_ledger би останала ЧАСТИЧНО
    // записана за мача (seats 1,2,4 присъстват, seat 3 — не) — ако seat 3
    // се окаже победител, неговият credit става НЕВЪЗСТАНОВИМ (нито primary
    // scan, нито legacy sweep виждат profile без ред в ПОНЕ една от двете
    // таблици). Единственият начин да се гарантира "всички seats заедно
    // или никой" за belot_match_completion_ledger е ЕДНА транзакция,
    // обхващаща ВСИЧКИ редове накуп — виж checkCampaignBelotReliableReconciliation.ts
    // [S23] за explicit regression тест (инжектирана грешка на ТРЕТИЯ
    // участник, след че първите двама вече са "обработени" в same-batch
    // смисъл — нулев ред остава записан за мача).
    //
    // matchScope/endedAtIso са room-level (константни за целия мач) —
    // computирани ВЕДНЪЖ. stake_amount е NOT NULL в схемата — ако
    // room.config.stakeAmount липсва/невалиден, НЕ измисляме стойност
    // (task spec §1/§2): само НОВИЯТ журнален запис се skip-ва ЗА ЦЕЛИЯ
    // мач (логнато ВЕДНЪЖ) — profile_match_results's собствен insert
    // по-долу остава напълно незасегнат.
    const matchScope = getRoomStakeLedgerScope(room)
    const belotTableKind = resolveBelotRoomTableKind(room.config)
    const endedAtIso = new Date(matchEnded.endedAt).toISOString()
    const rawStakeAmount = room.config.stakeAmount
    const belotLedgerStakeAmount =
      typeof rawStakeAmount === 'number' && Number.isFinite(rawStakeAmount) && rawStakeAmount >= 0
        ? rawStakeAmount
        : null

    // didWin = резултатът на ОТБОРА (кампанийният журнал и ELO — непроменени).
    // countsAsWin = победа за статистиката: победител, управляван от заместващ бот в мига на
    // приключването, получава +1 игра, но НЕ победа (върнал се участник под собствен контрол
    // има controlledByBot=false и получава победа). Каталожните ботове (kind 'bot') не са
    // „заместващи“ — запазват досегашното третиране.
    type SeatOutcome = {
      profileId: ProfileId
      team: Team
      didWin: boolean
      countsAsWin: boolean
      participant: RoomParticipant
    }
    const seatOutcomes: SeatOutcome[] = []
    for (const seat of SERVER_SEAT_ORDER) {
      const participant = room.seats[seat].participant
      if (participant === null) continue
      const profileId =
        participant.kind === 'human'
          ? getParticipantProfileId(participant)
          : (participant.botProfileId ?? null)
      if (profileId === null) continue
      if (profileId.startsWith('temp-bot-')) continue
      const team = getTeamBySeat(seat)
      const didWin = team === matchEnded.winnerTeam
      // Оценката е ИНДИВИДУАЛНА по място (общият помощник — същият като в кампаниите): заместеният не получава победа, човешкият му партньор — получава.
      const substitutedByBot = isHumanSeatBotControlledAtMatchEnd(room, seat)
      seatOutcomes.push({ profileId, team, didWin, countsAsWin: didWin && !substitutedByBot, participant })
    }

    if (belotLedgerStakeAmount === null) {
      console.error(
        `[player-progress] belot_match_completion_ledger skipped for ENTIRE match (missing/invalid stakeAmount) room=${room.id} scope=${matchScope}`,
      )
    } else if (seatOutcomes.length > 0) {
      try {
        database.exec('BEGIN;')
        for (const outcome of seatOutcomes) {
          insertBelotMatchCompletionLedgerStatement.run(
            matchScope,
            outcome.profileId,
            room.id,
            outcome.team,
            // Кампании: ИНДИВИДУАЛНАТА победа на профила (отборът е спечелил И мястото не е под бот при приключването) — същото решение, което ползва незабавното начисляване; повторната обработка
            // чете оттук. (ELO и профилната статистика са по собствените си колони/пътища и не зависят от тази стойност.) Исторически редове (отборен резултат) не се преизчисляват.
            outcome.countsAsWin ? 1 : 0,
            belotLedgerStakeAmount,
            endedAtIso,
            room.config.isGuestTrial ? 1 : 0,
            // Трайният вид на масата (кампании) — само по действителния
            // произход на стаята; null = неизвестен (виж campaignTableKind.ts).
            belotTableKind,
          )
        }
        database.exec('COMMIT;')
        completionLedger = 'written'
      } catch (error) {
        // Етап 9Д.4В: неуспешен ROLLBACK не оставя отворена транзакция;
        // неясен COMMIT → проверка на действителните редове.
        const unclearCommit = !database.isTransaction
        rollbackAfterFailure(database, 'belot completion ledger', failStopProcess)
        completionLedger = 'failed'
        if (unclearCommit) {
          try {
            const stored = (countCompletionRowsStatement.get(matchScope) as { n: number }).n
            if (stored >= seatOutcomes.length) completionLedger = 'written'
          } catch { /* проверката не успя → нов опит */ }
        }
        console.error(
          `[player-progress] belot_match_completion_ledger: whole-match atomic insert failed, rolled back ENTIRE match room=${room.id} scope=${matchScope}`,
          error,
        )
      }
    }

    // ─── Статистика (Етап 1): ЕДНА транзакция за всички участници на мача. ───
    // Гейтът „този мач вече е отчетен ли?“ и увеличаването на броячите (общ + per-game + ниво
    // + ELO) са в същата транзакция — или всичко, или нищо; при грешка ROLLBACK и
    // statsRecorded:false (маркерът на финала остава и мачът се довършва без рестарт).
    //   * endedAt >= cutover: гейт = profile_completed_game_ledger (scope = matchScope на
    //     КОНКРЕТНИЯ мач, source 'belot_match') -> всеки нов мач (вкл. „Играй пак“ и
    //     „Преиграй“ в същата стая, където room.id е същото, но stateVersion — различен) се
    //     отчита точно веднъж.
    //   * endedAt <  cutover (или липсваща граница): старият гейт profile_match_results
    //     (room_id, profile_id) — мач, приключил преди внедряването, не се дублира и не се губи.
    // profile_match_results продължава да се пише (INSERT OR IGNORE) и за новите мачове —
    // оставя историческата таблица пълна и прави връщане към старата версия безопасно (тя ще
    // види реда и няма да отчете втори път). ELO е свързано със същия гейт както досега.
    const cutoverMs = getStatsCutoverMs()
    const useLedgerGate = cutoverMs !== null && matchEnded.endedAt >= cutoverMs
    let statsRecorded = false
    try {
      database.exec('BEGIN IMMEDIATE;')
      for (const outcome of seatOutcomes) {
        const { profileId, team, didWin, countsAsWin, participant } = outcome

        // Изтрит (hard delete) профил: няма какво да се отчита; FK грешка би блокирала мача.
        if (!profileExists(profileId)) continue

        const legacyResult = insertMatchResultStatement.run(
          room.id,
          profileId,
          team,
          countsAsWin ? 1 : 0,
          room.config.isGuestTrial ? 1 : 0,
        ) as { changes?: number }

        const counted = useLedgerGate
          ? ((insertCompletedGameLedgerStatement.run(
              matchScope,
              profileId,
              BELOT_MATCH_LEDGER_SOURCE,
              countsAsWin ? 1 : 0,
            ) as { changes?: number }).changes ?? 0) > 0
          : (legacyResult.changes ?? 0) > 0

        if (!counted) continue

        // Етап 4: дневните мисии play_games/win_games вървят със същия гейт и същата победа
        // (countsAsWin — победа чрез заместващ бот е игра без победа). Допустими са само
        // досегашните участници в мисии: човек с профил (не каталожен бот) и само при ledger
        // гейта (endedAt >= cutover) — стар финал, отчетен по profile_match_results, не начислява
        // със задна дата (старата версия вече го е отчела или той е възстановяване след рестарт).
        const accrueMissions =
          useLedgerGate && participant.kind === 'human' && participant.identity.profileId !== null
        incrementCompletedGame(profileId, countsAsWin, 'belot', accrueMissions)

        if (participant.kind === 'human') {
          // Update ELO skill rating: individual vs opponent team average
          const opponentAvg = team === 'A' ? avgB : avgA
          const currentRating = getParticipantSkillRating(participant)
          const change = computeEloChange(currentRating, opponentAvg, didWin)
          const newRating = Math.max(100, currentRating + change)
          updateSkillRatingStatement.run(newRating, profileId)
        }
      }
      database.exec('COMMIT;')
      statsRecorded = true
    } catch (error) {
      // Неясен COMMIT или неуспешен ROLLBACK -> 9Д.4В guard; повторният опит е безопасен,
      // защото гейтът (ledger / profile_match_results) прескача вече отчетените участници.
      rollbackAfterFailure(database, 'belot match stats', failStopProcess)
      console.error(
        `[player-progress] belot match statistics transaction failed, rolled back ENTIRE match room=${room.id} scope=${matchScope} gate=${useLedgerGate ? 'ledger' : 'legacy'}`,
        error,
      )
    }
    return { completionLedger, statsRecorded }
  }

  function refreshRatingAggregate(profileId: ProfileId): void {
    const row = selectRatingAggregateStatement.get(profileId) as
      | ProfileRatingRow
      | undefined
    const averageRating = row?.average_rating ?? 0
    const totalRatingsCount = row?.total_ratings_count ?? 0

    updateProfileRatingStatement.run(
      averageRating,
      totalRatingsCount,
      profileId,
    )
  }

  function submitPartnerRating(
    room: ServerRoom,
    raterSeat: Seat,
    ratingValue: number,
  ): { ok: true } | { ok: false; message: string; alreadyRated: boolean } {
    if (getRuntimeMatchEnded(room) === null) {
      return {
        ok: false,
        message: 'Оценка може да се даде само след края на играта.',
        alreadyRated: false,
      }
    }

    if (!Number.isInteger(ratingValue) || ratingValue < 1 || ratingValue > 6) {
      return {
        ok: false,
        message: 'Оценката трябва да е между 1 и 6.',
        alreadyRated: false,
      }
    }

    const rater = room.seats[raterSeat]?.participant ?? null
    const partnerSeat = getPartnerSeat(raterSeat)
    const partner = room.seats[partnerSeat]?.participant ?? null
    const raterProfileId = getParticipantProfileId(rater)
    const partnerProfileId = getParticipantProfileId(partner)

    if (rater?.kind !== 'human' || raterProfileId === null) {
      return {
        ok: false,
        message: 'Твоят профил не е намерен.',
        alreadyRated: false,
      }
    }

    if (partnerProfileId === null) {
      return {
        ok: false,
        message: 'Партньорът няма профил за оценяване.',
        alreadyRated: false,
      }
    }

    const ratingRoomScope = `${room.id}:v${room.game.stateVersion}`

    try {
      insertPartnerRatingStatement.run(
        randomUUID(),
        ratingRoomScope,
        partnerProfileId,
        raterProfileId,
        ratingValue,
      )
    } catch {
      // UNIQUE (room_id, rated_by_profile_id, rated_profile_id) constraint
      // violation — единствената причина insertPartnerRatingStatement може
      // да хвърли тук (валидациите по-горе вече покриха другите error
      // случаи). alreadyRated=true казва на клиента, че сървърът ВЕЧЕ има
      // тази оценка — safe да премине в completed state, не retry-able.
      return {
        ok: false,
        message: 'Вече си оценил партньора за тази игра.',
        alreadyRated: true,
      }
    }

    refreshRatingAggregate(partnerProfileId)

    return { ok: true }
  }

  function countHumanProfiles(now: Date = new Date()): HumanProfileCountStats {
    const total = (database.prepare(
      `SELECT COUNT(*) AS count FROM profiles WHERE profile_kind = 'human'`,
    ).get() as { count: number }).count

    const bounds = getSofiaDayBoundsUtc(now)
    const countCreatedInRange = (start: string, end: string): number => {
      const row = database.prepare(
        `SELECT COUNT(*) AS count FROM profiles WHERE profile_kind = 'human' AND created_at >= ? AND created_at < ?`,
      ).get(start, end) as { count: number }
      return row.count
    }

    return {
      total,
      today: countCreatedInRange(bounds.todayStart, bounds.tomorrowStart),
      yesterday: countCreatedInRange(bounds.yesterdayStart, bounds.todayStart),
    }
  }

  // Drill-down списък зад "днес"/"вчера" броячите на countHumanProfiles() —
  // ползва СЪЩИЯТ getSofiaDayBoundsUtc, за да не се разминава броят на
  // редовете тук с показания counter. LIMIT е defensive горна граница
  // (не UI pagination) — картата никога не показва хиляди редове наведнъж.
  function listRegisteredProfilesForPeriod(
    period: 'today' | 'yesterday',
    now: Date = new Date(),
  ): RegisteredProfileListRow[] {
    const bounds = getSofiaDayBoundsUtc(now)
    const [start, end] = period === 'today'
      ? [bounds.todayStart, bounds.tomorrowStart]
      : [bounds.yesterdayStart, bounds.todayStart]

    const rows = database.prepare(`
      SELECT
        p.profile_id AS profileId,
        p.username AS username,
        p.display_name AS displayName,
        p.created_at AS createdAt,
        a.email AS email
      FROM profiles p
      LEFT JOIN accounts a ON a.account_id = p.account_id
      WHERE p.profile_kind = 'human'
        AND p.created_at >= ? AND p.created_at < ?
      ORDER BY p.created_at DESC
      LIMIT 500
    `).all(start, end) as RegisteredProfileListRow[]

    return rows
  }

  const REGISTERED_PROFILES_PAGE_SIZE = 100

  // "Всички" вариант — без date range filter, LIMIT/OFFSET pagination,
  // ORDER BY created_at DESC, profile_id DESC (tie-break за стабилна
  // подредба при еднакъв created_at timestamp между страници).
  function listAllRegisteredProfilesPaginated(page: number): { rows: RegisteredProfileListRow[]; totalCount: number } {
    const safePage = Number.isInteger(page) && page >= 1 ? page : 1
    const offset = (safePage - 1) * REGISTERED_PROFILES_PAGE_SIZE

    const totalCountRow = database.prepare(
      `SELECT COUNT(*) AS count FROM profiles WHERE profile_kind = 'human'`,
    ).get() as { count: number }

    const rows = database.prepare(`
      SELECT
        p.profile_id AS profileId,
        p.username AS username,
        p.display_name AS displayName,
        p.created_at AS createdAt,
        a.email AS email
      FROM profiles p
      LEFT JOIN accounts a ON a.account_id = p.account_id
      WHERE p.profile_kind = 'human'
      ORDER BY p.created_at DESC, p.profile_id DESC
      LIMIT ? OFFSET ?
    `).all(REGISTERED_PROFILES_PAGE_SIZE, offset) as RegisteredProfileListRow[]

    return { rows, totalCount: totalCountRow.count }
  }

  // Завършени МАЧОВЕ (не участия) по игра за софийските „днес“/„вчера“.
  //  * Белот: belot_match_completion_ledger, DISTINCT match_scope (`room:vN` — всеки нов
  //    мач в същата стая, вкл. „Играй пак“/„Преиграй“, е отделен scope); гост-пробните
  //    (is_guest_trial = 1) са изключени, турнирните са включени. ended_at е ISO
  //    („YYYY-MM-DDTHH:MM:SS.sssZ“), затова границите се сравняват в „T“ формат — с интервал
  //    вместо „T“ редовете в същия ден биха се сравнявали грешно.
  //  * Свара: svara_match_snapshots с match_status = 'finished' (частичен индекс по
  //    finished_at, match_id); 'closed' (закрита чакаща маса) не е изигран мач.
  //  * Човече: ludo_room_matches със status = 'finished' (индекс по finished_at).
  // Всички са полуотворени диапазони [start, end) върху съществуващи индекси.
  let gamesPlayedStatements: {
    belot: ReturnType<SqliteDatabase['prepare']>
    svara: ReturnType<SqliteDatabase['prepare']>
    ludo: ReturnType<SqliteDatabase['prepare']>
    /** Етап 9Б: null — таблицата на Домино още не съществува (миграцията не е приложена) → 0, не грешка. */
    domino: ReturnType<SqliteDatabase['prepare']> | null
  } | null = null

  function getGamesPlayedStatements() {
    if (gamesPlayedStatements === null) {
      gamesPlayedStatements = {
        belot: database.prepare(GAMES_PLAYED_SQL.belot),
        svara: database.prepare(GAMES_PLAYED_SQL.svara),
        ludo: database.prepare(GAMES_PLAYED_SQL.ludo),
        domino: (() => {
          try { return database.prepare(GAMES_PLAYED_SQL.domino) } catch { return null }
        })(),
      }
    }
    return gamesPlayedStatements
  }

  function getUserGamesPlayedStats(now: Date = new Date()): UserGamesPlayedStats {
    const bounds = getSofiaDayBoundsUtc(now)
    const statements = getGamesPlayedStatements()
    const toIsoBound = (sqliteUtc: string): string => sqliteUtc.replace(' ', 'T')
    const countPeriod = (start: string, end: string): UserGamesPlayedPeriod => {
      const belot = (statements.belot.get(toIsoBound(start), toIsoBound(end)) as { count: number }).count
      const svara = (statements.svara.get(start, end) as { count: number }).count
      const ludo = (statements.ludo.get(start, end) as { count: number }).count
      // Домино пази времето в Unix ms; `start`/`end` са UTC „YYYY-MM-DD HH:MM:SS“ (като останалите игри).
      const domino = statements.domino === null ? 0 : (statements.domino.get(Date.parse(`${toIsoBound(start)}Z`), Date.parse(`${toIsoBound(end)}Z`)) as { count: number }).count
      return { total: belot + svara + ludo + domino, belot, svara, ludo, domino }
    }

    return {
      today: countPeriod(bounds.todayStart, bounds.tomorrowStart),
      yesterday: countPeriod(bounds.yesterdayStart, bounds.todayStart),
    }
  }

  function seedCatalogBotsIfNeeded(): void {
    const countRow = database.prepare(
      `SELECT COUNT(*) AS count FROM profiles WHERE profile_kind = 'bot'`,
    ).get() as { count: number }

    if (countRow.count >= 300) return

    const insertBotProfile = database.prepare(`
      INSERT OR IGNORE INTO profiles (
        profile_id, account_id, profile_kind, username, normalized_username,
        display_name, normalized_display_name, avatar_url,
        level, rank_title, skill_rating, gender, status
      ) VALUES (?, NULL, 'bot', NULL, NULL, ?, ?, NULL, 1, 'Ранг 1', 1000, ?, 'active')
    `)

    const insertBotWallet = database.prepare(`
      INSERT OR IGNORE INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 50000)
    `)

    const insertBotProgress = database.prepare(`
      INSERT OR IGNORE INTO profile_progress (
        profile_id, completed_games_count, won_games_count, rank_level
      ) VALUES (?, 0, 0, 1)
    `)

    const insertBotMetadata = database.prepare(`
      INSERT OR IGNORE INTO bot_metadata (
        profile_id, bot_code, logic_source, selection_weight,
        auto_refill_threshold, auto_refill_target_balance
      ) VALUES (?, ?, 'existing-core-v1', 10, 5000, 50000)
    `)

    function generateBots(
      gender: 'male' | 'female',
      profileIdPrefix: string,
    ): void {
      for (let botIndex = 0; botIndex < 150; botIndex++) {
        const profileId = `${profileIdPrefix}${String(botIndex).padStart(3, '0')}`
        const displayName = BOT_CATALOG_DISPLAY_NAMES[profileId]

        if (!displayName) {
          throw new Error(`Missing catalog display name for bot profile "${profileId}".`)
        }

        const normalizedDisplayName = displayName.toLocaleLowerCase('bg-BG')

        // FINAL PLAN v5 — Display Name Reservation. Seeding е persisted DB
        // state, преживяващо restart-и (виж investigation-а: "не е достатъчно
        // 'no live HTTP race' — pending_registrations е persisted, seeder-ът
        // може да INSERT-не identity, който вече е reserved от pending ред,
        // committнат ПРЕДИ restart-а"). Explicit fail-loud тук вместо silent
        // INSERT OR IGNORE overwrite/skip — bot catalog имената са ФИКСИРАНИ
        // constant-и, не могат да бъдат "избрани наново" като при human
        // registration, затова конфликт тук изисква ръчна намеса (изчакай
        // reservation-а да изтече/се завърши), не automatic recovery.
        const pendingConflict = selectActivePendingReservationConflictStatement.get(
          normalizedDisplayName,
          null,
          null,
        ) as { pending_registration_id: string } | undefined
        if (pendingConflict !== undefined) {
          throw new Error(
            `Catalog bot seed conflict: bot "${profileId}" wants display name ` +
            `"${displayName}", but it is reserved by an active pending registration ` +
            `(${pendingConflict.pending_registration_id}). Seeding stopped — wait for ` +
            `the reservation to expire/complete, then restart the server.`,
          )
        }

        const botCode = `CATALOG_${profileId.toUpperCase().replace(/-/g, '_')}`
        insertBotProfile.run(profileId, displayName, normalizedDisplayName, gender)
        insertBotWallet.run(profileId)
        insertBotProgress.run(profileId)
        insertBotMetadata.run(profileId, botCode)
      }
    }

    // FINAL PLAN v5 — BEGIN IMMEDIATE (беше BEGIN;): same writer-tier
    // atomicity guarantee като останалите identity writers (register/
    // update-pending-name/verify-finalize/paid-rename/admin-rename/bot-catalog-
    // rename). Seeding-ът вече се изпълнява преди HTTP listen (index.ts), но
    // самият writer вече не разчита на този факт за защита — pending-conflict
    // check-ът по-горе (в generateBots()) е достатъчен и явен, IMMEDIATE
    // lock-ът е defense-in-depth, mirror на всички останали writer-и.
    database.exec('BEGIN IMMEDIATE;')
    try {
      generateBots('male', 'bot-m-')
      generateBots('female', 'bot-f-')
      database.exec('COMMIT;')
      console.log('[catalog-bots] Seeded 300 catalog bot profiles.')
    } catch (error) {
      try { database.exec('ROLLBACK;') } catch { /* ignore */ }
      console.error('[catalog-bots] Seeding failed:', error)
    }
  }

  function refillCatalogBotWallets(): void {
    refillCatalogBotWalletsStatement.run()
  }

  function isReservedIdentityNameAvailable(
    normalizedName: string,
    excludedProfileId: ProfileId | null,
  ): boolean {
    const row = selectProfileByReservedIdentityNameStatement.get(
      normalizedName,
      normalizedName,
      excludedProfileId,
      excludedProfileId,
    )
    return row === undefined
  }

  function isDisplayNameAvailable(
    displayName: string,
    excludedProfileId: ProfileId | null = null,
  ): boolean {
    const normalized = normalizeProfileDisplayName(displayName, { profileId: excludedProfileId })
    if (normalized === null) return false
    return isReservedIdentityNameAvailable(normalized, excludedProfileId)
  }

  function close(): void {
    database.close()
  }

  return {
    createTemporaryHumanProfile,
    createTemporaryBotProfile,
    deleteTemporaryBotProfile,
    cleanupAllTemporaryBotProfiles,
    isTemporaryProfile,
    profileExists,
    getPublicProfile,
    getProfileGalleryImageStoredUrl: (profileId, imageId) => {
      const row = selectProfileGalleryImageStoredUrlStatement.get(profileId, imageId) as
        | { image_url: string; thumbnail_url: string | null }
        | undefined
      return row === undefined ? null : (row.thumbnail_url || row.image_url)
    },
    getVisiblePublicProfile,
    isProfileHiddenForDeletion: profileDeletionVisibility.isProfileHidden,
    listProfileIdsHiddenForDeletion: profileDeletionVisibility.listHiddenProfileIds,
    isUploadPathHiddenForDeletion: profileDeletionVisibility.isUploadPathHidden,
    getPublicProfilesByIds,
    listPublicHumanProfiles,
    searchPublicProfiles,
    listEligibleProfileKinds,
    getProfileSnapshotsByIds,
    listLeaderboards,
    changeProfileDisplayName,
    adminRenameProfileDisplayName,
    isDisplayNameAvailable,
    countHumanProfiles,
    listRegisteredProfilesForPeriod,
    listAllRegisteredProfilesPaginated,
    getUserGamesPlayedStats,
    updateProfileAvatar,
    addProfileGalleryImage,
    deleteProfileGalleryImage,
    seedCatalogBotsIfNeeded,
    refillCatalogBotWallets,
    recordCompletedMatch,
    recordCompletedMatchWithStats,
    recordCompletedGameForProfile,
    countCompletedGameLedgerRows,
    getEarliestCompletedGameRecordedAt,
    previewLudoMatchWinReconciliation,
    submitPartnerRating,
    close,
  }
}
