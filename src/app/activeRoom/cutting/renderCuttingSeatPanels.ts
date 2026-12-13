import type { RoomCardSnapshot, RoomSeatSnapshot, Seat, TournamentBotReplacementSnapshot } from '../../network/createGameServerClient'
import { renderVoiceSpeakingSlot } from '../../voice/ui/voiceSpeakingIndicator'
import { getCardFaceImagePath, getActiveRoomCardBackImageValue } from '../cardImageAssets'
import { getAnimatedEmojiUrl } from '../../animatedEmoji/animatedEmojiAssets'
import {
  CUTTING_VISUAL_SEAT_INITIALS,
  CUTTING_VISUAL_SEAT_LABELS,
  SEAT_ORDER,
  createEmptySeatSnapshot,
  getCuttingSeatPanelAnchorStyle,
  getVisualSeatForLocalPerspective,
} from './cuttingSeatLayout'
import { computeCountdownFillAnimation } from '../reactionCountdown'
import { DEFAULT_HUMAN_TURN_TIMEOUT_MS } from '../../../../server/src/shared/humanTurnTimeoutOptions'
import {
  getHandFanOffset,
  HAND_FAN_EDGE_DROP,
  HAND_FAN_ROTATION_STEP,
  HAND_FAN_SPACING,
} from '../handFanGeometry'
import {
  ACTIVE_ROOM_MOBILE_BOTTOM_NAV_HEIGHT,
  BOTTOM_HAND_MOBILE_CARD_WIDTH,
  BOTTOM_HAND_MOBILE_CARD_HEIGHT,
  BOTTOM_HAND_MOBILE_SPACING,
  BOTTOM_HAND_MOBILE_CENTER_Y_OFFSET,
  getBottomHandMobileFanScale,
} from '../activeRoomShared'
import { isPhoneLayoutViewport } from '../../../ui/layout/viewportStage'

type EscapeHtml = (value: string) => string

function renderLevelBadge(level: number | null | undefined): string {
  if (typeof level !== 'number' || !Number.isFinite(level) || level < 1) return ''
  return `<div style="position:absolute;right:4px;bottom:4px;min-width:20px;height:20px;border-radius:999px;background:#000000;display:flex;align-items:center;justify-content:center;padding:0 3px;line-height:1;z-index:10;color:#ffffff;font-size:11px;font-weight:700;">${Math.trunc(level)}</div>`
}

export type DealtHandsData = {
  handCounts: Record<Seat, number>
  ownHand: RoomCardSnapshot[]
  previousOwnHand: RoomCardSnapshot[] | null
  /**
   * Seat-ът, чиято ръка е СОБСТВЕНАТА ръка на контролирания участник
   * (ownHand, own-hand sizing/анимации). Participant: реалният му seat
   * (== perspective). Belot spectator: null — няма собствена ръка; долният
   * seat е визуална позиция (perspective), рендерира се като чужда ръка.
   * НИКОГА не се попълва с perspective seat за spectator.
   */
  ownHandSeat: Seat | null
  seatAnimDelays: Partial<Record<Seat, number>> | null
  hideNewCardsUntilAnimDelaySeats?: Partial<Record<Seat, boolean>>
  replaceLocalHandAtRevealSeats?: Partial<Record<Seat, boolean>>
  maxCardsPerSeat: number
  animStartIndex: number
}

export type SeatBidBubble = {
  label: string
  elapsedMs: number
}

export type SeatDeclarationBubble = {
  lines: string[]
}

export type SeatEmojiBubble = {
  emojiId: string
  elapsedMs: number
  // Стабилен идентификатор на КОНКРЕТНАТА reaction instance (не само
  // emojiId — same emoji, пуснато повторно от same играч, трябва да
  // рестартира анимацията). Обикновено seat+emojiId+startedAt. Ползван от
  // syncSeatPanels diffing (createActiveRoomFlowController.ts) за да не
  // пресъздава <img> DOM node-а (и оттам да не рестартира playback-а на
  // animated webp) при всеки re-render, докато е активна СЪЩАТА reaction.
  reactionKey: string
}

export type SeatPhraseBubble = {
  text: string
  elapsedMs: number
}

export type RenderCuttingSeatPanelsOptions = {
  seats: RoomSeatSnapshot[]
  localSeat: Seat
  /**
   * Phase 3B — separate от `localSeat` (perspective/geometry, непроменено
   * use-case): gate ЕДИНСТВЕНО за gift-icon eligibility
   * (canSendGiftToSeat). null (Belot spectator) -> gift икона на всички заети
   * места (spectator table gift). Participant: подава се същото като
   * localSeat.
   */
  controlledSeat?: Seat | null
  dealerSeat: Seat | null
  cutterSeat: Seat | null
  cuttingCountdownRemainingMs: number | null
  countdownSeat?: Seat | null
  countdownRemainingMs?: number | null
  countdownTotalMs?: number
  countdownKey?: string | null
  highlightSeat?: Seat | null
  highlightBadgeLabel?: string | null
  panelScale: number
  escapeHtml: EscapeHtml
  dealtHands: DealtHandsData | null
  bidBubbles: Partial<Record<Seat, SeatBidBubble>> | null
  declarationBubbles?: Partial<Record<Seat, SeatDeclarationBubble>> | null
  emojiBubbles?: Partial<Record<Seat, SeatEmojiBubble>> | null
  phraseBubbles?: Partial<Record<Seat, SeatPhraseBubble>> | null
  tournamentBotReplacements?: TournamentBotReplacementSnapshot[] | null
  // Mobile playing фаза: bid/declaration/emoji/phrase балончетата се
  // рендират отделно (createSeatBubbleLayerHtml) в собствен host над
  // static trick cards. Panel-ът (hand fan + profile каре) оставя 4-те
  // bubble wrapper div-а празни, за да няма дублиране — геометрията и
  // анимациите на fan-а/profile карето остават напълно непроменени.
  // Няма ефект извън mobile playing.
  separateBubbleLayer?: boolean
}

function renderCuttingCountdownFillStyle(
  shouldShowCuttingCountdown: boolean,
  cuttingCountdownRemainingMs: number | null,
  countdownTotalMs: number,
): string {
  if (!shouldShowCuttingCountdown || cuttingCountdownRemainingMs === null) {
    return 'opacity:0; transform:scaleX(0);'
  }

  // duration = пълният ход; delay позиционира лентата спрямо server
  // deadline-а (виж computeCountdownFillAnimation) — анимацията свършва точно
  // в deadline-а и при refresh/закъснял render продължава от реалното време.
  const { durationMs, delayMs } = computeCountdownFillAnimation(
    cuttingCountdownRemainingMs,
    countdownTotalMs,
  )

  return `
    opacity:1;
    animation: belot-active-room-cutting-countdown ${durationMs}ms linear forwards;
    animation-delay:${delayMs}ms;
    animation-fill-mode:both;
  `
}

function getCountdownActiveFlag(
  shouldShowCuttingCountdown: boolean,
  cuttingCountdownRemainingMs: number | null,
): string {
  return shouldShowCuttingCountdown && cuttingCountdownRemainingMs !== null ? '1' : '0'
}

export function renderCuttingDealerBadge(
  visualSeat: Seat,
  dealerSeat: Seat | null,
  actualSeat: Seat,
): string {
  if (dealerSeat !== actualSeat) {
    return ''
  }

  const horizontalAnchor =
    visualSeat === 'right'
      ? 'left:-12px;'
      : 'right:-12px;'
  const bottomOffset = visualSeat === 'bottom' ? '0;' : '-12px;'

  return `
    <div
      style="
        position:absolute;
        ${horizontalAnchor}
        bottom:${bottomOffset}
        width:28px;
        height:28px;
        display:inline-flex;
        align-items:center;
        justify-content:center;
        border-radius:999px;
        background:rgba(245, 187, 55, 0.98);
        color:#13253d;
        font-size:14px;
        font-weight:900;
        box-shadow:0 6px 14px rgba(0,0,0,0.22);
        z-index:25;
        pointer-events:none;
      "
    >
      D
    </div>
  `
}

export function renderBottomCuttingCountdownBar(
  shouldShowCuttingCountdown: boolean,
  cuttingCountdownRemainingMs: number | null,
  countdownTotalMs: number,
  seatId: Seat,
  countdownKey: string,
): string {
  return `
    <div
      style="
        position:absolute;
        left:148px;
        right:18px;
        bottom:10px;
        height:18px;
        border-radius:6px;
        overflow:hidden;
        background:rgba(10,10,10,0.94);
        box-shadow:
          inset 0 1px 0 rgba(255,255,255,0.08),
          0 4px 10px rgba(0,0,0,0.18);
      "
    >
      <div
        data-seat-countdown-fill="${seatId}"
        data-countdown-key="${countdownKey}"
        data-countdown-active="${getCountdownActiveFlag(
          shouldShowCuttingCountdown,
          cuttingCountdownRemainingMs,
        )}"
        style="
          position:absolute;
          inset:0;
          border-radius:6px;
          background:linear-gradient(90deg, rgba(245, 187, 55, 0.98) 0%, rgba(255, 166, 0, 0.98) 100%);
          box-shadow:
            inset 0 1px 0 rgba(255,255,255,0.22),
            0 0 10px rgba(245, 187, 55, 0.26);
          transform-origin:left center;
          ${renderCuttingCountdownFillStyle(
            shouldShowCuttingCountdown,
            cuttingCountdownRemainingMs,
            countdownTotalMs,
          )}
        "
      ></div>
    </div>
  `
}

