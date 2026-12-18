// Production room games are server-authoritative: this controller sends only
// roll/move/reclaim intents and presents revision-ordered server snapshots.
// The local reducer/RNG path remains solely for isolated manual and test
// harnesses that construct the controller without `authoritative` options.
//
// Контролер за Ludo visual prototype — mount-ва екрана в root елемента,
// wire-ва клик събития (piece select, roll dice, bottom bar), оркестрира
// bot turns и human roll/move timeouts. Canonical game state/turn logic
// живее в pure engine слоя (engine/); timers/deadlines/bot policy живеят в
// orchestrator/ (виж Phase 3A task-а т.2) — и двата НЕ познават DOM/
// Date.now()/setTimeout пряко, контролерът е единственото място, което ги
// свързва с реалния браузър.
//
// Engine flow: ROLL_STARTED -> (external RNG) -> ROLL_RESOLVED(value) ->
// awaiting_move_selection -> MOVE_REQUESTED(slot) -> canonical result/events.
// Engine-ът мутира state-а МОМЕНТАЛНО при dispatch — никога не чака
// анимация/timer. Route stepping animation-ът е ЧИСТО presentation:
// контролерът изчислява route-а от stateBefore/stateAfter и показва
// движещата се пионка на междинна визуална позиция чрез presentation
// override, докато canonical engine state вече е финален.
//
// Bot turns (т.16): bot НЕ чака 10s/15s human timers — при active color =
// bot-controlled, controller-ът стартира кратък presentation "think delay"
// (LUDO_BOT_THINK_DELAY_MS), после сам roll-ва и move-ва през СЪЩИТЕ
// dispatch пътища като human click (никакво дублиране на game rules).
//
// Human timeouts (т.13/14): roll timeout (10s) -> auto-roll вместо human
// (без bot takeover); move timeout (15s) -> bot takeover (sticky flag) +
// popup. Deadlines се пазят с asssociated turnVersion — stale timeout от
// стар ход се игнорира (виж isLudoDeadlineStillValid).
//
// Local dispatch/timer details above describe only the isolated fallback;
// authoritative production transitions arrive through applyAuthoritativeSnapshot().

import { isPhoneLayoutViewport } from '../../../ui/layout/viewportStage'
import { renderLudoGameScreen, applyLudoBoardContent, computeLudoDesktopPanelScale, type LudoGameScreenState } from './renderLudoGameScreen'
import { renderLudoEmojiPickerHtml, renderLudoPhrasePickerHtml, getLudoPhrasePickerLayout } from './renderLudoBottomBar'
import { getLudoPhraseReactionText } from './ludoPhraseReactions'
import { LUDO_PHRASE_BUBBLE_TOTAL_MS, removeLudoPhraseBubbleOverlay, syncLudoPhraseBubbleOverlay } from './ludoPhraseBubbleOverlay'
import { renderLudoSpectatorViewersPopoverHtml } from './renderLudoSpectatorViewersPopover'
import { renderLudoBotTakeoverPopup } from './renderLudoBotTakeoverPopup'
import { renderLudoGameEndPopup, renderLudoCampaignUnitLineHtml } from './renderLudoGameEndPopup'
import { renderLudoExitConfirmPopup } from './renderLudoExitConfirmPopup'
import { renderLudoSettingsPopup } from './renderLudoSettingsPopup'
import { isLudoDiceSoundEnabled, isLudoGameSoundsEnabled, setLudoDiceSoundEnabled, setLudoGameSoundsEnabled, playLudoSound } from './ludoSoundSettings'
import { isValidAnimatedEmojiId } from '../../animatedEmoji/animatedEmojiAssets'
import { LUDO_EMOJI_BUBBLE_TOTAL_MS } from './pieces/renderLudoPlayerPanel'
import { LUDO_MODAL_LAYER_Z_INDEX, LUDO_GIFT_MODAL_Z_INDEX, LUDO_GIFT_FLIGHT_Z_INDEX } from './ludoLayerHierarchy'
import { createGiftPickerModal, type GiftPickerModal, type GiftPickerCatalogLoadResult } from '../../gifts/createGiftPickerModal'
import {
  isProfileAccessBlockCode,
  precheckGiftRecipient,
  setGiftPrecheckPending,
  type GiftRecipientProfileLoader,
} from '../../gifts/giftRecipientPrecheck'
import type { ProfileAccessBlockCode } from '../../../ui/overlays/renderProfileAccessBlockPopup'
import { playGiftFlightAnimation } from '../../gifts/playGiftFlightAnimation'
import { createLudoMockPlayers } from './mock/ludoMockState'
import { buildLudoMoveRoute } from './board/ludoMoveRoute'
import {
  applyLudoPresentationOverrides,
  createLudoCaptureVictimOverrides,
  clearLudoCaptureVictimOverrides,
  type LudoCaptureVictimOverrides,
} from './board/ludoCapturePresentation'
import { playLudoCaptureFlightOverlay } from './pieces/playLudoCaptureFlightOverlay'
import { playLudoCaptureImpactOverlay } from './pieces/playLudoCaptureImpactOverlay'
import { playLudoEndGameSound, playLudoMoveRouteOverlay } from './pieces/playLudoMoveRouteOverlay'
import { LUDO_BOARD_PAWN_SCALE } from './pieces/renderLudoPieces'
import { parseLudoCellId } from './board/ludoBoardGeometry'
import { rollLudoMockDiceResult } from './dice/ludoDiceState'
import { createLudoDiceResultOverlayController } from './dice/playLudoDiceFlightOverlay'
import { reduceLudoGame } from './engine/ludoEngineReducer'
import { createLudoEngineInitialState } from './engine/ludoEngineState'
import {
  ludoEnginePiecesToUiPieces,
  ludoEngineLegalMovesToUiMoves,
  ludoEnginePositionToCellId,
  ludoUiPieceIdToSlot,
} from './engine/ludoEngineAdapter'
import type { LudoGameState, LudoPieceSlot, LudoTurnPhase } from './engine/ludoEngineTypes'
import type { LudoEngineAction } from './engine/ludoEngineActions'
import {
  createLudoOrchestratorInitialState,
  computeLudoDeadlineStateForPhase,
  isLudoDeadlineStillValid,
  markLudoColorBotControlled,
  resumeLudoHumanControl,
  resolveLudoPendingDeadlineKind,
  pickLudoBotMove,
  LUDO_ROLL_TIMEOUT_MS,
  LUDO_MOVE_TIMEOUT_MS,
  LUDO_BOT_THINK_DELAY_MS,
  type LudoOrchestratorState,
} from './orchestrator'
import type { LudoColor, LudoPiece, LudoPieceId, LudoPlayer } from './ludoTypes'
import type { LudoGameStateSnapshot, ActiveLudoGiftSnapshot, CampaignMatchCreditSnapshot, LudoLeaveSource } from '../../network/createGameServerClient'

const IMPACT_ANIMATION_MS = 450

export interface LudoFlowControllerOptions {
  root: HTMLElement
  /**
   * `source` (S1А-2) е само диагностичен и е зададен само при потвърдено напускане
   * на мач от играч (`exit_confirm` / `back_confirm`); при зрител и dev harness е undefined.
   */
  onExit: (matchId?: string, source?: Extract<LudoLeaveSource, 'back_confirm' | 'exit_confirm'>) => void
  onGameEndAcknowledged?: (matchId: string) => void
  /** Етап 7: след всяко пълно прерисуване (гласовият бутон се вгражда наново в долната лента). */
  onRendered?: () => void
  players?: Record<LudoColor, LudoPlayer>
  localColor?: LudoColor
  authoritative?: {
    initialSnapshot: LudoGameStateSnapshot
    onRollRequest: (matchId: string, expectedRevision: number) => void
    onMoveRequest: (matchId: string, expectedRevision: number, slot: LudoPieceSlot) => void
    onReclaimRequest: (matchId: string, expectedRevision: number) => void
    onStateRefreshRequest?: () => void
    // Realtime social reaction (виж task-а "Ludo emoji") — само за
    // authoritative multiplayer match-ове, огледално на onRollRequest/
    // onMoveRequest wiring-а. Не съществува в non-authoritative (dev
    // harness) режим — emoji picker-ът остава скрит там (виж wireEvents()).
    onEmojiReactionSend?: (matchId: string, emojiId: string) => void
    // Готови фрази — mirror на onEmojiReactionSend (Belot's sendPhraseReaction).
    onPhraseReactionSend?: (matchId: string, phraseId: string) => void
    // Фаза 7 — End Game "спечелени тематични единици" read-only lookup,
    // mirror на Белот's requestCampaignMatchCredit (createActiveRoomFlowController.ts),
    // reuse-ващ СЪЩИЯ сървърен request_campaign_match_credit/
    // campaign_match_credit_result WS pair (gameKind:'ludo' discriminator,
    // виж server/src/protocol/messageTypes.ts). Извиква се ЕДНОКРАТНО при
    // presentGameEndOnce (виж там), само за реални участници (НЕ
    // spectator — spectator никога не залага/печели, mirror на prizeLine
    // gate-а в renderLudoGameEndPopup.ts). Отговорът пристига обратно през
    // applyCampaignMatchCreditResult по-долу.
    onCampaignMatchCreditRequest?: (matchId: string) => void
    // In-game gift (виж task-а "Ludo подаръци") — mirror на onEmojiReactionSend
    // wiring-а, само за authoritative multiplayer match-ове (spectator-ите
    // никога не викат onGiftSend, виж isSpectator gate-а при giftPickerModal
    // декларацията по-долу — presentation-only, authoritative server-side
    // validation е resolveLudoGiftParticipants.ts, независим защитен слой).
    onGiftSend?: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => void
    // Reuse на СЪЩИЯ public /api/gift-items catalog endpoint, wired directno
    // от createLobbyFlowController.ts (options.onGiftItemCatalogLoad, вече
    // reuse-нат и от lobby "Подарък"/table gift picker-ите).
    onGiftItemCatalogLoad?: () => Promise<GiftPickerCatalogLoadResult>
    // Проверка за блокиране преди отваряне на picker-а (GET /api/profiles/:id)
    // и показване на съществуващия profile access block popup (lobby-то).
    onGiftRecipientProfileLoad?: GiftRecipientProfileLoader
    onGiftRecipientBlocked?: (profileId: string, code: ProfileAccessBlockCode) => void
    isConnected?: () => boolean
    /**
     * Net-recovery S1Б: докато връзката не е потвърдено синхронизирана (или състоянието на мача се проверява), игровите
     * действия — хвърляне, ход, „Върни се“ и потвърждение на излизане — не се изпращат. Липсва/false → без промяна.
     * Бордът, таймерите и анимациите не се влияят (само натисканията са блокирани).
     */
    isInputLocked?: () => boolean
    /**
     * Net-recovery S1Б (D14, флаг `ludoEndResolve`): монтиране вече приключен мач → показва финалния прозорец (иначе единственият
     * изход е системното „Назад“). Липсва/false → досегашното поведение.
     */
    presentFinishedOnMount?: boolean
    getWalletBalance?: () => number | null
    // Server-authoritative нов баланс СЛЕД успешен gift send (mirror на
    // Belot's handleTableGiftSendResult, което пише directno в authSession.
    // profile.yellowCoinsBalance) — самият Ludo controller НЕ пази копие на
    // баланса, делегира изцяло на caller-а (createLobbyFlowController.ts),
    // точно както getWalletBalance по-горе чете от СЪЩИЯ global source.
    onGiftBalanceUpdate?: (newBalance: number) => void
    // Reconnect-safety (виж task-а §9) — вече активни gift overlay-и към
    // момента на mount-ването (initial ludo_game_started/ludo_game_state/
    // ludo_spectator_game_state push, виж server-ови activeLudoGiftsByMatchId
    // doc коментара). Default [] за евентуални по-стари/incomplete call sites.
    initialActiveGifts?: ActiveLudoGiftSnapshot[]
    // Avatar click -> profile popup (виж task-а "Ludo profile popup
    // integration") — reuse на съществуващия Belot/lobby profile popup flow
    // (createLobbyFlowController.ts::openProtectedProfileById), НЕ нов
    // Ludo-specific popup. Wired и за participant, и за spectator mount
    // (mountLudoSpectatorController) — за разлика от onGiftSend/
    // onGiftItemCatalogLoad, тук НЯМА isSpectator restriction (виж task-а
    // §7 "spectator трябва да може да отвори профила на реалните
    // участници"). displayNameHint е чисто UX detail (показва се докато
    // profile fetch-ът е pending) — самият popup презаписва с authoritative
    // данните веднага след като заредят.
    onOpenProfile?: (profileId: string, displayNameHint: string | null) => void
  }
  // Test/dev seeding seam (Phase 3B browser verification, виж task-а т.21:
  // "temporary seeded/dev harness ако е нужно, не променяй permanently
  // normal initial game state само за теста") — по подразбиране липсва,
  // controller-ът вика createLudoEngineInitialState() точно както преди.
  // Production call site (createLobbyFlowController.ts) никога не я подава.
  initialState?: LudoGameState
  // Spectator mode ("Гледай", Ludo Spectator Mode Phase 2) — backward-
  // compatible: по подразбиране 'player', ЗАДЪЛЖИТЕЛНО за всички
  // съществуващи call site-ове (участник gameplay поведението остава
  // напълно непроменено). 'spectator' изключва roll/pawn/reclaim/leave
  // interaction (виж isSpectator gate-овете по-долу) — ЧИСТО presentation
  // gate, НЕ единствената security граница (Phase 1 backend authorization
  // вече отхвърля non-participant roll/move/reclaim/leave независимо от
  // това какво прави frontend-ът, виж server/src/game/ludoMatchRuntime.ts
  // validate()).
  viewMode?: 'player' | 'spectator'
  /**
   * Гласов чат: true само на гласова маса за участник (лоби контролерът го
   * чете от voiceTableId в участническите съобщения). Зрителят — никога.
   * Включва празните слотове за зеленото микрофонче „говори“ върху аватарите
   * (общият индикатор на Белот, voiceSpeakingIndicator.ts).
   */
  isVoiceTable?: () => boolean
}

// Viewer-indicator ("наднича във вашата игра") появяване-звук — mirror на
// DICE_ROLL_SOUND_SRC конвенцията в playLudoDiceFlightOverlay.ts (module-level
// const, не per-instance). Played through the established playLudoSound()
// gate (виж applySpectatorViewers по-долу) — 'gameplay' категория, не
// dice-specific.
const LUDO_SPECTATOR_VIEWER_APPEARS_SOUND_SRC = '/audio/ludo/spectator-viewer-appears.mp3'

