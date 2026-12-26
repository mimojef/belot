// Етап 3 (статистика по игра в профила) — browser harness за checkProfileGameStatsUi.ts.
// Ползва ДИРЕКТНО реалния syncProfilePopup (render + реалната wiring верига), без мок.
import { syncProfilePopup, type ProfilePopupCallbacks } from '/src/app/lobby/renderLobbyScreen.ts'
import type { PlayerPublicProfileSnapshot } from '/src/app/network/createGameServerClient.ts'
import { setProfileStatsDominoVisible } from '/src/ui/overlays/renderPlayerProfilePopup.ts'

let profile: PlayerPublicProfileSnapshot | null = null
let isOwnProfile = false
let renderCount = 0

function buildProfile(profileId: string): PlayerPublicProfileSnapshot {
  return {
    profileId,
    displayName: 'Тестов Играч',
    avatarUrl: null,
    level: 22,
    rankTitle: 'Напреднал',
    skillRating: 1234,
    completedGamesCount: 200,
    wonGamesCount: 100,
    currentRankGames: 150,
    nextRankGames: 225,
    gamesUntilNextRank: 25,
    rankProgressRatio: 0.66,
    gameStats: {
      belot: { completedGamesCount: 120, wonGamesCount: 70 },
      svara: { completedGamesCount: 40, wonGamesCount: 10 },
      ludo: { completedGamesCount: 33, wonGamesCount: 20 },
      domino: { completedGamesCount: 12, wonGamesCount: 9 },
    },
    averageRating: 4.5,
    totalRatingsCount: 12,
    yellowCoinsBalance: 15000,
    galleryImages: [],
    gender: null,
    likesCount: 3,
    hasLikedByMe: null,
    isBlockedByMe: null,
    isVip: false,
    vipActiveUntil: null,
  }
}

const NOOP = new Proxy({}, { get: () => () => {} }) as unknown as ProfilePopupCallbacks

function render(): void {
  renderCount += 1
  syncProfilePopup(
    { isOpen: true, profile, canEdit: false, isOwnProfile, friendshipAction: null, skipAnimation: true },
    NOOP,
  )
}

/** Ново отваряне на профила (затваря предишния). light = светлият мобилен профил (в прод: лобито слага маркер data-lobby-member-mobile-light). */
function mount(opts: { own?: boolean; light?: boolean; profileId?: string; domino?: boolean }): void {
  close()
  // Етап 10: „Домино“ в менюто само за зрител с достъп (по подразбиране в оснасткáта — с достъп, както досега).
  setProfileStatsDominoVisible(opts.domino !== false)
  document.querySelectorAll('[data-lobby-member-mobile-light]').forEach((el) => el.remove())
  if (opts.light === true) {
    const marker = document.createElement('div')
    marker.setAttribute('data-lobby-member-mobile-light', '1')
    marker.hidden = true
    document.body.appendChild(marker)
  }
  profile = buildProfile(opts.profileId ?? 'p-test')
  isOwnProfile = opts.own ?? false
  render()
}

/** Друг профил в СЪЩИЯ отворен попъп (без затваряне). */
function switchProfile(profileId: string): void {
  profile = buildProfile(profileId)
  render()
}

/** Симулира асинхронно опресняване (същото състояние, нов render). */
function rerender(): void {
  render()
}

function close(): void {
  syncProfilePopup({ isOpen: false, profile: null, canEdit: false, friendshipAction: null }, NOOP)
}

;(window as unknown as { __profileGameStatsHarness: unknown }).__profileGameStatsHarness = {
  mount,
  switchProfile,
  rerender,
  close,
  getRenderCount: () => renderCount,
}