export function renderSideCuttingCountdownFooter(
  labelText: string,
  shouldShowCuttingCountdown: boolean,
  cuttingCountdownRemainingMs: number | null,
  countdownTotalMs: number,
  seatId: Seat,
  escapeHtml: EscapeHtml,
  countdownKey: string,
  isBotReplacement = false,
): string {
  const isMobileLayout = isPhoneLayoutViewport()
  return `
    <div
      style="
        position:absolute;
        left:0;
        right:0;
        bottom:0;
        min-height:52px;
        background:rgba(10,10,10,0.94);
        border-top:1px solid rgba(220,163,58,0.36);
        overflow:hidden;
      "
    >
      <div
        data-seat-countdown-fill="${seatId}"
        data-countdown-key="${countdownKey}"
        data-countdown-active="${getCountdownActiveFlag(
          shouldShowCuttingCountdown,
          cuttingCountdownRemainingMs,
        )}"
        style="
          position:absolute;
          inset:0;
          background:linear-gradient(90deg, rgba(245, 187, 55, 0.98) 0%, rgba(255, 166, 0, 0.98) 100%);
          box-shadow:
            inset 0 1px 0 rgba(255,255,255,0.18),
            0 0 12px rgba(245, 187, 55, 0.24);
          transform-origin:left center;
          ${renderCuttingCountdownFillStyle(
            shouldShowCuttingCountdown,
            cuttingCountdownRemainingMs,
            countdownTotalMs,
          )}
        "
      ></div>

      <div
        style="
          position:relative;
          z-index:2;
          min-height:52px;
          padding:13px 14px 14px;
          color:#f4f8ff;
          text-align:center;
          font-size:${isMobileLayout ? '21px' : '18px'};
          font-weight:900;
          letter-spacing:0.03em;
          line-height:1.1;
          text-shadow:0 1px 4px rgba(0,0,0,0.35);
          white-space:nowrap;
          overflow:hidden;
          text-overflow:ellipsis;
        "
      >
        ${escapeHtml(labelText)}
      </div>
      ${isBotReplacement
        ? `
          <div style="position:relative;z-index:2;margin-top:-8px;padding-bottom:6px;">
            ${renderTournamentBotSecondaryText(escapeHtml)}
          </div>
        `
        : ''
      }
    </div>
  `
}

// Временен турнирен бот замества реален играч (виж §6 в task spec-а —
// pre-game no-show fill в tournamentCoordinator.ts): местото трябва
// визуално да остане "същият играч" — оригинално име и аватар, само с
// badge "БОТ" — вместо runtime bot participant-а (чиито identity полета
// са "Бот вместо {име}", null avatar, изкуствени за AI logic-а, не за
// показване). Не пипа runtime bot AI логиката — само overrid-ва кои
// display полета отиват в panel рендъра.
function resolveSeatIdentityForRender(
  seat: RoomSeatSnapshot,
  tournamentBotReplacements: TournamentBotReplacementSnapshot[] | null | undefined,
): { seat: RoomSeatSnapshot; isBotReplacement: boolean } {
  const replacement = tournamentBotReplacements?.find(
    (item) => item.seat === seat.seat && item.replacementActive,
  )
  if (replacement === undefined) {
    return { seat, isBotReplacement: false }
  }
  return {
    seat: {
      ...seat,
      displayName: replacement.replacedPlayer.displayName,
      avatarUrl: replacement.replacedPlayer.avatarUrl,
    },
    isBotReplacement: true,
  }
}

export function renderTournamentBotBadge(isBottomSeat: boolean): string {
  return `
    <div
      data-tournament-bot-badge="1"
      style="
        position:absolute;
        left:${isBottomSeat ? '10px' : '8px'};
        top:${isBottomSeat ? '10px' : '8px'};
        padding:${isBottomSeat ? '6px 10px' : '5px 9px'};
        border-radius:999px;
        background:rgba(250, 204, 21, 0.96);
        color:#1c1400;
        font-size:${isBottomSeat ? '11px' : '10px'};
        font-weight:900;
        letter-spacing:0.08em;
        text-transform:uppercase;
        box-shadow:0 8px 16px rgba(0,0,0,0.18);
        z-index:5;
      "
    >
      БОТ
    </div>
  `
}

function renderTournamentBotSecondaryText(escapeHtml: EscapeHtml): string {
  return `
    <div
      data-tournament-bot-secondary="1"
      style="
        color:rgba(250,204,21,0.88);
        font-size:12px;
        font-weight:700;
        line-height:1.1;
        margin-top:2px;
        white-space:nowrap;
        overflow:hidden;
        text-overflow:ellipsis;
      "
    >
      ${escapeHtml('Временно заместване')}
    </div>
  `
}

export function getCuttingSeatAvatarFallback(
  seat: RoomSeatSnapshot,
  visualSeat: Seat,
  escapeHtml: EscapeHtml,
): string {
  const trimmedName = seat.displayName.trim()

  if (trimmedName.length > 0) {
    return escapeHtml(trimmedName.charAt(0).toUpperCase())
  }

  return CUTTING_VISUAL_SEAT_INITIALS[visualSeat]
}

export function renderCuttingSeatAvatar(
  seat: RoomSeatSnapshot,
  visualSeat: Seat,
  imageBorderRadiusPx: number,
  escapeHtml: EscapeHtml,
): string {
  const displayName =
    seat.isOccupied && seat.displayName.trim().length > 0
      ? seat.displayName
      : CUTTING_VISUAL_SEAT_LABELS[visualSeat]

  if (seat.avatarUrl) {
    return `
      <img
        src="${escapeHtml(seat.avatarUrl)}"
        alt="${escapeHtml(displayName)}"
        style="
          width:100%;
          height:100%;
          object-fit:cover;
          border-radius:${imageBorderRadiusPx}px;
          display:block;
        "
      />
    `
  }

  return getCuttingSeatAvatarFallback(seat, visualSeat, escapeHtml)
}

// Дублирано копие (проектът НЕ споделя icon helper-и между render модули —
// established convention; същата функция живее и в
// renderPlayerProfilePopup.ts и renderLobbyScreen.ts).
function renderGiftBoxIcon(sizePx: number): string {
  return `<svg width="${sizePx}" height="${sizePx}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;flex:0 0 auto;vertical-align:-3px;" aria-hidden="true" focusable="false"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/></svg>`
}

/**
 * Празен slot за 60-секундния table gift overlay. Стои ВЪТРЕ в
 * data-profile-seat-btn (който вече е position:absolute и съдържа avatar
 * <img>), покривайки точно avatar image area-та — не докосва име, таймери,
 * bid статус, connectivity индикатори, ранг или резултат. Съдържанието се
 * попълва императивно от syncTableGiftOverlays() в контролера, затова тук
 * винаги се рендира празен и скрит (display:none) — така PATCH diffing-ът
 * по data-seat-avatar-url никога не трие активен overlay.
 */
/**
 * Гласов чат (Етап 4 мобилно, Етап 5 desktop): празен slot за зеленото микрофонче
 * „говори“ в data-profile-seat-btn (над gift overlay-а, z-index 7). Родителят
 * е с transform scale(panelScale) × scale(cardScale) — размерите се
 * компенсират, за да е ~19px на екрана. Горе вдясно; горе вляво, когато
 * pill-ът „Цепи“ (highlight badge) е върху аватара (страничните места).
 * Без гласова маса — нищо не се рендерира. И на desktop panelScale = stageScale
 * (без друг мащаб на слоя), така че компенсацията е същата.
 */
function renderSeatVoiceSpeakingSlot(seat: RoomSeatSnapshot, panelScale: number, cardScale: number, preferLeft: boolean, insetRealPx: number): string {
  if (seat.isBot || seat.profileId === null) return ''
  const scale = panelScale > 0 ? panelScale * cardScale : cardScale
  return renderVoiceSpeakingSlot(seat.profileId, {
    sizePx: Math.round((19 / scale) * 10) / 10,
    insetPx: Math.round((insetRealPx / scale) * 10) / 10,
    corner: preferLeft ? 'top-left' : 'top-right',
    zIndex: 7,
  })
}

function renderSeatGiftOverlaySlot(seat: Seat, borderRadiusPx: number): string {
  return `
    <div
      data-seat-gift-overlay="${seat}"
      style="
        position:absolute;
        inset:0;
        display:none;
        align-items:center;
        justify-content:center;
        border-radius:${borderRadiusPx}px;
        overflow:hidden;
        pointer-events:none;
        z-index:6;
      "
    ></div>
  `
}