export function createLudoFlowController(options: LudoFlowControllerOptions) {
  // Единствената точка, която решава "spectator ли съм" — всички
  // interaction/popup gate-ове по-долу четат ТОЗИ const, не options.viewMode
  // directno (mirror на localColor const-а по-горе за същата причина:
  // единен, лесно одитируем source of truth).
  const isSpectator = options.viewMode === 'spectator'
  const modalLayerRoot = document.createElement('div')
  modalLayerRoot.setAttribute('data-ludo-modal-layer', '1')
  // ВИНАГИ pointer-events:none (виж syncModalLayerInteractivity() doc
  // коментара по-долу за root-cause анализа защо тая стойност никога не
  // бива да се сменя динамично) — root-ът е fullscreen (position:fixed;
  // inset:0), но НЕ носи собствено визуално съдържание, само hosting
  // container за модалите/попъп-овете по-долу.
  modalLayerRoot.style.cssText = `position:fixed;inset:0;z-index:${LUDO_MODAL_LAYER_Z_INDEX};pointer-events:none;`
  document.body.appendChild(modalLayerRoot)

  // FIXED (виж bug report "modal layer прихваща gameplay click-ове след
  // emoji/viewer popover", live-confirmed чрез elementFromPoint diagnostic:
  // topmost element = [data-ludo-modal-layer="1"]) — тая функция вече е
  // no-op, оставена като stub (не изтрита), за да НЕ пипаме ~10-те
  // съществуващи call site-а (settings/exit-confirm/game-end/bot-takeover
  // open+close, applyAuthoritativeTransition-ови defensive cleanup-и).
  //
  // ROOT CAUSE: modalLayerRoot е ЕДИН fullscreen container, споделен между
  // ДВЕ категории деца — (A) "истински" модали (settings/exit-confirm/
  // game-end/bot-takeover backdrop-и) И (B) леки floating panels (emoji
  // picker, spectator viewers popover), които НИКОГА не викат тая функция
  // сами (виж mountEmojiPicker/mountSpectatorViewersPopover doc коментарите
  // — explicit решение да останат "leight", без blocking backdrop).
  // Старата логика (`childElementCount > 0 ? 'auto' : 'none'`) броеше
  // ВСИЧКИ деца безразборно — ако emoji-picker/viewer-popover (категория B)
  // бяха mount-нати в МОМЕНТА, в който НЯКОЙ ДРУГ call site (напр.
  // bot-takeover-backdrop defensive cleanup-ът в applyAuthoritativeTransition,
  // който тече на ВСЕКИ authoritative snapshot, дори когато няма bot-
  // takeover) пресмяташе interactivity-то, childElementCount отчиташе >=1
  // (заради панела от категория B) и погрешно вдигаше root-а на
  // pointer-events:auto — правейки ЦЕЛИЯ viewport (fullscreen,
  // z-index:10000, над board/dice-а) click-прихващащ, БЕЗ никаква видима
  // причина. И тъй като mountEmojiPicker/closeEmojiPicker/
  // mountSpectatorViewersPopover/closeSpectatorViewersPopover никога не
  // викат тая функция, стойността 'auto' оставаше stuck дори СЛЕД
  // затварянето на panel-а, докато следваща authoritative snapshot (с
  // childElementCount реално 0 по онова време) случайно не я reset-неше
  // обратно — обяснява и "следващият ми ход пак работи нормално".
  //
  // FIX: ненужно е root-ът изобщо да сменя pointer-events — ВСЕКИ
  // съществуващ consumer (settings/exit-confirm/game-end/bot-takeover
  // backdrop, emoji-picker panel, spectator-viewers-popover panel) вече
  // носи СОБСТВЕН explicit `pointer-events:auto` на собствения си
  // top-level елемент (виж всеки mount* по-долу) — стандартно CSS
  // поведение гарантира descendant pointer-events:auto да override-ва
  // ancestor pointer-events:none, значи всеки от тях си остава напълно
  // clickable, дори root-ът да е ПОСТОЯННО 'none'. Затова root-ът вече е
  // hardcoded 'none' веднъж, при създаването му по-горе, и никога не се
  // пипа отново.
  function syncModalLayerInteractivity(): void {
    // No-op — виж doc коментара по-горе. Запазена като функция (не
    // изтрита), за да останат ~10-те съществуващи call site-а валидни.
  }

  const players: Record<LudoColor, LudoPlayer> = options.players ?? createLudoMockPlayers()
  const botControlledColorsInitial = new Set<LudoColor>(
    (Object.values(players) as LudoPlayer[]).filter((p) => p.isBot).map((p) => p.color),
  )

  // Canonical game state — ЕДИНСТВЕНИЯТ source of truth за pieces/
  // activeColor/turnPhase/diceValue/legalMoves. Мутира се ИЗКЛЮЧИТЕЛНО
  // чрез dispatch() -> reduceLudoGame(); контролерът никога не пипа тези
  // полета directno.
  let engineState: LudoGameState = options.authoritative?.initialSnapshot.state ?? options.initialState ?? createLudoEngineInitialState()
  let authoritativeRevision = options.authoritative?.initialSnapshot.revision ?? -1
  let highestReceivedAuthoritativeRevision = authoritativeRevision
  let authoritativeSnapshot = options.authoritative?.initialSnapshot ?? null
  // Authoritative payout сума за local player-а, ако е match winner — виж
  // renderLudoGameEndPopup.ts коментара. Никога null-ва вече известна
  // стойност (само presentGameEndOnce я чете) — защитава срещу edge-case
  // reconnect snapshot с prizeAmount:null, който теоретично би могъл да
  // пристигне СЛЕД finish (виж applyAuthoritativeSnapshot по-долу).
  let latestPrizeAmount: number | null = null
  // Фаза 7 — реално потвърдените тематични единици за ТОЗИ конкретен мач
  // (campaign_unit_ledger ред), mirror на latestPrizeAmount по-горе, но
  // ОТДЕЛЕН lifecycle. За разлика от Белот (replay в СЪЩАТА стая, виж
  // createActiveRoomFlowController.ts matchEndedCampaignCredit doc
  // коментара), ВСЕКИ Ludo мач получава СВОЙ собствен controller instance
  // (openLudoGameOverlay конструира фрешен controller за всеки нов match,
  // виж createLobbyFlowController.ts) — затова НЯМА нужда от match-key
  // transition detection тук, state-ът просто живее за цялата продължителност
  // на тоя instance. `null` означава "нищо за показване точно сега"
  // (умишлено не различава "никога" от "все още се обработва", mirror на
  // renderLudoGameEndPopup.ts doc коментара).
  let matchEndedCampaignCredit: CampaignMatchCreditSnapshot | null = null
  let matchEndedCampaignCreditRequested = false
  let matchEndedCampaignCreditRetryCount = 0
  let matchEndedCampaignCreditRetryTimerId: number | null = null
  let authoritativeTransitionQueue = Promise.resolve()
  let presentationEpoch = 0
  let awaitingVisibilityResync = false

  // PRESENTATION GATE (виж task-а "opponent avatar swaps to dice control
  // while pawn still animating"): server-ят auto-advance-ва turn-а В РАМКИТЕ
  // на СЪЩИЯ commit като move-а (server ludoMatchRuntime.ts::applyMove ->
  // advanceCompletedTurn, синхронно, преди commit()) — снапшотът, който носи
  // piece_moved event-а, вече носи СЛЕДВАЩИЯ activeColor/turnPhase. Canonical
  // engineState/authoritativeRevision се ъпдейтват веднага, точно както
  // преди (НИКАКВО забавяне/подправяне на server state) — гейтът е ЧИСТО
  // presentation слой: докато е non-null, currentScreenState() показва ТОЗИ
  // замразен (pre-move) turn snapshot вместо да чете engineState/turnStartedAt
  // директно, за да не "прескочи" следващия играч avatar->dice swap +
  // countdown UI преди движещата се пионка реално да стъпи на последното си
  // поле. Отваря се в presentAuthoritativeMove (веднага преди engineState да
  // се презапише), затваря се СЛЕД финалния landing render (route overlay
  // resolved) — capture impact/flight продължава да тече след release-а
  // (различен visual слой, board-level, не player панела). Reset-ва се и в
  // invalidateAuthoritativePresentations() (foreground snap/epoch
  // invalidation) — same established pattern като isAnimatingMove/
  // movingPieceSuppressedId/captureVictimOverrides там, за да не остане stale
  // "замразен" гейт отворен след прекъснат presentation queue.
  let presentationGateSnapshot: {
    activeColor: LudoColor
    turnPhase: LudoTurnPhase
    turnStartedAt: number
    turnCountdownMs: number
    isHumanCountdownActive: boolean
  } | null = null

  // Orchestrator state (т.2: PRESENTATION/ORCHESTRATION) — bot-controlled
  // flag-ове + roll/move deadlines. Мутира се ИЗКЛЮЧИТЕЛНО чрез
  // computeLudoDeadlineStateForPhase/markLudoColorBotControlled (pure
  // helpers), контролерът само presисва резултата обратно тук.
  let orchestrator: LudoOrchestratorState = createLudoOrchestratorInitialState(
    options.authoritative ? new Set(options.authoritative.initialSnapshot.botControlledColors) : botControlledColorsInitial,
  )

  // ---- PRESENTATION-ONLY state (engine-ът не знае нищо за тях) ----
  // Момент (Date.now()), в който активният играч е получил хода си —
  // deadline-базирана основа за countdown fill-а в player card-а (виж
  // renderLudoPlayerPanel), НЕ JS tick брояч. Reset-ва се при всяка нова
  // deadline фаза (roll/move/bot-think).
  let turnStartedAt = Date.now()
  let isDiceRolling = false
  let isAnimatingMove = false
  // Optimistic "roll already initiated" UI guard (виж task-а: "в момента на
  // валидното натискане на зара, зарът със стрелките да изчезва веднага",
  // не чак след като flight-ът приключи). ЕДИНСТВЕНО за authoritative
  // (истински multiplayer) режим — local/mock engine пътят (performRollSequence
  // + dispatch ROLL_STARTED) вече синхронно мести engineState.turnPhase от
  // 'waiting_for_roll' в 'rolling' ПРЕДИ render()-а, значи isWaitingForRoll
  // (renderLudoGameScreen.ts) вече го крие правилно там без нужда от този
  // флаг. Проблемът е ЕДИНСТВЕНО в authoritative режима: onRollRequest е
  // fire-and-forget мрежов request — engineState/turnPhase НЕ се променя
  // изобщо, докато не пристигне реалният server snapshot с dice_accepted
  // event (виж presentAuthoritativeRoll по-долу) — цялата flight анимация
  // междувременно engineState още показва 'waiting_for_roll', затова чист
  // presentation local флаг тук, НЕ authoritative state мутация.
  //
  // Reset (пази guard-а от stuck-true forever) — ТОЧНИЯТ момент на всеки от
  // трите е критичен (виж bug fix "зарът премигва по време на flight-а" —
  // root cause беше reset ТВЪРДЕ РАНО, виж presentAuthoritativeRoll doc
  // коментара там за пълния анализ):
  //   1) В presentAuthoritativeRoll — ЕДИНСТВЕНО СЛЕД flight-а приключи
  //      (не при пристигането на dice_accepted-а, ПРЕДИ flight-а!). engineState.
  //      turnPhase остава 'waiting_for_roll' през ЦЯЛАТА presentAuthoritativeRoll
  //      функция (реалният презапис engineState=snapshot.state идва от
  //      caller-а, applyAuthoritativeTransition, чак СЛЕД await-натото
  //      връщане) — ранен reset тук веднага "отваря" isWaitingForRoll пак,
  //      diceControl reappear-ва на render()-а точно там и остава видим
  //      цялата flight (никой друг render() не тече междувременно).
  //   2) Извикан от notifyGameplayActionRejected() (виж декларацията му
  //      по-долу) — routing-ан от createLobbyFlowController.ts, когато
  //      сървърът реално отхвърли roll заявката (типично ludo_match_not_turn)
  //      — task-ът explicit изисква "UI трябва коректно да може да върне
  //      зара".
  //   3) В invalidateAuthoritativePresentations() (foreground snap/epoch
  //      invalidation, established pattern като isDiceRolling/isAnimatingMove
  //      там) — reconnect/resync никога не оставя stuck guard.
  let isRollAlreadyInitiated = false
  // Per-color presentation guard за authoritative roll-ове от ЛЮБОЙ цвят
  // (local И remote/bot) — виж task-а "Ludo presentation bug: opponent dice
  // не се скрива веднага". isRollAlreadyInitiated по-горе е СЪЗНАТЕЛНО
  // local-only (renderPlayerPanelSlot го combine-ва с `color === localColor`)
  // — покрива само optimistic прозореца click -> server response, преди
  // presentAuthoritativeRoll изобщо да е стартирал. За ВСЯКО цвят (включващо
  // local-я, once dice_accepted реално пристигне) имаме нужда от отделен
  // guard, защото engineState.turnPhase остава 'waiting_for_roll' през
  // ЦЯЛАТА presentAuthoritativeRoll функция (виж doc коментара ѝ) — без този
  // Set, renderPlayerPanelSlot's isWaitingForRoll вижда turnPhase==='waiting_
  // for_roll' за bot/opponent цвета непроменено и показва зара+стрелките
  // видими цялата flight animation. Set (не global boolean), защото ключът е
  // event.color — не бива да скрие зара на грешния player, ако по някаква
  // причина presentation-и за 2 различни цвята се застъпят във времето.
  // Populate: началото на presentAuthoritativeRoll (add(event.color)).
  // Clear: и двата изхода на presentAuthoritativeRoll (delete(event.color)),
  // плюс invalidateAuthoritativePresentations() (.clear() — reconnect/resync
  // never leaves a stuck-hidden button, mirror на isRollAlreadyInitiated
  // reset-а там).
  const rollInFlightColors = new Set<LudoColor>()

  // ── In-game gifts (виж task-а "Ludo подаръци") ──────────────────────────
  // 1:1 mirror на Belot table gift-а (createActiveRoomFlowController.ts
  // Stage 2) — canonical active overlay state (keyed по RECIPIENT color),
  // dedup Set по transactionId (idempotent replay/late-arriving duplicate
  // broadcast guard), per-color fade-out timers, pending-landing suppression
  // (докато flight анимацията за ТОЗИ transaction still тече, canonical
  // overlay-ят не се разкрива визуално — виж playGift/releasePendingGiftLanding
  // по-долу).
  type LudoGiftOverlayState = {
    transactionId: string
    giftItemId: string
    giftName: string
    imageUrl: string
    senderColor: LudoColor
    senderDisplayName: string
    expiresAt: string
  }
  let activeGiftOverlays: Partial<Record<LudoColor, LudoGiftOverlayState>> = {}
  const processedGiftTransactionIds = new Set<string>()
  const GIFT_TRANSACTION_DEDUP_LIMIT = 64
  const giftOverlayTimerIds: Partial<Record<LudoColor, number>> = {}
  const pendingGiftLandingTransactionIdByColor: Partial<Record<LudoColor, string>> = {}
  const GIFT_FADE_MS = 320

  // Само за authoritative (multiplayer) participant режим — spectator-ите
  // (§10 в task-а "НЕ трябва да може да праща gifts") никога не получават
  // instance на picker-а, огледално на roll-бутона (isRollable: color ===
  // localColor && canRollDice) и isSpectator gate-овете навсякъде другаде в
  // тоя файл.
  const giftPickerModal: GiftPickerModal | null =
    options.authoritative && !isSpectator
      ? createGiftPickerModal({
          hostAttribute: 'data-ludo-gift-modal-host',
          toastAttribute: 'data-ludo-gift-toast',
          zIndex: LUDO_GIFT_MODAL_Z_INDEX,
          onCatalogLoad: () =>
            options.authoritative!.onGiftItemCatalogLoad?.() ??
            Promise.resolve({ ok: false, message: 'Подаряването временно не е налично.' }),
          getBalance: () => options.authoritative!.getWalletBalance?.() ?? null,
          isConnected: () => options.authoritative!.isConnected?.() ?? true,
          onSubmit: (recipientColor, recipientProfileId, giftItemId, requestId) => {
            if (!authoritativeSnapshot) return
            pendingGiftSubmit = { requestId, recipientProfileId }
            options.authoritative!.onGiftSend?.(authoritativeSnapshot.matchId, recipientProfileId, giftItemId, requestId)
            void recipientColor
          },
          onBalanceUpdate: (newBalance) => options.authoritative!.onGiftBalanceUpdate?.(newBalance),
          onClose: () => { pendingGiftSubmit = null },
        })
      : null
  // Последният изпратен request от отворения picker — server отказ заради
  // блокиране показва popup-а САМО за този request/получател (stale guard).
  let pendingGiftSubmit: { requestId: string; recipientProfileId: string } | null = null
  // Проверка за блокиране преди open() — една наведнъж; destroy я инвалидира.
  let giftPrecheck: { token: number; matchId: string; color: LudoColor; profileId: string } | null = null
  let giftPrecheckToken = 0

  function clearGiftPrecheck(): void {
    giftPrecheck = null
    setGiftPrecheckPending('ludo-gift', null)
  }

  function openGiftPickerWithPrecheck(color: LudoColor, profileId: string, displayName: string): void {
    if (giftPickerModal === null || !authoritativeSnapshot || giftPrecheck !== null) return
    const token = ++giftPrecheckToken
    const matchId = authoritativeSnapshot.matchId
    giftPrecheck = { token, matchId, color, profileId }
    setGiftPrecheckPending('ludo-gift', `[data-ludo-gift-icon="${color}"]`)

    void (async () => {
      const result = await precheckGiftRecipient(options.authoritative?.onGiftRecipientProfileLoad, profileId)
      if (giftPrecheck?.token !== token) return
      clearGiftPrecheck()
      // Остарял резултат: друг/приключил мач или друг играч с този цвят.
      if (isDestroyed || giftPickerModal === null || !authoritativeSnapshot) return
      if (authoritativeSnapshot.matchId !== matchId || authoritativeSnapshot.state.status === 'finished') return
      if (authoritativeSnapshot.players.find((player) => player.color === color)?.profileId !== profileId) return

      if (result.status === 'blocked') {
        options.authoritative?.onGiftRecipientBlocked?.(profileId, result.code)
        return
      }
      if (result.status === 'error') {
        giftPickerModal.showToast(result.message)
        return
      }
      giftPickerModal.open(color, profileId, displayName)
    })()
  }

  function rememberGiftTransaction(transactionId: string): void {
    processedGiftTransactionIds.add(transactionId)
    if (processedGiftTransactionIds.size > GIFT_TRANSACTION_DEDUP_LIMIT) {
      const oldest = processedGiftTransactionIds.values().next().value
      if (oldest !== undefined) processedGiftTransactionIds.delete(oldest)
    }
  }

  function clearGiftOverlayTimer(color: LudoColor): void {
    const timerId = giftOverlayTimerIds[color]
    if (timerId !== undefined) {
      window.clearTimeout(timerId)
      delete giftOverlayTimerIds[color]
    }
  }

  function escapeGiftHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function renderGiftOverlayInnerHtml(overlay: LudoGiftOverlayState): string {
    return `<img src="${escapeGiftHtml(overlay.imageUrl)}" alt="${escapeGiftHtml(overlay.giftName)}" style="width:100%;height:100%;object-fit:cover;display:block;">`
  }

  // seat/color е absolute (color) key — DOM slot-ът (renderLudoGiftOverlaySlot)
  // е рендиран веднъж per color panel, независимо от viewer quadrant
  // rotation-а (rotation-ът е само в positioning-а на panel wrapper-а).
  function hideGiftOverlayNode(color: LudoColor): void {
    const node = options.root.querySelector<HTMLElement>(`[data-ludo-gift-overlay="${color}"]`)
    if (!node) return
    node.style.transition = `opacity ${GIFT_FADE_MS}ms ease`
    node.style.opacity = '0'
    window.setTimeout(() => {
      if (node.dataset.giftTransactionId === undefined) return
      node.style.display = 'none'
      node.innerHTML = ''
      delete node.dataset.giftTransactionId
    }, GIFT_FADE_MS)
  }

  // Извиква се от render() при ВСЕКИ re-render (turn change/dice/pawn move/
  // resize и т.н.) — виж task-а §8 "Gift overlay НЕ трябва да изчезва само
  // защото... UI rerender-ва". Presentation timer-ът (giftOverlayTimerIds)
  // се armира ТОЧНО ВЕДНЪЖ per (color, "timer currently armed") — remainingMs
  // се computer-а от authoritative expiresAt (absolute timestamp), не от нов
  // фиксиран 60s prozorec при всеки sync — гарантира "оставащото време НЕ се
  // рестартира" независимо колко пъти render() се извика междувременно.
  function syncGiftOverlays(): void {
    const nowMs = Date.now()

    for (const [colorKey, overlay] of Object.entries(activeGiftOverlays) as [LudoColor, LudoGiftOverlayState | undefined][]) {
      if (!overlay) continue

      // Докато flight анимацията за ТОЗИ конкретен transaction все още тече,
      // DOM-ът остава напълно недокоснат — canonical state вече е новия
      // gift, но визуално не го разкриваме преди landing (виж playGiftFlight
      // onLanded/releasePendingGiftLanding по-долу).
      if (pendingGiftLandingTransactionIdByColor[colorKey] === overlay.transactionId) continue

      const remainingMs = Date.parse(overlay.expiresAt) - nowMs

      if (remainingMs <= 0) {
        clearGiftOverlayTimer(colorKey)
        delete activeGiftOverlays[colorKey]
        hideGiftOverlayNode(colorKey)
        continue
      }

      const node = options.root.querySelector<HTMLElement>(`[data-ludo-gift-overlay="${colorKey}"]`)
      if (!node) continue

      if (node.dataset.giftTransactionId !== overlay.transactionId) {
        node.dataset.giftTransactionId = overlay.transactionId
        node.innerHTML = renderGiftOverlayInnerHtml(overlay)
      }

      // Винаги (пре)прилагаме визуалното състояние — пълен rebuild на root
      // innerHTML-а нулира inline стиловете при всеки render().
      node.style.display = 'flex'
      node.style.transition = `opacity ${GIFT_FADE_MS}ms ease`
      node.style.opacity = '1'
      window.setTimeout(() => {
        node.style.transition = ''
      }, GIFT_FADE_MS)

      if (giftOverlayTimerIds[colorKey] === undefined) {
        giftOverlayTimerIds[colorKey] = window.setTimeout(() => {
          delete giftOverlayTimerIds[colorKey]
          delete activeGiftOverlays[colorKey]
          hideGiftOverlayNode(colorKey)
        }, remainingMs)
      }
    }
  }

  function clearAllGiftOverlays(): void {
    for (const color of Object.keys(activeGiftOverlays) as LudoColor[]) {
      clearGiftOverlayTimer(color)
    }
    activeGiftOverlays = {}
    processedGiftTransactionIds.clear()
    for (const key of Object.keys(pendingGiftLandingTransactionIdByColor) as LudoColor[]) {
      delete pendingGiftLandingTransactionIdByColor[key]
    }
    document.body.querySelector('[data-ludo-gift-flight-layer="1"]')?.remove()
  }

  // Reconciliation entry point — извиква се (1) веднъж при construction (виж
  // options.authoritative.initialActiveGifts, reconnect-safety §9), (2) при
  // всяко следващо authoritative snapshot push, ако носи activeLudoGifts
  // поле (routing-ано от createLobbyFlowController.ts, виж applyGiftSent за
  // realtime-only новите transactions). Presentation-only reconciliation —
  // НЕ мутира gameplay state, само canonical gift overlay map-а.
  function applyActiveGiftsFromSnapshot(gifts: readonly ActiveLudoGiftSnapshot[]): void {
    const nowMs = Date.now()
    for (const gift of gifts) {
      if (Date.parse(gift.expiresAt) <= nowMs) continue
      rememberGiftTransaction(gift.transactionId)
      activeGiftOverlays[gift.recipientColor] = {
        transactionId: gift.transactionId,
        giftItemId: gift.giftItemId,
        giftName: gift.giftName,
        imageUrl: gift.imageUrl,
        senderColor: gift.senderColor,
        senderDisplayName: gift.senderDisplayName,
        expiresAt: gift.expiresAt,
      }
      delete pendingGiftLandingTransactionIdByColor[gift.recipientColor]
    }
  }

  // Освобождава suppression-а САМО ако transactionId-то все още е "текущо
  // очакваното" за тоя color (mirror на Belot's releasePendingTableGiftLanding
  // stale-callback защитата) — ако вече е надминат от по-нов gift, тоя late
  // callback е no-op, по-новият полет ще си свърши работата сам.
  function releasePendingGiftLanding(recipientColor: LudoColor, transactionId: string): void {
    if (pendingGiftLandingTransactionIdByColor[recipientColor] !== transactionId) return
    delete pendingGiftLandingTransactionIdByColor[recipientColor]
    syncGiftOverlays()
  }

  function playGiftFlight(senderColor: LudoColor, recipientColor: LudoColor, imageUrl: string, transactionId: string): void {
    const fromEl = options.root.querySelector<HTMLElement>(`[data-ludo-dice-anchor="${senderColor}"]`)
    const toEl = options.root.querySelector<HTMLElement>(`[data-ludo-dice-anchor="${recipientColor}"]`)
    if (!fromEl || !toEl) {
      releasePendingGiftLanding(recipientColor, transactionId)
      return
    }
    playGiftFlightAnimation({
      fromEl,
      toEl,
      imageUrl,
      layerAttribute: 'data-ludo-gift-flight-layer',
      zIndex: LUDO_GIFT_FLIGHT_Z_INDEX,
      onLanded: () => releasePendingGiftLanding(recipientColor, transactionId),
      onCancelled: () => releasePendingGiftLanding(recipientColor, transactionId),
    })
  }

  // Server broadcast при нов, успешно изпратен gift (виж index.ts
  // 'ludo_gift_sent') — routing-ан от createLobbyFlowController.ts, mirror
  // на applyEmojiReaction. Dedup СТРОГО по transactionId (idempotent replay/
  // late-arriving duplicate broadcast never произвежда втори flight).
  function applyGiftSent(message: {
    matchId: string
    transactionId: string
    giftItemId: string
    giftName: string
    imageUrl: string
    senderColor: LudoColor
    senderDisplayName: string
    recipientColor: LudoColor
    expiresAt: string
  }): void {
    if (!options.authoritative || message.matchId !== options.authoritative.initialSnapshot.matchId) return
    if (processedGiftTransactionIds.has(message.transactionId)) return
    rememberGiftTransaction(message.transactionId)
    activeGiftOverlays[message.recipientColor] = {
      transactionId: message.transactionId,
      giftItemId: message.giftItemId,
      giftName: message.giftName,
      imageUrl: message.imageUrl,
      senderColor: message.senderColor,
      senderDisplayName: message.senderDisplayName,
      expiresAt: message.expiresAt,
    }
    // Суспендирай визуалното разкриване на overlay-а, докато flight-ът лети
    // (виж syncGiftOverlays guard-а) — playGiftFlight release-ва го при
    // landing/cancel.
    pendingGiftLandingTransactionIdByColor[message.recipientColor] = message.transactionId
    playGiftFlight(message.senderColor, message.recipientColor, message.imageUrl, message.transactionId)
    render()
  }

  // Личен отговор към sender-а (виж index.ts 'ludo_gift_send_result') —
  // routing-ан от createLobbyFlowController.ts. No-op, ако picker-ът вече е
  // затворен/reconnected instance (giftPickerModal===null за spectator).
  function applyGiftSendResult(message: {
    requestId: string
    ok: boolean
    message?: string
    code?: ProfileAccessBlockCode
    chargedPrice?: number
    senderBalanceAfter?: number
  }): void {
    // Сървърен отказ заради блокиране (напр. block, направен докато picker-ът
    // е отворен) — затваряме picker-а и показваме popup-а за получателя на
    // СЪЩИЯ request; остарели отговори (picker затворен/друг request) се игнорират.
    if (!message.ok && isProfileAccessBlockCode(message.code) && giftPickerModal !== null) {
      const pending = pendingGiftSubmit
      if (pending === null || pending.requestId !== message.requestId) return
      giftPickerModal.close()
      options.authoritative?.onGiftRecipientBlocked?.(pending.recipientProfileId, message.code)
      return
    }
    giftPickerModal?.handleSendResult(message.requestId, message)
  }

  let isDestroyed = false
  let isEmojiPickerOpen = false
  let isPhrasePickerOpen = false
  let hasPresentedGameEnd = false
  /** Net-recovery S1Б: край, потвърден от B3/списъка без познат победител → неутрален прозорец „Играта приключи.“. */
  let endedWithoutKnownWinner = false
  let isGameEndPopupOpen = false
  let isExitConfirmOpen = false
  let isExitLeavePending = false
  // S1А-2: кой път е отворил потвърждението за напускане — стига до `[ludo-leave] src`
  // при потвърждение. Системно „Назад“ → back_confirm; бутон „Изход“ → exit_confirm.
  let exitConfirmSource: Extract<LudoLeaveSource, 'back_confirm' | 'exit_confirm'> = 'exit_confirm'
  let isSettingsPopupOpen = false
  // Viewer-indicator ("наднича във вашата игра") — participant-only (виж
  // isSpectator gate-а в currentScreenState() по-долу); popover state е
  // локален presentation toggle, НЕ persisted/authoritative. spectatorViewers
  // идва изцяло от сървъра (applySpectatorViewers по-долу, mirror на
  // applyEmojiReaction pattern-а) — контролерът никога сам не изчислява
  // membership-а.
  let spectatorViewers: Array<{ profileId: string; displayName: string }> = []
  let isSpectatorViewersPopoverOpen = false
  // Sound-transition guard (виж task-а "звук само при реален transition
  // 0 -> >=1 в рамките на текущия participant screen"): false докато нито
  // едно applySpectatorViewers съобщение не е получено СЛЕД mount-ването на
  // ТОЗИ controller instance. Гарантира, че initial render/reconnect (нова
  // controller instance при всеки reconnect, виж mountLudoGameController в
  // createLobbyFlowController.ts) никога не пуска звук дори ако сървърът
  // веднага съобщи за вече съществуващи spectators — само СЛЕДВАЩА, реална
  // 0->>=1 промяна В РАМКИТЕ на тази сесия го прави (виж applySpectatorViewers
  // по-долу).
  let hasReceivedSpectatorViewersUpdate = false
  // Показва bot-takeover popup-а веднъж, СЛЕД move timeout (т.15) — sticky
  // до следващия път, когато local player-ът получи хода си (не reset-ва
  // се автоматично, аналог на Belot persistent popup).
  let showBotTakeoverPopup = !isSpectator && (options.authoritative?.initialSnapshot.botControlledColors.includes(options.localColor ?? 'red') ?? false)
  // Presentation route buffer: докато движеща се пионка still-steps по
  // маршрута си, engine-ът ВЕЧЕ показва финалната ѝ позиция (dispatch е
  // synchronous и моментален). За да не "телепортира" визуално пионката,
  // за времетраенето на анимацията override-ваме САМО нейната cell в
  // adapted UI pieces масива — presentation frame, никога записан обратно
  // в engineState. null означава "няма активна route анимация в момента".
  // Множествено число (Set, не единична стойност) — виж task-а "Explicit
  // Изход" §2.1: до 4 пионки на forfeit-налия цвят могат да летят ЕДНОВРЕМЕННО
  // (Promise.all), затова единичен movingPieceSuppressedId вече не стига.
  // Move presentation-ът продължава да добавя/маха точно ЕДНА piece id тук —
  // множественото API е строг superset, поведението му за 1 елемент е
  // идентично на преди.
  const suppressedPieceIds = new Set<LudoPieceId>()
  let activeMoveOverlayCancel: (() => void) | null = null
  // Capture presentation buffer (виж task-а): dispatch(MOVE_REQUESTED) връща
  // МОМЕНТАЛНО final canonical state — captured victims вече са в home-а си
  // в engineState.pieces, ОЩЕ ПРЕДИ attacker-ът визуално да е започнал route
  // анимацията. Без този override victim-ите биха изчезнали от target
  // клетката веднага, много преди attacker-ът реално да "пристигне" отгоре
  // им. Затова, докато presentation route/impact анимацията тече, ВСЕКИ
  // captured piece id тук се "закача" обратно на target клетката (същата,
  // където е стоял преди хода — capture винаги значи victim е бил точно на
  // target-а), независимо от engine-ния home slot. Съдържа >1 запис за stack
  // capture (2-4 real victim pieces на еднa клетка) — badge-ът/целия stack
  // остава видим до impact. Изчиства се едва СЛЕД animateCapture() приключи,
  // точно преди финалния render(), който вече показва canonical home
  // позициите от engine state.
  let captureVictimOverrides: LudoCaptureVictimOverrides = new Map()
  // "Кацналото" зарче в центъра на дъската (document.body overlay) — живее
  // СПРЯМО ХОДА (roll → избор на пионка → move/capture animation), не
  // спрямо render() цикъла или следващото хвърляне: playFlight/clearLanded
  // са единственото място, което пипа неговия DOM (виж
  // playLudoDiceFlightOverlay.ts — createLudoDiceResultOverlayController).
  // Не е част от LudoGameScreenState.
  const diceResultOverlay = createLudoDiceResultOverlayController()
  // Bot-takeover popup layering fix (виж audit-а в mountBotTakeoverPopup по-
  // долу и dice overlay-я setHidden contract-а): capture impact/flight
  // overlay-ите живеят на document.body (sibling на Ludo overlay root-а,
  // не вложен в него), затова popup-ът (mount-нат ВЪТРЕ в overlay root-а) не
  // може да ги покрие само чрез собствения си z-index — same root cause като
  // dice overlay-я, поправен по-рано. Флагът се чете при DOM element
  // creation (initiallyHidden параметър, виж playLudoCaptureImpactOverlay.ts/
  // playLudoCaptureFlightOverlay.ts) — не runtime toggle mid-animation,
  // защото capture sequence-ът е awaited/synchronous спрямо turn state
  // (isAnimatingMove guard-ва paralelни ходове), затова popup-ът винаги е
  // или вече отворен, или все още затворен в момента, в който нов capture
  // overlay реално се създава — никога не се отваря по средата на вече
  // стартирал impact/flight.
  let areGameplayOverlaysHiddenForPopup = false
  // "ВЪРНИ СЕ" reclaim flow (виж task-а): human натиска бутона в bot-
  // takeover popup-а, за да поиска local player-ът да спре да е temporary
  // bot-controlled. НЕ прилагаме resumeLudoHumanControl веднага безусловно —
  // ако bot вече е в средата на собствен roll/move sequence (хвърлил е зара,
  // но още не е избрал ход, или тъкмо мести пионка), моментално отнемане на
  // bot-control би оставило sequence-а "осиротял" по средата (bot-ът вече е
  // commit-нал roll резултат/move избор, но local е вече human, значи никой
  // guard не съвпада правилно — виж т.3 "не прекъсвай активна bot
  // анимация"). Затова: ако в момента на click-а local color-ът реално чака
  // НОВ waiting_for_roll decision (не насред собствен вече-стартирал turn),
  // reclaim-ваме веднага. Иначе само маркираме заявката тук — приложена е
  // безопасно вътре в scheduleNextDeadline() (единствената точка, викана
  // ВИНАГИ на вече завършен state transition, никога по средата на
  // анимация), guard-ната там explicit с turnPhase==='waiting_for_roll', за
  // да не прекъсне bot's roll->move sequence по средата (виж т.4).
  let pendingHumanReclaimColor: LudoColor | null = null
  // Explicit "Изход" forfeit presentation (виж task-а §2/§4/§8) — чисто
  // presentation-only, transient. Показва "Излезе от играта" (мигащо) за
  // ТОЧНО този цвят за 5 секунди, СЛЕД което автоматично се reset-ва (панелът
  // пада обратно на постоянното "Напуснал", четено директно от
  // engineState.leftColors — canonical, не transient). НЕ подава се при
  // foreground snap/reconnect за исторически leave (виж §8 — snapToAuthoritative-
  // Snapshot никога не пипа тези две полета, само applyAuthoritativeTransition
  // за LIVE, only-just-observed forfeit събития).
  let justLeftColor: LudoColor | null = null
  let justLeftColorTimer: ReturnType<typeof setTimeout> | null = null
  function clearJustLeftColorTimer(): void {
    if (justLeftColorTimer) clearTimeout(justLeftColorTimer)
    justLeftColorTimer = null
  }

  // Realtime emoji reaction bubbles (виж task-а "Ludo emoji" §7/§9) —
  // ЧИСТО presentation, никога не участва в engineState/snapshot. Reuse-ва
  // СЪЩИЯ pattern като Belot's emojiReactionUiState/addEmojiBubble
  // (createActiveRoomFlowController.ts): ЕДНА активна bubble на цвят —
  // ново emoji от СЪЩИЯ цвят докато старата още се показва REPLACE-ва я
  // (не queue/accumulate), отменяйки pending cleanup timer-а на старата,
  // адаптирано към color вместо seat. startedAt е Date.now() (Ludo
  // convention, виж turnStartedAt по-горе), не performance.now() (Belot) —
  // само вътрешна elapsed-time аритметика, часовникът не се сравнява cross-
  // process. render() е full innerHTML replace (виж render() по-долу),
  // затова презентацията (renderLudoPlayerPanel) използва СЪЩИЯ negative
  // animation-delay trick като countdown bar-а, за да не рестартира
  // анимацията на всеки re-render.
  let emojiReactions: Partial<Record<LudoColor, { emojiId: string; startedAt: number }>> = {}
  let emojiReactionTimers: Partial<Record<LudoColor, ReturnType<typeof setTimeout>>> = {}
  function clearEmojiReactionTimers(): void {
    for (const timerId of Object.values(emojiReactionTimers)) {
      if (timerId !== undefined) clearTimeout(timerId)
    }
    emojiReactionTimers = {}
    emojiReactions = {}
  }
  function addEmojiReaction(color: LudoColor, emojiId: string): void {
    const existingTimer = emojiReactionTimers[color]
    if (existingTimer !== undefined) clearTimeout(existingTimer)
    emojiReactions = { ...emojiReactions, [color]: { emojiId, startedAt: Date.now() } }
    emojiReactionTimers[color] = setTimeout(() => {
      delete emojiReactionTimers[color]
      const next = { ...emojiReactions }
      delete next[color]
      emojiReactions = next
      render()
    }, LUDO_EMOJI_BUBBLE_TOTAL_MS)
    render()
  }

  // Готови фрази — същият lifecycle като Belot's addPhraseBubble
  // (createActiveRoomFlowController.ts): едно активно балонче на играч, нова
  // фраза от същия цвят го REPLACE-ва, изтича след 4500ms. Чисто
  // presentation — никога не участва в engineState/snapshot. Рендира се в
  // отделен body-level overlay (ludoPhraseBubbleOverlay.ts), синхронизиран
  // в края на всеки render().
  let phraseReactions: Partial<Record<LudoColor, { phraseId: string; startedAt: number }>> = {}
  let phraseReactionTimers: Partial<Record<LudoColor, ReturnType<typeof setTimeout>>> = {}
  function clearPhraseReactionTimers(): void {
    for (const timerId of Object.values(phraseReactionTimers)) {
      if (timerId !== undefined) clearTimeout(timerId)
    }
    phraseReactionTimers = {}
    phraseReactions = {}
  }
  // При resync (foreground snap / revision gap — вкл. веднага след
  // WebSocket reconnect) махаме само вече изтеклите балончета (напр. timer,
  // забавен от скрит таб). Прясна фраза, пристигнала в самия прозорец на
  // resync-а, остава — Белот също не чисти фразите при snapshot.
  function pruneExpiredPhraseReactions(): void {
    const now = Date.now()
    for (const [color, reaction] of Object.entries(phraseReactions) as [LudoColor, { phraseId: string; startedAt: number }][]) {
      if (now - reaction.startedAt < LUDO_PHRASE_BUBBLE_TOTAL_MS) continue
      const timerId = phraseReactionTimers[color]
      if (timerId !== undefined) clearTimeout(timerId)
      delete phraseReactionTimers[color]
      const next = { ...phraseReactions }
      delete next[color]
      phraseReactions = next
    }
  }
  // startedAt е моментът на получаване — при seed след remount (reconnect)
  // е в миналото и балончето живее само оставащото време.
  function addPhraseReaction(color: LudoColor, phraseId: string, startedAt = Date.now()): void {
    const remainingMs = LUDO_PHRASE_BUBBLE_TOTAL_MS - (Date.now() - startedAt)
    if (remainingMs <= 0) return
    const current = phraseReactions[color]
    if (current && current.startedAt > startedAt) return
    const existingTimer = phraseReactionTimers[color]
    if (existingTimer !== undefined) clearTimeout(existingTimer)
    phraseReactions = { ...phraseReactions, [color]: { phraseId, startedAt } }
    phraseReactionTimers[color] = setTimeout(() => {
      delete phraseReactionTimers[color]
      const next = { ...phraseReactions }
      delete next[color]
      phraseReactions = next
      render()
    }, remainingMs)
    render()
  }
  function syncPhraseBubbles(): void {
    const bubbles: Array<{ color: LudoColor; text: string; startedAt: number }> = []
    for (const [color, reaction] of Object.entries(phraseReactions) as [LudoColor, { phraseId: string; startedAt: number }][]) {
      const text = getLudoPhraseReactionText(reaction.phraseId)
      if (text !== null) bubbles.push({ color, text, startedAt: reaction.startedAt })
    }
    syncLudoPhraseBubbleOverlay(bubbles)
  }

  // Единствената точка, през която engineState се променя — reject-натите
  // действия (грешен player, wrong phase, stale turnVersion) връщат СЪЩИЯ
  // state reference (виж reduceLudoGame contract), затова dispatch просто
  // презаписва engineState безусловно и връща events-а за евентуална
  // допълнителна логика (анимации в отговор на event-ите, не engine-ът
  // чакащ анимация — виж task-а т.7).
  function dispatch(action: LudoEngineAction) {
    const result = reduceLudoGame(engineState, action)
    engineState = result.state
    return result
  }

  // ЕДИНСТВЕНОТО място в целия Ludo модул, което пресмята "кой съм АЗ" —
  // board perspective (renderLudoBoard), piece stacking z-order
  // (renderLudoPieceCluster) и rollable/reclaim/popup логиката ТУК долу
  // всички четат СЪЩАТА тази константа (директно, или чрез
  // currentScreenState().localColor). Преди fix-а renderLudoGameScreen.ts
  // независимо предефинираше "find first non-bot" отделно — работеше само
  // защото засега има точно 1 non-bot в createLudoMockPlayers() (Иван/red).
  // "find first non-bot" остава единственият наличен сигнал, защото Ludo
  // все още е single-client prototype без реално server/profileId wiring
  // (createLobbyFlowController.ts::openLudoGameOverlay не подава roomId/
  // profileId/seat на createLudoFlowController — виж task-а "AUDIT LOCAL
  // VIEWER IDENTITY": реален multiplayer identity source не съществува
  // архитектурно още). Когато такъв source се появи (server snapshot със
  // seat/profileId), само ТУК трябва да се смени resolution логиката —
  // всичко downstream (render layer, tests) вече чете localColor като
  // explicit подадена стойност, не я пресмята повторно.
  const localColor: LudoColor = options.localColor ?? (
    (Object.values(players) as LudoPlayer[]).find((p) => !p.isBot)?.color ?? 'red'
  )

  // Прилага presentation override-ите (route buffer за attacker-а, capture
  // buffer за victims) върху canonical adapted pieces — ЕДИНСТВЕНОТО място,
  // където presentation override докосва piece позиция за render. Engine
  // pieces масивът остава недокоснат.
  function currentUiPieces(): LudoPiece[] {
    const uiPieces = ludoEnginePiecesToUiPieces(engineState.pieces)
    const presentationPieces = applyLudoPresentationOverrides(uiPieces, null, captureVictimOverrides)
    return suppressedPieceIds.size > 0
      ? presentationPieces.filter((piece) => !suppressedPieceIds.has(piece.id))
      : presentationPieces
  }

  // Timer/orchestrator state isolation (виж task-а т.2): ДВЕ различни
  // семантики, explicit разделени тук, за да няма никакъв риск от leakage
  // между тях:
  //   A) HUMAN GAMEPLAY DEADLINE — 10s roll / 15s move, authoritative
  //      продължителност на реален human decision timer. Единствените
  //      стойности, които реален (не temporary-bot-controlled) местен играч
  //      трябва някога да види.
  //   B) BOT THINK DELAY — ~700ms presentation-only забавяне ПРЕДИ bot
  //      action (LUDO_BOT_THINK_DELAY_MS) — НИКОГА authoritative deadline,
  //      никога не трябва да "наследи" се от следващ human turn.
  // currentTurnCountdownMs() е ЕДИНСТВЕНАТА точка, computing коя от двете
  // важи в момента — винаги computed LIVE спрямо ТЕКУЩИЯ
  // engineState.turnPhase/activeColor/orchestrator.botControlledColors
  // (никога cache-вана/carry-over-ната стойност), затова структурно не може
  // да "leak-не" стара bot-delay стойност към нов human turn. Единственият
  // реален risk беше НЕ в тази функция самата, а в call sites-и, които
  // рендираха ПРЕДИ turnStartedAt да е синхронизиран с новата фаза (виж
  // handleMoveTimeout fix-а по-долу — scheduleNextDeadline() ПРЕДИ render()
  // навсякъде, established pattern).
  /**
   * Етап 3В/4: дължината на избора на ход в сървърния мач — изборът при
   * създаването (snapshot.turnSeconds 20/30; липсва → 15 s). Само за лентата —
   * кога изтича решава сървърът (deadlineAt). Зарът остава 5 s.
   */
  function authoritativeMoveTimeoutMs(snapshot: { turnSeconds?: number } | null): number {
    const seconds = snapshot?.turnSeconds
    return seconds === 20 || seconds === 30 ? seconds * 1000 : LUDO_MOVE_TIMEOUT_MS
  }
  function currentTurnCountdownMs(): number {
    if (authoritativeSnapshot?.deadlineAt != null) {
      return engineState.turnPhase === 'awaiting_move_selection' ? authoritativeMoveTimeoutMs(authoritativeSnapshot) : LUDO_ROLL_TIMEOUT_MS
    }
    const pending = resolveLudoPendingDeadlineKind(engineState.turnPhase, engineState.activeColor, orchestrator.botControlledColors)
    if (pending === 'roll') return LUDO_ROLL_TIMEOUT_MS // (A) human roll deadline — НИКОГА bot delay
    if (pending === 'move') return LUDO_MOVE_TIMEOUT_MS // (A) human move deadline — НИКОГА bot delay
    return LUDO_BOT_THINK_DELAY_MS // (B) bot think delay — само когато pending==='none' (bot-controlled actor)
  }

  // LIVE turn-presentation snapshot — directно от engineState/orchestrator,
  // спрямо ТЕКУЩИЯ момент. Използва се и (а) като нормалната стойност,
  // връщана от displayedTurnPresentation(), когато presentation gate-ът не е
  // active, и (б) за да "замрази" pre-move snapshot-а В МОМЕНТА, В КОЙТО
  // presentAuthoritativeMove отваря гейта (извикана ПРЕДИ engineState да се
  // презапише там — виж call site-а).
  function liveTurnPresentationSnapshot() {
    return {
      activeColor: engineState.activeColor,
      turnPhase: engineState.turnPhase,
      turnStartedAt,
      turnCountdownMs: currentTurnCountdownMs(),
      isHumanCountdownActive: resolveLudoPendingDeadlineKind(engineState.turnPhase, engineState.activeColor, orchestrator.botControlledColors) !== 'none',
    }
  }

  // Единствената точка, през която currentScreenState() научава "кой е
  // активен/каква фаза е turn-ът" — връща замразения presentationGateSnapshot
  // докато гейтът е отворен (move presentation в момента тече), иначе живия
  // engineState-based snapshot. Виж presentationGateSnapshot doc коментара
  // по-горе за пълния rationale.
  function displayedTurnPresentation() {
    return presentationGateSnapshot ?? liveTurnPresentationSnapshot()
  }

  function currentScreenState(): LudoGameScreenState {
    // Gate-aware turn presentation (виж presentationGateSnapshot doc
    // коментара при декларацията му) — ВСИЧКИ "кой е активен/каква е фазата"
    // полета по-долу четат ОТТУК, никога directно engineState.activeColor/
    // turnPhase/turnStartedAt — това е ЕДИНСТВЕНАТА точка, в която гейтът
    // реално влияе на UI-а. pieces/legalMoves остават LIVE (board-ът борави
    // с presentation override-и по свой отделен механизъм, виж currentUiPieces).
    const turnDisplay = displayedTurnPresentation()
    return {
      players,
      // Единствен source of truth за "кой съм АЗ" (виж localColor const
      // по-горе) — подаден explicit, не преизчислен в render layer-a (виж
      // LudoGameScreenState.localColor doc коментара в
      // renderLudoGameScreen.ts за пълния rationale).
      localColor,
      pieces: currentUiPieces(),
      // По време на анимация не показваме legal-move highlights/capture
      // ring-ове — вече е избран конкретен ход, engine-ът е в turn_complete
      // (legalMoves вече е [] там), но пазим explicit guard-а тук за яснота.
      // Spectator: НИКОГА legal moves -> нито една пионка не рендира
      // data-ludo-piece-selectable (виж renderLudoPieces.ts) -> wireEvents()
      // pawn click handler-ът намира 0 елемента, structurally не може да
      // изпрати onMoveRequest (виж isSpectator doc коментара по-горе).
      legalMoves: isSpectator || isAnimatingMove ? [] : ludoEngineLegalMovesToUiMoves(engineState.legalMoves),
      activeColor: turnDisplay.activeColor,
      turnPhase: turnDisplay.turnPhase,
      turnStartedAt: turnDisplay.turnStartedAt,
      turnCountdownMs: turnDisplay.turnCountdownMs,
      // (A) vs (B) разделяне на presentation ниво (виж currentTurnCountdownMs
      // doc коментара по-горе) — true само когато turnCountdownMs реално
      // представлява human reaction deadline (10s/15s), false когато е bot
      // think delay (~700ms). Player панелът (renderLudoPlayerPanel) ползва
      // това да реши countdown animation vs static presentation — bot-овете
      // (истински или temporary-takeover-нат local player) никога не трябва
      // да изглеждат като "player timeout, изтичащ за 700ms".
      isHumanCountdownActive: turnDisplay.isHumanCountdownActive,
      isDiceRolling,
      // Optimistic "скрий зара веднага при валиден click" guard (виж
      // isRollAlreadyInitiated doc коментара при декларацията му) —
      // renderLudoGameScreen.ts::renderPlayerPanelSlot го combine-ва с
      // turnPhase==='waiting_for_roll', за да покаже аватара веднага след
      // click-а, БЕЗ да чака authoritative turnPhase реално да се смени
      // (той не се сменя, докато сървърът не потвърди roll-а с dice_accepted
      // event — виж presentAuthoritativeRoll).
      isRollAlreadyInitiated,
      // Виж rollInFlightColors doc коментара при декларацията му — plain
      // array snapshot (Array.from), mirror на leftColors convention-а по-долу
      // (render layer чете чрез .includes(color), не държи референция към
      // живия Set).
      rollInFlightColors: Array.from(rollInFlightColors),
      // Interaction lock: DOM disabled state следва engine turnPhase, но
      // НЕ е authoritative за правилата — engine stale-action защитата
      // (turnVersion) е вторият защитен слой (виж task-а т.21). local
      // player-ят може да roll-не само когато е реално негов ред — bot-
      // controlled цветове (включително sticky-takeover-натия local цвят)
      // никога не показват clickable launcher за друг клиент да натисне.
      // presentationGateSnapshot===null е explicit defense-in-depth тук —
      // докато гейтът е отворен turnDisplay.turnPhase вече е замразен на
      // pre-move стойност (типично 'awaiting_move_selection', никога
      // 'waiting_for_roll' за next player-a), затова тази проверка е
      // структурно redundant, но пази инварианта дори ако displayedTurn-
      // Presentation()-ната логика някога се промени.
      canRollDice:
        !isSpectator &&
        turnDisplay.turnPhase === 'waiting_for_roll' &&
        !isAnimatingMove &&
        presentationGateSnapshot === null &&
        !orchestrator.botControlledColors.has(turnDisplay.activeColor) &&
        (!options.authoritative || turnDisplay.activeColor === localColor),
      turnSecondsLeft: Math.round(turnDisplay.turnCountdownMs / 1000),
      useMobileLayout: isPhoneLayoutViewport(),
      // Виж task-а §3/§4/§8 — leftColors е canonical (engineState, персистира,
      // преживява restart), justLeftColor е чисто presentation-only 5s window
      // (виж декларацията му по-горе).
      leftColors: engineState.leftColors,
      justLeftColor,
      // Responsive player-panel scale (виж computeLudoDesktopPanelScale doc
      // коментара в renderLudoGameScreen.ts) — четено live от window всеки
      // render() (вкл. debounced 'resize' handler-а по-долу, виж
      // handleResize), огледално на isPhoneLayoutViewport() реда точно
      // по-горе. Игнориран от renderLudoPlayerPanel при useMobileLayout.
      desktopPanelScale: computeLudoDesktopPanelScale(window.innerWidth, window.innerHeight),
      // Realtime emoji reaction bubbles (виж emojiReactions doc коментара
      // при декларацията му по-горе) — суровите startedAt timestamps се
      // подават directno, elapsed се смята в renderPlayerPanelSlot (СЪЩИЯТ
      // pattern като turnElapsedMs, изчислен там спрямо turnStartedAt).
      emojiReactions,
      // Spectator mode (Ludo Spectator Mode Phase 2) — гейтва bottom bar
      // label/emoji visibility (виж renderLudoBottomBar), без да пипа board/
      // pieces/dice/animations rendering-а самия (изцяло reused).
      viewMode: options.viewMode ?? 'player',
      // Viewer-indicator — НИКОГА за spectator-а самия (изрично [] тук,
      // независимо какво евентуално би стигнало в spectatorViewers
      // променливата — сървърът и без друго никога не изпраща
      // ludo_match_spectators до spectator connections, виж index.ts
      // broadcastLudoMatchSpectatorsToParticipants, но local defense-in-depth
      // гейт тук е евтин и explicit).
      spectatorViewers: isSpectator ? [] : spectatorViewers,
      voiceSpeakingProfileIds: voiceSpeakingProfileIds(),
    }
  }

  /** Цвят → профил за зеленото микрофонче: само участник на гласова маса, само реални, неизлезли играчи. */
  function voiceSpeakingProfileIds(): Partial<Record<LudoColor, string>> {
    if (isSpectator || !authoritativeSnapshot || options.isVoiceTable?.() !== true) return {}
    const left = new Set<string>(engineState.leftColors)
    const out: Partial<Record<LudoColor, string>> = {}
    for (const player of authoritativeSnapshot.players) if (!left.has(player.color)) out[player.color] = player.profileId
    return out
  }

  function render(): void {
    if (isDestroyed) return
    options.root.innerHTML = renderLudoGameScreen(currentScreenState())
    applyLudoBoardContent(options.root, currentScreenState())
    if (isEmojiPickerOpen) mountEmojiPicker()
    if (isPhrasePickerOpen) mountPhrasePicker()
    if (showBotTakeoverPopup) mountBotTakeoverPopup()
    if (isGameEndPopupOpen) mountGameEndPopup()
    if (isExitConfirmOpen) mountExitConfirmPopup()
    if (isSettingsPopupOpen) mountSettingsPopup()
    if (isSpectatorViewersPopoverOpen) mountSpectatorViewersPopover()
    wireEvents()
    syncGiftOverlays()
    syncPhraseBubbles()
    try { options.onRendered?.() } catch { /* гласът никога не спира играта */ }
  }

  // Ludo "Настройки" popup (виж task-а "Ludo sound settings") — reuse-ва
  // СЪЩИЯ mount pattern като mountExitConfirmPopup по-горе (backdrop +
  // centered card в modalLayerRoot, pointer-events:auto докато е отворен).
  // Чисто presentation — НЕ пипа turn/dice логика, играта продължава
  // нормално server-side. Toggle кликовете обновяват съответния бутон
  // directno (style + символ), без нужда от пълен re-mount на popup-а.
  function mountSettingsPopup(): void {
    if (modalLayerRoot.querySelector('[data-ludo-settings-backdrop="1"]')) return
    const container = document.createElement('div')
    container.innerHTML = renderLudoSettingsPopup()
    const backdrop = container.firstElementChild
    if (!(backdrop instanceof HTMLElement)) return
    backdrop.style.pointerEvents = 'auto'
    modalLayerRoot.appendChild(backdrop)
    syncModalLayerInteractivity()

    modalLayerRoot.querySelector('[data-ludo-settings-close="1"]')?.addEventListener('click', closeSettingsPopup)
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) closeSettingsPopup()
    })
    modalLayerRoot.querySelectorAll<HTMLButtonElement>('[data-ludo-settings-toggle]').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.getAttribute('data-ludo-settings-toggle')
        const nextEnabled = key === 'gameSounds'
          ? !isLudoGameSoundsEnabled()
          : !isLudoDiceSoundEnabled()
        if (key === 'gameSounds') setLudoGameSoundsEnabled(nextEnabled)
        else if (key === 'dice') setLudoDiceSoundEnabled(nextEnabled)
        const onColor = '#22c55e'
        const offColor = '#ef4444'
        const color = nextEnabled ? onColor : offColor
        button.setAttribute('aria-pressed', nextEnabled ? 'true' : 'false')
        button.style.borderColor = color
        button.style.color = color
        button.style.background = nextEnabled ? 'rgba(34,197,94,0.16)' : 'rgba(239,68,68,0.16)'
        button.innerHTML = nextEnabled ? '&#10003;' : '&#10005;'
      })
    })
  }

  function openSettingsPopup(): void {
    if (isSettingsPopupOpen) return
    isSettingsPopupOpen = true
    mountSettingsPopup()
  }

  function closeSettingsPopup(): void {
    isSettingsPopupOpen = false
    modalLayerRoot.querySelector('[data-ludo-settings-backdrop="1"]')?.remove()
    syncModalLayerInteractivity()
  }

  function mountExitConfirmPopup(): void {
    if (modalLayerRoot.querySelector('[data-ludo-exit-confirm-backdrop="1"]')) return
    const container = document.createElement('div')
    container.innerHTML = renderLudoExitConfirmPopup(authoritativeSnapshot?.stake ?? null, isExitLeavePending)
    const backdrop = container.firstElementChild
    if (backdrop instanceof HTMLElement) {
      backdrop.style.pointerEvents = 'auto'
      modalLayerRoot.appendChild(backdrop)
      syncModalLayerInteractivity()
    }
    modalLayerRoot.querySelector('[data-ludo-exit-confirm-cancel="1"]')?.addEventListener('click', () => {
      if (isExitLeavePending) return
      isExitConfirmOpen = false
      modalLayerRoot.querySelector('[data-ludo-exit-confirm-backdrop="1"]')?.remove()
      syncModalLayerInteractivity()
    })
    modalLayerRoot.querySelector('[data-ludo-exit-confirm-submit="1"]')?.addEventListener('click', () => {
      if (isExitLeavePending) return
      if (options.authoritative?.isInputLocked?.() === true) return // S1Б: кадърът би се изпуснал по затворен сокет
      isExitLeavePending = true
      modalLayerRoot.querySelectorAll<HTMLButtonElement>('[data-ludo-exit-confirm-cancel="1"], [data-ludo-exit-confirm-submit="1"]').forEach((button) => {
        button.disabled = true
      })
      const submit = modalLayerRoot.querySelector<HTMLButtonElement>('[data-ludo-exit-confirm-submit="1"]')
      if (submit) submit.textContent = 'Напускане...'
      requestExit(exitConfirmSource)
    })
  }

  // Вече отворено потвърждение (или напускане в ход / приключила игра) → без второ
  // отваряне и без смяна на `exitConfirmSource` на отвореното.
  function openExitConfirmPopup(source: Extract<LudoLeaveSource, 'back_confirm' | 'exit_confirm'> = 'exit_confirm'): void {
    if (isExitConfirmOpen || isExitLeavePending || engineState.status === 'finished') return
    exitConfirmSource = source
    isExitConfirmOpen = true
    mountExitConfirmPopup()
  }

  /**
   * S1А-2 (D1): системното „Назад“ (popstate) по време на мач. НИКОГА не праща
   * leave_ludo_match директно — за играч само отваря същото потвърждение като бутон „Изход“
   * (src=back_confirm при потвърждение). Връща true, когато историята трябва да
   * се предпази наново (играч); при зрител поведението е непроменено (директен изход,
   * без потвърждение, без guard) и връща false.
   */
  function handleSystemBack(): boolean {
    if (isSpectator) {
      requestExit()
      return false
    }
    // Приключен мач: потвърждение за напускане няма. Ако финалният прозорец още не е показан
    // (мачът е възстановен вече приключен — reload/reconnect), Back го показва: „ОК“ е изричното
    // потвърждение (end_ack). Преди S1А-2 Back напускаше директно, затова без това играчът няма изход.
    // presentGameEndOnce е еднократно — при вече показан/затворен прозорец е no-op.
    if (engineState.status === 'finished') {
      presentGameEndOnce(false)
      return true
    }
    openExitConfirmPopup('back_confirm')
    return true
  }

  function mountGameEndPopup(): void {
    if (modalLayerRoot.querySelector('[data-ludo-game-end-backdrop="1"]')) return
    const container = document.createElement('div')
    // Spectator: никога "ти спечели/загуби" framing, обвързан с borrowed
    // (find-first-non-bot fallback) localColor identity — виж isSpectator
    // doc коментара. Победителят/крайният резултат си остават видими чрез
    // неутрален spectatorWinnerDisplayName текст (виж renderLudoGameEndPopup
    // doc коментара), latestPrizeAmount винаги null за spectator.
    container.innerHTML = renderLudoGameEndPopup(
      !isSpectator && engineState.winnerColor === localColor,
      latestPrizeAmount,
      isSpectator
        ? (engineState.winnerColor !== null ? players[engineState.winnerColor]?.name ?? null : null)
        : (endedWithoutKnownWinner ? null : undefined),
      matchEndedCampaignCredit,
    )
    const backdrop = container.firstElementChild
    if (backdrop instanceof HTMLElement) {
      backdrop.style.pointerEvents = 'auto'
      modalLayerRoot.appendChild(backdrop)
      syncModalLayerInteractivity()
    }
    modalLayerRoot.querySelector('[data-ludo-game-end-dismiss="1"]')?.addEventListener('click', () => {
      isGameEndPopupOpen = false
      // Фаза 7 — popup-ът вече е затворен: никакво закъсняло начисление не
      // бива да го отваря повторно (task spec §5) — спираме bounded retry-я
      // веднага. Самите данни (campaign_unit_ledger) остават записани за
      // бъдещи профилни/наградни изгледи, независимо от тая локална спирка.
      clearCampaignMatchCreditRetryTimer()
      modalLayerRoot.querySelector('[data-ludo-game-end-backdrop="1"]')?.remove()
      syncModalLayerInteractivity()
      if (options.authoritative && authoritativeSnapshot) options.onGameEndAcknowledged?.(authoritativeSnapshot.matchId)
    })
  }

  // Фаза 7 — bounded retry delays, mirror на Белот's
  // CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS (createActiveRoomFlowController.ts)
  // — НЕ infinite polling (task spec §5). След изчерпване на тия 3 опита
  // (~10.5 сек покритие), заявки спират тихо.
  const CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS = [1500, 3000, 6000]

  function clearCampaignMatchCreditRetryTimer(): void {
    if (matchEndedCampaignCreditRetryTimerId !== null) {
      window.clearTimeout(matchEndedCampaignCreditRetryTimerId)
      matchEndedCampaignCreditRetryTimerId = null
    }
  }

  // Targeted DOM patch за ВЕЧЕ mount-натия popup (виж mountGameEndPopup's
  // idempotency guard по-горе — повторно извикване на mountGameEndPopup()
  // НЕ презаписва вече съществуващ backdrop, затова закъсняло начисление,
  // пристигнало СЛЕД първоначалния mount, трябва explicit DOM patch, не
  // пълен re-mount). Ако backdrop-ът вече не съществува (popup затворен,
  // виж dismiss handler-а по-горе), НЕ прави нищо — task spec §5 "не
  // отваряй повторно само заради закъснялото начисление".
  function updateGameEndPopupCampaignUnitLine(): void {
    const backdrop = modalLayerRoot.querySelector('[data-ludo-game-end-backdrop="1"]')
    if (!backdrop) return
    // Defense-in-depth (mirror на renderLudoGameEndPopup.ts's
    // didLocalPlayerWin gate) — targeted patch-ът минава ПОКРАЙ тая
    // функция, затова проверката трябва да се повтори тук explicit:
    // spectator/губещ никога не виждат кампанийна награда, дори ако
    // credit по някаква причина е naличен locally (task spec §8).
    const canShowCampaignUnit = !isSpectator && engineState.winnerColor === localColor
    const newLineHtml = canShowCampaignUnit ? renderLudoCampaignUnitLineHtml(matchEndedCampaignCredit) : ''
    const existingLine = backdrop.querySelector('[data-ludo-campaign-unit-line="1"]')
    if (existingLine) {
      if (newLineHtml === '') existingLine.remove()
      else existingLine.outerHTML = newLineHtml
      return
    }
    if (newLineHtml === '') return
    const anchor = backdrop.querySelector('[data-ludo-prize-line="1"]') ?? backdrop.querySelector('#ludo-game-end-title')
    anchor?.insertAdjacentHTML('afterend', newLineHtml)
  }

  function scheduleCampaignMatchCreditRetry(matchId: string): void {
    if (matchEndedCampaignCreditRetryCount >= CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS.length) return
    const delay = CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS[matchEndedCampaignCreditRetryCount]
    matchEndedCampaignCreditRetryCount += 1
    matchEndedCampaignCreditRetryTimerId = window.setTimeout(() => {
      matchEndedCampaignCreditRetryTimerId = null
      if (matchEndedCampaignCredit !== null) return
      if (isDestroyed || !options.authoritative?.onCampaignMatchCreditRequest) return
      options.authoritative.onCampaignMatchCreditRequest(matchId)
      scheduleCampaignMatchCreditRetry(matchId)
    }, delay)
  }

  // Фаза 7 — изпраща request_campaign_match_credit за ТОЗИ мач ЕДНОКРАТНО
  // (matchEndedCampaignCreditRequested guard), само за реални участници
  // (spectator never залага/печели — виж renderLudoGameEndPopup.ts
  // prizeLine gate-а за established прецедента). Ботове/temp
  // профили/ineligible се филтрират СЪРВЪРНО (isProfileEligibleForGameCredit,
  // campaignCreditStore.ts) — тук просто няма допълнителна проверка,
  // защото local player, който вижда popup-а, по дефиниция е реален
  // (автентикиран) участник.
  function requestCampaignMatchCreditForThisMatch(): void {
    if (isSpectator || matchEndedCampaignCreditRequested) return
    if (!options.authoritative || !authoritativeSnapshot) return
    const onRequest = options.authoritative.onCampaignMatchCreditRequest
    if (!onRequest) return
    matchEndedCampaignCreditRequested = true
    const matchId = authoritativeSnapshot.matchId
    onRequest(matchId)
    scheduleCampaignMatchCreditRetry(matchId)
  }

  // Фаза 7 — получен отговор от campaign_match_credit_result (виж
  // createLobbyFlowController.ts dispatch-а). matchId guard-ът отхвърля
  // закъснял отговор за ПРЕДИШЕН match instance (defense-in-depth —
  // практически всеки Ludo мач вече получава фрешен controller instance,
  // виж matchEndedCampaignCredit декларацията по-горе, но guard-ът пази
  // срещу теоретичен race ПРЕДИ destroy() да е изчистил timer-а). `credit:
  // null` се третира идентично на "нищо ново" — НЕ null-ва вече получена
  // стойност (mirror на latestPrizeAmount's established защита).
  function applyCampaignMatchCreditResult(matchId: string, credit: CampaignMatchCreditSnapshot | null): void {
    if (!options.authoritative || matchId !== authoritativeSnapshot?.matchId) return
    if (credit === null) return
    matchEndedCampaignCredit = credit
    clearCampaignMatchCreditRetryTimer()
    if (isGameEndPopupOpen) updateGameEndPopupCampaignUnitLine()
  }

  function presentGameEndOnce(playSound = false): void {
    if (hasPresentedGameEnd || engineState.status !== 'finished' || (engineState.winnerColor === null && !endedWithoutKnownWinner)) return
    hasPresentedGameEnd = true
    if (playSound) playLudoEndGameSound()
    isGameEndPopupOpen = true
    isExitConfirmOpen = false
    isExitLeavePending = false
    isEmojiPickerOpen = false
    isPhrasePickerOpen = false
    document.removeEventListener('click', handlePhrasePickerOutsideClick, { capture: true })
    isSettingsPopupOpen = false
    isSpectatorViewersPopoverOpen = false
    modalLayerRoot.replaceChildren()
    syncModalLayerInteractivity()
    clearScheduledTimers()
    requestCampaignMatchCreditForThisMatch()
    showBotTakeoverPopup = false
    render()
  }

  // Realtime emoji picker (виж task-а "Ludo emoji" §2/§3) — reuse-ва
  // СЪЩИЯ animated-emoji каталог/asset URL-и/id scheme като активна игра
  // Белот (renderLudoEmojiPickerHtml в renderLudoBottomBar.ts). За разлика
  // от exit-confirm/game-end popup-ите, ТОВА НЕ е full-screen blocking
  // modal — лек floating panel, който не бива да пречи на dice/board
  // кликове извън себе си (виж task-а §6 "да не блокира dice click").
  // Затова explicit НЕ минава през syncModalLayerInteractivity() (която
  // прави ЦЕЛИЯ viewport-size modalLayerRoot pointer-events:auto само защото
  // childElementCount>0) — вместо това panel-ът сам носи pointer-events:auto,
  // modalLayerRoot остава pointer-events:none наоколо него.
  function mountEmojiPicker(): void {
    if (modalLayerRoot.querySelector('[data-ludo-emoji-picker="1"]')) return
    const container = document.createElement('div')
    container.innerHTML = renderLudoEmojiPickerHtml()
    const panel = container.firstElementChild
    if (!(panel instanceof HTMLElement)) return
    panel.style.pointerEvents = 'auto'
    modalLayerRoot.appendChild(panel)
    panel.querySelectorAll<HTMLButtonElement>('[data-ludo-emoji-pick]').forEach((button) => {
      button.addEventListener('click', () => {
        const emojiId = button.getAttribute('data-ludo-emoji-pick')
        if (!emojiId) return
        closeEmojiPicker()
        if (options.authoritative && authoritativeSnapshot) {
          options.authoritative.onEmojiReactionSend?.(authoritativeSnapshot.matchId, emojiId)
        } else {
          // Non-authoritative dev/manual harness (виж task-а т.21 doc
          // коментара при LudoFlowControllerOptions.initialState) — няма
          // сървър да echo-не обратно, затова local preview directno тук
          // (не production multiplayer път, единствения начин изобщо да се
          // тества презентацията без реален match).
          addEmojiReaction(localColor, emojiId)
        }
      })
    })
    document.addEventListener('click', handleEmojiPickerOutsideClick, { capture: true })
  }

  function closeEmojiPicker(): void {
    isEmojiPickerOpen = false
    modalLayerRoot.querySelector('[data-ludo-emoji-picker="1"]')?.remove()
    document.removeEventListener('click', handleEmojiPickerOutsideClick, { capture: true })
  }

  function handleEmojiPickerOutsideClick(event: MouseEvent): void {
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('[data-ludo-emoji-picker="1"]') || target.closest('[data-ludo-emoji-button="1"]')) return
    closeEmojiPicker()
  }

  // Панелът с готови фрази — същото поведение като Белот
  // (syncPhrasePickerPanel/closeReactionPickersOnOutsideClick): бутонът
  // toggle-ва, изборът на фраза изпраща и затваря, клик извън панела го
  // затваря, отварянето му затваря emoji панела (и обратно — чрез outside
  // click handler-ите), при промяна на layout-а панелът се пресъздава. Като
  // emoji picker-а е лек floating panel в modalLayerRoot (pointer-events:auto
  // само върху себе си), не блокира зара/дъската.
  function mountPhrasePicker(): void {
    const existing = modalLayerRoot.querySelector('[data-ludo-phrase-picker="1"]')
    if (existing && existing.getAttribute('data-reaction-ui-scale') === getLudoPhrasePickerLayout().key) return
    existing?.remove()
    const container = document.createElement('div')
    container.innerHTML = renderLudoPhrasePickerHtml()
    const panel = container.firstElementChild
    if (!(panel instanceof HTMLElement)) return
    panel.style.pointerEvents = 'auto'
    modalLayerRoot.appendChild(panel)
    panel.querySelectorAll<HTMLButtonElement>('[data-ludo-phrase-pick]').forEach((button) => {
      button.addEventListener('click', () => {
        const phraseId = button.getAttribute('data-ludo-phrase-pick')
        if (!phraseId) return
        closePhrasePicker()
        if (options.authoritative && authoritativeSnapshot) {
          options.authoritative.onPhraseReactionSend?.(authoritativeSnapshot.matchId, phraseId)
        } else {
          // Non-authoritative dev harness — няма сървър за echo (mirror на
          // emoji picker-а по-горе).
          addPhraseReaction(localColor, phraseId)
        }
      })
    })
    document.addEventListener('click', handlePhrasePickerOutsideClick, { capture: true })
  }

  function closePhrasePicker(): void {
    isPhrasePickerOpen = false
    modalLayerRoot.querySelector('[data-ludo-phrase-picker="1"]')?.remove()
    document.removeEventListener('click', handlePhrasePickerOutsideClick, { capture: true })
  }

  function handlePhrasePickerOutsideClick(event: MouseEvent): void {
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('[data-ludo-phrase-picker="1"]') || target.closest('[data-ludo-phrase-button="1"]')) return
    closePhrasePicker()
  }

  // Viewer-indicator popover ("наднича във вашата игра") — лек floating
  // panel, mirror на mountEmojiPicker/closeEmojiPicker/
  // handleEmojiPickerOutsideClick точно над тук (НЕ full-screen blocking
  // modal — explicit НЕ минава през syncModalLayerInteractivity(), панелът
  // сам носи pointer-events:auto). Remove-then-remount (не early-return guard
  // като mountEmojiPicker) — списъкът трябва да остане live-обновяван, ако
  // popover-ът е отворен точно когато membership-ът се промени (виж task-а
  // "Membership да се обновява live").
  function mountSpectatorViewersPopover(): void {
    modalLayerRoot.querySelector('[data-ludo-spectator-viewers-popover="1"]')?.remove()
    const container = document.createElement('div')
    container.innerHTML = renderLudoSpectatorViewersPopoverHtml(spectatorViewers, isPhoneLayoutViewport())
    const panel = container.firstElementChild
    if (!(panel instanceof HTMLElement)) return
    panel.style.pointerEvents = 'auto'
    modalLayerRoot.appendChild(panel)
    document.addEventListener('click', handleSpectatorViewersPopoverOutsideClick, { capture: true })
  }

  function closeSpectatorViewersPopover(): void {
    isSpectatorViewersPopoverOpen = false
    modalLayerRoot.querySelector('[data-ludo-spectator-viewers-popover="1"]')?.remove()
    document.removeEventListener('click', handleSpectatorViewersPopoverOutsideClick, { capture: true })
  }

  function handleSpectatorViewersPopoverOutsideClick(event: MouseEvent): void {
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('[data-ludo-spectator-viewers-popover="1"]') || target.closest('[data-ludo-spectator-viewer-icon="1"]')) return
    closeSpectatorViewersPopover()
  }

  // Bot-takeover popup (т.15) — reuse-ва Belot-овия УХ pattern (scrim +
  // centered card + съобщение + dismiss бутон), но е НОВ, Ludo-local
  // компонент (renderLudoBotTakeoverPopup.ts), не import от Belot код (виж
  // audit-а — Belot popup-ите са private closures, тясно обвързани със
  // Seat/RoomBiddingSnapshot типове, не safe за directen import).
  function mountBotTakeoverPopup(): void {
    // Dice flight/landed overlay-ят живее на document.body с по-висок
    // z-index от Ludo overlay root-а (виж playLudoDiceFlightOverlay.ts —
    // нарочно, за да лети зарчето над дъската), затова popup-ът (mount-нат
    // ВЪТРЕ в options.root) не може да го покрие само чрез собствения си
    // z-index — родителският stacking context на options.root е ограничен
    // отвън. Скриваме dice overlay-a визуално (не unmount — animation
    // lifecycle-ът остава недокоснат), докато popup-ът стои отворен. Same
    // root cause и fix за capture impact/flight overlay-ите (виж
    // areGameplayOverlaysHiddenForPopup doc коментара по-горе — реален
    // browser regression test потвърди explosion burst и victim flight
    // пробиваха над popup-a преди този флаг).
    diceResultOverlay.setHidden(true)
    areGameplayOverlaysHiddenForPopup = true
    if (modalLayerRoot.querySelector('[data-ludo-bot-takeover-backdrop="1"]')) return
    const container = document.createElement('div')
    container.innerHTML = renderLudoBotTakeoverPopup()
    const backdrop = container.firstElementChild
    if (backdrop instanceof HTMLElement) {
      backdrop.style.pointerEvents = 'auto'
      modalLayerRoot.appendChild(backdrop)
      syncModalLayerInteractivity()
    }
    modalLayerRoot.querySelector('[data-ludo-bot-takeover-dismiss="1"]')?.addEventListener('click', () => {
      if (options.authoritative && authoritativeSnapshot) {
        if (options.authoritative.isInputLocked?.() === true) return // S1Б: никога автоматично/по затворен сокет; само изричен клик при синхронизация
        const button = modalLayerRoot.querySelector<HTMLButtonElement>('[data-ludo-bot-takeover-dismiss="1"]')
        if (button?.disabled) return
        if (button) {
          button.disabled = true
          button.textContent = 'Изчакай...'
        }
        options.authoritative.onReclaimRequest(authoritativeSnapshot.matchId, authoritativeRevision)
        return
      }
      // "ВЪРНИ СЕ" (виж task-а — преди беше "Разбрах", чисто dismiss без
      // ефект). Popup lifecycle-ът (hide/close/overlay unhide) остава
      // напълно същият, независимо дали bot-ът в момента действа —
      // reclaim-ът самият е безопасно guard-нат вътре в
      // scheduleNextDeadline() (виж pendingHumanReclaimColor doc коментара),
      // затова тук просто маркираме заявката безусловно.
      pendingHumanReclaimColor = localColor
      showBotTakeoverPopup = false
      diceResultOverlay.setHidden(false)
      areGameplayOverlaysHiddenForPopup = false
      const el = modalLayerRoot.querySelector('[data-ludo-bot-takeover-backdrop="1"]')
      el?.remove()
      syncModalLayerInteractivity()
      // Ако В МОМЕНТА на click-а няма активна bot анимация И local color-ът
      // реално чака нов waiting_for_roll decision (bot think-delay timer-ът
      // все още не е изстрелял действие), safe boundary-то вече е тук —
      // scheduleNextDeadline() веднага consume-ва pendingHumanReclaimColor-а
      // и въоръжава нормалния 10s human roll timer, вместо да чакаме bot
      // think-delay-a/следващия turn cycle. Ако bot вече действа
      // (isAnimatingMove/isDiceRolling), тази проверка е false — reclaim-ът
      // остава pending, приложен автоматично при следващия
      // scheduleNextDeadline() call (след като текущото bot действие
      // приключи безопасно).
      if (
        !isAnimatingMove &&
        !isDiceRolling &&
        engineState.activeColor === localColor &&
        engineState.turnPhase === 'waiting_for_roll'
      ) {
        scheduleNextDeadline()
      }
      render()
    })
  }

  function wireEvents(): void {
    options.root.querySelector('[data-ludo-exit-button="1"]')?.addEventListener('click', () => {
      // Spectator "Назад" — директен requestExit(), без confirm/forfeit
      // popup (spectator никога не е заложил/участвал, няма какво да
      // "напусне" в participant смисъл — виж task-а т.5).
      if (isSpectator) requestExit()
      else openExitConfirmPopup()
    })

    options.root.querySelector('[data-ludo-settings-button="1"]')?.addEventListener('click', () => {
      openSettingsPopup()
    })

    // Viewer-indicator icon click — toggle popover (виж task-а "При
    // натискане... отвори малък popup"). Иконата се рендира ЕДИНСТВЕНО
    // когато spectatorViewers.length>0 (виж renderLudoSpectatorViewerIcon в
    // renderLudoGameScreen.ts), затова тук просто toggle-ваме flag-а — няма
    // риск от clickable, но невидим елемент.
    options.root.querySelector('[data-ludo-spectator-viewer-icon="1"]')?.addEventListener('click', () => {
      if (isSpectatorViewersPopoverOpen) {
        closeSpectatorViewersPopover()
      } else {
        isSpectatorViewersPopoverOpen = true
      }
      render()
    })

    // Gift icon click (виж task-а "Ludo подаръци") — иконата се рендира
    // ЕДИНСТВЕНО за други (не-local) participants (виж renderLudoGameScreen.
    // ts::renderPlayerPanelSlot giftIcon gate-а), но giftPickerModal===null
    // gate-ът тук е допълнителна defense-in-depth (никога не съществува в
    // non-authoritative dev harness/spectator режим — виж декларацията му).
    // querySelectorAll, не querySelector — до 3 опонента могат да имат
    // иконата едновременно (4-player match).
    options.root.querySelectorAll<HTMLElement>('[data-ludo-gift-icon]').forEach((iconEl) => {
      iconEl.addEventListener('click', () => {
        if (giftPickerModal === null || !authoritativeSnapshot) return
        const color = iconEl.getAttribute('data-ludo-gift-icon') as LudoColor | null
        if (!color) return
        const recipient = authoritativeSnapshot.players.find((player) => player.color === color)
        if (!recipient) return
        openGiftPickerWithPrecheck(color, recipient.profileId, recipient.displayName)
      })
    })

    // Avatar click -> reuse на съществуващия Belot/lobby profile popup (виж
    // task-а "Ludo profile popup integration"). Атрибутът се рендира
    // ЕДИНСТВЕНО за реален, друг participant (виж renderLudoGameScreen.ts::
    // isAvatarClickable) — never за local player, non-participant ("Не
    // участва") slot, ИЛИ докато dice control-ът заема тая позиция (dice
    // control branch-ът в renderLudoPlayerPanel.ts никога не рендира тоя
    // атрибут — mutually exclusive branches, виж §6 в task-а). profileId се
    // resolve-ва тук, при click-а, от authoritativeSnapshot.players (same
    // established pattern като gift icon-а по-горе) — никога от DOM данни.
    // options.authoritative?.onOpenProfile е недефиниран в non-authoritative
    // dev harness режим (mirror на onGiftSend/onEmojiReactionSend) — тогава
    // querySelectorAll намира 0 елемента и без друго (isAvatarClickable
    // изисква authoritative players state), но проверката тук е explicit
    // defense-in-depth.
    options.root.querySelectorAll<HTMLElement>('[data-ludo-avatar-clickable]').forEach((avatarEl) => {
      avatarEl.addEventListener('click', () => {
        if (!options.authoritative?.onOpenProfile || !authoritativeSnapshot) return
        const color = avatarEl.getAttribute('data-ludo-avatar-clickable') as LudoColor | null
        if (!color) return
        const target = authoritativeSnapshot.players.find((player) => player.color === color)
        if (!target) return
        options.authoritative.onOpenProfile(target.profileId, target.displayName)
      })
    })

    options.root.querySelector('[data-ludo-dice-roll-button="1"]')?.addEventListener('click', () => {
      // isRollAlreadyInitiated guard-ва срещу double roll/double click (виж
      // task-а) — проверен ПЪРВО, синхронно, независимо от DOM timing (виж
      // декларацията му по-горе за пълния rationale).
      if (options.authoritative && authoritativeSnapshot) {
        if (options.authoritative.isInputLocked?.() === true) return // S1Б: входът е заключен до потвърдена синхронизация
        if (isRollAlreadyInitiated) return
        // Optimistic: скрий зара+стрелките ВЕДНАГА, покажи аватара, преди
        // мрежовият request изобщо да е тръгнал — не чакай server response/
        // flight animation (виж task-а). Летящият зар towards центъра
        // остава напълно недокоснат — той стартира по-късно, в
        // presentAuthoritativeRoll, когато реалният dice_accepted event
        // пристигне.
        isRollAlreadyInitiated = true
        render()
        options.authoritative.onRollRequest(authoritativeSnapshot.matchId, authoritativeRevision)
      } else {
        void handleHumanRollClick()
      }
    })

    options.root.querySelector('[data-ludo-emoji-button="1"]')?.addEventListener('click', () => {
      if (isEmojiPickerOpen) { closeEmojiPicker(); return }
      isEmojiPickerOpen = true
      mountEmojiPicker()
    })

    options.root.querySelector('[data-ludo-phrase-button="1"]')?.addEventListener('click', () => {
      if (isPhrasePickerOpen) { closePhrasePicker(); return }
      isPhrasePickerOpen = true
      mountPhrasePicker()
    })

    options.root.querySelectorAll<HTMLElement>('[data-ludo-piece-selectable="1"]').forEach((el) => {
      el.addEventListener('click', () => {
        const pieceId = el.getAttribute('data-ludo-piece') as LudoPieceId | null
        if (!pieceId) return
        if (options.authoritative && authoritativeSnapshot) {
          if (options.authoritative.isInputLocked?.() === true) return // S1Б
          const slot = ludoUiPieceIdToSlot(pieceId)
          options.authoritative.onMoveRequest(authoritativeSnapshot.matchId, authoritativeRevision, slot)
        } else {
          void handleHumanPieceClick(pieceId)
        }
      })
    })

    window.addEventListener('resize', handleResize)
  }

  function requestExit(source?: Extract<LudoLeaveSource, 'back_confirm' | 'exit_confirm'>): void {
    options.onExit(authoritativeSnapshot?.matchId, source)
  }

  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  function handleResize(): void {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      // Layout-ът (и с него board центърът) се измества при resize —
      // "кацналото" зарче е position:fixed на замразени viewport
      // координати, затова вече не би стояло подравнено с новия board
      // център. По-просто и коректно да изчезне, отколкото да остане
      // визуално разминато до следващото хвърляне. Deadline-ите НЕ се
      // пипат тук (т.18: rerender/resize не бива да ги ресетва).
      diceResultOverlay.clearLanded()
      activeMoveOverlayCancel?.()
      activeMoveOverlayCancel = null
      render()
    }, 120)
  }

  // ==================== TIMERS / DEADLINE SCHEDULING ====================

  let pendingTimeoutHandle: ReturnType<typeof setTimeout> | null = null
  let pendingBotHandle: ReturnType<typeof setTimeout> | null = null

  function clearScheduledTimers(): void {
    if (pendingTimeoutHandle) {
      clearTimeout(pendingTimeoutHandle)
      pendingTimeoutHandle = null
    }
    if (pendingBotHandle) {
      clearTimeout(pendingBotHandle)
      pendingBotHandle = null
    }
  }

  // Извиква се СЛЕД всяка engine мутация, която потенциално сменя
  // turnPhase/activeColor — преизчислява orchestrator deadline state-а и
  // програмира точно ЕДИН нов timeout (roll timeout / move timeout / bot
  // think delay), guard-нат с turnVersion за stale защита (т.18/TIMER10).
  // Никога не се извиква посред анимация (isAnimatingMove) — timers пазят
  // interaction lock-а indirectно, защото UI бутоните вече са disabled там.
  function scheduleNextDeadline(): void {
    clearScheduledTimers()

    // "ВЪРНИ СЕ" reclaim — приложен ТУК, защото scheduleNextDeadline() се
    // вика ВИНАГИ на вече завършен state transition (никога по средата на
    // roll flight/route animation/capture sequence — виж
    // pendingHumanReclaimColor doc коментара по-горе). Explicit guard-нато
    // с turnPhase==='waiting_for_roll': ако pending reclaim-ът съвпада с
    // текущия activeColor, НО той вече е насред awaiting_move_selection
    // (bot вече е хвърлил зара за този turn и still trябва да избере ход),
    // изчакваме — reclaim-ът остава pending до следващия waiting_for_roll
    // за същия цвят (следващия full turn cycle), за да не прекъснем bot's
    // вече-стартиран roll->move sequence по средата.
    if (
      pendingHumanReclaimColor !== null &&
      pendingHumanReclaimColor === engineState.activeColor &&
      engineState.turnPhase === 'waiting_for_roll'
    ) {
      orchestrator = resumeLudoHumanControl(orchestrator, pendingHumanReclaimColor)
      pendingHumanReclaimColor = null
    }

    const now = Date.now()
    orchestrator = computeLudoDeadlineStateForPhase(
      orchestrator,
      engineState.turnPhase,
      engineState.activeColor,
      engineState.turnVersion,
      now,
    )
    turnStartedAt = now

    const isBotTurn = orchestrator.botControlledColors.has(engineState.activeColor)
    if (isBotTurn) {
      if (engineState.turnPhase === 'waiting_for_roll' || engineState.turnPhase === 'awaiting_move_selection') {
        const registeredTurnVersion = engineState.turnVersion
        pendingBotHandle = setTimeout(() => {
          if (!isLudoDeadlineStillValid(orchestrator, registeredTurnVersion)) return
          void performBotTurnStep()
        }, LUDO_BOT_THINK_DELAY_MS)
      }
      return
    }

    if (orchestrator.rollDeadlineAt !== null) {
      const registeredTurnVersion = engineState.turnVersion
      pendingTimeoutHandle = setTimeout(() => {
        if (!isLudoDeadlineStillValid(orchestrator, registeredTurnVersion)) return
        void handleRollTimeout()
      }, LUDO_ROLL_TIMEOUT_MS)
    } else if (orchestrator.moveDeadlineAt !== null) {
      const registeredTurnVersion = engineState.turnVersion
      pendingTimeoutHandle = setTimeout(() => {
        if (!isLudoDeadlineStillValid(orchestrator, registeredTurnVersion)) return
        void handleMoveTimeout()
      }, LUDO_MOVE_TIMEOUT_MS)
    }
  }

  // Roll timeout (т.13): системата хвърля зара ВМЕСТО human-а — НЕ bot
  // takeover, местото просто auto-roll-ва през СЪЩИЯ dispatch път.
  async function handleRollTimeout(): Promise<void> {
    if (isAnimatingMove) return
    await performRollSequence(engineState.activeColor)
  }

  // Move timeout (т.14): BOT TAKEOVER — местото се маркира bot-controlled
  // (sticky), после веднага bot избира и изпълнява ход.
  //
  // Timer/orchestrator state isolation fix (виж task-а): преди тази поправка
  // тук се викаше directно render() след markLudoColorBotControlled, БЕЗ
  // scheduleNextDeadline() между тях — turnStartedAt оставаше stale (все
  // още сочещ към момента, в който 15s human move deadline-ът стартира,
  // ~15s назад), докато currentTurnCountdownMs() вече computed 700ms
  // (LUDO_BOT_THINK_DELAY_MS, защото botControlledColors вече включва
  // color-а). clampedTurnDelayMs(~15000, 700) clamp-ва до 700, значи
  // animation-delay излизаше -700ms спрямо duration:700ms — invalid
  // "stale elapsed vs нов кратък duration" combination (leakage concept от
  // task-а т.2/т.6), макар да не е директно visible зад popup-a. Затова
  // scheduleNextDeadline() ТРЯБВА да се извика ПРЕДИ render() тук — same
  // fix принцип като performRollSequence/performMoveSequence/advanceTurn
  // (виж техните коментари за пълния timer-sync rationale) — тя
  // преизчислява turnStartedAt=now за НОВАТА (bot-controlled) фаза, преди
  // DOM-ът да покаже каквото и да е countdown state за нея.
  async function handleMoveTimeout(): Promise<void> {
    if (isAnimatingMove) return
    const color = engineState.activeColor
    orchestrator = markLudoColorBotControlled(orchestrator, color)
    showBotTakeoverPopup = true
    scheduleNextDeadline()
    render()
    await performBotMoveForCurrentPhase()
  }

  // ==================== HUMAN INPUT ====================

  async function handleHumanRollClick(): Promise<void> {
    if (engineState.turnPhase !== 'waiting_for_roll' || isAnimatingMove) return
    if (orchestrator.botControlledColors.has(engineState.activeColor)) return
    clearScheduledTimers()
    await performRollSequence(engineState.activeColor)
  }

  async function handleHumanPieceClick(pieceId: LudoPieceId): Promise<void> {
    if (isAnimatingMove) return
    if (engineState.turnPhase !== 'awaiting_move_selection') return
    if (orchestrator.botControlledColors.has(engineState.activeColor)) return
    clearScheduledTimers()
    const slot = ludoUiPieceIdToSlot(pieceId)
    await performMoveSequence(engineState.activeColor, slot)
  }

  // ==================== BOT TURN ORCHESTRATION (т.16/17) ====================

  // Изпълнява ЕДНА bot стъпка спрямо ТЕКУЩАТА engine фаза — roll ако чакаме
  // roll, move ако вече има legal moves. Викана от bot think-delay timer-а
  // (scheduleNextDeadline) при нормален bot ход, и рекурсивно продължава
  // сама себе си чрез render()->scheduleNextDeadline() цикъла за extra
  // rolls (Phase 3B: handleTurnAdvanced в reducer-а вече МОЖЕ да остави
  // activeColor същия, ако pendingExtraRoll е true — advanceTurn() пак
  // вика scheduleNextDeadline(), който за bot-controlled цвят пак
  // програмира performBotTurnStep() след LUDO_BOT_THINK_DELAY_MS, затова
  // bot-ът естествено продължава да хвърля/мести без никаква допълнителна
  // логика тук).
  async function performBotTurnStep(): Promise<void> {
    if (isAnimatingMove) return
    const color = engineState.activeColor
    if (!orchestrator.botControlledColors.has(color)) return

    if (engineState.turnPhase === 'waiting_for_roll') {
      await performRollSequence(color)
      return
    }
    if (engineState.turnPhase === 'awaiting_move_selection') {
      await performBotMoveForCurrentPhase()
    }
  }

  async function performBotMoveForCurrentPhase(): Promise<void> {
    if (engineState.turnPhase !== 'awaiting_move_selection') return
    const move = pickLudoBotMove(engineState.legalMoves)
    if (!move) return
    await performMoveSequence(move.color, move.slot)
  }

  // ==================== SHARED ROLL/MOVE SEQUENCES ====================
  // Извиквани еднакво от human click, roll timeout auto-roll, и bot turn
  // orchestration — никаква разлика в game-rule пътя (т.16/17: bot и human
  // dispatch-ват СЪЩИТЕ actions, engine-ът не различава origin-а им).

  async function performRollSequence(rollingColor: LudoColor): Promise<void> {
    // Origin resolution е ЕДИНЕН за трите roll source-а (manual human click,
    // roll-timeout auto-roll, bot auto-roll) — всичките минават през тази
    // функция и всичките резолват origin-а по ЦВЯТ, не по "дали е local
    // player" (виж task-а — старата версия ползваше data-ludo-dice-roll-
    // button="1", който съществува САМО за local rollable launcher-а, затова
    // bot/друг играч roll-ваше видимо "телепортиран" в центъра). data-ludo-
    // dice-anchor="${color}" (renderLudoPlayerPanel/renderLudoDiceControl)
    // е стабилен, винаги-налично DOM marker за ВСЕКИ цвят — реалната avatar/
    // dice зона в player card-а, вече завъртяна спрямо viewer perspective
    // (renderLudoGameScreen viewerColorAt/renderPlayerPanelSlot), затова
    // origin автоматично излиза правилен и при различен local color.
    const triggerEl = options.root.querySelector<HTMLElement>(`[data-ludo-dice-anchor="${rollingColor}"]`)
    const centerEl = options.root.querySelector<HTMLElement>('[data-ludo-board-center="1"]')
    const boardGridEl = options.root.querySelector<HTMLElement>('[data-ludo-board="1"]')
    if (!centerEl || !boardGridEl) return
    // Defensive fallback само ако anchor елементът реално липсва в DOM-а
    // (не би трябвало да се случи — всеки цвят винаги рендира анкора си) —
    // пада назад към центъра, за да остане flight анимацията видима дори
    // в неочакван edge case, вместо throw.
    const fromRect = (triggerEl ?? centerEl).getBoundingClientRect()
    const toRect = centerEl.getBoundingClientRect()
    const boardGridWidthPx = boardGridEl.getBoundingClientRect().width

    const rollStarted = dispatch({
      type: 'ROLL_STARTED',
      color: rollingColor,
      expectedTurnVersion: engineState.turnVersion,
    })
    if (rollStarted.state.turnPhase !== 'rolling') return

    diceResultOverlay.clearLanded()
    isDiceRolling = true
    render()

    const result = rollLudoMockDiceResult()
    await diceResultOverlay.playFlight({ fromRect, toRect, boardGridWidthPx, result })

    const rollResolved = dispatch({
      type: 'ROLL_RESOLVED',
      color: rollingColor,
      value: result,
      expectedTurnVersion: engineState.turnVersion,
    })

    isDiceRolling = false

    if (rollResolved.state.turnPhase === 'turn_complete') {
      advanceTurn()
      return
    }
    // ВАЖНО (виж task-а — timer sync bug fix): scheduleNextDeadline() ТРЯБВА
    // да се извика ПРЕДИ render() тук, не след. scheduleNextDeadline()
    // задава turnStartedAt=now за НОВАТА фаза (awaiting_move_selection,
    // moveDeadlineAt=now+15000) — ако render() се случи първо (старият ред),
    // countdown fill/ring-ът се render-ва с turnElapsedMs, изчислен спрямо
    // СТАРИЯ turnStartedAt (все още от waiting_for_roll фазата, отпреди roll
    // click-а + flight-а), затова CSS animation-delay излиза грешно голям —
    // visual timer стартира от "средата" и после изтича реално-time рано
    // спрямо истинския 15s moveDeadlineAt (setTimeout-ът остава коректен,
    // само presentation-ът е разминат). Няма следващ render() до
    // move-timeout/piece click, затова тази единствена грешка остава
    // видима за цялата продължителност на countdown-а.
    scheduleNextDeadline()
    render()
  }

  async function performMoveSequence(color: LudoColor, slot: LudoPieceSlot): Promise<void> {
    const move = engineState.legalMoves.find((m) => m.color === color && m.slot === slot)
    if (!move) return

    const pieceId = `${color}-${slot}` as LudoPieceId
    const movingPieceBefore = engineState.pieces.find((p) => p.color === color && p.slot === slot)
    if (!movingPieceBefore) return
    const fromCellId = ludoEnginePositionToCellId(movingPieceBefore.position, color)
    const targetCellId = ludoEnginePositionToCellId(move.targetPosition, color)
    const sourcePieceEl = options.root.querySelector<HTMLElement>(
      `[data-ludo-piece="${pieceId}"], [data-ludo-piece-group~="${pieceId}"]`,
    )
    const sourceCellEl = options.root.querySelector<HTMLElement>(`[data-ludo-cell-pieces="${fromCellId}"]`)
    const targetCellEl = options.root.querySelector<HTMLElement>(`[data-ludo-cell-pieces="${targetCellId}"]`)
    const sourcePieceRect = sourcePieceEl?.getBoundingClientRect()
    const sourceCellRect = sourceCellEl?.getBoundingClientRect()
    const targetCellRect = targetCellEl?.getBoundingClientRect()
    const sourceIsHome = parseLudoCellId(fromCellId).kind === 'home'
    const boardPieceSizePx = Math.min(30, (targetCellRect?.width ?? sourceCellRect?.width ?? 38) * 0.8) * LUDO_BOARD_PAWN_SCALE
    const pieceSizePx = sourceIsHome ? boardPieceSizePx : (sourcePieceRect?.width ?? boardPieceSizePx)

    isAnimatingMove = true
    clearScheduledTimers()

    const moveResult = dispatch({ type: 'MOVE_REQUESTED', color, slot, expectedTurnVersion: engineState.turnVersion })
    const isGameWinningMove = moveResult.state.status === 'finished' && moveResult.state.winnerColor === color
    const capturedEvent = moveResult.events.find((e) => e.type === 'pieces_captured')
    const capturedPieceIds = capturedEvent && capturedEvent.type === 'pieces_captured' ? capturedEvent.capturedPieceIds : []

    // Phase 3B (виж task-а т.12): buildLudoMoveRoute вече покрива И четирите
    // canonical прехода (home->track/track->track/track->finish/finish->
    // finish, виж board/ludoMoveRoute.ts) — вече няма нужда от отделен
    // early-return за "target.kind !== 'track'" (Phase 3A special case);
    // route loop-ът по-долу работи еднакво за всички.
    // Capture presentation buffer (виж task-а и коментара при
    // captureVictimOverrides по-горе): engine-ът вече е resolve-нал
    // captured victims в home-а им (dispatch по-горе е МОМЕНТАЛЕН), но
    // визуално те трябва да останат на target клетката ЦЯЛОТО време, докато
    // attacker-ът извървява route-а до нея — попълваме override-а ПРЕДИ
    // route loop-а изобщо да стартира, за да не изчезнат victims-ите на
    // самия ПЪРВИ render() кадър от анимацията.
    if (capturedPieceIds.length > 0) {
      captureVictimOverrides = createLudoCaptureVictimOverrides(capturedPieceIds, targetCellId, captureVictimOverrides)
    }

    const route = buildLudoMoveRoute(fromCellId, targetCellId)
    suppressedPieceIds.add(pieceId)
    render()
    const moveOverlay = playLudoMoveRouteOverlay({
      root: options.root,
      pieceId,
      fromCellId,
      route,
      pieceSizePx,
      initiallyHidden: areGameplayOverlaysHiddenForPopup,
      isGameWinningMove,
      isLeavingBase: sourceIsHome,
    })
    activeMoveOverlayCancel = moveOverlay.cancel
    await moveOverlay.finished
    activeMoveOverlayCancel = null
    if (isDestroyed) return
    suppressedPieceIds.delete(pieceId)
    render()

    // Attacker-ът вече е визуално пристигнал на target клетката (route
    // loop-ът завърши) — чак СЕГА следва impact/capture анимацията. Victims
    // все още стоят на target-а (captureVictimOverrides по-горе), точно
    // както изисква task-а: "attacker reaches target → collision/capture →
    // victim flies home", не обратно.
    if (capturedPieceIds.length > 0) {
      await animateCapture(capturedPieceIds)
      if (isDestroyed) return
      // Impact анимацията приключи — маха се presentation override-ът за
      // ТОЧНО тези victim id-та (не целия map — defensive за евентуален
      // бъдещ overlapping capture, макар Phase 3A да няма такъв сценарий).
      // Следващият render() вече показва canonical home позициите directno
      // от engineState.pieces.
      captureVictimOverrides = clearLudoCaptureVictimOverrides(capturedPieceIds, captureVictimOverrides)
    }

    diceResultOverlay.clearLanded()
    activeMoveOverlayCancel = null
    suppressedPieceIds.delete(pieceId)
    isAnimatingMove = false
    render()

    if (isGameWinningMove) {
      presentGameEndOnce()
      return
    }

    advanceTurn()
  }

  // Impact момент — извиква се ЕДИНСТВЕНО след attacker-ът вече е визуално
  // пристигнал на target клетката (виж call site-а в performMoveSequence).
  // Sequence (виж task-а): shake (impact индикация, reuse на съществуващия
  // ludo-piece-shake ефект, без redesign) → кратък impact/explosion burst
  // ВЪРХУ target клетката (playLudoCaptureImpactOverlay.ts, ЕДИН път дори
  // при stack capture — виж т.по-долу) → ВСЕКИ captured piece реално
  // прелита от target клетката до собствения си permanent home slot
  // (playLudoCaptureFlightOverlay.ts) → чак СЛЕД flight-ът приключи,
  // caller-ът (performMoveSequence) чисти presentation override-а.
  //
  // Origin rect се измерва от представителния DOM token на target клетката
  // (querySelector по data-ludo-piece ИЛИ data-ludo-piece-group — stack
  // capture показва 1 group token с badge за N victims, виж
  // renderLudoPieceCluster, затова НЕ всеки captured id има собствен DOM
  // елемент; representative token-ът стои на СЪЩАТА позиция за целия stack,
  // затова служи и като origin за impact burst-а, и за всеки отделен flight —
  // ЕДИН measurement, reuse-нат за двете, без дублирана geometry логика).
  // Destination rect е РЕАЛНАТА home клетка на ТОЧНО тази piece id
  // (data-ludo-cell-pieces="home-${color}-${slot}") — тези контейнери СЕ
  // рендират в DOM-а винаги (renderLudoBoard.ts), независимо дали в момента
  // има пионка вътре, затова measurement-ът работи без да чака override
  // cleanup. И origin, и destination минават през стандартния cell-id based
  // board render pipeline (viewer-rotated при build time), затова flight
  // route-ът е автоматично perspective-коректен без отделна координатна
  // логика тук — same важи и за impact overlay-а (target rect вече е
  // viewer-relative, playLudoCaptureImpactOverlay.ts само центрира спрямо
  // него, не преизчислява никаква perspective).
  async function animateCapture(capturedPieceIds: readonly LudoPieceId[], isPresentationCurrent: () => boolean = () => true): Promise<void> {
    const representativeEl = options.root.querySelector<HTMLElement>(
      `[data-ludo-piece="${capturedPieceIds[0]}"], [data-ludo-piece-group~="${capturedPieceIds[0]}"]`,
    )
    if (!representativeEl) return
    representativeEl.style.setProperty('animation', 'ludo-piece-shake 400ms ease-in-out')
    await wait(IMPACT_ANIMATION_MS)
    if (!isPresentationCurrent()) return

    const fromRect = representativeEl.getBoundingClientRect()
    const pieceSizePx = fromRect.width

    // Impact/explosion burst — ЕДИН път на target клетката, независимо дали
    // capture-ът е единичен или stack (capturedPieceIds.length > 1). Викан
    // ТОЧНО тук: attacker вече е на target (route loop завърши преди
    // animateCapture да се извика — виж performMoveSequence), shake вече
    // приключи (await wait по-горе), victim-ите все още стоят видимо на
    // target-а (captureVictimOverrides остава недокоснат тук — само визуален
    // burst overlay, никаква presentation state промяна). Awaited преди
    // representativeEl да се скрие — burst-ът се вижда ВЪРХУ все още видимия
    // victim, точно както изисква task-а sequencing (shake -> impact ->
    // victim се скрива -> flight).
    await playLudoCaptureImpactOverlay({ targetRect: fromRect, initiallyHidden: areGameplayOverlaysHiddenForPopup })
    if (!isPresentationCurrent()) return

    // Скриваме статичния representative token НА target клетката веднага,
    // преди flight overlay-ите да стартират — иначе pionkata би изглеждала
    // ДУБЛИРАНА (едновременно статична на target-а И летяща към home-а, виж
    // task-а т.5 "не трябва да се дублира едновременно и на target, и в
    // home"). captureVictimOverrides остава активен през целия flight
    // (canonical home render still suppressed) — само визуалният DOM token
    // на target-а се скрива, не самия presentation state.
    representativeEl.style.visibility = 'hidden'

    // Всички victims летят ПАРАЛЕЛНО (Promise.all) — визуално едновременно,
    // не последователно stagger (task-ът позволява "може последователно
    // или с малък stagger" — паралелно е по-четимо/по-бързо за 2-4 pieces,
    // без нов timing параметър за конфигуриране).
    await Promise.all(
      capturedPieceIds.map(async (pieceId) => {
        if (!isPresentationCurrent()) return
        const [color] = pieceId.split('-')
        const slot = pieceId.slice(pieceId.lastIndexOf('-') + 1)
        const homeCellId = `home-${color}-${slot}`
        const homeContainer = options.root.querySelector<HTMLElement>(`[data-ludo-cell-pieces="${homeCellId}"]`)
        if (!homeContainer) return
        const toRect = homeContainer.getBoundingClientRect()
        await playLudoCaptureFlightOverlay({ pieceId, fromRect, toRect, pieceSizePx, initiallyHidden: areGameplayOverlaysHiddenForPopup })
      }),
    )
  }

  // Автоматично напредва хода след завършен move (или след roll без legal
  // moves). След TURN_ADVANCED веднага проверява дали новият активен играч
  // е local (реален popup вече е показан по-рано, ако е нужно) и програмира
  // следващия roll/move/bot-think deadline (т.16: bot turns не чакат човешки
  // таймери — scheduleNextDeadline() решава това автоматично спрямо
  // botControlledColors).
  function advanceTurn(): void {
    const result = dispatch({
      type: 'TURN_ADVANCED',
      color: engineState.activeColor,
      expectedTurnVersion: engineState.turnVersion,
    })
    // Local player-ът получи ход обратно (напр. следващия кръг стигна пак
    // до него) — bot-takeover popup-ът вече не е релевантен за новия му ход,
    // маха се автоматично (аналог на Belot: popup-ът изчезва щом играчът
    // реално си върне контрола следващия път, когато е негов ред).
    if (result.state.activeColor === localColor && !orchestrator.botControlledColors.has(localColor)) {
      showBotTakeoverPopup = false
    }
    // scheduleNextDeadline() ПРЕДИ render() — виж timer sync bug fix
    // коментара в performRollSequence по-горе. advanceTurn() е ГЛАВНИЯТ
    // call site на този проблем: вика се след ВСЕКИ завършен ход
    // (performMoveSequence) и след turn_complete roll — т.е. точно моментът,
    // в който следващият играч влиза в waiting_for_roll (или, за extra
    // rolls, остава в awaiting_move_selection). Стария ред (render() first)
    // би показал countdown-а на новия активен играч спрямо STARIYA
    // turnStartedAt на PREDISHNIYA играч — визуален timer, стартиращ от
    // грешна (обикновено много по-напреднала) позиция.
    scheduleNextDeadline()
    render()
  }

  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  function syncAuthoritativeDeadline(snapshot: LudoGameStateSnapshot): void {
    if (snapshot.deadlineAt === null) {
      turnStartedAt = Date.now()
      return
    }
    const duration = snapshot.state.turnPhase === 'awaiting_move_selection' ? authoritativeMoveTimeoutMs(snapshot) : LUDO_ROLL_TIMEOUT_MS
    const localDeadline = Date.now() + Math.max(0, snapshot.deadlineAt - snapshot.serverNow)
    turnStartedAt = localDeadline - duration
  }

  function invalidateAuthoritativePresentations(): void {
    presentationEpoch += 1
    authoritativeTransitionQueue = Promise.resolve()
    activeMoveOverlayCancel?.()
    activeMoveOverlayCancel = null
    diceResultOverlay.clearLanded()
    document.querySelectorAll('[data-ludo-capture-flight], [data-ludo-capture-impact]').forEach((element) => element.remove())
    suppressedPieceIds.clear()
    captureVictimOverrides = new Map()
    isDiceRolling = false
    isAnimatingMove = false
    // Виж isRollAlreadyInitiated doc коментара при декларацията му — same
    // established pattern: foreground snap/epoch invalidation никога не
    // бива да остави optimistic "скрий зара" guard-а stuck-true forever
    // (reconnect/resync праща нова controller instance или fresh snapshot,
    // не бива стар guard да продължи да крие легитимно 'waiting_for_roll').
    isRollAlreadyInitiated = false
    // Виж rollInFlightColors doc коментара при декларацията му — same
    // established pattern: reconnect/resync/tab-hide не бива да остави stuck
    // "hidden dice" за никой цвят (нито за local-я, нито за bot/opponent).
    rollInFlightColors.clear()
    // Виж justLeftColor doc коментара при декларацията му — foreground snap/
    // epoch invalidation не бива да остави stale "Излезе от играта" blink
    // window/timer нито stale презаписан forfeit-flight в опашката (виж §8
    // "не replay-вай historical leave animation").
    justLeftColor = null
    clearJustLeftColorTimer()
    // Realtime emoji reactions са transient presentation, никога не се
    // персистират/replay-ват от snapshot (виж task-а "Ludo emoji" §9) —
    // foreground snap/revision-gap resync не бива да остави stale bubble,
    // видима седейки от преди прозореца на прекъсването.
    clearEmojiReactionTimers()
    pruneExpiredPhraseReactions()
    // Presentation gate reset (виж presentationGateSnapshot doc коментара) —
    // same established pattern като isAnimatingMove/movingPieceSuppressedId
    // по-горе: foreground snap/epoch invalidation не бива да остави "замразен"
    // gate отворен, докато stale presentAuthoritativeMove promise-ът никога
    // не стигне до собствения си release (epoch guard-ът там просто връща
    // рано, виж call site-а) — reset-ва се ТУК, синхронно, независимо от
    // изхода на прекъснатия promise.
    presentationGateSnapshot = null
    // Виж applyActiveGiftsFromSnapshot doc коментара — reconnect/resync/tab-
    // hide изчиства ВСИЧКИ active gift overlay-и тук (same established
    // pattern като всичко останало transient в тая функция); следващият
    // authoritative push винаги носи прясно activeLudoGifts поле (виж
    // createLobbyFlowController.ts dispatcher-а — извиква
    // applyActiveGiftsFromSnapshot СЛЕД applyAuthoritativeSnapshot за всяко
    // ludo_game_state/ludo_game_started/ludo_spectator_game_state съобщение),
    // значи никой все още валиден gift не остава изгубен, само моментно
    // невидим до следващия render().
    clearAllGiftOverlays()
  }

  function snapToAuthoritativeSnapshot(snapshot: LudoGameStateSnapshot): void {
    invalidateAuthoritativePresentations()
    authoritativeRevision = snapshot.revision
    highestReceivedAuthoritativeRevision = Math.max(highestReceivedAuthoritativeRevision, snapshot.revision)
    authoritativeSnapshot = snapshot
    engineState = snapshot.state
    orchestrator = { ...orchestrator, botControlledColors: new Set(snapshot.botControlledColors) }
    showBotTakeoverPopup = !isSpectator && snapshot.state.status !== 'finished' && snapshot.botControlledColors.includes(localColor)
    if (!showBotTakeoverPopup) {
      diceResultOverlay.setHidden(false)
      areGameplayOverlaysHiddenForPopup = false
      modalLayerRoot.querySelector('[data-ludo-bot-takeover-backdrop="1"]')?.remove()
      syncModalLayerInteractivity()
    }
    syncAuthoritativeDeadline(snapshot)
    if (snapshot.state.status === 'finished' && snapshot.state.winnerColor !== null) {
      presentGameEndOnce(false)
      return
    }
    render()
  }

  function handleVisibilityChange(): void {
    if (!options.authoritative) return
    if (document.visibilityState === 'hidden') {
      invalidateAuthoritativePresentations()
      return
    }
    awaitingVisibilityResync = true
    if (authoritativeSnapshot) snapToAuthoritativeSnapshot(authoritativeSnapshot)
    options.authoritative.onStateRefreshRequest?.()
  }

  async function presentAuthoritativeRoll(snapshot: LudoGameStateSnapshot, epoch: number): Promise<boolean> {
    if (epoch !== presentationEpoch) return false
    const event = snapshot.events.find((item) => item.type === 'dice_accepted')
    if (!event || event.type !== 'dice_accepted') return true
    // ВАЖНО (виж bug fix task-а — "зарът премигва обратно по време на
    // flight-а"): isRollAlreadyInitiated НЕ се reset-ва тук, ПРЕДИ render()-а
    // отдолу. Root cause на премигването: engineState.turnPhase ОЩЕ Е
    // 'waiting_for_roll' в тази точка (не се сменя, докато презентацията тук
    // не приключи — виж applyAuthoritativeTransition, engineState=snapshot.
    // state се случва чак СЛЕД await-натото връщане на тази функция). Ако
    // guard-ът се reset-не тук, renderPlayerPanelSlot's isWaitingForRoll
    // (renderLudoGameScreen.ts) веднага пак вижда turnPhase==='waiting_for_
    // roll' И isRollAlreadyInitiated===false → diceControl reappear-ва точно
    // на render()-а долу, и остава видим през ЦЯЛАТА await-ната flight (никой
    // друг render() не тече междувременно — самият overlay е независим DOM
    // subtree в document.body, не минава през root re-render). isDiceRolling
    // САМО ПО СЕБЕ СИ не help-ва тук — isWaitingForRoll изобщо не го чете.
    // Затова guard-ът остава true през ЦЕЛИЯ presentAuthoritativeRoll extent
    // (и двата изхода долу) — reset-ва се едва СЛЕД flight-а, симетрично с
    // isDiceRolling=false, когато вече е safe (следващият render() на
    // caller-а винаги идва СЛЕД engineState да е бил обновен спрямо
    // пост-roll turnPhase-а, виж applyAuthoritativeTransition).
    isDiceRolling = true
    // Виж rollInFlightColors doc коментара при декларацията му — populate-ва
    // се ТУК, за ВСЯКО цвят (local или remote/bot), точно преди първия render()
    // по-долу, за да е renderPlayerPanelSlot's isWaitingForRoll вече false за
    // event.color на самия този render() call (никакъв frame с видим зар).
    rollInFlightColors.add(event.color)
    render()
    const triggerEl = options.root.querySelector<HTMLElement>(`[data-ludo-dice-anchor="${event.color}"]`)
    const centerEl = options.root.querySelector<HTMLElement>('[data-ludo-board-center="1"]')
    const boardEl = options.root.querySelector<HTMLElement>('[data-ludo-board="1"]')
    if (!centerEl || !boardEl) {
      isDiceRolling = false
      isRollAlreadyInitiated = false
      rollInFlightColors.delete(event.color)
      return true
    }
    await diceResultOverlay.playFlight({
      fromRect: (triggerEl ?? centerEl).getBoundingClientRect(),
      toRect: centerEl.getBoundingClientRect(),
      boardGridWidthPx: boardEl.getBoundingClientRect().width,
      result: event.value as 1 | 2 | 3 | 4 | 5 | 6,
    })
    if (epoch !== presentationEpoch) return false
    isDiceRolling = false
    // Safe reset-ов момент (виж коментара по-горе при декларацията на
    // guard-а) — flight-ът приключи, caller-ът (applyAuthoritativeTransition)
    // ей сега ще презапише engineState с post-roll snapshot.state (turnPhase
    // вече НЕ е 'waiting_for_roll', типично 'awaiting_move_selection') и ще
    // render()-не — isWaitingForRoll вече е false и по двете причини
    // едновременно, без risk от премигване назад.
    isRollAlreadyInitiated = false
    rollInFlightColors.delete(event.color)
    return true
  }

  async function presentAuthoritativeMove(previous: LudoGameState, snapshot: LudoGameStateSnapshot, epoch: number): Promise<boolean> {
    if (epoch !== presentationEpoch) return false
    const moved = snapshot.events.find((item) => item.type === 'piece_moved')
    if (!moved || moved.type !== 'piece_moved') return true
    const pieceId = `${moved.color}-${moved.slot}` as LudoPieceId
    const fromCellId = ludoEnginePositionToCellId(moved.fromPosition, moved.color)
    const targetCellId = ludoEnginePositionToCellId(moved.toPosition, moved.color)
    const sourcePieceEl = options.root.querySelector<HTMLElement>(`[data-ludo-piece="${pieceId}"], [data-ludo-piece-group~="${pieceId}"]`)
    const sourceCellEl = options.root.querySelector<HTMLElement>(`[data-ludo-cell-pieces="${fromCellId}"]`)
    const targetCellEl = options.root.querySelector<HTMLElement>(`[data-ludo-cell-pieces="${targetCellId}"]`)
    const sourceRect = sourcePieceEl?.getBoundingClientRect()
    const sourceCellRect = sourceCellEl?.getBoundingClientRect()
    const targetRect = targetCellEl?.getBoundingClientRect()
    const sourceIsHome = parseLudoCellId(fromCellId).kind === 'home'
    const boardPieceSize = Math.min(30, (targetRect?.width ?? sourceCellRect?.width ?? 38) * 0.8) * LUDO_BOARD_PAWN_SCALE
    const pieceSizePx = sourceIsHome ? boardPieceSize : (sourceRect?.width ?? boardPieceSize)
    const capture = snapshot.events.find((item) => item.type === 'pieces_captured')
    const capturedPieceIds = capture?.type === 'pieces_captured' ? capture.capturedPieceIds : []
    if (capturedPieceIds.length > 0) {
      captureVictimOverrides = createLudoCaptureVictimOverrides(capturedPieceIds, targetCellId, captureVictimOverrides)
    }
    isAnimatingMove = true
    // Отваряме presentation gate-а ТУК — ПРЕДИ engineState да се презапише
    // на реда отдолу — liveTurnPresentationSnapshot() затова все още чете
    // ПРЕДИШНИЯ (pre-move) engineState/turnStartedAt (== `previous`, същия
    // reference), а не вече-авансирания snapshot.state (виж
    // presentationGateSnapshot doc коментара при декларацията му за пълния
    // root-cause rationale). Затваря се долу, СЛЕД финалния landing render.
    presentationGateSnapshot = liveTurnPresentationSnapshot()
    suppressedPieceIds.add(pieceId)
    engineState = snapshot.state
    render()
    const overlay = playLudoMoveRouteOverlay({
      root: options.root,
      pieceId,
      fromCellId,
      route: buildLudoMoveRoute(fromCellId, targetCellId),
      pieceSizePx,
      initiallyHidden: false,
      isGameWinningMove: previous.status !== 'finished' && snapshot.state.status === 'finished',
      isLeavingBase: sourceIsHome,
    })
    activeMoveOverlayCancel = overlay.cancel
    await overlay.finished
    if (epoch !== presentationEpoch) return false
    activeMoveOverlayCancel = null
    suppressedPieceIds.delete(pieceId)
    // RELEASE presentation gate — точно тук, веднага след движещата се
    // пионка стъпи на последното си поле (route overlay resolved), ПРЕДИ
    // render()-а веднага долу — следващия render() вече показва LIVE
    // engineState (следващия играч avatar->dice swap + countdown UI се
    // появяват точно СЕГА, не по-рано). Capture impact/flight (ако има) тече
    // СЛЕД това — отделен board-level visual слой, не player панела, затова
    // gate-ът не чака и него (виж task-а: "не по-рано от final landing",
    // изрично позволено да не чака ЦЕЛИЯ presentation).
    presentationGateSnapshot = null
    render()
    if (capturedPieceIds.length > 0) {
      await animateCapture(capturedPieceIds, () => epoch === presentationEpoch)
      if (epoch !== presentationEpoch) return false
      captureVictimOverrides = clearLudoCaptureVictimOverrides(capturedPieceIds, captureVictimOverrides)
    }
    diceResultOverlay.clearLanded()
    isAnimatingMove = false
    return true
  }

  // Explicit "Изход" forfeit presentation (виж task-а §2/§4/§8). Reuse-ва
  // playLudoCaptureFlightOverlay (директен smooth flight, СЪЩИЯТ pattern
  // като capture victim flight-а) за ВСЯКА извадена пионка на forfeit-налия
  // цвят, паралелно (Promise.all) — "не прави duplicate animation
  // framework". Presentation gate (presentationGateSnapshot + isAnimatingMove,
  // reuse-нати от move presentation-а) остава отворен докато flights текат,
  // за да не изскочи next-turn dice control преди пионките реално да са
  // "кацнали" в home (виж §8). Отделен, независим 5-секунден "Излезе от
  // играта" blink прозорец (justLeftColor) стартира В МОМЕНТА на presentation-а
  // (§2.3) — продължава дори след flights/gate release-а за non-finishing
  // случая (§7 4-player, играта продължава веднага след flight-а завърши,
  // остатъкът от blink-а е чисто декоративен, не блокира никого).
  async function presentAuthoritativeForfeit(previous: LudoGameState, snapshot: LudoGameStateSnapshot, epoch: number): Promise<boolean> {
    if (epoch !== presentationEpoch) return false
    const forfeitEvent = snapshot.events.find((item) => item.type === 'player_forfeited')
    if (!forfeitEvent || forfeitEvent.type !== 'player_forfeited') return true

    // Измерваме ВСЯКА извадена пионка ПРЕДИ engineState да се презапише —
    // DOM-ът още показва previous позициите (mirror-нато на
    // presentAuthoritativeMove's sourcePieceEl измерване).
    const flightTargets = forfeitEvent.collectedPieceIds.flatMap((pieceId) => {
      const pieceEl = options.root.querySelector<HTMLElement>(
        `[data-ludo-piece="${pieceId}"], [data-ludo-piece-group~="${pieceId}"]`,
      )
      const [color, slotStr] = pieceId.split('-')
      const homeCellId = `home-${color}-${slotStr}`
      const homeEl = options.root.querySelector<HTMLElement>(`[data-ludo-cell-pieces="${homeCellId}"]`)
      if (!pieceEl || !homeEl) return []
      return [{
        pieceId,
        fromRect: pieceEl.getBoundingClientRect(),
        toRect: homeEl.getBoundingClientRect(),
        pieceSizePx: pieceEl.getBoundingClientRect().width,
      }]
    })

    const isMatchFinishingHere = previous.status !== 'finished' && snapshot.state.status === 'finished'

    presentationGateSnapshot = liveTurnPresentationSnapshot()
    isAnimatingMove = true
    flightTargets.forEach(({ pieceId }) => suppressedPieceIds.add(pieceId))
    justLeftColor = forfeitEvent.color
    clearJustLeftColorTimer()
    justLeftColorTimer = setTimeout(() => {
      justLeftColorTimer = null
      if (epoch !== presentationEpoch) return
      justLeftColor = null
      render()
    }, 5_000)

    engineState = snapshot.state
    render()

    const flightStartedAt = Date.now()
    const flightsCompleted = Promise.all(
      flightTargets.map(({ pieceId, fromRect, toRect, pieceSizePx }) =>
        playLudoCaptureFlightOverlay({ pieceId, fromRect, toRect, pieceSizePx, initiallyHidden: areGameplayOverlaysHiddenForPopup }),
      ),
    )

    // Всяка playLudoCaptureFlightOverlay премахва СВОЯ overlay възел веднага
    // щом СОБСТВЕНАТА ѝ ~500ms анимация приключи (виж doc коментара в
    // playLudoCaptureFlightOverlay.ts) — НЕЗАВИСИМО от долния max(5s, flights)
    // изчакване. Затова reveal-ът (suppressedPieceIds delete + render) ТРЯБВА
    // да стане веднага щом flightsCompleted резолвне, а НЕ да чака и
    // остатъка от 5-те секунди — иначе overlay-ят изчезва (self-removed), но
    // static board рендерът пак филтрира пионката (все още suppressed), и тя
    // остава невидима до края на wait-а ("кацат, веднага след това изчезват"
    // bug). Гейтът (presentationGateSnapshot/isAnimatingMove — управлява
    // dice/turn UI + winner popup timing, НЕ piece visibility) остава
    // отделно, освобождава се едва след пълния max(5s, flights).
    await flightsCompleted
    if (epoch !== presentationEpoch) return false
    flightTargets.forEach(({ pieceId }) => suppressedPieceIds.delete(pieceId))
    render()

    // Winner popup чака max(5s, flights) — виж task-а §2.3 "И pawn-return
    // flight animation-ите да са приключили". За non-finishing forfeit
    // (играта продължава) НЕ изкуствено забавяме следващия играч — гейтът
    // release-ва веднага след flights (§8), 5-те секунди за blink-а текат
    // независимо чрез justLeftColorTimer по-горе.
    if (isMatchFinishingHere) {
      const remainingMs = 5_000 - (Date.now() - flightStartedAt)
      if (remainingMs > 0) await wait(remainingMs)
      if (epoch !== presentationEpoch) return false
    }

    presentationGateSnapshot = null
    isAnimatingMove = false
    render()
    return true
  }

  async function applyAuthoritativeTransition(snapshot: LudoGameStateSnapshot, epoch: number): Promise<void> {
    if (epoch !== presentationEpoch) return
    if (!options.authoritative || snapshot.matchId !== options.authoritative.initialSnapshot.matchId) return
    if (snapshot.revision <= authoritativeRevision) return
    const previous = engineState
    authoritativeRevision = snapshot.revision
    authoritativeSnapshot = snapshot
    orchestrator = { ...orchestrator, botControlledColors: new Set(snapshot.botControlledColors) }
    if (!isSpectator && snapshot.events.some((item) => item.type === 'bot_takeover_started' && item.color === localColor)) {
      showBotTakeoverPopup = true
    }
    if (isSpectator || !snapshot.botControlledColors.includes(localColor)) {
      showBotTakeoverPopup = false
      diceResultOverlay.setHidden(false)
      areGameplayOverlaysHiddenForPopup = false
      modalLayerRoot.querySelector('[data-ludo-bot-takeover-backdrop="1"]')?.remove()
      syncModalLayerInteractivity()
    }
    syncAuthoritativeDeadline(snapshot)
    if (snapshot.events.some((item) => item.type === 'dice_accepted')) {
      if (!await presentAuthoritativeRoll(snapshot, epoch)) return
    }
    if (snapshot.events.some((item) => item.type === 'piece_moved')) {
      if (!await presentAuthoritativeMove(previous, snapshot, epoch)) return
    } else if (snapshot.events.some((item) => item.type === 'player_forfeited')) {
      if (!await presentAuthoritativeForfeit(previous, snapshot, epoch)) return
    } else {
      engineState = snapshot.state
    }
    render()
    if (previous.status !== 'finished' && snapshot.state.status === 'finished') {
      presentGameEndOnce(!snapshot.events.some((item) => item.type === 'piece_moved'))
    }
  }

  // Realtime emoji reaction — реален server echo (виж task-а "Ludo emoji"
  // §4), НЕ optimistic local render дори за самия sender (огледално на
  // Belot's send_emoji_reaction/emoji_reaction flow — клиентът винаги чака
  // сървъра). matchId guard-ът пази срещу late-arriving съобщение за
  // предишен match instance (същия pattern като applyAuthoritativeSnapshot
  // по-долу). emojiId се re-validate-ва и client-side (defense-in-depth,
  // сървърът вече е validate-нал каталог range-а в parseClientMessage.ts) —
  // невалиден id никога не стига до getAnimatedEmojiUrl().
  function applyEmojiReaction(matchId: string, color: LudoColor, emojiId: string): void {
    if (!options.authoritative || matchId !== options.authoritative.initialSnapshot.matchId) return
    if (!isValidAnimatedEmojiId(emojiId)) return
    addEmojiReaction(color, emojiId)
  }

  // Готова фраза — реален server echo (mirror на applyEmojiReaction по-горе и
  // Belot's phrase_reaction handling): matchId staleness guard, а id-то се
  // проверява и client-side срещу каталога — непознат id не се показва.
  function applyPhraseReaction(matchId: string, color: LudoColor, phraseId: string, receivedAt = Date.now()): void {
    if (!options.authoritative || matchId !== options.authoritative.initialSnapshot.matchId) return
    if (getLudoPhraseReactionText(phraseId) === null) return
    addPhraseReaction(color, phraseId, receivedAt)
  }

  // Server отхвърли roll/move/reclaim request (типично ludo_match_not_turn —
  // виж createLobbyFlowController.ts _ludoGameplayActionResponsesPending doc
  // коментара за пълния routing rationale). ЕДИНСТВЕНАТА цел тук: върни зара
  // обратно, ако точно ТОЗИ отхвърлен request беше нашия optimistic roll
  // click (isRollAlreadyInitiated, виж декларацията му) — task-ът explicit
  // изисква "ако roll заявката бъде отказана... UI трябва коректно да може
  // да върне зара". No-op ако флагът вече е false (move/reclaim rejection,
  // или roll-ът реално е бил приет междувременно от presentAuthoritativeRoll)
  // — безопасно извикан безусловно за всичките 3 gameplay-action типа.
  function notifyGameplayActionRejected(): void {
    if (!isRollAlreadyInitiated) return
    isRollAlreadyInitiated = false
    render()
  }

  // Viewer-indicator ("наднича във вашата игра") — server echo, mirror на
  // applyEmojiReaction по-горе (matchId staleness guard срещу late-arriving
  // съобщение за предишен match instance). Сървърът вече е дедупликирал по
  // profileId (виж index.ts buildLudoMatchSpectatorsMessage) — тук е чисто
  // presentation state update, никаква допълнителна логика. Ако popover-ът
  // е отворен и новият списък стане празен (последният spectator напусна),
  // затваряме popover-а автоматично — няма смисъл да стои отворен towards
  // празен списък.
  //
  // Звук при появата на иконата (виж task-а "spectator-viewer-appears.mp3"):
  // пуска се ЕДИНСТВЕНО при реален 0 -> >=1 transition НА ТОЗИ controller
  // instance (hasReceivedSpectatorViewersUpdate guard-ът по-горе изключва
  // самия ПЪРВИ update, който получаваме — initial render/reconnect не
  // трябва да "изсвири" звук само защото сървърът веднага съобщава за вече
  // съществуващи spectators). Локален "gameplay" presentation side effect,
  // минаващ през established playLudoSound() gate (master "Звуци в играта"
  // toggle) — не gameplay logic, не мутира state. Спectator-ът никога не
  // получава ludo_match_spectators (виж index.ts/G1 regression теста), значи
  // никога не чува тоЗи звук самиЯТ той — само participants, при които
  // иконата реално се появява.
  function applySpectatorViewers(matchId: string, viewers: Array<{ profileId: string; displayName: string }>): void {
    if (!options.authoritative || matchId !== options.authoritative.initialSnapshot.matchId) return
    const wasEmpty = spectatorViewers.length === 0
    const shouldPlayAppearSound = hasReceivedSpectatorViewersUpdate && wasEmpty && viewers.length > 0
    spectatorViewers = viewers
    hasReceivedSpectatorViewersUpdate = true
    if (viewers.length === 0) isSpectatorViewersPopoverOpen = false
    if (shouldPlayAppearSound) playLudoSound(LUDO_SPECTATOR_VIEWER_APPEARS_SOUND_SRC, 'gameplay')
    render()
  }

  function applyAuthoritativeSnapshot(snapshot: LudoGameStateSnapshot, prizeAmount: number | null): void {
    if (!options.authoritative || snapshot.matchId !== options.authoritative.initialSnapshot.matchId) return
    if (prizeAmount !== null) latestPrizeAmount = prizeAmount
    if (document.visibilityState === 'hidden') {
      if (snapshot.revision > highestReceivedAuthoritativeRevision) snapToAuthoritativeSnapshot(snapshot)
      return
    }
    if (awaitingVisibilityResync) {
      if (snapshot.revision >= authoritativeRevision) snapToAuthoritativeSnapshot(snapshot)
      awaitingVisibilityResync = false
      return
    }
    if (snapshot.revision <= highestReceivedAuthoritativeRevision) return
    const hasRevisionGap = snapshot.revision > highestReceivedAuthoritativeRevision + 1
    highestReceivedAuthoritativeRevision = snapshot.revision
    if (hasRevisionGap) {
      snapToAuthoritativeSnapshot(snapshot)
      return
    }
    const epoch = presentationEpoch
    authoritativeTransitionQueue = authoritativeTransitionQueue.then(() => applyAuthoritativeTransition(snapshot, epoch))
  }

  function destroy(): void {
    isDestroyed = true
    window.removeEventListener('resize', handleResize)
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    document.removeEventListener('click', handleEmojiPickerOutsideClick, { capture: true })
    document.removeEventListener('click', handlePhrasePickerOutsideClick, { capture: true })
    document.removeEventListener('click', handleSpectatorViewersPopoverOutsideClick, { capture: true })
    if (resizeTimer) clearTimeout(resizeTimer)
    clearScheduledTimers()
    clearCampaignMatchCreditRetryTimer()
    clearEmojiReactionTimers()
    clearPhraseReactionTimers()
    removeLudoPhraseBubbleOverlay()
    activeMoveOverlayCancel?.()
    activeMoveOverlayCancel = null
    diceResultOverlay.clearLanded()
    modalLayerRoot.remove()
    clearAllGiftOverlays()
    clearGiftPrecheck()
    giftPickerModal?.destroy()
  }

  // scheduleNextDeadline() ПРЕДИ render() — same fix принцип за консистентност
  // (виж advanceTurn/performRollSequence коментарите по-горе), макар тук
  // ефектът да е незначителен (turnStartedAt вече е Date.now() от module
  // init, разликата е под 1ms).
  if (options.authoritative) syncAuthoritativeDeadline(options.authoritative.initialSnapshot)
  else scheduleNextDeadline()
  // Виж applyActiveGiftsFromSnapshot doc коментара — reconnect-safety §9:
  // вече активни gift overlay-и към момента на mount-ването (нов controller
  // instance при всеки reconnect, виж mountLudoGameController pattern-а в
  // createLobbyFlowController.ts) се seed-ват тук, ПРЕДИ първия render().
  if (options.authoritative) applyActiveGiftsFromSnapshot(options.authoritative.initialActiveGifts ?? [])
  document.addEventListener('visibilitychange', handleVisibilityChange)
  render()
  // Net-recovery S1Б (D14, флаг `ludoEndResolve`): мач, възстановен вече приключен (reload/reconnect ≤ retention) → финален прозорец.
  if (options.authoritative?.presentFinishedOnMount === true && !isSpectator && options.authoritative.initialSnapshot.state.status === 'finished') {
    presentGameEndOnce(false)
  }

  /** Net-recovery S1Б: състоянието на мача за участник (за reconnect слоя); зрител/разрушен → null. */
  function getMatchInfo(): { matchId: string; status: 'in_progress' | 'finished'; revision: number } | null {
    if (!options.authoritative || isSpectator || isDestroyed || !authoritativeSnapshot) return null
    return { matchId: authoritativeSnapshot.matchId, status: engineState.status, revision: authoritativeRevision }
  }

  /**
   * Net-recovery S1Б (A§8.1): сървърът потвърди КРАЯ (B3 `ended` / списък `finished`), но пълен приключил снапшот вече няма
   * (runtime-ът го е изчистил). Показва финалния прозорец; победителят е известен само ако е в списъка играчи, иначе —
   * неутрален прозорец. Вика се САМО след `ended_confirmed`; никога от `ludo_match_not_found` сам по себе си.
   */
  function presentConfirmedEnd(winnerProfileId: string | null): void {
    if (!options.authoritative || isSpectator || isDestroyed || hasPresentedGameEnd) return
    const winnerColor = winnerProfileId === null
      ? null
      : authoritativeSnapshot?.players.find((player) => player.profileId === winnerProfileId)?.color ?? null
    invalidateAuthoritativePresentations()
    endedWithoutKnownWinner = winnerColor === null
    engineState = { ...engineState, status: 'finished', winnerColor }
    presentGameEndOnce(false)
  }

  return {
    destroy,
    getMatchInfo,
    presentConfirmedEnd,
    applyAuthoritativeSnapshot,
    applyEmojiReaction,
    applyPhraseReaction,
    applySpectatorViewers,
    notifyGameplayActionRejected,
    requestExit,
    handleSystemBack,
    applyGiftSent,
    applyGiftSendResult,
    applyActiveGiftsFromSnapshot,
    applyCampaignMatchCreditResult,
  }
}