/**
 * Самостоятелен gift action бутон — ИЗВЪН avatar/profile card полето (не
 * badge върху аватара). Sibling на data-seat-profile-card, absolute spрямо
 * СЪЩИЯ anchor container (data-active-room-seat-anchor) — established
 * positioning pattern, същият подход като renderCuttingDealerBadge по-горе
 * (dealer "D" badge е absolute спрямо anchor-a с негативни offset-и извън
 * card-a; card-ът е единственото visible block дете в anchor flow, затова
 * anchor bounding box следва card-a при resize/scale без нужда от отделна
 * координатна система). Pika.bg стил: dark/black background, gold border,
 * gold SVG (без emoji, без текст върху масата).
 */
function renderSeatGiftActionIcon(
  seat: RoomSeatSnapshot,
  canSendGift: boolean,
  visualSeat: Seat,
  panelScale: number,
): string {
  if (!canSendGift) {
    return ''
  }

  // Mobile-only fixed real-size compensation — desktop остава непроменен.
  // Бутонът живее ВЪТРЕ в anchor-a, който носи transform:scale(panelScale)
  // (viewport fit-to-screen) — на тесен mobile viewport panelScale може да
  // е ~0.45-0.5, значи същия CSS size, който на desktop дава ~36px реално,
  // на mobile би се свил до ~16-20px реално без компенсация. Затова е нужна
  // explicit inverse-scale компенсация (scale(1/panelScale)) САМО на
  // mobile — desktop panelScale е близо до 1 (компенсацията там е
  // практически no-op), но пак я ограничаваме до isMobileLayout, за да не
  // рискуваме desktop visual diff. Крайният rendered размер е
  // sizePx × panelScale × inverseScale = sizePx × panelScale × (1/panelScale)
  // = sizePx — значи sizePx/iconSizePx ТУК са директно реалните (screen)
  // px цели, идентични на desktop-овите (36/22), не "по-голям base преди
  // компенсация". Целта е mobile бутонът да е реално същия физически
  // размер като desktop-a, фиксиран независимо от panelScale.
  const isMobileLayout = isPhoneLayoutViewport()
  const sizePx = 36
  const iconSizePx = 22
  const offsetPx = isMobileLayout ? -62 : -32
  const inverseScale = isMobileLayout && panelScale > 0 ? 1 / panelScale : 1

  // Seat-specific placement, извън card-a изцяло (card overflow:hidden би
  // изрязал бутона, ако беше вътре):
  //  - left/right: над card-а, центриран хоризонтално спрямо card width-а.
  //  - top: вдясно от card-а, вертикално центриран.
  // Inverse-scale-ът е добавен КЪМ съществуващия center-offset transform
  // (не го замества) — transform-origin остава default (center), затова
  // scale-ът разширява бутона симетрично около собствения му център, без
  // да размества позицията, зададена от translateX/Y(-50%).
  // bottom (само Belot spectator — participant никога не подарява на
  // собственото, визуално долно място): вдясно от card-а, като top —
  // над него е ветрилото с карти.
  const positionStyle =
    visualSeat === 'top' || visualSeat === 'bottom'
      ? `right:${offsetPx}px; top:50%; transform:translateY(-50%) scale(${inverseScale});`
      : `left:50%; top:${offsetPx}px; transform:translateX(-50%) scale(${inverseScale});`

  // По-светло жълто (rgba(255,224,128,*)) вместо предишното по-тъмно
  // gold (rgba(224,168,58,*)/rgba(245,197,102,*)) — старото се сливаше
  // визуално с картите/фона зад бутона. currentColor споделен между
  // border и SVG icon (stroke="currentColor" в renderGiftBoxIcon), glow
  // в същия тон, много лек.
  return `
    <div
      data-active-room-gift-icon="${seat.seat}"
      title="Изпрати подарък"
      role="button"
      style="
        position:absolute;
        ${positionStyle}
        width:${sizePx}px;
        height:${sizePx}px;
        border-radius:10px;
        display:flex;
        align-items:center;
        justify-content:center;
        background:linear-gradient(180deg, rgba(28,28,28,0.97) 0%, rgba(10,10,10,0.98) 100%);
        border:2px solid rgba(255,224,128,0.96);
        color:rgba(255,224,128,0.98);
        box-shadow:0 6px 14px rgba(0,0,0,0.4), 0 0 6px rgba(255,224,128,0.28);
        cursor:pointer;
        pointer-events:auto;
        z-index:9;
        transition:background 0.15s ease, border-color 0.15s ease;
      "
    >${renderGiftBoxIcon(iconSizePx)}</div>
  `
}

const PANEL_CARD_WIDTH = 195
const PANEL_CARD_HEIGHT = 284
const PANEL_CARD_REVEAL_MS = 120
const PANEL_CARD_REPOSITION_MS = 150
const PANEL_CARD_REVEAL_EASING = 'ease'
const PANEL_CARD_REPOSITION_EASING = 'cubic-bezier(0.22,1,0.36,1)'

function renderPanelCardBack(): string {
  return `
    <span style="position:absolute;inset:0;border-radius:16px;background:linear-gradient(180deg,rgba(255,255,255,0.98) 0%,rgba(241,245,249,0.98) 100%);"></span>
    <span style="position:absolute;inset:11px;border-radius:12px;border:1px solid rgba(15,23,42,0.10);background-image:${getActiveRoomCardBackImageValue()};background-size:cover;background-position:center;background-repeat:no-repeat;"></span>
  `
}

function renderPanelCardFront(card: RoomCardSnapshot): string {
  return `
    <img
      src="${getCardFaceImagePath(card)}"
      alt=""
      draggable="false"
      style="
        width:100%;
        height:100%;
        display:block;
        object-fit:fill;
        pointer-events:none;
        user-select:none;
        -webkit-user-drag:none;
      "
    />
    <span
      aria-hidden="true"
      style="
        position:absolute;
        inset:4px;
        border-radius:10px;
        border:1px solid rgba(20,49,84,0.12);
        pointer-events:none;
      "
    ></span>
  `
}

function renderPanelDealtCard(
  card: RoomCardSnapshot | null,
  index: number,
  offsetX: number,
  offsetY: number,
  rotate: number,
  animStyle: string,
  mobileBottomSeat = false,
  panelScale = 1,
): string {
  const content = card !== null ? renderPanelCardFront(card) : renderPanelCardBack()
  const bottomFanScale = mobileBottomSeat ? getBottomHandMobileFanScale(panelScale) : 1
  const cardWidth = mobileBottomSeat
    ? BOTTOM_HAND_MOBILE_CARD_WIDTH * bottomFanScale
    : PANEL_CARD_WIDTH
  const cardHeight = mobileBottomSeat
    ? BOTTOM_HAND_MOBILE_CARD_HEIGHT * bottomFanScale
    : PANEL_CARD_HEIGHT
  return `
    <div style="
      position:absolute;
      left:50%;
      top:50%;
      width:${cardWidth}px;
      height:${cardHeight}px;
      border-radius:16px;
      border:1px solid rgba(255,255,255,0.24);
      box-shadow:0 8px 18px rgba(0,0,0,0.22);
      overflow:hidden;
      transform:translate(-50%,-50%) translate(${offsetX}px,${offsetY}px) rotate(${rotate}deg);
      will-change:transform, opacity;
      backface-visibility:hidden;
      transform-style:preserve-3d;
      z-index:${index + 1};
      pointer-events:none;
      ${animStyle}
    ">
      ${content}
    </div>
  `
}

function getFanOffset(
  index: number,
  count: number,
  compact = false,
  mobileBottomSeat = false,
  panelScale = 1,
): { x: number; y: number; rotate: number } {
  const bottomFanScale = mobileBottomSeat ? getBottomHandMobileFanScale(panelScale) : 1
  return getHandFanOffset(index, count, {
    spacing: (mobileBottomSeat ? BOTTOM_HAND_MOBILE_SPACING : compact ? 42 : HAND_FAN_SPACING) * bottomFanScale,
    edgeDropMax: compact ? 20 : HAND_FAN_EDGE_DROP,
    rotationStep: compact ? 3.4 : HAND_FAN_ROTATION_STEP,
    edgeDropScale: bottomFanScale,
  })
}

// Phone-only presentation branch за ЧУЖДА ръка, визуално позиционирана долу
// (Belot spectator perspective). Ветрилото е remote/compact (същите карти
// като останалите hidden ръце) и се вдига така, че долният ръб на картите
// да остава над профилния панел/action bar-а, вместо да виси под него като
// own-hand ветрилото. Чисто geometry — не носи player identity.
const REMOTE_BOTTOM_PHONE_FAN_CENTER_Y = -20

function renderPanelCardFanWrapper(
  actualSeat: Seat,
  visualSeat: Seat,
  cardElements: string,
  isOwnHand: boolean,
): string {
  let fanCenterX: number
  let fanCenterY: number

  let fanRotateDeg = 0
  const mobileSideFanOutset = isPhoneLayoutViewport() ? 34 : 0

  const mobileBottomSeat = isPhoneLayoutViewport() && visualSeat === 'bottom' && isOwnHand

  if (visualSeat === 'bottom') {
    fanCenterX = 180
    fanCenterY = 50 + (mobileBottomSeat ? BOTTOM_HAND_MOBILE_CENTER_Y_OFFSET : 0)
    fanRotateDeg = 0
  } else if (visualSeat === 'top') {
    fanCenterX = 93
    fanCenterY = 234 + PANEL_CARD_HEIGHT / 2 + 8 - 300
    fanRotateDeg = 180
  } else if (visualSeat === 'left') {
    fanCenterX = 186 + PANEL_CARD_WIDTH / 2 + 12 - 200 - mobileSideFanOutset
    fanCenterY = 117
    fanRotateDeg = 90
  } else {
    fanCenterX = -(PANEL_CARD_WIDTH / 2 + 12) + 200 + mobileSideFanOutset
    fanCenterY = 117
    fanRotateDeg = -90
  }

  const rotateStyle = fanRotateDeg !== 0 ? `rotate: ${fanRotateDeg}deg;` : ''

  return `
    <div
      data-active-room-seat-card-fan="${actualSeat}"
      style="
      position:absolute;
      left:${fanCenterX}px;
      top:${fanCenterY}px;
      width:1px;
      height:1px;
      pointer-events:none;
      z-index:1;
      ${rotateStyle}
    ">
      ${cardElements}
    </div>
  `
}

function renderDealtCardFanInPanel(
  actualSeat: Seat,
  visualSeat: Seat,
  dealtHands: DealtHandsData,
  panelScale = 1,
): string {
  const count = Math.min(dealtHands.maxCardsPerSeat, Math.max(0, dealtHands.handCounts[actualSeat] ?? 0))
  if (count === 0) return ''

  // Own-hand identity идва САМО от ownHandSeat (controlled participant) —
  // никога от визуалната позиция. Spectator (ownHandSeat=null) -> всички 4
  // ръце, вкл. визуално долната, са чужди (гърбове, remote geometry).
  const isLocalSeat = dealtHands.ownHandSeat !== null && actualSeat === dealtHands.ownHandSeat
  const cards = isLocalSeat ? dealtHands.ownHand.slice(0, count) : []

  const animDelay = dealtHands.seatAnimDelays?.[actualSeat] ?? null
  const shouldHardHideNewCardsUntilDelay =
    dealtHands.hideNewCardsUntilAnimDelaySeats?.[actualSeat] === true
  const shouldReplaceLocalHandAtReveal =
    dealtHands.replaceLocalHandAtRevealSeats?.[actualSeat] === true
  // Own-hand phone sizing само за собствената долна ръка; participant-ът е
  // винаги визуално долу, затова поведението му е непроменено.
  const mobileBottomSeat = isPhoneLayoutViewport() && visualSeat === 'bottom' && isLocalSeat
  const compactFan = isPhoneLayoutViewport() && !mobileBottomSeat
  const remoteBottomOnPhone = isPhoneLayoutViewport() && visualSeat === 'bottom' && !isLocalSeat

  const previousCards = isLocalSeat && dealtHands.previousOwnHand ? dealtHands.previousOwnHand : []
  const previousIndexById = new Map(previousCards.map((c, idx) => [c.id, idx]))

  if (
    isLocalSeat &&
    animDelay !== null &&
    shouldReplaceLocalHandAtReveal &&
    previousCards.length > 0
  ) {
    const previousCardElements = previousCards.map((card, i) => {
      const fan = getFanOffset(i, previousCards.length, compactFan, mobileBottomSeat, panelScale)
      const animStyle = `animation: belot-panel-card-hide-at-reveal 1ms linear ${animDelay}ms both;`
      return renderPanelDealtCard(card, i, fan.x, fan.y, fan.rotate, animStyle, mobileBottomSeat, panelScale)
    }).join('')
    const finalCardElements = cards.map((card, i) => {
      const fan = getFanOffset(i, count, compactFan, mobileBottomSeat, panelScale)
      const isNewCard = !previousIndexById.has(card.id)
      const animStyle = isNewCard
        ? `opacity:0; visibility:hidden; animation: belot-panel-card-hidden-appear ${PANEL_CARD_REVEAL_MS}ms ${PANEL_CARD_REVEAL_EASING} ${animDelay}ms both;`
        : `opacity:0; visibility:hidden; animation: belot-panel-card-show-at-reveal 1ms linear ${animDelay}ms both;`
      return renderPanelDealtCard(card, i, fan.x, fan.y, fan.rotate, animStyle, mobileBottomSeat, panelScale)
    }).join('')

    return renderPanelCardFanWrapper(
      actualSeat,
      visualSeat,
      `${previousCardElements}${finalCardElements}`,
      isLocalSeat,
    )
  }

  const cardElements = Array.from({ length: count }, (_, i) => {
    const fanTo = getFanOffset(i, count, compactFan, mobileBottomSeat, panelScale)
    const card = isLocalSeat ? (cards[i] ?? null) : null

    let animStyle = ''
    if (animDelay !== null) {
      if (isLocalSeat && card !== null) {
        const prevIdx = previousIndexById.get(card.id)
        if (prevIdx === undefined) {
          // New card — appears at its sorted position when packet arrives
          animStyle = shouldHardHideNewCardsUntilDelay
            ? `opacity:0; visibility:hidden; animation: belot-panel-card-hidden-appear ${PANEL_CARD_REVEAL_MS}ms ${PANEL_CARD_REVEAL_EASING} ${animDelay}ms both;`
            : `animation: belot-panel-card-appear ${PANEL_CARD_REVEAL_MS}ms ${PANEL_CARD_REVEAL_EASING} ${animDelay}ms both;`
        } else {
          // Existing card — repositions from its old sorted position to its new sorted position
          const fanFrom = getFanOffset(prevIdx, previousCards.length, compactFan, mobileBottomSeat, panelScale)
          animStyle = `
            --px-from:${fanFrom.x}px; --py-from:${fanFrom.y}px; --pr-from:${fanFrom.rotate}deg;
            --px-to:${fanTo.x}px; --py-to:${fanTo.y}px; --pr-to:${fanTo.rotate}deg;
            animation: belot-panel-card-reposition ${PANEL_CARD_REPOSITION_MS}ms ${PANEL_CARD_REPOSITION_EASING} ${animDelay}ms both;
          `
        }
      } else if (!isLocalSeat) {
        // Non-local seat: index-based logic (card backs, no face data)
        if (i >= dealtHands.animStartIndex) {
          animStyle = shouldHardHideNewCardsUntilDelay
            ? `opacity:0; visibility:hidden; animation: belot-panel-card-hidden-appear ${PANEL_CARD_REVEAL_MS}ms ${PANEL_CARD_REVEAL_EASING} ${animDelay}ms both;`
            : `animation: belot-panel-card-appear ${PANEL_CARD_REVEAL_MS}ms ${PANEL_CARD_REVEAL_EASING} ${animDelay}ms both;`
        } else {
          const fanFrom = getFanOffset(i, dealtHands.animStartIndex, compactFan, mobileBottomSeat, panelScale)
          animStyle = `
            --px-from:${fanFrom.x}px; --py-from:${fanFrom.y}px; --pr-from:${fanFrom.rotate}deg;
            --px-to:${fanTo.x}px; --py-to:${fanTo.y}px; --pr-to:${fanTo.rotate}deg;
            animation: belot-panel-card-reposition ${PANEL_CARD_REPOSITION_MS}ms ${PANEL_CARD_REPOSITION_EASING} ${animDelay}ms both;
          `
        }
      }
    }

    return renderPanelDealtCard(card, i, fanTo.x, fanTo.y, fanTo.rotate, animStyle, mobileBottomSeat, panelScale)
  }).join('')

  // Fan center relative to each panel's anchor point (in unscaled panel coords)
  // Bottom panel: 360×138, center cards at right portion (x=248) above panel center (y=-60 from panel top = above panel)
  // Side panels: 186×234, cards float above panel top (y=-60)
  // Top panel: same as side but mirror
  let fanCenterX: number
  let fanCenterY: number

  let fanRotateDeg = 0
  const mobileSideFanOutset = isPhoneLayoutViewport() ? 34 : 0

  if (visualSeat === 'bottom') {
    fanCenterX = 180
    fanCenterY = remoteBottomOnPhone
      ? REMOTE_BOTTOM_PHONE_FAN_CENTER_Y
      : (-PANEL_CARD_HEIGHT / 2 - 8 + 200) + (mobileBottomSeat ? BOTTOM_HAND_MOBILE_CENTER_Y_OFFSET : 0)
    fanRotateDeg = 0
  } else if (visualSeat === 'top') {
    fanCenterX = 93
    fanCenterY = 234 + PANEL_CARD_HEIGHT / 2 + 8 - 300
    fanRotateDeg = 180
  } else if (visualSeat === 'left') {
    fanCenterX = 186 + PANEL_CARD_WIDTH / 2 + 12 - 200 - mobileSideFanOutset
    fanCenterY = 117
    fanRotateDeg = 90
  } else {
    fanCenterX = -(PANEL_CARD_WIDTH / 2 + 12) + 200 + mobileSideFanOutset
    fanCenterY = 117
    fanRotateDeg = -90
  }

  const rotateStyle = fanRotateDeg !== 0 ? `rotate: ${fanRotateDeg}deg;` : ''

  return `
    <div
      data-active-room-seat-card-fan="${actualSeat}"
      style="
      position:absolute;
      left:${fanCenterX}px;
      top:${fanCenterY}px;
      width:1px;
      height:1px;
      pointer-events:none;
      z-index:1;
      ${rotateStyle}
    ">
      ${cardElements}
    </div>
  `
}

const BID_BUBBLE_TOTAL_MS = 1500

function getBubblePlacement(
  visualSeat: Seat,
  offsetIndex: number,
): {
  wrapperStyle: string
  tailStyle: string
} {
  if (visualSeat === 'bottom') {
    const bottomPx = 156 + offsetIndex * 86
    return {
      wrapperStyle: `bottom:${bottomPx}px;left:50%;transform:translateX(-50%);`,
      tailStyle: `
        left:50%;
        bottom:0;
        width:24px;
        height:14px;
        clip-path:polygon(50% 100%, 0 0, 100% 0);
        transform:translate(-50%, 90%);
      `,
    }
  }

  if (visualSeat === 'top') {
    const topPx = 170 + offsetIndex * 72
    return {
      wrapperStyle: `left:202px;top:${topPx}px;transform:none;`,
      tailStyle: `
        left:0;
        top:50%;
        width:16px;
        height:24px;
        clip-path:polygon(0 50%, 100% 0, 100% 100%);
        transform:translate(-88%, -50%);
      `,
    }
  }

  if (visualSeat === 'left') {
    const topPx = 84 + offsetIndex * 72
    return {
      wrapperStyle: `left:202px;top:${topPx}px;transform:none;`,
      tailStyle: `
        left:0;
        top:50%;
        width:16px;
        height:24px;
        clip-path:polygon(0 50%, 100% 0, 100% 100%);
        transform:translate(-88%, -50%);
      `,
    }
  }

  const topPx = 84 + offsetIndex * 72
  return {
    wrapperStyle: `right:202px;top:${topPx}px;transform:none;`,
    tailStyle: `
      right:0;
      top:50%;
      width:16px;
      height:24px;
      clip-path:polygon(100% 50%, 0 0, 0 100%);
      transform:translate(88%, -50%);
    `,
  }
}

function getPhraseBubblePlacement(
  visualSeat: Seat,
  offsetIndex: number,
): string {
  if (visualSeat === 'bottom') {
    const bottomPx = 22 + offsetIndex * 72
    return `left:380px;bottom:${bottomPx}px;transform:none;`
  }

  return getBubblePlacement(visualSeat, offsetIndex).wrapperStyle
}

export function renderBidBubble(
  visualSeat: Seat,
  bubble: SeatBidBubble,
  escapeHtml: EscapeHtml,
): string {
  const totalMs = BID_BUBBLE_TOTAL_MS
  const fadeInEnd = Math.round((160 / totalMs) * 100)
  const fadeOutStart = Math.round(((totalMs - 220) / totalMs) * 100)
  const keyframes = `@keyframes bbb-${visualSeat}{0%{opacity:0}${fadeInEnd}%{opacity:1}${fadeOutStart}%{opacity:1}100%{opacity:0}}`

  const { wrapperStyle, tailStyle } = getBubblePlacement(visualSeat, 0)

  const elapsed = Math.min(bubble.elapsedMs, totalMs)
  const bubbleBackground =
    'linear-gradient(180deg, rgba(255,255,255,0.99) 0%, rgba(246,248,252,0.97) 100%)'

  return `
    <style>${keyframes}</style>
    <div style="
      position:absolute;
      ${wrapperStyle}
      pointer-events:none;
      z-index:10;
      animation:bbb-${visualSeat} ${totalMs}ms ease-out forwards;
      animation-delay:-${elapsed}ms;
      animation-fill-mode:both;
    ">
      <div style="
        position:relative;
        border:1px solid rgba(15,23,42,0.10);
        border-radius:18px;
        padding:12px 20px;
        background:${bubbleBackground};
        color:#1e293b;
        font-size:26px;
        font-weight:800;
        line-height:1.1;
        white-space:nowrap;
        box-shadow:
          0 10px 22px rgba(15,23,42,0.16),
          0 3px 10px rgba(15,23,42,0.10);
      ">
        <div style="
          position:absolute;
          background:${bubbleBackground};
          box-shadow:0 4px 10px rgba(15,23,42,0.06);
          ${tailStyle}
        "></div>
        ${escapeHtml(bubble.label)}
      </div>
    </div>
  `
}

function renderDeclarationBubble(
  visualSeat: Seat,
  bubble: SeatDeclarationBubble,
  hasBidBubble: boolean,
  escapeHtml: EscapeHtml,
): string {
  if (bubble.lines.length === 0) {
    return ''
  }

  const { wrapperStyle, tailStyle } = getBubblePlacement(visualSeat, hasBidBubble ? 1 : 0)
  const bubbleBackground =
    'linear-gradient(180deg, rgba(255,255,255,0.99) 0%, rgba(246,248,252,0.97) 100%)'

  return `
    <div style="
      position:absolute;
      ${wrapperStyle}
      pointer-events:none;
      z-index:11;
    ">
      <div style="
        position:relative;
        min-width:124px;
        max-width:240px;
        border:1px solid rgba(15,23,42,0.10);
        border-radius:18px;
        padding:10px 16px;
        background:${bubbleBackground};
        color:#1e293b;
        font-size:22px;
        font-weight:850;
        line-height:1.14;
        text-align:center;
        white-space:normal;
        box-shadow:
          0 10px 22px rgba(15,23,42,0.16),
          0 3px 10px rgba(15,23,42,0.10);
      ">
        <div style="
          position:absolute;
          background:${bubbleBackground};
          box-shadow:0 4px 10px rgba(15,23,42,0.06);
          ${tailStyle}
        "></div>
        <div style="
          position:relative;
          z-index:2;
          display:flex;
          flex-direction:column;
          align-items:center;
          gap:4px;
        ">
          ${bubble.lines.map((line) => `<div>${escapeHtml(line)}</div>`).join('')}
        </div>
      </div>
    </div>
  `
}

const EMOJI_BUBBLE_TOTAL_MS = 4000

function renderEmojiBubble(
  visualSeat: Seat,
  bubble: SeatEmojiBubble,
  offsetIndex: number,
): string {
  const totalMs = EMOJI_BUBBLE_TOTAL_MS
  const fadeInEnd = Math.round((200 / totalMs) * 100)
  const fadeOutStart = Math.round(((totalMs - 400) / totalMs) * 100)
  const keyframes = `@keyframes emb-${visualSeat}-${offsetIndex}{0%{opacity:0}${fadeInEnd}%{opacity:1}${fadeOutStart}%{opacity:1}100%{opacity:0}}`

  const { wrapperStyle, tailStyle } = getBubblePlacement(visualSeat, offsetIndex)
  const elapsed = Math.min(bubble.elapsedMs, totalMs)
  const delay = -elapsed / 1000

  return `
    <style>${keyframes}</style>
    <div
      data-emoji-reaction-key="${bubble.reactionKey}"
      style="
        position:absolute;
        ${wrapperStyle}
        z-index:30;
        pointer-events:none;
        animation:emb-${visualSeat}-${offsetIndex} ${totalMs}ms linear both;
        animation-delay:${delay}s;
      "
    >
      <div
        style="
          position:relative;
          width:90px;
          height:90px;
          border-radius:50%;
          background:rgba(255,255,255,0.95);
          box-shadow:0 4px 16px rgba(0,0,0,0.22);
          display:flex;
          align-items:center;
          justify-content:center;
        "
      >
        <img
          src="${getAnimatedEmojiUrl(bubble.emojiId)}"
          alt=""
          style="width:85px;height:85px;object-fit:contain;"
        >
        <div style="
          position:absolute;
          background:rgba(255,255,255,0.95);
          box-shadow:0 4px 10px rgba(15,23,42,0.06);
          ${tailStyle}
        "></div>
      </div>
    </div>
  `
}

const PHRASE_BUBBLE_TOTAL_MS = 4500

function renderPhraseBubble(
  visualSeat: Seat,
  bubble: SeatPhraseBubble,
  offsetIndex: number,
  escapeHtml: EscapeHtml,
): string {
  const isMobileLayout = isPhoneLayoutViewport()
  const totalMs = PHRASE_BUBBLE_TOTAL_MS
  const fadeInEnd = Math.round((180 / totalMs) * 100)
  const fadeOutStart = Math.round(((totalMs - 420) / totalMs) * 100)
  const keyframes = `@keyframes phb-${visualSeat}-${offsetIndex}{0%{opacity:0;transform:translateY(4px) scale(0.98)}${fadeInEnd}%{opacity:1;transform:translateY(0) scale(1)}${fadeOutStart}%{opacity:1;transform:translateY(0) scale(1)}100%{opacity:0;transform:translateY(-3px) scale(0.98)}}`

  const wrapperStyle = getPhraseBubblePlacement(visualSeat, offsetIndex)
  const elapsed = Math.min(bubble.elapsedMs, totalMs)
  const delay = -elapsed / 1000

  return `
    <style>${keyframes}</style>
    <div
      style="
        position:absolute;
        ${wrapperStyle}
        z-index:31;
        pointer-events:none;
        animation:phb-${visualSeat}-${offsetIndex} ${totalMs}ms linear both;
        animation-delay:${delay}s;
      "
    >
      <div
        style="
          position:relative;
          max-width:230px;
          min-width:138px;
          box-sizing:border-box;
          padding:12px 16px;
          border-radius:14px;
          border:2px solid #111111;
          background:#ffffff;
          box-shadow:0 8px 20px rgba(0,0,0,0.24);
          color:#111111;
          font-size:${isMobileLayout ? '20px' : '18px'};
          line-height:1.18;
          font-weight:900;
          text-align:center;
        "
      >
        ${escapeHtml(bubble.text)}
      </div>
    </div>
  `
}

// Само mobile preset phrase bubbles: маркирано съдържание за отделния,
// untransformed body-level overlay (виж syncMobilePhraseOverlay.ts).
// Позицията НЕ се задава тук — само визуалният markup. Размерите са
// explicit умножени по panelScale, за да запазят същия визуален размер,
// какъвто bubble-ът имаше в стария path (там беше nested в
// transform:scale(panelScale) anchor; тук overlay-ят е untransformed).
export function createMobilePhraseOverlayHtml(
  seats: RoomSeatSnapshot[],
  localSeat: Seat,
  phraseBubbles: Partial<Record<Seat, SeatPhraseBubble>> | null | undefined,
  panelScale: number,
  escapeHtml: EscapeHtml,
): string {
  if (!phraseBubbles) {
    return ''
  }

  const bubbles = SEAT_ORDER
    .filter((actualSeat) => phraseBubbles[actualSeat] && seats.some((s) => s.seat === actualSeat))
    .map((actualSeat) => {
      const bubble = phraseBubbles[actualSeat]!
      const visualSeat = getVisualSeatForLocalPerspective(actualSeat, localSeat)
      const minWidth = Math.round(138 * panelScale)
      const maxWidth = Math.round(230 * panelScale)
      const paddingV = Math.round(12 * panelScale)
      const paddingH = Math.round(16 * panelScale)
      const fontSize = Math.round(20 * panelScale)
      const borderRadius = Math.round(14 * panelScale)
      const borderWidth = Math.max(1, Math.round(2 * panelScale))

      return `
        <div
          data-mobile-phrase-bubble="${actualSeat}"
          data-mobile-phrase-seat-visual="${visualSeat}"
          style="
            position:fixed;
            left:0;
            top:0;
            max-width:${maxWidth}px;
            min-width:${minWidth}px;
            box-sizing:border-box;
            padding:${paddingV}px ${paddingH}px;
            border-radius:${borderRadius}px;
            border:${borderWidth}px solid #111111;
            background:#ffffff;
            box-shadow:0 8px 20px rgba(0,0,0,0.24);
            color:#111111;
            font-size:${fontSize}px;
            line-height:1.18;
            font-weight:900;
            text-align:center;
            visibility:hidden;
            pointer-events:none;
          "
        >
          ${escapeHtml(bubble.text)}
        </div>
      `
    })
    .join('')

  return bubbles
}

export function createCuttingSeatPanelHtml(
  rawSeat: RoomSeatSnapshot,
  visualSeat: Seat,
  dealerSeat: Seat | null,
  countdownSeat: Seat | null,
  countdownRemainingMs: number | null,
  countdownTotalMs: number,
  highlightSeat: Seat | null,
  highlightBadgeLabel: string | null,
  panelScale: number,
  escapeHtml: EscapeHtml,
  dealtHands: DealtHandsData | null,
  bidBubbles: Partial<Record<Seat, SeatBidBubble>> | null,
  declarationBubbles: Partial<Record<Seat, SeatDeclarationBubble>> | null,
  countdownKey: string,
  emojiBubbles: Partial<Record<Seat, SeatEmojiBubble>> | null,
  phraseBubbles: Partial<Record<Seat, SeatPhraseBubble>> | null,
  tournamentBotReplacements?: TournamentBotReplacementSnapshot[] | null,
  skipBubbleRender = false,
  // Вече неизползван тук (gift eligibility мина на controlledSeat по-долу)
  // — пазим позиционния слот, за да не чупим call site-а.
  _localSeat?: Seat | null,
  /** Phase 3B — виж RenderCuttingSeatPanelsOptions.controlledSeat коментара. */
  controlledSeat?: Seat | null,
): string {
  const { seat, isBotReplacement } = resolveSeatIdentityForRender(rawSeat, tournamentBotReplacements)
  // Phase 3B.2 (D4): "ТИ" принадлежи на КОНТРОЛИРАНИЯ seat, не на визуално
  // долния. Spectator (controlledSeat=null) никъде няма "ТИ". undefined
  // (call site без controlledSeat) запазва legacy семантиката
  // controlled == perspective.
  const resolvedControlledSeat = controlledSeat === undefined ? (_localSeat ?? null) : controlledSeat
  const isControlledSeat = resolvedControlledSeat !== null && seat.seat === resolvedControlledSeat
  // Подарък може да се прати към всеки различен от собственото място —
  // включително bots (Stage 2.1), стига да имат реален profileId (regular
  // matchmaking bots имат стабилен DB-backed profileId, виж
  // resolveTableGiftParticipants.ts коментара; rare fallback bot без
  // profileId просто не показва иконата тук — graceful degradation, не
  // crash). isBotReplacement (tournament no-show takeover, показва
  // оригиналния ЧОВЕШКИ replaced player визуално) остава изключен — твърде
  // много неясна semantics кой реално получава подаръка в тоя edge case.
  // controlledSeat (НЕ localSeat/perspective):
  //  - participant (controlledSeat = собственото място) -> всяко друго място;
  //  - Belot spectator (controlledSeat === null, изрично) -> ВСИЧКИТЕ заети
  //    места (spectator table gift; сървърът валидира получателя срещу
  //    гледаната стая), вкл. визуално 'bottom';
  //  - legacy call site без controlledSeat (undefined) -> без gift икона.
  const isSpectatorViewerGift = controlledSeat === null
  const canSendGiftToSeat =
    seat.isOccupied &&
    !isBotReplacement &&
    // Отбележи: != null (не !== null) — покрива и undefined, който идва от
    // по-стар сървър/snapshot без profileId поле.
    seat.profileId != null &&
    seat.profileId.length > 0 &&
    (isSpectatorViewerGift || (controlledSeat != null && seat.seat !== controlledSeat))
  const isBottomSeat = visualSeat === 'bottom'
  const isMobileLayout = isPhoneLayoutViewport()
  const isCountdownSeat = seat.seat === countdownSeat
  const isHighlightedSeat = seat.seat === highlightSeat
  const shouldShowCuttingCountdown = isCountdownSeat
  const displayCountdownRemainingMs = countdownRemainingMs
  const displayName =
    seat.isOccupied && seat.displayName.trim().length > 0
      ? seat.displayName
      : 'Свободно място'
  const footerLabel =
    seat.isOccupied && displayName.trim().length > 0
      ? displayName
      : CUTTING_VISUAL_SEAT_LABELS[visualSeat]
  const borderColor = isHighlightedSeat ? 'rgba(245, 187, 55, 0.96)' : 'rgba(220,163,58,0.62)'
  const borderWidthPx = 2
  const shadow = isHighlightedSeat
    ? '0 0 0 2px rgba(245, 187, 55, 0.96), 0 0 24px rgba(245, 187, 55, 0.36), 0 16px 28px rgba(0,0,0,0.24)'
    : '0 14px 28px rgba(0,0,0,0.24)'
  const cutterBadgeHtml = isHighlightedSeat && highlightBadgeLabel
    ? `
        <div
          style="
            position:absolute;
            right:${isBottomSeat ? '10px' : '8px'};
            top:${isBottomSeat ? '10px' : '8px'};
            padding:${isBottomSeat ? '6px 10px' : '5px 9px'};
            border-radius:999px;
            background:rgba(245, 187, 55, 0.98);
            color:#13253d;
            font-size:${isBottomSeat ? '11px' : '10px'};
            font-weight:900;
            letter-spacing:0.08em;
            text-transform:uppercase;
            box-shadow:0 8px 16px rgba(0,0,0,0.18);
          "
        >
          ${escapeHtml(highlightBadgeLabel)}
        </div>
      `
    : ''

  const hasBidBubble = Boolean(bidBubbles?.[seat.seat])
  const bubbleHtml = bidBubbles?.[seat.seat]
    ? renderBidBubble(visualSeat, bidBubbles[seat.seat]!, escapeHtml)
    : ''
  const hasDeclarationBubble = Boolean(declarationBubbles?.[seat.seat]?.lines.length)
  const declarationBubbleHtml = declarationBubbles?.[seat.seat]
    ? renderDeclarationBubble(
        visualSeat,
        declarationBubbles[seat.seat]!,
        hasBidBubble,
        escapeHtml,
      )
    : ''
  const emojiOffsetIndex = (hasBidBubble ? 1 : 0) + (hasDeclarationBubble ? 1 : 0)
  const emojiBubbleHtml = emojiBubbles?.[seat.seat]
    ? renderEmojiBubble(visualSeat, emojiBubbles[seat.seat]!, emojiOffsetIndex)
    : ''
  const phraseOffsetIndex = emojiOffsetIndex + (emojiBubbles?.[seat.seat] ? 1 : 0)
  // Mobile preset phrase bubbles се рендират в отделен, untransformed
  // body-level overlay (createMobilePhraseOverlayHtml/syncMobilePhraseOverlay),
  // позициониран спрямо реалния profile card rect — не тук. Desktop
  // продължава по стария path непроменен.
  const phraseBubbleHtml = phraseBubbles?.[seat.seat] && !isPhoneLayoutViewport()
    ? renderPhraseBubble(visualSeat, phraseBubbles[seat.seat]!, phraseOffsetIndex, escapeHtml)
    : ''

  if (isBottomSeat) {
    return `
      <div
        data-active-room-seat-anchor="${seat.seat}"
        data-seat-avatar-url="${escapeHtml(seat.avatarUrl ?? '')}"
        data-seat-highlighted="${isHighlightedSeat}"
        style="
          position:absolute;
          ${getCuttingSeatPanelAnchorStyle(visualSeat, panelScale)}
          z-index:4;
          pointer-events:none;
        "
      >
        <div data-seat-bid-bubble="${seat.seat}">${skipBubbleRender ? '' : bubbleHtml}</div>
        <div data-seat-declaration-bubble="${seat.seat}">${skipBubbleRender ? '' : declarationBubbleHtml}</div>
        <div data-seat-emoji-bubble="${seat.seat}">${skipBubbleRender ? '' : emojiBubbleHtml}</div>
        <div data-seat-phrase-bubble="${seat.seat}">${skipBubbleRender ? '' : phraseBubbleHtml}</div>
        ${dealtHands ? renderDealtCardFanInPanel(seat.seat, visualSeat, dealtHands, panelScale) : ''}
        <div
          data-seat-profile-card="${seat.seat}"
          style="
            position:relative;
            width:360px;
            height:138px;
            box-sizing:border-box;
            border-radius:20px;
            border:${borderWidthPx}px solid ${borderColor};
            background:
              radial-gradient(circle at 22% 22%, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0.025) 18%, rgba(255,255,255,0.0) 40%),
              linear-gradient(180deg, rgba(34,34,34,0.97) 0%, rgba(18,18,18,0.98) 54%, rgba(8,8,8,0.99) 100%);
            box-shadow:${shadow};
            overflow:hidden;
            z-index:${dealtHands ? 20 : 2};
            transform:scale(0.8);
            transform-origin:bottom center;
          "
        >
          <div
            data-profile-seat-btn="${seat.seat}"
            style="
              position:absolute;
              left:4px;
              top:4px;
              bottom:4px;
              width:122px;
              border-radius:18px;
              background:
                linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(232,240,248,0.98) 100%);
              box-shadow:
                inset 0 1px 0 rgba(255,255,255,0.8),
                0 10px 18px rgba(0,0,0,0.18);
              display:flex;
              align-items:center;
              justify-content:center;
              color:#16314f;
              font-size:45px;
              font-weight:900;
              letter-spacing:0.04em;
              cursor:pointer;
              pointer-events:auto;
            "
          >
            ${renderCuttingSeatAvatar(seat, visualSeat, 18, escapeHtml)}
            ${renderLevelBadge(seat.level)}
            ${renderSeatGiftOverlaySlot(seat.seat, 18)}
            ${renderSeatVoiceSpeakingSlot(seat, panelScale, 0.8, false, 3)}
          </div>

          ${isControlledSeat
            ? `
          <div
            style="
              position:absolute;
              left:148px;
              top:17px;
              color:#f4f8ff;
              font-size:25px;
              font-weight:900;
              letter-spacing:0.03em;
              line-height:1;
              text-transform:uppercase;
              text-shadow:0 2px 8px rgba(0,0,0,0.22);
            "
          >
            ${CUTTING_VISUAL_SEAT_LABELS[visualSeat]}
          </div>
`
            : ''}
          <div
            style="
              position:absolute;
              left:148px;
              right:18px;
              top:${isControlledSeat ? '58px' : '44px'};
              color:#f8fafc;
              font-size:${isMobileLayout ? '25px' : '22px'};
              font-weight:800;
              line-height:1.1;
              white-space:nowrap;
              overflow:hidden;
              text-overflow:ellipsis;
            "
          >
            ${escapeHtml(displayName)}
          </div>
          ${isBotReplacement
            ? `
              <div style="position:absolute;left:148px;right:18px;top:84px;">
                ${renderTournamentBotSecondaryText(escapeHtml)}
              </div>
            `
            : ''
          }
          ${isBotReplacement ? renderTournamentBotBadge(true) : ''}

          ${renderBottomCuttingCountdownBar(
            shouldShowCuttingCountdown,
            displayCountdownRemainingMs,
            countdownTotalMs,
            seat.seat,
            countdownKey,
          )}
          ${cutterBadgeHtml}
        </div>
        ${renderCuttingDealerBadge(visualSeat, dealerSeat, seat.seat)}
        ${renderSeatGiftActionIcon(seat, canSendGiftToSeat, visualSeat, panelScale)}
      </div>
    `
  }

  return `
    <div
      data-active-room-seat-anchor="${seat.seat}"
      data-seat-avatar-url="${escapeHtml(seat.avatarUrl ?? '')}"
      data-seat-highlighted="${isHighlightedSeat}"
      style="
        position:absolute;
        ${getCuttingSeatPanelAnchorStyle(visualSeat, panelScale)}
        z-index:4;
        pointer-events:none;
      "
    >
      <div data-seat-bid-bubble="${seat.seat}">${skipBubbleRender ? '' : bubbleHtml}</div>
      <div data-seat-declaration-bubble="${seat.seat}">${skipBubbleRender ? '' : declarationBubbleHtml}</div>
      <div data-seat-emoji-bubble="${seat.seat}">${skipBubbleRender ? '' : emojiBubbleHtml}</div>
      <div data-seat-phrase-bubble="${seat.seat}">${skipBubbleRender ? '' : phraseBubbleHtml}</div>
      ${dealtHands ? renderDealtCardFanInPanel(seat.seat, visualSeat, dealtHands, panelScale) : ''}
      <div
        data-seat-profile-card="${seat.seat}"
        style="
          position:relative;
          width:186px;
          height:234px;
          border-radius:18px;
          border:${borderWidthPx}px solid ${borderColor};
          background:
            radial-gradient(circle at 35% 30%, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0.025) 18%, rgba(255,255,255,0.0) 40%),
            linear-gradient(180deg, rgba(34,34,34,0.97) 0%, rgba(18,18,18,0.98) 52%, rgba(8,8,8,0.99) 100%);
          box-shadow:${shadow};
          overflow:hidden;
          z-index:2;
          transform:scale(0.9);
          transform-origin:${visualSeat === 'top' ? 'top center' : visualSeat === 'left' ? 'left center' : 'right center'};
        "
      >
        <div
          data-profile-seat-btn="${seat.seat}"
          style="
            position:absolute;
            top:8px;
            left:8px;
            right:8px;
            bottom:64px;
            border-radius:16px;
            background:
              linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(232,240,248,0.98) 100%);
            box-shadow:
              inset 0 1px 0 rgba(255,255,255,0.8),
              0 10px 18px rgba(0,0,0,0.18);
            display:flex;
            align-items:center;
            justify-content:center;
            color:#16314f;
            font-size:56px;
            font-weight:900;
            letter-spacing:0.04em;
            cursor:pointer;
            pointer-events:auto;
          "
        >
          ${renderCuttingSeatAvatar(seat, visualSeat, 16, escapeHtml)}
          ${renderLevelBadge(seat.level)}
          ${renderSeatGiftOverlaySlot(seat.seat, 16)}
          ${renderSeatVoiceSpeakingSlot(seat, panelScale, 0.9, isHighlightedSeat && Boolean(highlightBadgeLabel), 6)}
        </div>

        ${renderSideCuttingCountdownFooter(
          footerLabel,
          shouldShowCuttingCountdown,
          displayCountdownRemainingMs,
          countdownTotalMs,
          seat.seat,
          escapeHtml,
          countdownKey,
          isBotReplacement,
        )}

        ${isBotReplacement ? renderTournamentBotBadge(false) : ''}
        ${cutterBadgeHtml}
      </div>
      ${renderCuttingDealerBadge(visualSeat, dealerSeat, seat.seat)}
      ${renderSeatGiftActionIcon(seat, canSendGiftToSeat, visualSeat, panelScale)}
    </div>
  `
}

export function createCuttingSeatPanelsHtml(
  options: RenderCuttingSeatPanelsOptions,
): string {
  const {
    seats,
    localSeat,
    controlledSeat,
    dealerSeat,
    cutterSeat,
    cuttingCountdownRemainingMs,
    countdownSeat,
    countdownRemainingMs,
    countdownTotalMs,
    countdownKey,
    highlightSeat,
    highlightBadgeLabel,
    panelScale,
    escapeHtml,
    dealtHands,
    bidBubbles,
    declarationBubbles,
    emojiBubbles,
    phraseBubbles,
    tournamentBotReplacements,
    separateBubbleLayer,
  } = options
  const effectiveCountdownSeat =
    countdownSeat === undefined ? cutterSeat : countdownSeat
  const effectiveCountdownRemainingMs =
    countdownRemainingMs === undefined
      ? cuttingCountdownRemainingMs
      : countdownRemainingMs
  const effectiveCountdownTotalMs =
    countdownTotalMs === undefined ? DEFAULT_HUMAN_TURN_TIMEOUT_MS : countdownTotalMs
  const effectiveHighlightSeat =
    highlightSeat === undefined ? cutterSeat : highlightSeat
  const effectiveHighlightBadgeLabel =
    effectiveHighlightSeat !== null
      ? highlightBadgeLabel === undefined
        ? 'Цепи'
        : highlightBadgeLabel
      : null
  const seatMap = new Map(seats.map((seat) => [seat.seat, seat]))
  const visualOrder: readonly Seat[] = ['top', 'left', 'right', 'bottom']

  const panels = SEAT_ORDER.map((actualSeat) => {
    const seatSnapshot = seatMap.get(actualSeat) ?? createEmptySeatSnapshot(actualSeat)
    const visualSeat = getVisualSeatForLocalPerspective(actualSeat, localSeat)

    return {
      seatSnapshot,
      visualSeat,
    }
  })
    .sort((first, second) => {
      return visualOrder.indexOf(first.visualSeat) - visualOrder.indexOf(second.visualSeat)
    })
    .map(({ seatSnapshot, visualSeat }) => {
      return createCuttingSeatPanelHtml(
        seatSnapshot,
        visualSeat,
        dealerSeat,
        effectiveCountdownSeat,
        effectiveCountdownRemainingMs,
        effectiveCountdownTotalMs,
        effectiveHighlightSeat,
        effectiveHighlightBadgeLabel,
        panelScale,
        escapeHtml,
        dealtHands,
        bidBubbles ?? null,
        declarationBubbles ?? null,
        countdownKey ?? '',
        emojiBubbles ?? null,
        phraseBubbles ?? null,
        tournamentBotReplacements ?? null,
        separateBubbleLayer === true,
        localSeat,
        controlledSeat,
      )
    })
    .join('')
  const fixedLayerInsetStyle = isPhoneLayoutViewport()
    ? `left:0;right:0;top:0;bottom:${ACTIVE_ROOM_MOBILE_BOTTOM_NAV_HEIGHT}px;`
    : 'inset:0;'

  return `
    <style>
      @keyframes belot-active-room-cutting-countdown {
        0% { transform:scaleX(1); }
        100% { transform:scaleX(0); }
      }
      @keyframes belot-panel-card-appear {
        0% { opacity:0; scale:0.97; }
        100% { opacity:1; scale:1; }
      }
      @keyframes belot-panel-card-hidden-appear {
        0% { visibility:hidden; opacity:0; scale:0.97; }
        1% { visibility:visible; opacity:0; scale:0.97; }
        100% { visibility:visible; opacity:1; scale:1; }
      }
      @keyframes belot-panel-card-hide-at-reveal {
        0% { visibility:visible; opacity:1; }
        99% { visibility:visible; opacity:1; }
        100% { visibility:hidden; opacity:0; }
      }
      @keyframes belot-panel-card-show-at-reveal {
        0% { visibility:hidden; opacity:0; }
        99% { visibility:hidden; opacity:0; }
        100% { visibility:visible; opacity:1; }
      }
      @keyframes belot-panel-card-reposition {
        0% { transform:translate(-50%,-50%) translate(var(--px-from),var(--py-from)) rotate(var(--pr-from)); }
        100% { transform:translate(-50%,-50%) translate(var(--px-to),var(--py-to)) rotate(var(--pr-to)); }
      }
      [data-active-room-gift-icon]:hover {
        background:linear-gradient(180deg, rgba(48,42,20,0.97) 0%, rgba(22,18,6,0.98) 100%) !important;
        border-color:rgba(255,224,128,1) !important;
      }
    </style>

    <div
      style="
        position:fixed;
        ${fixedLayerInsetStyle}
        z-index:3;
        pointer-events:none;
      "
    >
      ${panels}
    </div>
  `
}

export type SeatBubbleLayerOptions = {
  seats: RoomSeatSnapshot[]
  localSeat: Seat
  panelScale: number
  bidBubbles: Partial<Record<Seat, SeatBidBubble>> | null
  declarationBubbles: Partial<Record<Seat, SeatDeclarationBubble>> | null
  emojiBubbles: Partial<Record<Seat, SeatEmojiBubble>> | null
  phraseBubbles: Partial<Record<Seat, SeatPhraseBubble>> | null
  escapeHtml: EscapeHtml
}

// Само за mobile playing фаза: рендира bid/declaration/emoji/phrase
// балончетата на всички места в собствен, изолиран host — над static
// trick cards. Извиква се ЗАЕДНО с createCuttingSeatPanelsHtml(...,
// separateBubbleLayer:true), която оставя bubble wrapper div-овете в
// panel-а празни, за да няма дублиране. Panel geometry (hand fan, profile
// каре) остава напълно непроменена — само bubble съдържанието мигрира.
export function createSeatBubbleLayerHtml(
  options: SeatBubbleLayerOptions,
): string {
  const {
    seats,
    localSeat,
    panelScale,
    bidBubbles,
    declarationBubbles,
    emojiBubbles,
    phraseBubbles,
    escapeHtml,
  } = options

  const seatMap = new Map(seats.map((seat) => [seat.seat, seat]))
  const visualOrder: readonly Seat[] = ['top', 'left', 'right', 'bottom']

  const bubbleGroups = SEAT_ORDER
    .filter((actualSeat) => seatMap.has(actualSeat))
    .map((actualSeat) => ({
      actualSeat,
      visualSeat: getVisualSeatForLocalPerspective(actualSeat, localSeat),
    }))
    .sort((first, second) => visualOrder.indexOf(first.visualSeat) - visualOrder.indexOf(second.visualSeat))
    .map(({ actualSeat, visualSeat }) => {
      const hasBidBubble = Boolean(bidBubbles?.[actualSeat])
      const bubbleHtml = bidBubbles?.[actualSeat]
        ? renderBidBubble(visualSeat, bidBubbles[actualSeat]!, escapeHtml)
        : ''
      const hasDeclarationBubble = Boolean(declarationBubbles?.[actualSeat]?.lines.length)
      const declarationBubbleHtml = declarationBubbles?.[actualSeat]
        ? renderDeclarationBubble(visualSeat, declarationBubbles[actualSeat]!, hasBidBubble, escapeHtml)
        : ''
      const emojiOffsetIndex = (hasBidBubble ? 1 : 0) + (hasDeclarationBubble ? 1 : 0)
      const emojiBubbleHtml = emojiBubbles?.[actualSeat]
        ? renderEmojiBubble(visualSeat, emojiBubbles[actualSeat]!, emojiOffsetIndex)
        : ''
      const phraseOffsetIndex = emojiOffsetIndex + (emojiBubbles?.[actualSeat] ? 1 : 0)
      // Mobile preset phrase bubbles живеят в отделния phrase overlay
      // (createMobilePhraseOverlayHtml), не тук — виж коментара в
      // createCuttingSeatPanelHtml.
      const phraseBubbleHtml = phraseBubbles?.[actualSeat] && !isPhoneLayoutViewport()
        ? renderPhraseBubble(visualSeat, phraseBubbles[actualSeat]!, phraseOffsetIndex, escapeHtml)
        : ''

      if (bubbleHtml === '' && declarationBubbleHtml === '' && emojiBubbleHtml === '' && phraseBubbleHtml === '') {
        return ''
      }

      return `
        <div
          style="
            position:absolute;
            ${getCuttingSeatPanelAnchorStyle(visualSeat, panelScale)}
            pointer-events:none;
          "
        >
          <div data-seat-bid-bubble="${actualSeat}">${bubbleHtml}</div>
          <div data-seat-declaration-bubble="${actualSeat}">${declarationBubbleHtml}</div>
          <div data-seat-emoji-bubble="${actualSeat}">${emojiBubbleHtml}</div>
          <div data-seat-phrase-bubble="${actualSeat}">${phraseBubbleHtml}</div>
        </div>
      `
    })
    .join('')

  const fixedLayerInsetStyle = isPhoneLayoutViewport()
    ? `left:0;right:0;top:0;bottom:${ACTIVE_ROOM_MOBILE_BOTTOM_NAV_HEIGHT}px;`
    : 'inset:0;'

  return `
    <div
      data-mobile-bubble-layer="1"
      style="
        position:fixed;
        ${fixedLayerInsetStyle}
        pointer-events:none;
      "
    >
      ${bubbleGroups}
    </div>
  `
}
