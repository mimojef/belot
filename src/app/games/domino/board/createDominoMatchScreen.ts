// Домино — игровото поле (Етап 7Б): цял екран върху защитения изглед на мача. Синьо-лилав дизайн по одобрения макет; 2, 3 и 4 оставащи играчи; скоринг табло горе вляво; собствените плочки винаги долу;
// гърбове и брой при противниците; зелено осветяване на допустимите ходове; таймер от реалния срок на сървъра; змиевидна верига с автоматично центриране и мащаб; поставяне с натискане
// (при два допустими края — избор върху кой); теглене от купчината; край на рунд/мач; напускане; „Върни се“ при поет от бот ход.
//
// Сървърът е авторитетен: екранът НЕ решава правила и не променя състоянието — показва последния изглед и праща команди (`submit_domino_command`) с идентичността на хода. Нищо не се пише в
// локално състояние преди отговора на сървъра (никакъв оптимистичен ход). Неясен изход (`pending`) не се повтаря автоматично — чака се окончателният резултат/новото състояние.

import type { DominoMatchStateMessage, DominoActiveGiftsMessage, DominoActiveMatchMessage, DominoCancellationsMessage, DominoCommandResultMessage, DominoEmojiReactionMessage, DominoGiftSendResultMessage, DominoGiftSentMessage, DominoResultsMessage, DominoSpectatorEndedMessage, DominoSpectatorsMessage, DominoSpectatorUpdateMessage, DominoWireCommand } from '../../../network/createGameServerClient'
import { createDominoGifts, type DominoGiftOptions, type DominoGifts } from '../dominoGifts'
import { dominoGiftButtonSize, placeDominoGiftButton, type DominoGiftObstacle, type DominoGiftRect } from './dominoGiftLayout'
import type { CampaignMatchCreditSnapshot, PlayerGender } from '../../../network/createGameServerClient'
import { readDominoBoardView, type DominoBoardMove, type DominoBoardView } from './dominoBoardTypes'
import {
  buildDominoDrawCommand,
  buildDominoPlaceCommand,
  computeDominoScoreboard,
  computeDominoSeats,
  computeDominoSelfStatus,
  computeDominoSpectatorSeats,
  computeDominoTimer,
  computeDominoTurnInfo,
  dominoEndsForTile,
  formatDominoClock,
  isDominoDealing,
  visibleBackCount,
  type DominoSeat,
  type DominoTimerView,
} from './dominoBoardModel'
import { chooseDominoLayout, chooseDominoPlacement, dominoTileValues, type DominoChainLayout, type DominoFit, type DominoPlacement, type DominoPxRect } from './dominoChainLayout'
import { ANIMATED_EMOJI_COUNT, getAnimatedEmojiPreviewUrl, getAnimatedEmojiUrl, isValidAnimatedEmojiId } from '../../../animatedEmoji/animatedEmojiAssets'
import { ensureVoiceSpeakingStyles, renderVoiceSpeakingSlot } from '../../../voice/ui/voiceSpeakingIndicator'
import { DOMINO_BOARD_BACKGROUNDS, ensureDominoBoardStyles } from './dominoBoardStyles'
import { renderDominoBackHtml, renderDominoTileHtml } from './renderDominoTile'
import { DOMINO_DRAW_MS, DOMINO_PLACE_OPPONENT_MS, DOMINO_PLACE_OWN_MS, canAnimateMoves, planFlight, rectOfElement, startFlight, type FlightRect } from './dominoMoveAnimations'
import { DOMINO_ROUND_END_BANNER_MS, DOMINO_ROUND_END_SOUND_TAIL_MS, roundEndBannerDelayMs } from './dominoRoundEndTimeline'
import { DOMINO_PASS_BUBBLE_MS, passEventsOf, planPassPresentations, type DominoPassEvent } from './dominoPassPresentation'
import { DOMINO_DRAW_GATE_LANDING_GUARD_MS, DOMINO_DRAW_MODAL_DELAY_MS, dominoDrawTurnKey, planDominoDrawGate } from './dominoDrawGate'
import { DEAL_MIN_REMAINING_MS, DEAL_SOUND_LATE_MS, dealLandedCount, planDealTimeline, startDealFlights, type DealFlightsHandle, type DealSeatNodes, type DealTimeline } from './dominoDealAnimation'

export type DominoProfileInfo = { displayName: string; avatarUrl: string | null }
export type DominoMatchCloseReason = 'closed' | 'left' | 'finished'
/** Непоказан резултат на приключил мач (след прекъсване) — кратък прозорец с победителя, докато няма отворено поле. */
type StandaloneResult = { matchId: string; winnerId: string; finalScore: number | null; reason: 'target' | 'last-remaining'; /** Реално изплатената награда на играча от сървъра (след комисионата); null — няма. */ prizeAmount: number | null }

/**
 * Етап 9А: известие за анулиран мач от СЪРВЪРА (трайно по участник). `refunded`/`amount` са от финансовия ledger на сървъра (реално върнатият вход) — клиентът нищо не пресмята; безплатен мач → `refunded: false`.
 * Показва се и когато играчът е бил извън линия при анулирането (при удостоверяване сървърът го праща отново, докато играчът не го потвърди).
 */
type CancellationNotice = { matchId: string; refunded: boolean; amount: number }

/** Текстовият чат на мача (Етап 7В): общият панел на масите (gameId „domino“, tableId = matchId); панелът е един и се вгражда в постоянния слой на екрана. */
export type DominoMatchChatPort = {
  /** Масата на чата (matchId) или null (без чат: приключил/напуснал/затворен). */
  setTarget: (matchId: string | null) => void
  /** Вгражда (премества) панела в посочения възел. */
  mount: (host: HTMLElement) => void
  /** Нова/възстановена връзка: историята се зарежда наново. */
  resync: () => void
}

/**
 * Кратки звукови ефекти на мача (Етап 7Г) през съществуващата аудио инфраструктура (общият контролер на игровите звуци и общата настройка „Звуци по време на игра“). Екранът само казва КОГА;
 * кои файлове звучат и кога е позволено (видим таб, включена настройка) решава общият слой. Липсва → мачът е без звук.
 */
export type DominoMatchAudioPort = {
  /** Отключва звука в жест на потребителя (мобилните браузъри). */
  prime: () => void
  tilePlaced: () => void
  tileDrawn: () => void
  /** Един щрак на раздаването (по един на кръг от последователното раздаване — 7 на рунд); екранът го вика по кадрите на анимацията, свързан с кацането на плочките. */
  dealTick: () => void
  roundEnded: () => void
  matchEnded: (won: boolean) => void
  /** Иконата „Гледат“ се появи (реален преход от 0 към ≥ 1 зрител; не при началния списък след пълно състояние) — общият звук „зрител гледа“ като в Белот, „Свара“ и „Човече“. Липсва → без звук. */
  spectatorViewerAppears?: () => void
  /**
   * Гласът „Пас“ при всеки пас (общият контролер на игровите звуци — същите мъжки/женски записи като в Белот). `gender` е полът на ПРОФИЛА на играча, чийто е пасът (и когато мястото е заместено от бот); непознат → мъжки.
   * Контролерът пуска речта на опашка — последователните пасове не се застъпват.
   */
  pass: (gender: PlayerGender | null) => void
  /** Общата настройка „Звуци по време на игра“ (същата като в Белот и „Свара“). */
  isEnabled: () => boolean
  setEnabled: (enabled: boolean) => void
  /** Спира всичко чакащо/звучащо (затваряне на полето). */
  stop: () => void
}

export type DominoMatchScreenDeps = {
  localProfileId: string
  getServerNow: () => number
  /**
   * Калибрира сървърния часовник, докато полето е отворено: стартира се при отварянето, върнатата функция спира калибрирането при затваряне. Съобщенията на мача не носят сървърно време, а срокът на хода е
   * абсолютно СЪРВЪРНО време — без калибриране броячът се сравнява с неточния часовник на устройството (виж network/serverClockSync.ts). Липсва → `getServerNow` е както е.
   */
  startClockSync?: () => () => void
  /** Име и аватар на участник (по профил); null — непознат. Резултатите се кешират. */
  loadProfile: (profileId: string) => Promise<DominoProfileInfo | null>
  /**
   * Полът на профила (за мъжкия/женския глас „Пас“). Хвърля/връща null при неуспех → мъжки глас. Липсва → винаги мъжки глас. Сървърът на Домино не праща пол — той е публична част от профила, както за гласовете в Белот и „Свара“.
   */
  loadGender?: (profileId: string) => Promise<PlayerGender | null>
  /** Вече известни имена/аватари (напр. от чакалнята) — без заявка. */
  knownProfiles?: () => ReadonlyMap<string, DominoProfileInfo>
  /** Изпраща команда; false — сокетът не е отворен. */
  sendCommand: (matchId: string, command: DominoWireCommand, requestId: string) => boolean
  requestState: (matchId: string) => void
  acknowledgeResult: (matchId: string) => void
  onClose: (reason: DominoMatchCloseReason, matchId: string) => void
  onWalletRefresh?: () => void
  /** Етап 7В: текстовият чат на мача. Липсва → бутонът „Чат“ не се показва. */
  chat?: DominoMatchChatPort
  /** Етап 7В: емотикон към масата (мимолетно събитие, без отговор). Липсва → бутонът „Емотикони“ не се показва. */
  sendEmojiReaction?: (matchId: string, emojiId: string) => void
  /** Етап 7В: мачът е на гласова маса (общата гласова услуга) — до аватарите се рисуват индикаторите „говори“. */
  isVoiceTable?: () => boolean
  /** Етап 7В: постоянният слой с контролите е създаден — гласовият бутон се вгражда в него (общият гласов интерфейс). */
  onControlsReady?: () => void
  /** Полето се отвори или затвори (всеки път, независимо от причината) — общото известие „създаде маса“ преминава между обикновения попъп и компактната лента по време на игра (както в Белот, „Свара“ и „Човече“). */
  onViewChanged?: () => void
  /** Етап 7Г: звуковите ефекти (по избор). */
  audio?: DominoMatchAudioPort
  /** Етап 7Г: заявка за непоказаните резултати (проверка „приключил ли е мачът, докато връзката беше прекъсната“, преди да се обяви анулиране). */
  requestResults?: () => void
  /** Етап 7Г: сървърът потвърди активен мач, а полето не е отворено — показва се задължителният прозорец „Върни се в играта“ вместо автоматично отваряне. Липсва → полето се отваря само (досегашният път). */
  onReturnRequired?: (matchId: string) => void
  /** Етап 7Г: мачът чака изричното „Върни се“ — състоянията му не отварят полето сами. */
  isReturnPending?: (matchId: string) => boolean
  /** Етап 7Г: за този профил мачът е приключил/напуснат/анулиран или сървърът отказа достъп — задължителният прозорец отпада (null — всеки). */
  onReturnSettled?: (matchId: string | null) => void
  /** Етап 7Г: полето се отвори за мача (прозорецът за връщане се маха). */
  onBoardOpened?: (matchId: string) => void
  /** Етап 9А: играчът затвори прозореца за анулиран мач — потвърждението отива към сървъра (трайно; след него известието не се праща повече). */
  acknowledgeCancellation?: (matchId: string) => void
  /** Етап 9Б: заявка за спечелените кампанийни единици за приключил мач (общото съобщение request_campaign_match_credit, gameKind „domino“, matchId). Липсва → без ред за кампании. Отговорът идва през applyCampaignCredit. */
  requestCampaignCredit?: (matchId: string) => void
  /** Етап 9А: заявка за непотвърдените известия за анулиран мач (при заподозряно липсващ мач — сървърът е авторитетът, не изводът на клиента). */
  requestCancellations?: () => void
  /**
   * Подаръци между играчите (общата система като в „Свара“, „Човече“ и Белот): икона до аватарите на останалите участници, общият прозорец за избор, полет и подарък върху аватара за 60 s. Плащането е на
   * сървъра (`send_domino_gift` → общата услуга за подаръци). Липсва → без икони и прозорец (зрителят винаги е без тях, но вижда полета и подаръка върху аватара).
   */
  gifts?: DominoGiftOptions
  /** Мястото на монтиране (по подразбиране document.body). */
  host?: HTMLElement
  /**
   * Режим „зрител“ („Гледай“): същото поле, анимации, звуци и резултати, но само върху ПУБЛИЧНИЯ изглед (без ръка, без допустими ходове, без купчина) — гърбове по сървърния брой, без команди, чат, емотикони,
   * „Напусни мача“, награди и кампании. Състоянията идват през `applySpectatorState`/`applySpectatorEnded`; `requestState` повтаря заявката за наблюдение. Изходът само спира наблюдението.
   */
  spectator?: boolean
}

const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
/** Сумите се показват както в лобито на Домино: разделител на хилядите, bg-BG. */
const amountFormatter = new Intl.NumberFormat('bg-BG', { useGrouping: 'always' })
const CROWN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18l-1.4-9.2-4.4 3.7L12 5.5 8.8 12.5 4.4 8.8z" fill="currentColor"/><rect x="3.5" y="19" width="17" height="2" rx="1" fill="currentColor"/></svg>'
const TROPHY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v4a5 5 0 0 1-10 0z M5 4H2v2a4 4 0 0 0 4 4 M19 4h3v2a4 4 0 0 1-4 4 M10 13h4v3h3v3H7v-3h3z" fill="currentColor"/></svg>'
const STOPWATCH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="13.5" r="7.5"/><path d="M12 9v4.5l3 2M9.5 2.5h5M12 2.5V6"/></svg>'
const BACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>'
const MENU_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>'
/** Иконка до „Домино“ — истинска домино плочка (6:4), нарисувана със същия програмен рисунък като плочките на масата. */
const TITLE_TILE_HTML = `<span class="dmx-title-tile" aria-hidden="true">${renderDominoTileHtml({ first: 6, second: 4, orient: 'v', attrs: 'data-dm-title-tile="1"' })}</span>`
const CHAT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="#fff"/><circle cx="8.2" cy="10.5" r="1.3" fill="#1b2a9a"/><circle cx="12" cy="10.5" r="1.3" fill="#1b2a9a"/><circle cx="15.8" cy="10.5" r="1.3" fill="#1b2a9a"/></svg>'
const SMILE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="#fff"/><circle cx="8.8" cy="10" r="1.3" fill="#1b2a9a"/><circle cx="15.2" cy="10" r="1.3" fill="#1b2a9a"/><path d="M7.8 14c.9 1.9 2.3 2.9 4.2 2.9s3.3-1 4.2-2.9" fill="none" stroke="#1b2a9a" stroke-width="1.8" stroke-linecap="round"/></svg>'
/** Колко време се вижда емотиконът до аватара (като в Белот и „Човече“) и минимален интервал между две изпращания от този екран (сървърът има същото ограничение). */
const EMOJI_BUBBLE_MS = 4000
const EMOJI_SEND_COOLDOWN_MS = 800
/** Индикатор „Гледат“ (както в Белот, „Свара“ и „Човече“): общата икона „човече с лупа“ и текстът на списъка. */
const SPECTATOR_VIEWER_ICON_URL = '/images/belot/belot-spectator-viewer.webp'
/** Общата иконка за жълтици (същата като в лобито и в „Свара“). */
/** Иконата „подарък“ — същият рисунък като в „Не се сърди човече“ и Белот. */
const GIFT_BOX_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/></svg>'
/** Плавното изчезване на подаръка върху аватара при изтичане (като в „Човече“). */
const GIFT_FADE_MS = 320
const COIN_ICON_HTML ='<img class="dmx-coin" src="/assets/lobby/icon-coin.png" alt="" aria-hidden="true">'
const LAUREL_SVG ='<svg class="dmx-laurel" viewBox="0 0 24 40" aria-hidden="true"><path d="M20 38C8 32 3 20 5 4 M5 12c3 0 5-2 5-5-3 0-5 2-5 5z M4 22c3 0 6-2 6-5-3 0-6 2-6 5z M7 31c3-1 5-3 5-6-3 1-5 3-5 6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M5 12c3 0 5-2 5-5-3 0-5 2-5 5z M4 22c3 0 6-2 6-5-3 0-6 2-6 5z M7 31c3-1 5-3 5-6-3 1-5 3-5 6z" fill="currentColor"/></svg>'

/** На десктоп заглавието, аватарите, скоринг таблото и таймерът са с 20 % по-малки от макета. */
const DESKTOP_HEADER_SCALE = 0.8

const REJECTION_TEXT: Record<string, string> = {
  'not-your-turn': 'Не е твой ред.',
  'stale-command': 'Ходът вече е минал.',
  'future-command': 'Състоянието е остаряло — обновяване…',
  'wrong-round': 'Рундът е сменен.',
  'illegal-placement': 'Плочката не може да се постави там.',
  'end-required': 'Избери край на веригата.',
  'mandatory-tile-required': 'Първата плочка е задължителна.',
  'runtime-stopped': 'Сървърът се рестартира — опитай пак след малко.',
}

export function createDominoMatchScreen(deps: DominoMatchScreenDeps) {
  ensureDominoBoardStyles()
  const host = deps.host ?? document.body
  const spectator = deps.spectator === true
  /** Зрител: наблюдението е прекратено от сървъра (след крайното състояние при `finished`; иначе масата вече не е достъпна). */
  let spectatorEnd: DominoSpectatorEndedMessage['reason'] | null = null
  /** Индикатор „Гледат“ (само при участник): последният списък от сървъра (domino_spectators) за мача; празен/липсващ → без икона. */
  let viewersState: { matchId: string; viewers: Array<{ profileId: string; displayName: string }> } | null = null
  let viewersOpen = false
  /** След пълно състояние по заявка сървърът праща начален списък — той е без звук (пресен изглед/презареждане), само следващите преходи 0 → ≥ 1 звучат. */
  let viewersBaselinePending = false
  let viewersKey = ''
  /** Местата на изгледа: за участник — собственото долу; за зрител — гледна точка без собствено място (виж computeDominoSpectatorSeats). */
  function seatsOf(v: DominoBoardView): DominoSeat[] {
    return spectator ? computeDominoSpectatorSeats(v).seats : computeDominoSeats(v, deps.localProfileId).seats
  }
  /** Възелът на мястото на играча: страничните/горното място, а за зрителя — и редът с гърбовете долу (и двата носят `data-dm-backs`). */
  function seatNodeOf(playerId: string): HTMLElement | undefined {
    return Array.from(root?.querySelectorAll<HTMLElement>('[data-dm-seat], [data-dm-spectator-hand]') ?? []).find((element) => element.dataset.dmPlayer === playerId)
  }
  const profiles = new Map<string, DominoProfileInfo>()
  const loading = new Set<string>()
  let root: HTMLElement | null = null
  let view: DominoBoardView | null = null
  let previousView: DominoBoardView | null = null
  let matchId: string | null = null
  let revision = -1
  let selectedTile: number | null = null
  let pending: { requestId: string; since: number; kind: 'place' | 'draw' | 'leave' | 'resume'; turnKey: string } | null = null
  let modal: 'leave' | 'menu' | null = null
  /**
   * Прозорецът за теглене в рамките на ЕДИН ход: подредбата на позициите от първото отваряне. Изтеглените позиции остават празни, а останалите не се разместват; при следващ ход
   * (нов `turnSeq`) прозорецът се подрежда наново — само наличните позиции, плътно.
   */
  let drawGrid: { key: string; slotIds: string[] } | null = null
  /**
   * Последователността преди прозореца за задължително теглене след ход на противник (виж dominoDrawGate.ts): докато плочката му не е кацнала ('landing') прозорецът и червените знаци „−“ са задържани;
   * след кацането ('markers') се виждат червените знаци, а прозорецът се отваря DOMINO_DRAW_MODAL_DELAY_MS по-късно. Само визуално — срокът и командите не се променят.
   */
  type DrawGate = { key: string; tile: number; stage: 'landing' | 'markers'; timer: ReturnType<typeof setTimeout> | null }
  let drawGate: DrawGate | null = null
  /** Натиснатата позиция от купчината, докато се чака отговорът на сървъра: плочката излита от нея към ръката. */
  let pickedDraw: string | null = null
  /** Как е нарисувана всяка плочка на веригата (ориентация и половини) — за завъртането при полет от ръката до крайната ориентация. */
  const chainMeta = new Map<number, { orient: 'h' | 'v'; first: number }>()
  let toast: { text: string; kind: 'info' | 'error'; until: number } | null = null
  let ticker: ReturnType<typeof setInterval> | null = null
  /** Спира калибрирането на сървърния часовник (deps.startClockSync), докато полето е отворено. */
  let stopClockSync: (() => void) | null = null
  let resizeObserver: ResizeObserver | null = null
  let rowTiles: number | null = null
  /** Портрет: ключът на последното разположение на веригата по свободното място (хистерезис — без скокове при всяка нова плочка). */
  let placementKey: string | null = null
  /** Последното разположение: докато веригата, масата и препятствията са същите (следващо състояние без нова плочка, избор на плочка, таймери), то не се изчислява наново. */
  let placementMemo: { sig: string; usedKey: string | null; value: DominoPlacement | null } | null = null
  let layoutKey = ''
  let closed = false
  let requestCounter = 0
  let guardActive = false
  /** Мачовете, чийто резултат вече е потвърден към сървъра (по мач — вторият мач в същата сесия също се потвърждава). */
  const acknowledged = new Set<string>()
  /** Затворени мачове (приключен/напуснат): последващи състояния не отварят екрана наново. */
  const dismissed = new Set<string>()
  let leaveRequested = false
  let standaloneResult: StandaloneResult | null = null
  /** Реално изплатената награда на победителя за отворения мач (идва със защитеното финално състояние; null — няма/не е победител). */
  let finishPrize: { matchId: string; amount: number } | null = null
  /** Още непоказани резултати (след прекъсване): показват се един по един, след потвърждаването на предишния. */
  let queuedResults: StandaloneResult[] = []
  /** Етап 7Г: сървърът не познава вече този мач (анулиран): прозорец „Мачът е анулиран“. */
  let annulled = false
  /** Етап 9А: известието на сървъра за отворения (анулиран) мач — със сумата от ledger-а; докато липсва, прозорецът е общият (изводът от „мачът не е намерен“). */
  let annulledNotice: CancellationNotice | null = null
  /** Етап 9А: известия за анулиран мач без отворено поле (повторно влизане, друго устройство): показват се един по един; потвърдените отпадат. */
  let standaloneCancellation: CancellationNotice | null = null
  let queuedCancellations: CancellationNotice[] = []
  const acknowledgedCancellations = new Set<string>()
  // ── Кампании (Етап 9Б): спечелените тематични единици за приключил мач — само сървърният отговор за ЛОКАЛНИЯ профил (независимо от изхода: при правило „Всички участници“ единици получава и загубилият; бот-победителят — само
  // ако правилото не е „Само при победа“). Начислението минава през трайния outbox и може да закъснее с секунди → ограничени повторни опити (без безкрайно питане); null отговор не изтрива получен вече.
  const CAMPAIGN_CREDIT_RETRY_DELAYS_MS = [1500, 3000, 6000]
  let campaignCreditState: { matchId: string; credit: CampaignMatchCreditSnapshot | null; retries: number; timer: ReturnType<typeof setTimeout> | null } | null = null
  function clearCampaignCreditTimer(): void {
    if (campaignCreditState?.timer) { clearTimeout(campaignCreditState.timer); campaignCreditState.timer = null }
  }
  function scheduleCampaignCreditRetry(): void {
    const state = campaignCreditState
    if (state === null || state.credit !== null || state.retries >= CAMPAIGN_CREDIT_RETRY_DELAYS_MS.length) return
    const delay = CAMPAIGN_CREDIT_RETRY_DELAYS_MS[state.retries]!
    state.retries += 1
    state.timer = setTimeout(() => {
      state.timer = null
      if (campaignCreditState !== state || state.credit !== null || closed) return
      try { deps.requestCampaignCredit?.(state.matchId) } catch { /* без значение */ }
      scheduleCampaignCreditRetry()
    }, delay)
  }
  function requestCampaignCredit(id: string): void {
    if (deps.requestCampaignCredit === undefined) return
    if (campaignCreditState?.matchId === id) return
    clearCampaignCreditTimer()
    campaignCreditState = { matchId: id, credit: null, retries: 0, timer: null }
    try { deps.requestCampaignCredit(id) } catch { /* без значение */ }
    scheduleCampaignCreditRetry()
  }
  /** Редът „+N единици“ в прозореца на приключил мач (празно без начисление/0). */
  function campaignLineHtml(id: string): string {
    const credit = campaignCreditState !== null && campaignCreditState.matchId === id ? campaignCreditState.credit : null
    if (credit === null || !Number.isSafeInteger(credit.unitsAmount) || credit.unitsAmount <= 0) return ''
    const unitLabel = credit.unitsAmount === 1 ? credit.unitNameSingular : credit.unitNamePlural
    const icon = credit.unitIconUrl ? `<img src="${esc(credit.unitIconUrl)}" alt="" aria-hidden="true" onerror="this.style.display='none'">` : ''
    return `<div class="dmx-campaign" data-dm-campaign-unit-line="${credit.unitsAmount}">${icon}<span>+${esc(amountFormatter.format(credit.unitsAmount))} ${esc(unitLabel)}</span></div>`
  }
  /** Мачът, за който сървърът каза „не е намерен“: изчаква се списъкът с резултати (приключил ли е), преди да се обяви анулиране. */
  let goneProbe: string | null = null
  /** Етап 7Г: вече звучали събития (рундове/край) — повторно състояние не ги повтаря. */
  const soundedKeys = new Set<string>()
  /**
   * Последователното раздаване на текущия рунд. Рундовете, за които раздаването вече е разиграно (или пропуснато), не се повтарят: ново рисуване, повторно/възстановено състояние и reconnect продължават
   * същата анимация от текущото сървърно време, а след края ѝ (или когато сървърът вече е започнал хода) плочките просто са по местата си.
   */
  type DealRun = {
    key: string
    startedAt: number
    timeline: DealTimeline
    /** Играчите по реда на раздаването (както в timeline.steps[].seat). */
    playerIds: string[]
    /** Звуците тръгват само при живо раздаване (възстановено/поискано състояние е безмълвно). */
    sounds: boolean
    soundsPlayed: boolean[]
    bound: { sig: string; nodes: Element[]; handle: DealFlightsHandle } | null
  }
  let dealRun: DealRun | null = null
  /**
   * Край на рунда: резултатите НЕ се показват веднага. Редът е: последната плочка каца (края на полета и на звука) → за 1 s „Няма повече ходове“ (блокиране) или „Край на раздаването“ (изчерпана ръка) → резултатите.
   * Само при ЖИВ преход (update) от активен рунд към пауза/край на мача; възстановено/поискано състояние (reconnect, презареждане) показва резултатите веднага.
   */
  type RoundEndReveal = { key: string; matchId: string; kind: 'round' | 'match'; startedAt: number; stage: 'hold' | 'banner' | 'results'; text: string; timer: ReturnType<typeof setTimeout> | null }
  let roundEndReveal: RoundEndReveal | null = null
  let dealRaf = 0
  const dealtKeys = new Set<string>()
  let audioPrimed = false
  /** Измерена реална ширина за плочките на ръката при даден размер на екрана (виж verifyHandFit). */
  let handAvail: { key: string; value: number } | null = null
  // Общуване (Етап 7В): постоянен слой (не се прерисува със състоянието — въведеният текст, отвореният чат/гласов панел и емотиконите се запазват).
  let layer: HTMLElement | null = null
  let chatOpen = false
  let emojiOpen = false
  let unreadChat = 0
  let chatTargetId: string | null = null
  let emojiBusyUntil = 0
  let avatarPx = 100
  const bubbles = new Map<string, { element: HTMLElement; timer: ReturnType<typeof setTimeout>; playerId: string }>()
  // Подаръци: постоянен слой над полето (не се прерисува със състоянието; pointer-events:none, само иконите са натискаеми) + помощният модул (прозорец за избор, полет, 60-секундните подаръци).
  let giftLayer: HTMLElement | null = null
  let gifts: DominoGifts | null = null
  const giftButtons = new Map<string, HTMLButtonElement>()
  const giftOverlays = new Map<string, { node: HTMLElement; transactionId: string }>()
  // Пас (28.12.2026): балонче „ПАС“ до аватара (1,5 s) + глас „Пас“. Всеки пас се обозначава най-много веднъж (ключ мач/рунд/ход); последователните пасове се нареждат с интервал, без застъпване.
  const passBubbles = new Map<string, { element: HTMLElement; timer: ReturnType<typeof setTimeout>; playerId: string }>()
  const passKeys = new Set<string>()
  const passTimers = new Set<ReturnType<typeof setTimeout>>()
  let passFreeAt = 0
  /** Пол на профилите за гласа „Пас“ (мъжки/женски): зарежда се веднъж на профил (до 3 опита), невидим е — не води до прерисуване. */
  const genders = new Map<string, PlayerGender | null>()
  const genderLoading = new Set<string>()
  const genderAttempts = new Map<string, number>()

  // ── Профили (имена и аватари) ──
  function profileOf(playerId: string): DominoProfileInfo {
    const known = profiles.get(playerId) ?? deps.knownProfiles?.().get(playerId)
    return known ?? { displayName: playerId === deps.localProfileId ? 'Ти' : 'Играч', avatarUrl: null }
  }
  function ensureProfiles(ids: readonly string[]): void {
    for (const id of ids) {
      const seeded = deps.knownProfiles?.().get(id)
      if (seeded !== undefined && !profiles.has(id)) profiles.set(id, seeded)
      if (profiles.has(id) || loading.has(id)) continue
      loading.add(id)
      void deps.loadProfile(id).then((info) => {
        loading.delete(id)
        if (info !== null) profiles.set(id, info)
        else profiles.set(id, { displayName: 'Играч', avatarUrl: null })
        if (!closed) schedule()
      }).catch(() => { loading.delete(id); profiles.set(id, { displayName: 'Играч', avatarUrl: null }) })
    }
  }

  function ensureGenders(ids: readonly string[]): void {
    if (deps.loadGender === undefined) return
    for (const id of ids) {
      if (genders.has(id) || genderLoading.has(id) || (genderAttempts.get(id) ?? 0) >= 3) continue
      genderLoading.add(id)
      genderAttempts.set(id, (genderAttempts.get(id) ?? 0) + 1)
      let request: Promise<PlayerGender | null>
      try { request = deps.loadGender(id) } catch { genderLoading.delete(id); continue }
      void request.then((gender) => { genderLoading.delete(id); genders.set(id, gender === 'female' || gender === 'male' ? gender : null) }).catch(() => { genderLoading.delete(id) })
    }
  }

  // ── Рамка и размери ──
  /** Вътрешните полета на корена (safe areas) в px: съдържанието е само вътре в тях. */
  function insets(): { t: number; r: number; b: number; l: number } {
    if (root === null) return { t: 0, r: 0, b: 0, l: 0 }
    const style = getComputedStyle(root)
    return { t: parseFloat(style.paddingTop) || 0, r: parseFloat(style.paddingRight) || 0, b: parseFloat(style.paddingBottom) || 0, l: parseFloat(style.paddingLeft) || 0 }
  }

  function metrics(): { width: number; height: number; landscape: boolean; k: number; d: number } {
    const inset = insets()
    const width = (root?.clientWidth || window.innerWidth) - inset.l - inset.r
    const height = (root?.clientHeight || window.innerHeight) - inset.t - inset.b
    const landscape = width / Math.max(1, height) > 1.15
    // k — px на пиксел от макета (портрет: макетът е 941 широк; хоризонтално: опорна височина 941, ограничена от ширината).
    const k = landscape ? Math.min(height / 1000, width / 1700) : Math.min(width / 941, height / 1480)
    // d — допълнителен десктоп мащаб (−20 %) за заглавие, аватари, скоринг табло и таймер; телефонът остава непроменен.
    return { width, height, landscape, k: Math.max(0.2, Math.min(1.25, k)), d: landscape ? DESKTOP_HEADER_SCALE : 1 }
  }

  let rafPending = false
  function schedule(): void {
    if (rafPending || closed) return
    rafPending = true
    requestAnimationFrame(() => { rafPending = false; if (!closed) render() })
  }

  // ── Показване ──
  function avatarHtml(playerId: string, extraClasses = ''): string {
    const info = profileOf(playerId)
    const initial = esc((info.displayName.trim().charAt(0) || '?').toUpperCase())
    const style = info.avatarUrl !== null ? ` style="background-image:url('${esc(info.avatarUrl)}')"` : ''
    const avatar = `<div class="dmx-avatar ${extraClasses}"${style} data-dm-avatar="${esc(playerId)}">${info.avatarUrl !== null ? '' : initial}</div>`
    // Гласова маса: малкото зелено микрофонче до аватара е на общата гласова услуга (скрито, докато участникът не говори).
    if (deps.isVoiceTable?.() !== true) return avatar
    ensureVoiceSpeakingStyles()
    return `<span class="dmx-av">${avatar}${renderVoiceSpeakingSlot(playerId, { sizePx: Math.max(14, Math.round(avatarPx * 0.34)), insetPx: 0, corner: 'top-right', zIndex: 5, force: true })}</span>`
  }

  function timerChipHtml(playerId: string, timer: DominoTimerView, mine: boolean): string {
    if (timer.kind === 'turn' && timer.playerId === playerId) {
      const low = timer.remainingMs <= 5000
      const cls = `dmx-timer${mine ? '' : ' dmx-timer--other'}${low ? ' dmx-timer--low' : ''}`
      return `<div class="${cls}" data-dm-timer="turn" data-started="${timer.startedAt}" data-deadline="${timer.deadlineAt}" data-owner="${esc(playerId)}" style="--frac:1">${STOPWATCH_SVG}<span data-dm-clock></span></div>`
    }
    // Ход на бот: без надпис „Ботът играе“ — мястото се отличава със знака „Бот“ и зеленото осветяване на аватара.
    return ''
  }

  function seatHtml(seat: DominoSeat, timer: DominoTimerView): string {
    const info = profileOf(seat.playerId)
    const gone = seat.status !== 'active'
    const turn = seat.isCurrent && view?.phase === 'round-active'
    const avatar = avatarHtml(seat.playerId, `${turn ? 'dmx-avatar--turn' : ''}${gone ? ' dmx-avatar--gone' : ''}`)
    const who = `<div class="dmx-who">${avatar}<div class="dmx-who-text"><div class="dmx-name" title="${esc(info.displayName)}">${esc(info.displayName)}</div><div class="dmx-pill">${CROWN_SVG}<span data-dm-score="${esc(seat.playerId)}">${seat.score}</span></div></div></div>`
    const shown = visibleBackCount(seat.handCount, seat.slot)
    const backs = Array.from({ length: shown }, () => renderDominoBackHtml({ orient: seat.slot === 'top' ? 'v' : 'h' })).join('')
    const count = seat.handCount > 0 ? `<span class="dmx-count" data-dm-hand-count="${esc(seat.playerId)}">${seat.handCount}</span>` : ''
    const status = gone ? `<div class="dmx-badge">${seat.status === 'leaving' ? 'Напусна' : 'Отпадна'}</div>` : seat.control === 'bot' ? '<div class="dmx-badge">Бот</div>' : ''
    const chip = timerChipHtml(seat.playerId, timer, false)
    return `<div class="dmx-seat dmx-seat--${seat.slot}" data-dm-seat="${seat.slot}" data-dm-player="${esc(seat.playerId)}">${who}${status}<div class="dmx-backs" data-dm-backs>${backs}${count}</div>${chip === '' ? '' : `<div class="dmx-seat-timer">${chip}</div>`}</div>`
  }

  function scoreboardHtml(v: DominoBoardView): string {
    const rows = computeDominoScoreboard(v, deps.localProfileId).map((row) => {
      const gone = row.status !== 'active'
      return `<div class="dmx-score-row${row.isSelf ? ' dmx-score-row--self' : ''}${gone ? ' dmx-score-row--gone' : ''}" data-dm-score-row="${esc(row.playerId)}"><span class="dmx-dot${row.isCurrent ? ' dmx-dot--turn' : ''}"></span><span class="dmx-score-name">${esc(profileOf(row.playerId).displayName)}</span><span class="dmx-score-val">${row.score}</span></div>`
    }).join('')
    return `<section class="dmx-score" data-dm-scoreboard="1" aria-label="Резултат"><div class="dmx-score-head">${TROPHY_SVG}<span>До ${v.targetScore}</span></div>${rows}</section>`
  }

  function handHtml(v: DominoBoardView, canAct: boolean, movesByTile: Set<number>, hu: number, cols: number): string {
    const own = v.round.own
    if (own === null) return ''
    const tiles = own.hand.map((id) => {
      const playable = canAct && movesByTile.has(id)
      const classes = `${playable ? 'dt--playable' : canAct ? 'dt--idle' : ''}${selectedTile === id ? ' dt--selected' : ''}`.trim()
      const { low, high } = dominoTileValues(id)
      return renderDominoTileHtml({ first: low, second: high, orient: 'v', tag: 'button', classes, attrs: `data-dm-tile="${id}"${playable ? '' : ' aria-disabled="true"'}` })
    }).join('')
    return `<div class="dmx-hand" data-dm-hand style="--hu:${hu}px;--cols:${cols}">${tiles}</div>`
  }

  /** Зрител: ръката на мястото долу е от гърбове по сървърния брой (никога лицеви плочки); самият ред е възелът на мястото (`data-dm-backs`) — анимациите на раздаването и ходовете го ползват като всяко друго място. */
  function spectatorHandHtml(seat: DominoSeat | null, hu: number, cols: number): string {
    if (seat === null) return ''
    const backs = Array.from({ length: Math.max(0, seat.handCount) }, () => renderDominoBackHtml({ orient: 'v' })).join('')
    return `<div class="dmx-hand" data-dm-hand data-dm-spectator-hand data-dm-backs data-dm-player="${esc(seat.playerId)}" style="--hu:${hu}px;--cols:${cols}">${backs}</div>`
  }

  /**
   * Размер на плочките в ръката: най-малкият брой редове (1…3), при който плочката е удобна за натискане (≥ 36 px на ширина в портрет, ≥ 32 в пейзаж — или максималната за екрана), в рамките на височинен
   * бюджет за ръката (за да не изяжда веригата). Редовете са равни (по `--cols`). Ако никой вариант не е удобен (много изтеглени плочки на малък екран) — най-големият възможен.
   */
  function handUnit(count: number, width: number, height: number, k: number, landscape: boolean, measuredAvail: number | null): { hu: number; perRow: number } {
    const maxU = (landscape ? 92 : 116) * k
    const avail = measuredAvail ?? Math.max(120, width - (landscape ? 420 * k : 48 * k))
    const budget = height * (landscape ? 0.3 : 0.34)
    // „Удобна“: най-малко 36 px (32 в пейзаж), а на голям екран — поне 75 % от най-голямата плочка (таблет/десктоп не получава дребни плочки, когато има място за по-големи)
    const comfortable = Math.min(maxU, Math.max(landscape ? 32 : 36, maxU * 0.75))
    let best = { hu: 0, perRow: Math.max(1, count) }
    for (let rows = 1; rows <= 3; rows += 1) {
      const perRow = Math.max(1, Math.ceil(count / rows))
      const byWidth = avail / (perRow * 1.2)
      const byHeight = budget / (2 * rows + 0.16 * (rows - 1))
      const hu = Math.floor(Math.max(20, Math.min(maxU, byWidth, byHeight)))
      if (hu >= comfortable) return { hu, perRow }
      if (hu > best.hu) best = { hu, perRow }
    }
    return best
  }

  function render(): void {
    if (closed || root === null) return
    const v = view
    // Размерите и фонът се задават и за краткия прозорец с непотвърден резултат (без тях карточката е без стилове — всичко е в единици на `--k`).
    const m = metrics()
    avatarPx = 122 * m.k * m.d
    root.style.setProperty('--k', String(m.k))
    root.style.setProperty('--dm-d', String(m.d))
    root.dataset.dmLayout = m.landscape ? 'landscape' : 'portrait'
    root.dataset.dmBg = m.landscape ? 'desktop' : 'mobile'
    if (v === null) { setStageParts(standaloneResult !== null ? [{ key: 'overlay', html: standaloneResultHtml(standaloneResult) }] : standaloneCancellation !== null ? [{ key: 'overlay', html: cancellationHtml(standaloneCancellation, 'standalone') }] : []); syncControls(null); syncGifts(); wire(); return }
    const seats = seatsOf(v)
    const turn = computeDominoTurnInfo(v, deps.localProfileId)
    const selfStatus = computeDominoSelfStatus(v, deps.localProfileId)
    const timer = computeDominoTimer(v, deps.getServerNow())
    const replaced = selfStatus?.replaced === true
    const canAct = turn.canAct && !replaced && pending === null
    const moveTiles = new Set(turn.moves.map((move) => move.tile))
    ensureProfiles(v.players.map((player) => player.playerId))
    ensureGenders(v.players.map((player) => player.playerId))
    // Избраната плочка е валидна само докато е в ръката и има избор на край.
    if (selectedTile !== null && (!turn.canAct || dominoEndsForTile(turn.moves, selectedTile).length < 2)) selectedTile = null

    const self = seats.find((seat) => seat.slot === 'bottom') ?? null
    const opponents = seats.filter((seat) => seat.slot !== 'bottom')
    const bySlot = (slot: string): DominoSeat | undefined => opponents.find((seat) => seat.slot === slot)
    const ownCount = spectator ? (self?.handCount ?? 0) : v.round.own?.hand.length ?? 0
    const handKey = `${Math.round(m.width)}x${Math.round(m.height)}:${m.landscape ? 'l' : 'p'}`
    const { hu, perRow } = handUnit(ownCount, m.width, m.height, m.k, m.landscape, handAvail !== null && handAvail.key === handKey ? handAvail.value : null)

    const topSeat = bySlot('top')
    const myTimer = self === null ? '' : timerChipHtml(self.playerId, timer, true)
    const meRow = self === null
      ? ''
      : `<div class="dmx-me-row" data-dm-me><div class="dmx-me-id">${avatarHtml(self.playerId, `${self.isCurrent && v.phase === 'round-active' ? 'dmx-avatar--turn' : ''}`)}<div class="dmx-me-text"><div class="dmx-name">${esc(profileOf(self.playerId).displayName)}</div><div class="dmx-pill">${CROWN_SVG}<span data-dm-score="${esc(self.playerId)}">${self.score}</span></div></div></div>${myTimer}</div>`
    const sideL = bySlot('left') ? `${(150 + 40) * m.k}px` : `${30 * m.k}px`
    const sideR = bySlot('right') ? `${(150 + 40) * m.k}px` : `${30 * m.k}px`

    setStageParts([
      { key: 'head', html: `<header class="dmx-head">
        <button type="button" class="dmx-round dmx-back" data-dm-back aria-label="Назад">${BACK_SVG}</button>
        <div class="dmx-brand"><div class="dmx-brand-row"><span class="dmx-brand-crown">${CROWN_SVG}</span><img class="dmx-logo" src="/assets/lobby-mobile/logo-pika-text.webp" alt="Pika.bg"></div><div class="dmx-title" data-dm-title><span class="dmx-title-laurel">${LAUREL_SVG}</span>${TITLE_TILE_HTML}<span>Домино</span><span class="dmx-title-laurel dmx-title-laurel--r">${LAUREL_SVG}</span></div></div>
        <button type="button" class="dmx-round dmx-menu" data-dm-menu aria-label="Меню">${MENU_SVG}</button>
      </header>` },
      { key: 'top', html: `<div class="dmx-top" style="--rows:${v.players.length}">${scoreboardHtml(v)}${topSeat ? seatHtml(topSeat, timer) : ''}</div>` },
      { key: 'mid', html: `<div class="dmx-mid" data-dm-mid>${bySlot('left') ? seatHtml(bySlot('left')!, timer) : ''}${bySlot('right') ? seatHtml(bySlot('right')!, timer) : ''}<div class="dmx-chain" data-dm-chain style="--dm-side-l:${sideL};--dm-side-r:${sideR}"></div></div>` },
      // Светещата поставка е ПРЕДИ ръката в дървото: плочките стъпват върху нея (тя е зад тях и не закрива долния им ръб, нито зеленото осветяване).
      { key: 'bottom', html: `<div class="dmx-bottom" data-dm-bottom style="--hu:${hu}px">${meRow}<div class="dmx-hand-rail"></div>${spectator ? spectatorHandHtml(self, hu, perRow) : handHtml(v, canAct, moveTiles, hu, perRow)}</div>` },
      { key: 'overlay', html: overlaysHtml(v, turn, selfStatus, timer).trim() },
      { key: 'toast', html: toast !== null && toast.until > Date.now() ? `<div class="dmx-toast${toast.kind === 'error' ? ' dmx-toast--error' : ''}" role="status" data-dm-toast>${esc(toast.text)}</div>` : '' },
    ])
    // Мащабът на плочките в ръката е в px; веригата се подрежда след като мястото е измерено.
    const chainArea = root.querySelector<HTMLElement>('[data-dm-chain]')
    if (chainArea !== null && chainArea.style.getPropertyValue('--dm-chain-extra') !== '') chainArea.style.removeProperty('--dm-chain-extra')
    // Веригата се подрежда ПОСЛЕ окончателните места и бутони (в портрет те са препятствия за нея).
    const chainArgs = chainArgsOf(v)
    syncControls(m)
    fitSideSeats(m.k)
    fitTopSeat(m.k)
    renderChain(...chainArgs)
    keepChainClearOfControls(chainArgs)
    // Раздаването (ако тече) се връзва към окончателно подредените възли — след всички мащабирания и местения по-горе.
    applyDealAnimation(handKey)
    fitRoundEndBanner()
    positionBubbles()
    syncGifts()
    wire()
    updateTimers()
    previousView = v
    if (m.landscape) verifyHandFit(handKey, hu, perRow)
  }

  /**
   * Мястото за ръката в хоризонтален изглед зависи от реда с аватара и таймера (не е точно изчислимо предварително). Ако плочките не се побират на изчисленото число в ред (прескачат), реалната
   * ширина се измерва и ръката се оразмерява наново — веднъж за даден размер на екрана.
   */
  function verifyHandFit(key: string, hu: number, cols: number): void {
    if (root === null) return
    const hand = root.querySelector<HTMLElement>('[data-dm-hand]')
    if (hand === null) return
    const need = hu * (1.18 * cols - 0.18)
    const have = hand.clientWidth
    if (have <= 0 || have + 1 >= need) return
    if (handAvail !== null && handAvail.key === key) return
    handAvail = { key, value: have }
    schedule()
  }

  // ── Общуване: чат, емотикони, глас (Етап 7В) ──
  /** Съдържанието на екрана се подменя БЕЗ да се докосва постоянният слой (иначе въведеният текст, фокусът и отвореният панел се губят при всяко ново състояние). */
  /** Последната маркировка на всяка секция на екрана (по ключ): секция с непроменена маркировка не се пресъздава (без пребоядисване; възлите и слушателите остават). */
  const partHtml = new Map<string, string>()

  function setStageParts(parts: ReadonlyArray<{ key: string; html: string }>): void {
    if (root === null) return
    const existing = new Map<string, HTMLElement>()
    for (const child of Array.from(root.children) as HTMLElement[]) {
      if (child === layer || child === giftLayer) continue
      const key = child.dataset.dmPart
      if (key === undefined || existing.has(key) || !parts.some((part) => part.key === key && part.html !== '')) child.remove()
      else existing.set(key, child)
    }
    const template = document.createElement('template')
    const wanted: HTMLElement[] = []
    for (const part of parts) {
      if (part.html === '') { partHtml.delete(part.key); continue }
      let node = existing.get(part.key)
      if (node === undefined || partHtml.get(part.key) !== part.html) {
        template.innerHTML = part.html
        const fresh = template.content.firstElementChild as HTMLElement
        fresh.dataset.dmPart = part.key
        node?.replaceWith(fresh)
        node = fresh
        partHtml.set(part.key, part.html)
      }
      wanted.push(node)
    }
    let index = 0
    for (const node of wanted) {
      const at = root.children[index] as HTMLElement | undefined
      if (at !== node) root.insertBefore(node, at ?? layer)
      index += 1
    }
  }

  function buildLayer(): HTMLElement {
    const element = document.createElement('div')
    element.className = 'dmx-layer'
    element.setAttribute('data-dm-layer', '1')
    const chatButton = deps.chat === undefined ? '' : `<button type="button" class="dmx-ctl" data-dm-chat-button aria-label="Чат" aria-expanded="false">${CHAT_SVG}<span class="dmx-unread" data-dm-unread hidden></span></button>`
    const emojiButton = deps.sendEmojiReaction === undefined ? '' : `<button type="button" class="dmx-ctl" data-dm-emoji-button aria-label="Емотикони" aria-expanded="false">${SMILE_SVG}</button>`
    // Мястото на гласовия бутон — до „Чат“ и „Емотикони“ (общият voiceMobileUi го вгражда само при маса с глас; празно → скрито).
    element.innerHTML = `<div class="dmx-ctl-col" data-dm-controls><span class="dmx-ctl dmx-voice-slot" data-dm-voice-slot data-voice-game-anchor="1"></span>${chatButton}${emojiButton}</div><div class="dmx-viewers" data-dm-viewers hidden></div><div class="dmx-sheet-backdrop" data-dm-chat-sheet hidden><div class="dmx-sheet" role="dialog" aria-label="Чат на масата"><div class="dmx-sheet-head"><span>Чат на масата</span><button type="button" class="dmx-sheet-close" data-dm-chat-close aria-label="Затвори чата">×</button></div><div data-dm-chat-host></div></div></div><div class="dmx-emoji-picker" data-dm-emoji-picker hidden></div><div data-dm-bubbles></div>`
    const voiceSlot = element.querySelector('[data-dm-voice-slot]')
    if (voiceSlot !== null && typeof MutationObserver !== 'undefined') {
      voiceSlotObserver = new MutationObserver(() => {
        if (root === null || closed || view === null) return
        const m = metrics()
        if (!m.landscape) fitControlsBesideMe(m.k)
        fitSideSeats(m.k)
        const area = root.querySelector<HTMLElement>('[data-dm-chain]')
        if (area === null) return
        area.style.removeProperty('--dm-chain-extra')
        const args = chainArgsOf(view)
        renderChain(...args)
        keepChainClearOfControls(args)
      })
      voiceSlotObserver.observe(voiceSlot, { childList: true })
    }
    // Индикатор „Гледат“: иконата отваря/затваря списъка; прозрачният фон го затваря при натискане навън (като „Настройки“ в „Свара“).
    element.querySelector('[data-dm-viewers]')?.addEventListener('click', (event) => {
      const target = event.target as Element | null
      if (target === null) return
      if (target.closest('[data-dm-viewers-toggle]') !== null) setViewersOpen(!viewersOpen)
      else if (target.closest('[data-dm-viewers-backdrop]') !== null) setViewersOpen(false)
    })
    element.querySelector('[data-dm-chat-button]')?.addEventListener('click', () => { if (chatOpen) closeChat(); else openChat() })
    element.querySelector('[data-dm-emoji-button]')?.addEventListener('click', () => { if (emojiOpen) closeEmoji(); else openEmoji() })
    element.querySelector('[data-dm-chat-close]')?.addEventListener('click', () => closeChat())
    const sheet = element.querySelector<HTMLElement>('[data-dm-chat-sheet]')
    sheet?.addEventListener('click', (event) => { if (event.target === sheet) closeChat() })
    element.querySelector('[data-dm-emoji-picker]')?.addEventListener('click', (event) => {
      const pick = (event.target as Element | null)?.closest<HTMLElement>('[data-dm-emoji-pick]')
      if (pick !== null && pick !== undefined) pickEmoji(pick.dataset.dmEmojiPick ?? '')
    })
    return element
  }

  function updateControlState(): void {
    if (layer === null) return
    const chatButton = layer.querySelector<HTMLElement>('[data-dm-chat-button]')
    chatButton?.setAttribute('aria-expanded', chatOpen ? 'true' : 'false')
    const badge = layer.querySelector<HTMLElement>('[data-dm-unread]')
    if (badge !== null) {
      const text = unreadChat > 99 ? '99+' : String(unreadChat)
      badge.hidden = unreadChat === 0 || chatOpen
      if (badge.textContent !== text) badge.textContent = text
    }
    const emojiButton = layer.querySelector<HTMLElement>('[data-dm-emoji-button]')
    emojiButton?.setAttribute('aria-expanded', emojiOpen ? 'true' : 'false')
    emojiButton?.classList.toggle('dmx-ctl--busy', emojiBusyUntil > Date.now())
  }

  /** Зрителите на ТЕКУЩИЯ мач (само за участник; на зрителя и на приключил/анулиран мач — никога). */
  function currentViewers(): Array<{ profileId: string; displayName: string }> {
    if (spectator || viewersState === null || matchId === null || viewersState.matchId !== matchId) return []
    return viewersState.viewers
  }
  function setViewersOpen(open: boolean): void {
    if (viewersOpen === open) return
    viewersOpen = open
    syncViewers()
  }
  /**
   * Индикатор „Гледат“ (по модела на „Свара“/Белот/„Човече“): иконата е под бутона „Меню“, само при поне един зрител; списъкът „{име} гледа вашата игра.“ е под нея. Контейнерът е в постоянния слой —
   * промяна в списъка НЕ пресъздава полето (плочки, таймери и анимации не се пипат); слоят се скрива сам при приключил/анулиран мач и за играч, който вече не участва.
   */
  function syncViewers(): void {
    if (layer === null) return
    const box = layer.querySelector<HTMLElement>('[data-dm-viewers]')
    if (box === null) return
    const viewers = currentViewers()
    if (viewers.length === 0) {
      viewersOpen = false
      viewersKey = ''
      if (!box.hidden) { box.hidden = true; box.innerHTML = '' }
      return
    }
    const rows = viewers.map((viewer) => `<div class="dmx-viewer-row" data-dm-viewer-row><span class="dmx-viewer-name">${esc(viewer.displayName)}</span> гледа вашата игра.</div>`).join('')
    const html = `<button type="button" class="dmx-viewers-btn" data-dm-viewers-toggle aria-label="Зрители гледат играта" aria-haspopup="dialog" aria-expanded="${viewersOpen ? 'true' : 'false'}"><img src="${SPECTATOR_VIEWER_ICON_URL}" alt="" draggable="false"></button>${viewersOpen ? `<div class="dmx-viewers-backdrop" data-dm-viewers-backdrop></div><div class="dmx-viewers-pop" data-dm-viewers-popover role="dialog" aria-label="Зрители">${rows}</div>` : ''}`
    if (box.hidden) box.hidden = false
    if (html !== viewersKey) { box.innerHTML = html; viewersKey = html }
  }

  let viewportListener: (() => void) | null = null
  let voiceSlotObserver: MutationObserver | null = null
  /** Видимата част на екрана (visualViewport): при отворена екранна клавиатура чат прозорецът се побира над нея и полето за писане остава видимо. */
  function syncViewportVars(): void {
    const vv = window.visualViewport
    if (layer === null || vv === null || vv === undefined) return
    layer.style.setProperty('--dm-vv-top', `${Math.max(0, Math.round(vv.offsetTop))}px`)
    layer.style.setProperty('--dm-vv-h', `${Math.round(vv.height)}px`)
  }
  function trackViewport(on: boolean): void {
    const vv = window.visualViewport
    if (vv === null || vv === undefined) return
    if (on) {
      if (viewportListener === null) { viewportListener = syncViewportVars; vv.addEventListener('resize', viewportListener); vv.addEventListener('scroll', viewportListener) }
      syncViewportVars()
    } else if (viewportListener !== null) {
      vv.removeEventListener('resize', viewportListener)
      vv.removeEventListener('scroll', viewportListener)
      viewportListener = null
      layer?.style.removeProperty('--dm-vv-top')
      layer?.style.removeProperty('--dm-vv-h')
    }
  }

  function openChat(): void {
    if (layer === null || deps.chat === undefined || chatTargetId === null) return
    closeEmoji()
    trackViewport(true)
    chatOpen = true
    unreadChat = 0
    const sheet = layer.querySelector<HTMLElement>('[data-dm-chat-sheet]')
    const host = layer.querySelector<HTMLElement>('[data-dm-chat-host]')
    if (sheet !== null) sheet.hidden = false
    if (host !== null) { try { deps.chat.mount(host) } catch { /* чатът никога не прекъсва играта */ } }
    updateControlState()
  }
  function closeChat(): void {
    chatOpen = false
    trackViewport(false)
    layer?.querySelector<HTMLElement>('[data-dm-chat-sheet]')?.setAttribute('hidden', '')
    updateControlState()
  }

  function openEmoji(): void {
    if (layer === null || deps.sendEmojiReaction === undefined || matchId === null) return
    closeChat()
    const picker = layer.querySelector<HTMLElement>('[data-dm-emoji-picker]')
    const button = layer.querySelector<HTMLElement>('[data-dm-emoji-button]')
    if (picker === null || button === null || root === null) return
    const landscape = root.dataset.dmLayout === 'landscape'
    const columns = landscape ? 6 : 4
    let html = ''
    for (let index = 1; index <= ANIMATED_EMOJI_COUNT; index += 1) {
      const id = String(index).padStart(2, '0')
      html += `<button type="button" class="dmx-emoji-pick" data-dm-emoji-pick="${id}" aria-label="Емотикон ${id}"><img src="${getAnimatedEmojiPreviewUrl(id)}" alt="" loading="lazy"></button>`
    }
    picker.style.gridTemplateColumns = `repeat(${columns}, 46px)`
    picker.innerHTML = html
    picker.hidden = false
    emojiOpen = true
    const rootRect = root.getBoundingClientRect()
    const rect = button.getBoundingClientRect()
    const width = picker.offsetWidth
    const height = picker.offsetHeight
    const left = Math.max(8, Math.min(rect.right - rootRect.left - width, rootRect.width - width - 8))
    let top = rect.top - rootRect.top - height - 10
    if (top < 8) top = Math.min(rootRect.height - height - 8, rect.bottom - rootRect.top + 10)
    picker.style.left = `${Math.round(left)}px`
    picker.style.top = `${Math.round(Math.max(8, top))}px`
    updateControlState()
  }
  function closeEmoji(): void {
    emojiOpen = false
    const picker = layer?.querySelector<HTMLElement>('[data-dm-emoji-picker]')
    if (picker !== null && picker !== undefined && !picker.hidden) picker.hidden = true
    updateControlState()
  }
  function pickEmoji(emojiId: string): void {
    if (!isValidAnimatedEmojiId(emojiId) || matchId === null || deps.sendEmojiReaction === undefined) return
    if (emojiBusyUntil > Date.now()) return
    emojiBusyUntil = Date.now() + EMOJI_SEND_COOLDOWN_MS
    closeEmoji()
    try { deps.sendEmojiReaction(matchId, emojiId) } catch { /* емотиконът никога не прекъсва играта */ }
    setTimeout(() => { if (!closed) updateControlState() }, EMOJI_SEND_COOLDOWN_MS + 20)
    updateControlState()
  }

  /** Анимираният емотикон на играч (идва и към подателя — собствената анимация се показва след ехото на сървъра). Нов емотикон на същия играч заменя стария. */
  function showEmojiBubble(playerId: string, emojiId: string): void {
    if (root === null || layer === null || !isValidAnimatedEmojiId(emojiId)) return
    const holder = layer.querySelector<HTMLElement>('[data-dm-bubbles]')
    if (holder === null) return
    const previous = bubbles.get(playerId)
    if (previous !== undefined) { clearTimeout(previous.timer); previous.element.remove() }
    const element = document.createElement('div')
    element.className = 'dmx-bubble'
    element.setAttribute('data-dm-emoji-bubble', playerId)
    element.setAttribute('data-dm-emoji-id', emojiId)
    element.innerHTML = `<img src="${getAnimatedEmojiUrl(emojiId)}" alt="">`
    holder.appendChild(element)
    const timer = setTimeout(() => { element.remove(); if (bubbles.get(playerId)?.element === element) bubbles.delete(playerId) }, EMOJI_BUBBLE_MS)
    bubbles.set(playerId, { element, timer, playerId })
    positionBubbles()
  }
  // ── Пас: балонче „ПАС“ до аватара (1,5 s) + глас „Пас“ ──
  /** Балончето „ПАС“ на играч (нов пас на същия играч заменя стария). Стои до аватара му, обърнато към масата; позицията се опреснява след всяко рисуване. */
  function showPassBubble(playerId: string): void {
    if (root === null || layer === null) return
    const holder = layer.querySelector<HTMLElement>('[data-dm-bubbles]')
    if (holder === null) return
    const previous = passBubbles.get(playerId)
    if (previous !== undefined) { clearTimeout(previous.timer); previous.element.remove() }
    const element = document.createElement('div')
    element.className = 'dmx-pass'
    element.setAttribute('data-dm-pass-bubble', playerId)
    element.setAttribute('role', 'status')
    element.textContent = 'ПАС'
    holder.appendChild(element)
    const timer = setTimeout(() => { element.remove(); if (passBubbles.get(playerId)?.element === element) passBubbles.delete(playerId) }, DOMINO_PASS_BUBBLE_MS)
    passBubbles.set(playerId, { element, timer, playerId })
    positionPassBubbles()
  }
  /** Балончето е до аватара: за долното място — над него, за горното — под него, за страничните — към масата (вдясно от левия, вляво от десния); опашката сочи аватара. Размерът на текста следва размера на аватара. */
  function positionPassBubbles(): void {
    if (root === null || passBubbles.size === 0) return
    const rootRect = root.getBoundingClientRect()
    const avatars = Array.from(root.querySelectorAll<HTMLElement>('[data-dm-avatar]'))
    for (const entry of passBubbles.values()) {
      const avatar = avatars.find((element) => element.dataset.dmAvatar === entry.playerId)
      if (avatar === undefined) { entry.element.style.display = 'none'; continue }
      entry.element.style.display = ''
      const rect = avatar.getBoundingClientRect()
      const slot = avatar.closest<HTMLElement>('[data-dm-seat]')?.dataset.dmSeat ?? 'bottom'
      const side = slot === 'left' ? 'right' : slot === 'right' ? 'left' : slot === 'top' ? 'below' : 'above'
      entry.element.dataset.side = side
      entry.element.style.fontSize = `${Math.max(12, Math.min(26, Math.round(rect.width * 0.3)))}px`
      const width = entry.element.offsetWidth
      const height = entry.element.offsetHeight
      const gap = Math.max(6, Math.round(height * 0.4))
      let left: number
      let top: number
      if (side === 'right') { left = rect.right + gap; top = rect.top + (rect.height - height) / 2 }
      else if (side === 'left') { left = rect.left - gap - width; top = rect.top + (rect.height - height) / 2 }
      else if (side === 'below') { left = rect.left + (rect.width - width) / 2; top = rect.bottom + gap }
      else { left = rect.left + (rect.width - width) / 2; top = rect.top - gap - height }
      left = Math.max(4, Math.min(left - rootRect.left, rootRect.width - width - 4))
      top = Math.max(4, Math.min(top - rootRect.top, rootRect.height - height - 4))
      Object.assign(entry.element.style, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` })
    }
  }
  /** Един пас: балончето и гласът в един и същи миг (гласът по пола на профила на играча; под бот — пак на профила, чието е мястото). Повторно събитие за същия пас не прави нищо. */
  function presentPass(pass: DominoPassEvent): void {
    if (closed || root === null || passKeys.has(pass.key)) return
    passKeys.add(pass.key)
    showPassBubble(pass.playerId)
    playOnce(null, () => deps.audio!.pass(genders.get(pass.playerId) ?? null))
  }
  /**
   * Нарежда обозначенията на пасовете от един ЖИВ преход (нищо не се показва при reconnect/пълно състояние — тук се вика само за пряк следващ `update`). Първият пас — веднага (след кацането на плочката
   * от същия преход, ако има такава), следващите — един след друг с интервал, така че гласовете да не се застъпват. Играта не чака: сървърното състояние вече е прието и нарисувано.
   */
  function presentPasses(passes: readonly DominoPassEvent[], leadMs: number): void {
    const fresh = passes.filter((pass) => !passKeys.has(pass.key))
    if (fresh.length === 0) return
    const now = performance.now()
    const plan = planPassPresentations(fresh, now, leadMs, passFreeAt)
    passFreeAt = plan.freeAtMs
    for (const item of plan.items) {
      const delay = item.atMs - now
      if (delay <= 1) { presentPass(item.pass); continue }
      const timer = setTimeout(() => { passTimers.delete(timer); presentPass(item.pass) }, delay)
      passTimers.add(timer)
    }
  }
  function clearPasses(): void {
    for (const timer of passTimers) clearTimeout(timer)
    passTimers.clear()
    for (const entry of passBubbles.values()) { clearTimeout(entry.timer); entry.element.remove() }
    passBubbles.clear()
    passFreeAt = 0
  }

  /** Балончето стои до аватара на подателя (по мястото му); местата се прерисуват със състоянието — позицията се опреснява след всяко рисуване. */
  function positionBubbles(): void {
    positionPassBubbles()
    if (root === null || bubbles.size === 0) return
    const rootRect = root.getBoundingClientRect()
    for (const entry of bubbles.values()) {
      const avatar = Array.from(root.querySelectorAll<HTMLElement>('[data-dm-avatar]')).find((element) => element.dataset.dmAvatar === entry.playerId)
      if (avatar === undefined) { entry.element.style.display = 'none'; continue }
      entry.element.style.display = ''
      const rect = avatar.getBoundingClientRect()
      const size = Math.max(44, Math.round(rect.width * 0.95))
      const slot = avatar.closest<HTMLElement>('[data-dm-seat]')?.dataset.dmSeat ?? 'bottom'
      const gap = 6
      let left: number
      let top: number
      if (slot === 'left') { left = rect.right + gap; top = rect.top + (rect.height - size) / 2 }
      else if (slot === 'right') { left = rect.left - gap - size; top = rect.top + (rect.height - size) / 2 }
      else if (slot === 'top') { left = rect.left + (rect.width - size) / 2; top = rect.bottom + gap }
      else { left = rect.left + (rect.width - size) / 2; top = rect.top - gap - size }
      left = Math.max(4, Math.min(left - rootRect.left, rootRect.width - size - 4))
      top = Math.max(4, Math.min(top - rootRect.top, rootRect.height - size - 4))
      Object.assign(entry.element.style, { width: `${size}px`, height: `${size}px`, left: `${Math.round(left)}px`, top: `${Math.round(top)}px` })
    }
  }
  function clearBubbles(): void {
    for (const entry of bubbles.values()) { clearTimeout(entry.timer); entry.element.remove() }
    bubbles.clear()
    clearPasses()
  }

  // ── Подаръци между играчите ──
  /** Сървърното правило: подарък между двама АКТИВНИ участници в неприключил мач, не към себе си. Зрителят (и екран без услуга за подаръци) — никога. */
  function canGiftTo(playerId: string): boolean {
    if (spectator || closed || deps.gifts === undefined || view === null || matchId === null || annulled) return false
    if (view.phase === 'finished' || playerId === deps.localProfileId) return false
    const me = view.players.find((player) => player.playerId === deps.localProfileId)
    const other = view.players.find((player) => player.playerId === playerId)
    return me?.status === 'active' && other?.status === 'active'
  }
  /** Иконата стои само докато играчът наистина играе сам: при поет от бот ход прозорецът „Ботът поде играта“ покрива масата (както скритите чат/емотикони). */
  function giftButtonVisible(playerId: string): boolean {
    if (!canGiftTo(playerId) || view === null) return false
    return computeDominoSelfStatus(view, deps.localProfileId)?.replaced !== true
  }
  function avatarElementOf(playerId: string): HTMLElement | null {
    return root?.querySelector<HTMLElement>(`[data-dm-avatar="${CSS.escape(playerId)}"]`) ?? null
  }
  /** Слоят е под постоянния слой с чата/емотиконите (отвореният чат и избор на емотикон го покриват) и под прозорците на играта. */
  function buildGiftLayer(): HTMLElement {
    const element = document.createElement('div')
    element.className = 'dmx-gifts'
    element.setAttribute('data-dm-gifts', '1')
    return element
  }
  function createGiftModule(): DominoGifts {
    return createDominoGifts({
      options: spectator ? undefined : deps.gifts,
      getMatchId: () => matchId,
      canSendTo: canGiftTo,
      getAvatarElement: avatarElementOf,
      onChange: () => { if (!closed) syncGifts() },
    })
  }
  function fadeOutGiftNode(node: HTMLElement): void {
    node.style.transition = `opacity ${GIFT_FADE_MS}ms ease`
    node.style.opacity = '0'
    setTimeout(() => node.remove(), GIFT_FADE_MS)
  }
  /**
   * Опреснява подаръците върху полето след всяко рисуване (и при промяна на подаръците): подаръкът върху аватара на получателя (60 s, плавно изчезване) и иконите до аватарите на останалите участници.
   * Нищо тук не променя играта: слоят е `pointer-events:none`, само иконите са натискаеми, а позициите се мерят от вече нарисуваното.
   */
  function syncGifts(): void {
    const module = gifts
    if (module === null || giftLayer === null || root === null || closed) return
    module.closeIfInvalid()
    const rootRect = root.getBoundingClientRect()
    const toLocal = (rect: DOMRect): DominoGiftRect => ({ left: rect.left - rootRect.left, top: rect.top - rootRect.top, right: rect.right - rootRect.left, bottom: rect.bottom - rootRect.top })

    // Подаръкът върху аватара на получателя (без летящите и изтеклите).
    const shown = view === null ? {} : module.overlaysFor(matchId)
    for (const [playerId, entry] of Array.from(giftOverlays)) {
      if (shown[playerId] !== undefined) continue
      giftOverlays.delete(playerId)
      fadeOutGiftNode(entry.node)
    }
    for (const [playerId, gift] of Object.entries(shown)) {
      const avatar = avatarElementOf(playerId)
      let entry = giftOverlays.get(playerId)
      if (avatar === null) { if (entry !== undefined) entry.node.style.display = 'none'; continue }
      if (entry === undefined || entry.transactionId !== gift.transactionId) {
        entry?.node.remove()
        const node = document.createElement('div')
        node.className = 'dmx-gift-ov'
        node.setAttribute('data-dm-gift-overlay', playerId)
        node.setAttribute('data-dm-gift-transaction', gift.transactionId)
        const image = document.createElement('img')
        image.src = gift.imageUrl
        image.alt = gift.giftName
        image.draggable = false
        node.appendChild(image)
        giftLayer.appendChild(node)
        entry = { node, transactionId: gift.transactionId }
        giftOverlays.set(playerId, entry)
      }
      const rect = toLocal(avatar.getBoundingClientRect())
      Object.assign(entry.node.style, { display: 'block', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.right - rect.left}px`, height: `${rect.bottom - rect.top}px` })
    }

    // Иконите: само при участник, само до активните останали играчи; позицията е най-свободното място около аватара.
    const wanted = new Set<string>()
    const seats = view === null || spectator || deps.gifts === undefined ? [] : seatsOf(view).filter((seat) => giftButtonVisible(seat.playerId))
    if (seats.length > 0) {
      const inset = insets()
      const bounds: DominoGiftRect = { left: inset.l + 2, top: inset.t + 2, right: rootRect.width - inset.r - 2, bottom: rootRect.height - inset.b - 2 }
      const avatars = new Map<string, DominoGiftRect>()
      for (const element of Array.from(root.querySelectorAll<HTMLElement>('[data-dm-avatar]'))) {
        const rect = element.getBoundingClientRect()
        if (rect.width >= 1 && rect.height >= 1) avatars.set(element.dataset.dmAvatar ?? '', toLocal(rect))
      }
      const fixed: DominoGiftObstacle[] = []
      const collect = (selector: string, kind: DominoGiftObstacle['kind']): void => {
        for (const element of Array.from(root!.querySelectorAll<HTMLElement>(selector))) {
          const rect = element.getBoundingClientRect()
          if (rect.width >= 1 && rect.height >= 1) fixed.push({ ...toLocal(rect), kind })
        }
      }
      // Твърди пречки: другите аватари (по-долу), имена и точки, скоринг таблото, бутоните на екрана, ръката и плочките на веригата. Меки: гърбовете на плочките на противниците и свободното място на веригата
      // (веригата се подрежда в него центрирана, но реално рядко стига до ръба — иконата може да влезе там, стига да не покрива плочка).
      collect('[data-dm-scoreboard], [data-dm-controls] .dmx-ctl, [data-dm-viewers-toggle], .dmx-round, .dmx-brand, .dmx-who-text, .dmx-me-id, [data-dm-timer], [data-dm-hand], [data-dm-chain-tile]', 'hard')
      collect('[data-dm-backs]', 'soft')
      collect('[data-dm-chain]', 'area')
      const placed: DominoGiftObstacle[] = []
      for (const seat of seats) {
        const avatar = avatars.get(seat.playerId)
        if (avatar === undefined) continue
        const others: DominoGiftObstacle[] = Array.from(avatars).filter(([id]) => id !== seat.playerId).map(([, rect]) => ({ ...rect, kind: 'hard' as const }))
        const size = dominoGiftButtonSize(avatar.right - avatar.left)
        const placement = placeDominoGiftButton({ slot: seat.slot, avatar, size, bounds, obstacles: [...fixed, ...others, ...placed] })
        placed.push({ left: placement.left, top: placement.top, right: placement.left + size, bottom: placement.top + size, kind: 'hard' })
        let button = giftButtons.get(seat.playerId)
        if (button === undefined) {
          const id = seat.playerId
          const created = document.createElement('button')
          created.type = 'button'
          created.className = 'dmx-gift-btn'
          created.setAttribute('data-dm-gift-button', id)
          created.title = 'Изпрати подарък'
          created.setAttribute('aria-label', 'Изпрати подарък')
          created.innerHTML = GIFT_BOX_SVG
          created.addEventListener('click', (event) => {
            event.stopPropagation()
            gifts?.open(id, profileOf(id).displayName)
          })
          giftLayer.appendChild(created)
          giftButtons.set(id, created)
          button = created
        }
        button.dataset.dmGiftSpot = placement.where
        Object.assign(button.style, { left: `${placement.left}px`, top: `${placement.top}px`, width: `${size}px`, height: `${size}px` })
        wanted.add(seat.playerId)
      }
    }
    for (const [playerId, button] of Array.from(giftButtons)) {
      if (wanted.has(playerId)) continue
      button.remove()
      giftButtons.delete(playerId)
    }
  }

  /** Чатът на мача има маса (matchId) само докато участникът е активен в неприключил мач и играе сам (при поет от бот ход контролите са скрити; с „Върни се“ абонаментът се възстановява — сървърът решава същото). */
  function syncChatTarget(): void {
    if (deps.chat === undefined) return
    const status = view === null ? null : computeDominoSelfStatus(view, deps.localProfileId)
    const want = view !== null && matchId !== null && !annulled && view.phase !== 'finished' && status !== null && !status.left && !status.eliminated && status.replaced !== true ? matchId : null
    if (want === chatTargetId) return
    chatTargetId = want
    try { deps.chat.setTarget(want) } catch { /* чатът никога не прекъсва играта */ }
    if (want === null) { closeChat(); unreadChat = 0; updateControlState() }
  }

  /** Видимост и място на контролите: само за активен участник на неприключил мач; в портрет колоната е над собствения ред (над ръката), в хоризонтален изглед — долу вдясно. */
  function syncControls(m: ReturnType<typeof metrics> | null): void {
    if (layer === null || root === null) return
    const status = view === null ? null : computeDominoSelfStatus(view, deps.localProfileId)
    const visible = m !== null && view !== null && !annulled && view.phase !== 'finished' && status !== null && !status.left && !status.eliminated && status.replaced !== true
    layer.setAttribute('data-dm-layer-hidden', visible ? '0' : '1')
    syncChatTarget()
    if (!visible) { if (chatOpen) closeChat(); if (emojiOpen) closeEmoji(); viewersOpen = false; return }
    if (m !== null && !m.landscape) {
      const me = root.querySelector<HTMLElement>('[data-dm-me]')
      if (me !== null) {
        const bottom = `${Math.max(0, Math.round(root.getBoundingClientRect().bottom - me.getBoundingClientRect().bottom))}px`
        if (layer.style.getPropertyValue('--dm-ctl-bottom') !== bottom) layer.style.setProperty('--dm-ctl-bottom', bottom)
      }
      fitControlsBesideMe(m.k)
    } else {
      layer.style.removeProperty('--dm-ctl-bottom')
      root.removeAttribute('data-dm-ctl-stack')
    }
    updateControlState()
    syncViewers()
  }

  /**
   * Портрет: бутоните са вдясно над собствения ред; гласовият стои вляво от „Емотикони“ — на тесен екран там е таймерът. Ако съдържанието на реда (аватар, име, точки, таймер) стига до гласовия бутон,
   * той се подрежда над „Чат“ (колона от три) и до таймера остава само колоната от две.
   */
  function fitControlsBesideMe(k: number): void {
    if (root === null) return
    root.removeAttribute('data-dm-ctl-stack')
    const slot = root.querySelector<HTMLElement>('[data-dm-voice-slot]')
    const me = root.querySelector<HTMLElement>('[data-dm-me]')
    if (slot === null || me === null) return
    const voice = slot.getBoundingClientRect()
    if (voice.width < 1) return
    const row = me.getBoundingClientRect()
    if (!(voice.top < row.bottom && voice.bottom > row.top)) return
    const id = me.querySelector<HTMLElement>('.dmx-me-id')?.getBoundingClientRect()
    const timer = me.querySelector<HTMLElement>('[data-dm-timer]')?.getBoundingClientRect()
    const reach = Math.max(id?.right ?? 0, timer?.right ?? 0)
    if (reach + Math.max(6, 8 * k) > voice.left) root.setAttribute('data-dm-ctl-stack', '1')
  }

  function chainArgsOf(v: DominoBoardView): readonly [DominoBoardView, boolean, readonly DominoBoardMove[]] {
    const turn = computeDominoTurnInfo(v, deps.localProfileId)
    const replaced = computeDominoSelfStatus(v, deps.localProfileId)?.replaced === true
    return [v, turn.isMyTurn && !replaced && v.phase === 'round-active', turn.moves]
  }

  /**
   * Веригата не влиза под колоната с бутони (чат/емотикони/глас): само ако плочка реално пада под нея (нисък екран, много изтеглени плочки), долният ръб на мястото на веригата се вдига точно толкова и
   * веригата се подрежда наново (по-малък мащаб) — иначе мястото остава непроменено.
   */
  function keepChainClearOfControls(args: readonly [DominoBoardView, boolean, readonly DominoBoardMove[]]): void {
    if (root === null || layer === null || layer.getAttribute('data-dm-layer-hidden') === '1') return
    const area = root.querySelector<HTMLElement>('[data-dm-chain]')
    const col = root.querySelector<HTMLElement>('[data-dm-controls]')
    if (area === null || col === null) return
    // Колоната и гласовият бутон (вляво от нея, докато не е подреден над „Чат“) — и двете са зони, в които не бива да пада плочка.
    const boxes = [col, ...Array.from(col.querySelectorAll<HTMLElement>('.dmx-ctl'))].map((element) => element.getBoundingClientRect()).filter((rect) => rect.width >= 1)
    if (boxes.length === 0) return
    let need = 0
    for (const tile of Array.from(area.querySelectorAll<HTMLElement>('[data-dm-chain-tile]'))) {
      // Плочка в полет е временно извън мястото си — мери се крайната подредба, не междинният кадър.
      if (tile.classList.contains('dmx-flying')) continue
      const r = tile.getBoundingClientRect()
      for (const box of boxes) if (r.right > box.left - 2 && r.left < box.right + 2 && r.bottom > box.top + 1 && r.top < box.bottom) need = Math.max(need, area.getBoundingClientRect().bottom - box.top + 4)
    }
    if (need <= 0) return
    area.style.setProperty('--dm-chain-extra', `${Math.ceil(need)}px`)
    renderChain(args[0], args[1], args[2])
  }

  /** Четири играча в портрет: горният играч не стои под скоринг таблото — измества се вдясно от него (и при нужда се смалява); при двама остава центриран както в макета. */
  function fitTopSeat(k: number): void {
    if (root === null) return
    const seat = root.querySelector<HTMLElement>('.dmx-seat--top')
    const score = root.querySelector<HTMLElement>('[data-dm-scoreboard]')
    if (seat === null || score === null) return
    seat.style.transform = ''
    seat.style.transformOrigin = ''
    const s = seat.getBoundingClientRect()
    const b = score.getBoundingClientRect()
    if (s.width < 1 || !(s.top < b.bottom - 1 && s.bottom > b.top + 1)) return
    const gap = Math.max(6, 8 * k)
    if (s.left >= b.right + gap - 0.5) return
    const inset = insets()
    const rootRect = root.getBoundingClientRect()
    const left = b.right + gap
    const room = rootRect.right - inset.r - gap - left
    const scale = Math.max(0.6, Math.min(1, room / s.width))
    seat.style.transformOrigin = 'left top'
    seat.style.transform = `translateX(${(left - s.left).toFixed(1)}px)${scale < 0.999 ? ` scale(${scale.toFixed(3)})` : ''}`
  }

  /**
   * Страничните панели (аватар, име, точки, гърбове с брой, таймер) винаги се побират изцяло във височината на екрана — и при 7 скрити плочки, и при активен таймер.
   * Естественият им размер се мери без мащаб; ако не стига място, панелът се смалява равномерно (от горния си ръб). Мястото е до най-близкия елемент от долния ред, който
   * се пресича с панела по ширина (на телефон това е цялата ръка → до края на масата); ако долният ред е встрани от панела (широк десктоп), мястото стига до края на екрана.
   */
  function fitSideSeats(k: number): void {
    if (root === null) return
    const seats = Array.from(root.querySelectorAll<HTMLElement>('.dmx-seat--left, .dmx-seat--right'))
    if (seats.length === 0) return
    for (const seat of seats) seat.style.transform = ''
    const rootRect = root.getBoundingClientRect()
    const bottomItems = Array.from(root.querySelectorAll<HTMLElement>('[data-dm-me], [data-dm-hand], [data-dm-controls]')).map((element) => element.getBoundingClientRect()).filter((rect) => rect.width > 0 && rect.height > 0)
    const clearance = Math.max(6, 8 * k)
    for (const seat of seats) {
      const rect = seat.getBoundingClientRect()
      if (rect.height < 1) continue
      let limit = rootRect.bottom - insets().b - clearance
      for (const item of bottomItems) {
        // Само елементи, които започват под началото на панела (горната лента с бутоните е над него и не го ограничава).
        if (item.top > rect.top && item.left < rect.right + clearance && item.right > rect.left - clearance) limit = Math.min(limit, item.top - clearance)
      }
      const scale = Math.max(0.4, Math.min(1, (limit - rect.top) / rect.height))
      if (scale < 0.999) seat.style.transform = `scale(${scale.toFixed(3)})`
    }
  }

  /** Мачът е анулиран (сървърът вече не го познава): входът, ако го е имало, се връща по сметката. Затварянето обновява баланса и води към лобито. */
  function annulledHtml(): string {
    return cancellationHtml(annulledNotice, 'board')
  }

  /**
   * Прозорецът „Мачът е анулиран“. С известие от сървъра казва ТОЧНО какво е станало с входа — сумата е реално върнатата по ledger-а (или „безплатен мач“); без известие (само изводът „мачът не е намерен“) — общият текст.
   * `board` — върху полето на мача („Към лобито“); `standalone` — без отворено поле (повторно влизане): „Затвори“.
   */
  function cancellationHtml(notice: CancellationNotice | null, place: 'board' | 'standalone'): string {
    const money = notice === null
      ? 'Ако е имало вход, той се връща по сметката ти.'
      : notice.refunded ? `Входът ти е върнат по сметката: <b data-dm-refund-amount>${esc(amountFormatter.format(notice.amount))}</b>.` : 'Мачът беше безплатен — няма върната сума.'
    const button = place === 'board'
      ? '<button type="button" class="dmx-btn dmx-btn--gold" data-dm-annulled-close>Към лобито</button>'
      : '<button type="button" class="dmx-btn dmx-btn--gold" data-dm-cancel-close>Затвори</button>'
    return `<div class="dmx-modal" data-dm-modal="annulled"><div class="dmx-card"><div class="dmx-trophy">⚠️</div><h2>Мачът е анулиран</h2><p>Мачът не можа да бъде довършен и е прекратен. ${money}</p><div class="dmx-actions">${button}</div></div></div>`
  }

  function overlaysHtml(v: DominoBoardView, turn: ReturnType<typeof computeDominoTurnInfo>, selfStatus: ReturnType<typeof computeDominoSelfStatus>, timer: DominoTimerView): string {
    if (annulled) return annulledHtml()
    // Докато трае последователността в края на рунда (кацане → надпис), резултатите са задържани: виждат се само надписът (1 s) или нищо.
    if (v.phase === 'finished' && v.result !== null) return holdsRoundEndResults(v) ? roundEndStageHtml() : finishHtml(v)
    if (spectator && spectatorEnd !== null && spectatorEnd !== 'left') return spectatorEndedHtml(spectatorEnd)
    if (selfStatus?.replaced === true && v.phase !== 'finished') {
      return `<div class="dmx-modal" data-dm-modal="bot"><div class="dmx-card"><h2>Ботът поде играта</h2><p>Поради изтичане на времето играта беше поета от робот.</p><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-resume ${selfStatus.canResume && pending === null ? '' : 'disabled'}>${selfStatus.resumePending ? 'Връщането е заявено…' : 'Върни се'}</button><button type="button" class="dmx-btn" data-dm-open-leave>Напусни мача</button></div></div></div>`
    }
    if (selfStatus !== null && (selfStatus.left || selfStatus.eliminated) && v.phase !== 'finished') {
      return `<div class="dmx-modal" data-dm-modal="gone"><div class="dmx-card"><h2>${selfStatus.left ? 'Напусна мача' : 'Отпадна от мача'}</h2><p>Мачът продължава без теб.</p><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-close-screen>Към лобито</button></div></div></div>`
    }
    if (modal === 'leave') {
      return `<div class="dmx-modal" data-dm-modal="leave"><div class="dmx-card"><h2>Напускане на мача</h2><p>Ако напуснеш, ще загубиш входа си и няма да можеш да се върнеш. Ботът ще довърши текущия рунд вместо теб.</p><div class="dmx-actions"><button type="button" class="dmx-btn" data-dm-stay>Остани</button><button type="button" class="dmx-btn dmx-btn--danger" data-dm-leave-confirm ${pending === null ? '' : 'disabled'}>Напусни</button></div></div></div>`
    }
    if (modal === 'menu') {
      const sound = deps.audio === undefined ? '' : `<button type="button" data-dm-sound-toggle aria-pressed="${deps.audio.isEnabled() ? 'true' : 'false'}">Звуци: ${deps.audio.isEnabled() ? 'включени' : 'изключени'}</button>`
      // Зрителят няма какво да „напуска“ — само спира наблюдението и се връща в лобито.
      const exit = spectator ? '<button type="button" data-dm-close-screen>Към лобито</button>' : '<button type="button" data-dm-open-leave>Напусни мача</button>'
      return `<div class="dmx-modal" data-dm-modal="menu-backdrop" style="background:transparent" data-dm-menu-close><div class="dmx-menu-sheet" data-dm-menu-sheet>${sound}${exit}<button type="button" data-dm-menu-close>Затвори менюто</button></div></div>`
    }
    if (v.phase === 'round-pause' && v.lastRound !== null) return holdsRoundEndResults(v) ? roundEndStageHtml() : roundEndHtml(v, timer)
    // Докато чака отговора на сървъра за теглене, прозорецът остава (избраната позиция е вдигната): плочката излита именно от нея към ръката.
    if (turn.drawSlotIds !== null && turn.canAct && (pending === null || pending.kind === 'draw') && !drawModalHeld(v)) {
      const picked = pending !== null ? pickedDraw : null
      const slots = drawGridFor(turn).map((slotId) => turn.drawSlotIds!.includes(slotId)
        ? renderDominoBackHtml({ orient: 'v', tag: 'button', classes: picked === slotId ? 'dtb--picked' : '', attrs: `data-dm-draw="${esc(slotId)}"${picked !== null ? ' tabindex="-1"' : ''}` })
        : '<span class="dtb dtb--empty" aria-hidden="true" data-dm-draw-empty></span>').join('')
      return `<div class="dmx-modal" data-dm-modal="draw"><div class="dmx-card"><h2>Теглене</h2><p>Нямаш ход. Избери плочка от купчината.</p><div class="dmx-draw-grid">${slots}</div>${timer.kind === 'turn' ? `<div class="dmx-timer" data-dm-timer="turn" data-started="${timer.startedAt}" data-deadline="${timer.deadlineAt}" style="--frac:1;margin-top:calc(var(--k)*8px)">${STOPWATCH_SVG}<span data-dm-clock></span></div>` : ''}</div></div>`
    }
    return ''
  }

  /**
   * Подредбата на прозореца за теглене за текущия ход: при първо отваряне — само наличните позиции (плътно); докато ходът продължава (още тегления), изтеглените позиции остават празни на мястото си,
   * а останалите не се местят. Нов ход (нов `turnSeq`) започва подредбата отначало.
   */
  /** Прозорецът за теглене е задържан (чака кацането на плочката на противника и червените знаци) за ТЕКУЩИЯ ми ход за теглене. */
  function drawModalHeld(v: DominoBoardView): boolean {
    return drawGate !== null && drawGate.key === dominoDrawTurnKey(v, deps.localProfileId)
  }
  function clearDrawGate(): void {
    if (drawGate !== null && drawGate.timer !== null) clearTimeout(drawGate.timer)
    drawGate = null
  }
  /** Последователността изпреварва остарял ход: ако ходът за теглене вече не е същият (изтекъл срок, нов ход, нов рунд), задържането пада. */
  function reconcileDrawGate(next: DominoBoardView): void {
    if (drawGate !== null && dominoDrawTurnKey(next, deps.localProfileId) !== drawGate.key) clearDrawGate()
  }
  function startDrawGate(plan: { key: string; tile: number }): void {
    clearDrawGate()
    const gate: DrawGate = { key: plan.key, tile: plan.tile, stage: 'landing', timer: null }
    gate.timer = setTimeout(() => enterDrawMarkers(gate), DOMINO_DRAW_GATE_LANDING_GUARD_MS)
    drawGate = gate
  }
  /** Плочката е кацнала (или няма какво да се чака): червените знаци се появяват, а прозорецът се отваря след DOMINO_DRAW_MODAL_DELAY_MS. */
  function enterDrawMarkers(gate: DrawGate): void {
    if (closed || drawGate !== gate || gate.stage !== 'landing') return
    if (gate.timer !== null) clearTimeout(gate.timer)
    gate.stage = 'markers'
    gate.timer = setTimeout(() => openDrawModal(gate), DOMINO_DRAW_MODAL_DELAY_MS)
    render()
  }
  function openDrawModal(gate: DrawGate): void {
    if (closed || drawGate !== gate) return
    drawGate = null
    render()
  }

  function drawGridFor(turn: ReturnType<typeof computeDominoTurnInfo>): string[] {
    const available = turn.drawSlotIds ?? []
    const identity = turn.identity
    const key = identity === null ? '' : `${identity.roundNo}:${identity.turnSeq}`
    if (drawGrid === null || drawGrid.key !== key || key === '') drawGrid = { key, slotIds: [...available] }
    else for (const slotId of available) if (!drawGrid.slotIds.includes(slotId)) drawGrid.slotIds.push(slotId)
    return drawGrid.slotIds
  }

  function roundEndHtml(v: DominoBoardView, timer: DominoTimerView): string {
    const last = v.lastRound!
    const award = v.lastRoundAward
    const winnerId = last.result.kind === 'winner' ? last.result.winnerId : null
    const headline = winnerId === null ? 'Рундът приключи наравно' : `${esc(profileOf(winnerId).displayName)} печели рунда`
    const detail = last.endReason === 'blocked' ? 'Играта е блокирана.' : 'Последната плочка е поставена.'
    const points = award !== null && award.points > 0 && award.playerId !== null ? `+${award.points} точки за ${esc(profileOf(award.playerId).displayName)}` : award?.reason === 'departed-winner' ? 'Победителят е напуснал — без точки.' : 'Без начислени точки.'
    const rows = last.players.map((entry) => `<tr class="${entry.playerId === winnerId ? 'is-win' : ''}"><td>${esc(profileOf(entry.playerId).displayName)}</td><td>${entry.pips} т. останали</td></tr>`).join('')
    const countdown = timer.kind === 'pause' ? `<p>Следващият рунд започва след <b data-dm-countdown="${timer.endsAt}">${formatDominoClock(timer.remainingMs)}</b></p>` : ''
    return `<div class="dmx-modal" data-dm-modal="round"><div class="dmx-card"><h2>${headline}</h2><p>${detail} ${points}</p><table class="dmx-table">${rows}</table>${countdown}</div></div>`
  }

  /**
   * Наградата на победителя — САМО реално изплатената от сървъра (от финансовия леджър, след комисионата на сайта; клиентът нищо не пресмята). Златист ред „Спечелихте [иконка] X жълтици“ с общата иконка за жълтици;
   * без сума от сървъра (безплатен мач, неуспешно четене, по-стар сървър) реда го няма — не се показва нищо изфабрикувано.
   */
  function prizeLineHtml(amount: number | null): string {
    if (amount === null) return ''
    return `<div class="dmx-prize" data-dm-prize="${amount}"><span class="dmx-prize-label">Спечелихте</span> <span class="dmx-prize-amount">${COIN_ICON_HTML}<b>${esc(amountFormatter.format(amount))}</b> <span>${amount === 1 ? 'жълтица' : 'жълтици'}</span></span></div>`
  }
  /** Сумата от сървъра е допустима само като положително цяло число; всичко друго → няма награда. */
  function validPrize(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
  }

  /** Зрител: наблюдението е прекратено от сървъра (масата вече не е налична / забранена / нужен VIP) — само съобщение и „Към лобито“. */
  function spectatorEndedHtml(reason: DominoSpectatorEndedMessage['reason']): string {
    const text = reason === 'vip_required' ? 'Наблюдението е прекратено — нужен е активен VIP.'
      : reason === 'forbidden' ? 'Наблюдението не е разрешено.'
      : reason === 'finished' ? 'Мачът приключи.'
      : 'Масата вече не е налична за наблюдение.'
    return `<div class="dmx-modal" data-dm-modal="spectator-ended"><div class="dmx-card"><div class="dmx-trophy">👁</div><h2>Наблюдението приключи</h2><p>${text}</p><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-close-screen>Към лобито</button></div></div></div>`
  }

  function finishHtml(v: DominoBoardView): string {
    const result = v.result!
    if (spectator) {
      // Зрителят не печели, не губи и не получава награда/кампании: неутрален резултат на мача.
      const rows = computeDominoScoreboard(v, deps.localProfileId).sort((a, b) => b.score - a.score).map((row) => `<tr class="${row.playerId === result.winnerId ? 'is-win' : ''}"><td>${esc(profileOf(row.playerId).displayName)}</td><td>${row.score}</td></tr>`).join('')
      const why = result.reason === 'last-remaining' ? 'Останалите играчи напуснаха.' : `Достигнати са ${v.targetScore} точки.`
      return `<div class="dmx-modal" data-dm-modal="finish" data-dm-spectator-finish><div class="dmx-card"><div class="dmx-trophy">🏆</div><h2>Мачът приключи</h2><p>Победител: ${esc(profileOf(result.winnerId).displayName)}. ${why}</p><table class="dmx-table">${rows}</table><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-finish>Към лобито</button></div></div></div>`
    }
    const won = result.winnerId === deps.localProfileId
    const winnerName = esc(profileOf(result.winnerId).displayName)
    const table = computeDominoScoreboard(v, deps.localProfileId).sort((a, b) => b.score - a.score).map((row) => `<tr class="${row.playerId === result.winnerId ? 'is-win' : ''}"><td>${esc(profileOf(row.playerId).displayName)}</td><td>${row.score}</td></tr>`).join('')
    const reason = result.reason === 'last-remaining' ? 'Останалите играчи напуснаха.' : `Достигнати са ${v.targetScore} точки.`
    const prize = won && finishPrize !== null && finishPrize.matchId === v.matchId ? finishPrize.amount : null
    return `<div class="dmx-modal" data-dm-modal="finish"><div class="dmx-card"><div class="dmx-trophy">${won ? '🏆' : '🎲'}</div><h2>${won ? 'Победа!' : 'Загуба'}</h2><p>${won ? 'Вие победихте в играта!' : `Победител: ${winnerName}. ${reason}`}</p>${won ? prizeLineHtml(prize) : ''}${campaignLineHtml(v.matchId)}<table class="dmx-table">${table}</table><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-finish>Към лобито</button></div></div></div>`
  }

  function standaloneResultHtml(result: StandaloneResult): string {
    const won = result.winnerId === deps.localProfileId
    const text = won ? 'Вие победихте в играта!' : `Мачът е приключил. Победител: ${esc(profileOf(result.winnerId).displayName)}.${result.reason === 'last-remaining' ? ' Останалите играчи напуснаха.' : result.finalScore !== null ? ` Краен резултат: ${result.finalScore}.` : ''}`
    return `<div class="dmx-modal" data-dm-modal="finish"><div class="dmx-card"><div class="dmx-trophy">${won ? '🏆' : '🎲'}</div><h2>${won ? 'Победа!' : 'Загуба'}</h2><p>${text}</p>${won ? prizeLineHtml(result.prizeAmount) : ''}${campaignLineHtml(result.matchId)}<div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-finish>Затвори</button></div></div></div>`
  }

  // ── Верига ──
  function renderChain(v: DominoBoardView, myTurn: boolean, moves: readonly DominoBoardMove[]): void {
    const area = root?.querySelector<HTMLElement>('[data-dm-chain]')
    if (area === null || area === undefined) return
    const width = area.clientWidth
    const height = area.clientHeight
    if (width < 20 || height < 20) return
    const m = metrics()
    const chain = v.round.chain
    if (chain.tiles.length === 0) {
      // Върху полето няма текущи известия (кой пасува, чий е редът, „постави първата плочка“): единственият надпис е „Раздаване…“ докато тече раздаването (веригата още е празна).
      const text = isDominoDealing(v) ? 'Раздаване…' : ''
      area.innerHTML = text === '' ? '' : `<div class="dmx-note">${esc(text)}</div>`
      chainCache.clear()
      chainMeta.clear()
      return
    }
    const wantsChoice = myTurn && selectedTile !== null && dominoEndsForTile(moves, selectedTile).length >= 2
    const maxUnit = (m.landscape ? 84 : 68) * m.k * 1.15
    // Ход със задължително теглене: в краищата — червени неинтерактивни знаци „−“ (няма къде да се постави). Мястото им е резервирано от самото начало на хода (подредбата не „скача“ при появата им);
    // самите знаци се виждат след кацането на плочката на противника (докато последователността е в 'landing', са скрити).
    const drawTurn = myTurn && dominoDrawTurnKey(v, deps.localProfileId) !== null
    const showStop = drawTurn && (drawGate === null || drawGate.stage === 'markers')
    const markerKind: 'choice' | 'stop' | null = wantsChoice ? 'choice' : showStop ? 'stop' : null
    const endMarkers = (myTurn && moves.some((move) => dominoEndsForTile(moves, move.tile).length >= 2)) || drawTurn
    // Телефон в портрет: цялата маса без реалните препятствия. Десктопът (хоризонтален изглед) остава с досегашната подредба по правоъгълника на мястото.
    const free = m.landscape ? null : chainFreeSpace(area, m.k)
    let placement: DominoPlacement | null = null
    if (free !== null) {
      const input = { ...free, maxUnit, minUnit: 8, endMarkers }
      const sig = placementSignature(chain, input)
      const memo = placementMemo
      // Резултатът е неподвижна точка: ако е получен при предишен ключ, равен на днешния или на самия резултат, повторното изчисляване дава същото.
      if (memo !== null && memo.sig === sig && (memo.usedKey === placementKey || memo.value?.key === placementKey)) placement = memo.value
      else { placement = chooseDominoPlacement(chain, { ...input, previousKey: placementKey }); placementMemo = { sig, usedKey: placementKey, value: placement } }
    }
    if (placement !== null) {
      placementKey = placement.key
      applyChainParts(area, chainParts(placement.layout, placement.fit, markerKind))
      layoutKey = `${v.matchId}:${v.roundNo}:${chain.tiles.length}:${Math.round(width)}x${Math.round(height)}`
      return
    }
    placementKey = null
    const choice = chooseDominoLayout(chain, { width, height }, { padding: 8 * m.k + 4, maxUnit, minUnit: 8, endMarkers, previousRowTiles: rowTiles })
    rowTiles = choice.layout.rowTiles
    applyChainParts(area, chainParts(choice.layout, choice.fit, markerKind))
    layoutKey = `${v.matchId}:${v.roundNo}:${chain.tiles.length}:${Math.round(width)}x${Math.round(height)}`
  }

  /** Отпечатък на входа на разположението (верига, маса, препятствия, размери) — за да не се изчислява наново при същи вход. */
  function placementSignature(chain: DominoBoardView['round']['chain'], input: { region: DominoPxRect; obstacles: readonly DominoPxRect[]; gap: number; maxUnit: number; endMarkers: boolean }): string {
    const q = (value: number): number => Math.round(value * 10)
    const tiles = chain.tiles.map((entry) => `${entry.tile}${entry.side[0]}${entry.flipped ? 1 : 0}`).join(',')
    const zones = input.obstacles.map((zone) => `${q(zone.left)},${q(zone.top)},${q(zone.right)},${q(zone.bottom)}`).join(';')
    return `${tiles}|${q(input.region.left)},${q(input.region.top)},${q(input.region.right)},${q(input.region.bottom)}|${zones}|${q(input.gap)}|${q(input.maxUnit)}|${input.endMarkers ? 1 : 0}`
  }

  /**
   * Портрет: свободното място за веригата е цялата маса без реалните препятствия — местата на играчите (след мащабирането им), скоринг таблото и бутоните (когато се виждат) — а не правоъгълникът между
   * страничните панели. Координатите са спрямо мястото на веригата (плочките са абсолютно позиционирани в него и могат да излизат извън него). `null` — масата още не е измерена.
   */
  function chainFreeSpace(area: HTMLElement, k: number): { region: DominoPxRect; obstacles: DominoPxRect[]; gap: number } | null {
    if (root === null) return null
    const mid = root.querySelector<HTMLElement>('[data-dm-mid]')
    if (mid === null) return null
    const midBox = mid.getBoundingClientRect()
    if (midBox.width < 100 || midBox.height < 60) return null
    const areaBox = area.getBoundingClientRect()
    const local = (box: DOMRect): DominoPxRect => ({ left: box.left - areaBox.left, top: box.top - areaBox.top, right: box.right - areaBox.left, bottom: box.bottom - areaBox.top })
    const table = local(midBox)
    const edge = Math.max(8, 12 * k)
    const region = { left: table.left + edge, top: table.top + edge, right: table.right - edge, bottom: table.bottom - Math.max(8, 24 * k) }
    const obstacles: DominoPxRect[] = []
    const add = (element: Element): void => { const box = element.getBoundingClientRect(); if (box.width >= 1 && box.height >= 1) obstacles.push(local(box)) }
    root.querySelectorAll('.dmx-seat, [data-dm-scoreboard]').forEach(add)
    if (layer !== null && layer.getAttribute('data-dm-layer-hidden') !== '1') root.querySelectorAll('[data-dm-controls], [data-dm-controls] .dmx-ctl').forEach(add)
    return { region, obstacles, gap: Math.max(6, 14 * k) }
  }

  /** Плочките на веригата от предишното рисуване (по номер): непроменените се преизползват (с мястото и вида им), строи се само новото — не се пресъздава цялата верига при всяко състояние. */
  const chainCache = new Map<number, { html: string; node: HTMLElement }>()

  function applyChainParts(area: HTMLElement, built: { tiles: Array<{ tile: number; html: string }>; markers: string }): void {
    const template = document.createElement('template')
    const nodes: HTMLElement[] = []
    const next = new Map<number, { html: string; node: HTMLElement }>()
    for (const part of built.tiles) {
      const cached = chainCache.get(part.tile)
      let node: HTMLElement
      if (cached !== undefined && cached.html === part.html) node = cached.node
      else { template.innerHTML = part.html; node = template.content.firstElementChild as HTMLElement }
      next.set(part.tile, { html: part.html, node })
      nodes.push(node)
    }
    // Знаците в краищата (зелени „+“, червени „−“): непроменените (същата маркировка и място) се преизползват, както плочките — иначе всяко рисуване (напр. дублирано състояние на същия ход) би
    // пресъздало възела и пулсацията му би започнала отначало, а натиснат бутон би загубил фокуса си.
    const markerNodes: HTMLElement[] = []
    if (built.markers !== '') {
      const existing = Array.from(area.children) as HTMLElement[]
      template.innerHTML = built.markers
      for (const fresh of Array.from(template.content.children) as HTMLElement[]) {
        markerNodes.push(existing.find((child) => child.classList.contains('dmx-end') && !markerNodes.includes(child) && child.outerHTML === fresh.outerHTML) ?? fresh)
      }
    }
    const keep = new Set<Element>([...nodes, ...markerNodes])
    for (const child of Array.from(area.children)) if (!keep.has(child)) child.remove()
    for (const node of nodes) if (node.parentNode !== area) area.appendChild(node)
    for (const node of markerNodes) if (node.parentNode !== area) area.appendChild(node)
    chainCache.clear()
    for (const [tile, entry] of next) chainCache.set(tile, entry)
  }

  function chainParts(layout: DominoChainLayout, fit: DominoFit, markers: 'choice' | 'stop' | null): { tiles: Array<{ tile: number; html: string }>; markers: string } {
    const unit = fit.unit
    const px = (value: number): number => Math.round(value)
    chainMeta.clear()
    const tiles = layout.tiles.map((placed) => {
      chainMeta.set(placed.tile, { orient: placed.orient, first: placed.first })
      const left = px(fit.offsetX + (placed.x - 0) * unit)
      const top = px(fit.offsetY + (placed.y - 0) * unit)
      const right = px(fit.offsetX + (placed.x + placed.w) * unit)
      const bottom = px(fit.offsetY + (placed.y + placed.h) * unit)
      const html = renderDominoTileHtml({
        first: placed.first,
        second: placed.second,
        orient: placed.orient,
        classes: '',
        style: `left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px;--u:${unit.toFixed(2)}px`,
        attrs: `data-dm-chain-tile="${placed.tile}"`,
      })
      return { tile: placed.tile, html }
    })
    const markerParts: string[] = []
    if (markers !== null && layout.ends !== null) {
      const size = Math.max(Math.round(unit * 1.1), 40)
      for (const side of ['left', 'right'] as const) {
        const end = layout.ends[side]
        const cx = fit.offsetX + (end.x + end.dx * 1) * unit
        const cy = fit.offsetY + (end.y + end.dy * 1) * unit
        const placeStyle = `left:${Math.round(cx - size / 2)}px;top:${Math.round(cy - size / 2)}px;width:${size}px;height:${size}px;--u:${(size / 1.1).toFixed(2)}px`
        // „+“ — зелен избор на край (натиска се). „−“ — червен знак при ход със задължително теглене: същият вид и анимация, само цветът и знакът; изключен бутон без `data-dm-end` — не е интерактивен.
        if (markers === 'choice') markerParts.push(`<button type="button" class="dmx-end" data-dm-end="${side}" aria-label="${side === 'left' ? 'Ляв' : 'Десен'} край (${end.value})" style="${placeStyle}"><span>+</span></button>`)
        else markerParts.push(`<button type="button" class="dmx-end dmx-end--stop" data-dm-end-stop="${side}" disabled tabindex="-1" aria-hidden="true" style="${placeStyle}"><span>−</span></button>`)
      }
    }
    return { tiles, markers: markerParts.join('') }
  }

  // ── Таймери ──
  function updateTimers(): void {
    if (root === null || closed) return
    const now = deps.getServerNow()
    for (const element of Array.from(root.querySelectorAll<HTMLElement>('[data-dm-timer="turn"]'))) {
      const started = Number(element.dataset.started)
      const deadline = Number(element.dataset.deadline)
      if (!Number.isFinite(started) || !Number.isFinite(deadline)) continue
      const remaining = Math.max(0, deadline - now)
      const total = Math.max(1, deadline - started)
      const clock = element.querySelector('[data-dm-clock]')
      const text = formatDominoClock(remaining)
      if (clock !== null && clock.textContent !== text) clock.textContent = text
      element.style.setProperty('--frac', String(Math.max(0, Math.min(1, remaining / total)).toFixed(4)))
      element.classList.toggle('dmx-timer--low', remaining <= 5000)
    }
    for (const element of Array.from(root.querySelectorAll<HTMLElement>('[data-dm-countdown]'))) {
      const endsAt = Number(element.dataset.dmCountdown)
      if (Number.isFinite(endsAt)) element.textContent = formatDominoClock(Math.max(0, endsAt - now))
    }
    if (toast !== null && toast.until <= Date.now()) { toast = null; root.querySelector('[data-dm-toast]')?.remove() }
    if (pending !== null && Date.now() - pending.since > 8000) { pending = null; pickedDraw = null; schedule() }
  }

  // ── Събития ──
  function nextRequestId(): string {
    requestCounter += 1
    return `dm-${Date.now().toString(36)}-${requestCounter}`
  }

  function showToast(text: string, kind: 'info' | 'error' = 'info'): void {
    toast = { text, kind, until: Date.now() + 2600 }
    schedule()
  }

  function turnKeyOf(v: DominoBoardView | null): string {
    const turn = v?.round.turn
    return v === null ? '' : `${v.phase}:${v.round.roundNo}:${turn === null || turn === undefined ? '-' : `${turn.turnSeq}.${turn.step}`}`
  }

  function send(command: DominoWireCommand, kind: NonNullable<typeof pending>['kind']): void {
    if (matchId === null || pending !== null) return
    const requestId = nextRequestId()
    pending = { requestId, since: Date.now(), kind, turnKey: turnKeyOf(view) }
    if (kind === 'leave') leaveRequested = true
    const sent = deps.sendCommand(matchId, command, requestId)
    if (!sent) { pending = null; if (kind === 'leave') leaveRequested = false; showToast('Няма връзка със сървъра.', 'error'); return }
    schedule()
  }

  function onTileTap(tile: number): void {
    if (view === null || pending !== null) return
    const turn = computeDominoTurnInfo(view, deps.localProfileId)
    const selfStatus = computeDominoSelfStatus(view, deps.localProfileId)
    if (!turn.canAct || selfStatus?.replaced === true) return
    const ends = dominoEndsForTile(turn.moves, tile)
    if (ends.length === 0) return
    if (ends.length === 1) {
      const command = buildDominoPlaceCommand(turn, tile, ends[0]!)
      selectedTile = null
      if (command !== null) send(command, 'place')
      return
    }
    // Два допустими края: избор върху кой да се постави (повторно натискане отменя избора).
    selectedTile = selectedTile === tile ? null : tile
    refreshSelection()
  }

  /** Изборът на плочка с два допустими края се показва на място: само класът на плочката и маркерите на веригата — без прерисуване на целия екран (плавно издигане, без премигване). */
  function refreshSelection(): void {
    if (root === null || closed || view === null) return
    for (const element of Array.from(root.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]'))) element.classList.toggle('dt--selected', Number(element.dataset.dmTile) === selectedTile)
    renderChain(...chainArgsOf(view))
    wireEnds()
  }

  function wireEnds(): void {
    root?.querySelectorAll<HTMLElement>('[data-dm-end]').forEach((element) => onClick(element, () => onEndTap(element.dataset.dmEnd as 'left' | 'right')))
  }

  function onEndTap(end: 'left' | 'right'): void {
    if (view === null || selectedTile === null || pending !== null) return
    const turn = computeDominoTurnInfo(view, deps.localProfileId)
    const command = buildDominoPlaceCommand(turn, selectedTile, end)
    selectedTile = null
    if (command !== null) send(command, 'place')
    else schedule()
  }

  /** Зрител: изход към лобито — само спира наблюдението (`onClose`). Нищо не се потвърждава към сървъра, не се обновява баланс и мачът не се „отхвърля“ — същият мач може да се гледа наново. */
  function closeSpectator(): void {
    const id = matchId
    const finished = view?.phase === 'finished'
    destroy()
    // Следващото гледане (същият или друг мач) започва начисто: без останало отворено меню/съобщение и без стара ревизия.
    matchId = null
    revision = -1
    spectatorEnd = null
    modal = null
    toast = null
    if (id !== null) deps.onClose(finished ? 'finished' : 'closed', id)
  }

  function finishAndClose(reason: DominoMatchCloseReason): void {
    if (spectator) { closeSpectator(); return }
    const id = matchId ?? standaloneResult?.matchId ?? null
    if (id !== null && !acknowledged.has(id) && (reason === 'finished' || standaloneResult !== null)) { acknowledged.add(id); deps.acknowledgeResult(id); deps.onWalletRefresh?.() }
    if (id !== null) dismissed.add(id)
    destroy()
    if (id !== null) deps.onClose(reason, id)
    // Мачът/резултатът е затворен → следващият непоказан резултат (ако има) се показва веднага.
    showNextQueuedResult()
  }

  /** Сървърът не познава мача и няма резултат за него: показва се „Мачът е анулиран“ (чатът и контролите се скриват; балансът започва да се опреснява — връщането на входа е асинхронно). */
  function concludeAnnulled(): void {
    if (root === null || closed || matchId === null || annulled) return
    if (view !== null && view.phase === 'finished') return
    annulled = true
    deps.onReturnSettled?.(matchId)
    deps.onWalletRefresh?.()
    render()
  }

  /** Анулираният мач се затваря (входът, ако го е имало, се връща от сървъра асинхронно → балансът се опреснява и след затварянето). */
  function closeAnnulled(): void {
    const id = matchId
    if (id !== null) dismissed.add(id)
    // Известието от сървъра се потвърждава изрично (трайно): без потвърждение сървърът го праща пак при следващо влизане.
    if (annulledNotice !== null) acknowledgeCancellationOnce(annulledNotice.matchId)
    annulled = false
    destroy()
    deps.onWalletRefresh?.()
    if (id !== null) deps.onClose('closed', id)
    showNextQueuedResult()
  }

  function acknowledgeCancellationOnce(id: string): void {
    if (acknowledgedCancellations.has(id)) return
    acknowledgedCancellations.add(id)
    try { deps.acknowledgeCancellation?.(id) } catch { /* потвърждението е по възможност; сървърът праща известието пак, докато не бъде потвърдено */ }
  }

  /** Известие за анулиран мач без отворено поле (повторно влизане/друго устройство): затваря се само с изричното „Затвори“ (потвърждава се към сървъра). */
  function closeStandaloneCancellation(): void {
    const notice = standaloneCancellation
    if (notice === null) return
    acknowledgeCancellationOnce(notice.matchId)
    dismissed.add(notice.matchId)
    destroy()
    deps.onWalletRefresh?.()
    deps.onClose('closed', notice.matchId)
    showNextQueuedResult()
  }

  function showNextQueuedCancellation(): void {
    if (root !== null) return
    const next = queuedCancellations.shift()
    if (next === undefined) return
    standaloneCancellation = next
    matchId = null
    closed = false
    open()
    render()
  }

  function showNextQueuedResult(): void {
    if (root !== null) return
    const next = queuedResults.shift()
    if (next === undefined) { showNextQueuedCancellation(); return }
    standaloneResult = next
    requestCampaignCredit(next.matchId)
    ensureProfiles([next.winnerId])
    matchId = null
    closed = false
    open()
    render()
  }

  /** Звукът се отключва в първия жест на потребителя върху полето (мобилните браузъри); след това — не повече. */
  function primeAudioOnce(): void {
    if (audioPrimed || deps.audio === undefined) return
    audioPrimed = true
    try { deps.audio.prime() } catch { /* звукът никога не прекъсва играта */ }
  }

  /** Звукът е спомагателен: грешка в него никога не спира играта; едно събитие звучи най-много веднъж. */
  function playOnce(key: string | null, action: () => void): void {
    if (deps.audio === undefined) return
    if (key !== null) {
      if (soundedKeys.has(key)) return
      soundedKeys.add(key)
    }
    try { action() } catch { /* без значение */ }
  }

  /**
   * Звуците на МЕСТНО преживян преход (само за живо `update` на същия мач; възстановено/поискано състояние е безмълвно).
   * `endSoundsDeferred` — краят на рунда/мача минава през последователността „кацане → надпис → резултати“: звукът му се пуска В МИГА, в който се покаже таблото (виж revealRoundEndResults), не при получаване на състоянието.
   */
  function playTransitionSounds(next: DominoBoardView, events: readonly unknown[], live: boolean, endSoundsDeferred: boolean): void {
    if (deps.audio === undefined || !live) return
    const before = previousView
    if (before !== null && before.matchId === next.matchId) {
      // Звукът на ПОСТАВЯНЕТО не е тук: той е свързан с кацането на плочката (края на анимацията), не с получаването на събитието — виж playPlacementSounds.
      let drawn = false
      for (const event of events) {
        const type = String((event as { type?: unknown }).type ?? '')
        if (type === 'tile-drawn' && !drawn) { drawn = true; playOnce(null, () => deps.audio!.tileDrawn()) }
      }
      // Звукът на раздаването (по един щрак на кръг) не е тук: той е свързан с кацането на плочките и се дава по кадрите на анимацията на раздаването (виж playDealSounds).
      if (endSoundsDeferred) return
      if (next.phase === 'round-pause' && before.phase !== 'round-pause') playOnce(`${next.matchId}:${next.roundNo}:end`, () => deps.audio!.roundEnded())
      if (next.phase === 'finished' && before.phase !== 'finished') playOnce(`${next.matchId}:end`, () => deps.audio!.matchEnded(next.result?.winnerId === deps.localProfileId))
    }
  }

  // ── Последователно раздаване: плочките излитат една по една от центъра към всички играчи (виж dominoDealAnimation.ts) ──
  /** Какво ще бъде нарисувано за раздаването на този изглед: играчите по реда на раздаването и броя плочки на място (собствените — от ръката, на противниците — от сървърния брой, без да се разкрива съдържание). */
  function dealSeatsOf(v: DominoBoardView): Array<{ playerId: string; count: number; self: boolean }> {
    return seatsOf(v).map((seat) => ({ playerId: seat.playerId, self: seat.isSelf, count: seat.isSelf ? (v.round.own?.hand.length ?? 0) : seat.handCount }))
  }

  /**
   * Започва раздаването за рунда на този изглед — само веднъж за рунд (по ключ), само при видим таб и докато остава смислена част от интервала. `live` — живо състояние (`update`): само то звучи.
   * Късно пристигане/презареждане по средата на интервала продължава анимацията от точното място (превъртане по сървърното време), а след края ѝ нищо не се повтаря.
   */
  function startDealRun(next: DominoBoardView, live: boolean): void {
    if (root === null || !isDominoDealing(next) || next.timing === null || next.timing.kind !== 'deal') return
    const key = `${next.matchId}:${next.roundNo}`
    if (dealtKeys.has(key)) return
    dealtKeys.add(key)
    if (!canAnimateMoves()) return
    const seats = dealSeatsOf(next)
    const timeline = planDealTimeline({ seats, intervalMs: next.timing.endsAt - next.timing.startedAt })
    if (timeline === null) return
    if (deps.getServerNow() - next.timing.startedAt >= timeline.endMs - DEAL_MIN_REMAINING_MS) return
    endDealRun()
    dealRun = { key, startedAt: next.timing.startedAt, timeline, playerIds: seats.map((seat) => seat.playerId), sounds: live, soundsPlayed: timeline.soundMs.map(() => false), bound: null }
    if (dealRaf === 0) dealRaf = requestAnimationFrame(dealFrame)
  }

  /** След всяко рисуване: (пре)връзва полетите към актуалните възли, превъртени до текущото сървърно време. Непроменените възли не се пипат. */
  function applyDealAnimation(sizeKey: string): void {
    const run = dealRun
    if (run === null) return
    const v = view
    if (root === null || v === null || !isDominoDealing(v) || `${v.matchId}:${v.roundNo}` !== run.key || !canAnimateMoves()) { endDealRun(); return }
    const elapsed = Math.max(0, deps.getServerNow() - run.startedAt)
    if (elapsed >= run.timeline.endMs) { endDealRun(); return }
    const seatNodes: DealSeatNodes[] = run.playerIds.map((playerId) => {
      const self = !spectator && playerId === deps.localProfileId
      if (self) return { self: true, tiles: Array.from(root!.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')), badge: null }
      const seat = seatNodeOf(playerId)
      return { self: false, tiles: Array.from(seat?.querySelectorAll<HTMLElement>('[data-dm-backs] > .dtb') ?? []), badge: seat?.querySelector<HTMLElement>('[data-dm-hand-count]') ?? null }
    })
    const nodes = seatNodes.flatMap((seat) => [...seat.tiles.filter((node): node is HTMLElement => node !== undefined), ...(seat.badge === null ? [] : [seat.badge])])
    const sig = `${sizeKey}|${nodes.length}`
    if (run.bound !== null && run.bound.sig === sig && run.bound.nodes.length === nodes.length && run.bound.nodes.every((node, index) => node === nodes[index] && node.isConnected)) { syncDealCounts(run, elapsed); return }
    run.bound?.handle.cancel()
    run.bound = null
    // Една плочка в реда на раздаването ПО място: всички свръхброй (повече плочки от гърбове) остават без възел → значката пулсира.
    const origin = root.querySelector<HTMLElement>('[data-dm-chain]')
    if (origin === null) return
    let handle: DealFlightsHandle | null = null
    try { handle = startDealFlights({ origin, timeline: run.timeline, seats: seatNodes, elapsedMs: elapsed }) } catch { /* анимацията е само украса — никога не прекъсва играта */ }
    if (handle !== null) run.bound = { sig, nodes, handle }
    syncDealCounts(run, elapsed)
  }

  /** Броят при противниците расте с всяко кацане (значката е скрита, докато няма кацнала плочка); собствените плочки са видими на мястото си. */
  function syncDealCounts(run: DealRun, elapsed: number): void {
    if (root === null || view === null) return
    run.playerIds.forEach((playerId, seatIndex) => {
      if (!spectator && playerId === deps.localProfileId) return
      const badge = Array.from(root!.querySelectorAll<HTMLElement>('[data-dm-hand-count]')).find((element) => element.dataset.dmHandCount === playerId)
      if (badge === undefined) return
      const landed = dealLandedCount(run.timeline, seatIndex, elapsed)
      const text = String(landed)
      if (badge.textContent !== text) badge.textContent = text
      badge.style.visibility = landed > 0 ? '' : 'hidden'
    })
  }

  /** Един щрак на кръг, по кадрите на анимацията: закъснял повече от DEAL_SOUND_LATE_MS (скрит таб, заседнал кадър) се пропуска. */
  function playDealSounds(run: DealRun, elapsed: number): void {
    run.timeline.soundMs.forEach((at, index) => {
      if (run.soundsPlayed[index] || elapsed < at) return
      run.soundsPlayed[index] = true
      if (run.sounds && deps.audio !== undefined && elapsed - at <= DEAL_SOUND_LATE_MS) { try { deps.audio.dealTick() } catch { /* без значение */ } }
    })
  }

  function dealFrame(): void {
    dealRaf = 0
    const run = dealRun
    if (run === null || closed || root === null) return
    const elapsed = deps.getServerNow() - run.startedAt
    playDealSounds(run, elapsed)
    syncDealCounts(run, elapsed)
    if (elapsed >= run.timeline.endMs) { endDealRun(); return }
    dealRaf = requestAnimationFrame(dealFrame)
  }

  /** Краят на раздаването (или прекъсване): полетите се махат (плочките са на мястото си), броят при противниците се връща на крайния. */
  function endDealRun(): void {
    if (dealRaf !== 0) { cancelAnimationFrame(dealRaf); dealRaf = 0 }
    const run = dealRun
    dealRun = null
    if (run === null) return
    run.bound?.handle.cancel()
    run.bound = null
    if (root === null || view === null) return
    for (const seat of seatsOf(view)) {
      if (seat.isSelf) continue
      const badge = Array.from(root.querySelectorAll<HTMLElement>('[data-dm-hand-count]')).find((element) => element.dataset.dmHandCount === seat.playerId)
      if (badge === undefined) continue
      badge.textContent = String(seat.handCount)
      badge.style.visibility = ''
    }
  }

  // ── Анимации на ходовете: плочка, поставена на масата, и плочка, изтеглена от купчината ──
  type MoveFlight = { kind: 'place'; tile: number; own: boolean; source: FlightRect } | { kind: 'draw'; tile: number; source: FlightRect }

  /**
   * Кои плочки да излетят при този преход и откъде. Само за живо `update` на пряко следващата ревизия на СЪЩИЯ мач и рунд (не при отваряне, пълно/възстановено състояние, повторение или пропуснат преход —
   * тогава плочките просто се появяват) и само за плочка, която наистина е нова във веригата/ръката. Мери се в още непроменения екран.
   */
  function captureMoveFlights(message: DominoMatchStateMessage, next: DominoBoardView, before: DominoBoardView | null, revisionBefore: number): MoveFlight[] {
    if (root === null || before === null || message.cause !== 'update' || message.resync === true) return []
    if (message.prevRevision !== revisionBefore || before.matchId !== next.matchId || before.roundNo !== next.roundNo || !canAnimateMoves()) return []
    const chainBefore = new Set(before.round.chain.tiles.map((entry) => entry.tile))
    const chainNow = new Set(next.round.chain.tiles.map((entry) => entry.tile))
    const handBefore = new Set(before.round.own?.hand ?? [])
    const handNow = new Set(next.round.own?.hand ?? [])
    const flights: MoveFlight[] = []
    for (const event of message.events) {
      if (flights.length >= 2) break
      const type = String((event as { type?: unknown }).type ?? '')
      const playerId = String((event as { playerId?: unknown }).playerId ?? '')
      const tile = (event as { tile?: unknown }).tile
      if (typeof tile !== 'number' || !Number.isInteger(tile)) continue
      if (type === 'tile-placed' && chainNow.has(tile) && !chainBefore.has(tile)) {
        const own = !spectator && playerId === deps.localProfileId
        // Своя плочка излита от ръката; плочка на противник (и на бот, и всяка за зрителя) — от скритите му плочки (последната от редицата).
        const origin = own
          ? Array.from(root.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).find((element) => Number(element.dataset.dmTile) === tile) ?? null
          : seatNodeOf(playerId)?.querySelector<HTMLElement>('[data-dm-backs] .dtb:last-of-type') ?? null
        const source = rectOfElement(origin)
        if (source !== null) flights.push({ kind: 'place', tile, own, source })
      } else if (type === 'tile-drawn' && playerId === deps.localProfileId && handNow.has(tile) && !handBefore.has(tile)) {
        // Изтеглената плочка излита от избраната позиция в прозореца за теглене (идентифицира се по slotId, който получава само теглещият).
        const slotId = String((event as { slotId?: unknown }).slotId ?? '')
        const slot = Array.from(root.querySelectorAll<HTMLElement>('[data-dm-draw]')).find((element) => element.dataset.dmDraw === slotId) ?? null
        const source = rectOfElement(slot)
        if (source !== null) flights.push({ kind: 'draw', tile, source })
      }
    }
    return flights
  }

  // ── Край на рунда: кацане (със звук) → надпис (2 s) → резултати (в същия миг — звукът за край на рунда; остават 5 s до следващото раздаване) ──
  // Дължините са в dominoRoundEndTimeline.ts; паузата между рундовете на сървъра е техният сбор.

  /** Този преход ли е краят на рунда (живо `update` от активен рунд към пауза/край на мача)? Тогава резултатите се показват последователно; иначе — веднага. */
  function roundEndRevealOf(message: DominoMatchStateMessage, next: DominoBoardView, before: DominoBoardView | null): { key: string; kind: 'round' | 'match'; text: string } | null {
    if (message.cause !== 'update' || before === null || before.matchId !== next.matchId || before.phase !== 'round-active') return null
    if (next.phase !== 'round-pause' && next.phase !== 'finished') return null
    const last = next.lastRound
    // Мачът може да свърши и без край на рунд (напускане): тогава `lastRound` е от предишен рунд — няма какво да се чака.
    if (last === null || last.roundNo !== before.roundNo) return null
    return { key: `${next.matchId}:${last.roundNo}`, kind: next.phase === 'finished' ? 'match' : 'round', text: last.endReason === 'blocked' ? 'Няма повече ходове' : 'Край на раздаването' }
  }
  function holdsRoundEndResults(v: DominoBoardView): boolean {
    return roundEndReveal !== null && roundEndReveal.matchId === v.matchId && roundEndReveal.stage !== 'results'
  }
  function roundEndStageHtml(): string {
    return roundEndReveal !== null && roundEndReveal.stage === 'banner' ? `<div class="dmx-round-banner" data-dm-round-banner role="status"><span class="dmx-round-banner-text" data-dm-round-banner-text>${esc(roundEndReveal.text)}</span></div>` : ''
  }
  /**
   * Адаптивен шрифт на надписа: текстът винаги е на ЕДИН ред вътре в рамката, с нормалните ѝ вътрешни отстояния; рамката не се уголемява (максимумът ѝ е 92 % от екрана). Започва се от размера на макета
   * и само при нужда шрифтът се смалява пропорционално до мястото вътре в рамката (измерва се реалната ширина на текста — зависи от шрифта на устройството). Вика се след всяко рисуване.
   */
  function fitRoundEndBanner(): void {
    const banner = root?.querySelector<HTMLElement>('[data-dm-round-banner]') ?? null
    const text = banner?.querySelector<HTMLElement>('[data-dm-round-banner-text]') ?? null
    if (banner === null || text === null) return
    banner.style.removeProperty('font-size')
    const style = getComputedStyle(banner)
    // Дробната ширина на рамката (clientWidth е закръглена) минус рамките и вътрешните отстояния; под половин пиксел разлика не се смалява (невидимо).
    const available = banner.getBoundingClientRect().width - (parseFloat(style.borderLeftWidth) || 0) - (parseFloat(style.borderRightWidth) || 0) - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0)
    const needed = text.getBoundingClientRect().width
    const size = parseFloat(style.fontSize)
    if (!(available > 0) || !(needed > available + 0.5) || !(size > 0)) return
    banner.style.fontSize = `${Math.max(8, Math.floor((size * available) / needed * 100) / 100 - 0.01)}px`
  }
  function cancelRoundEndReveal(): void {
    if (roundEndReveal?.timer != null) clearTimeout(roundEndReveal.timer)
    roundEndReveal = null
  }
  /**
   * Мигът на таблото с резултатите: показва се и В СЪЩИЯ МИГ (веднага след рисуването) звучи краят на рунда (или на мача). Звукът е само от тук — за живата последователност `playTransitionSounds` го отлага;
   * ключът му пази от удвояване (reconnect, повторно състояние в същата пауза, нов екран върху паузата — те нито създават последователност, нито звучат).
   */
  function revealRoundEndResults(reveal: RoundEndReveal): void {
    reveal.stage = 'results'
    reveal.timer = null
    render()
    if (reveal.kind === 'match') playOnce(`${reveal.matchId}:end`, () => deps.audio!.matchEnded(view?.result?.winnerId === deps.localProfileId))
    else playOnce(`${reveal.key}:end`, () => deps.audio!.roundEnded())
  }
  /**
   * След кацането (и края на звука на плочката): показва надписа за 2 s, после резултатите. Надписът не започва по-рано от края на водещата част (480 ms полет + 160 ms звук от получаването на състоянието) —
   * затова цялата последователност има една и съща дължина и таблото остава видимо точно колкото остава от паузата между рундовете. `afterLandingMs` — опашката на звука на току-що кацналата плочка; 0 — няма какво да се чака.
   * Повторно извикване или остаряла последователност (друг рунд/мач) не прави нищо.
   */
  function scheduleRoundEndBanner(key: string, afterLandingMs: number = DOMINO_ROUND_END_SOUND_TAIL_MS): void {
    const reveal = roundEndReveal
    if (reveal === null || reveal.key !== key || reveal.stage !== 'hold' || reveal.timer !== null) return
    reveal.timer = setTimeout(() => {
      if (closed || roundEndReveal !== reveal) return
      reveal.stage = 'banner'
      reveal.timer = setTimeout(() => {
        if (closed || roundEndReveal !== reveal) return
        revealRoundEndResults(reveal)
      }, DOMINO_ROUND_END_BANNER_MS)
      render()
    }, roundEndBannerDelayMs(performance.now(), reveal.startedAt, afterLandingMs))
  }

  /**
   * Поставените плочки на ЖИВ преход (само `update` на същия мач; възстановеното/поискано състояние е безмълвно). Всяка плочка = точно един звук — на ВСЕКИ играч и бот. `tile: null` — събитие без номер на плочка.
   * Мери се преди рисуването (`before` е изгледът ПРЕДИ това състояние).
   */
  function placedEventsOf(message: DominoMatchStateMessage, next: DominoBoardView, before: DominoBoardView | null): Array<{ tile: number | null }> {
    if (deps.audio === undefined || message.cause !== 'update' || before === null || before.matchId !== next.matchId) return []
    const placed: Array<{ tile: number | null }> = []
    for (const event of message.events) {
      if (String((event as { type?: unknown }).type ?? '') !== 'tile-placed') continue
      const tile = (event as { tile?: unknown }).tile
      placed.push({ tile: typeof tile === 'number' && Number.isInteger(tile) ? tile : null })
    }
    return placed
  }

  /**
   * Звукът на поставянето: плочка с полет звучи в КРАЯ на полета (кацането), а не при получаване на събитието; плочка без полет (няма какво да се анимира — напр. непремерено място) — веднага.
   * Точно един звук на поставена плочка; общата настройка „Звуци по време на игра“ (и видимостта на таба) се решават от звуковия порт.
   */
  function playPlacementSounds(placed: ReadonlyArray<{ tile: number | null }>, landing: ReadonlySet<number>): void {
    for (const event of placed) if (event.tile === null || !landing.has(event.tile)) playOnce(null, () => deps.audio!.tilePlaced())
  }

  /**
   * Пуска полетите върху новите възли (веригата / ръката). Липсващ възел или непремерено място → плочката просто е на мястото си. Нищо тук не чака и не променя състоянието.
   * Връща плочките, чийто звук е вързан към кацането на полета (`onPlaceLanded` се вика точно веднъж в края на полета).
   */
  function startMoveFlights(flights: readonly MoveFlight[], onPlaceLanded: (tile: number) => void): Set<number> {
    const landing = new Set<number>()
    if (root === null) return landing
    for (const flight of flights) {
      const node = flight.kind === 'place'
        ? root.querySelector<HTMLElement>(`[data-dm-chain-tile="${flight.tile}"]`)
        : Array.from(root.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).find((element) => Number(element.dataset.dmTile) === flight.tile) ?? null
      const target = rectOfElement(node)
      if (node === null || target === null) continue
      const own = flight.kind === 'place' && flight.own
      const meta = flight.kind === 'place' ? chainMeta.get(flight.tile) : undefined
      const plan = planFlight({ source: flight.source, target, face: own && meta !== undefined ? { first: meta.first, low: dominoTileValues(flight.tile).low } : null, flip: !own })
      if (plan === null) continue
      try {
        const ms = flight.kind === 'draw' ? DOMINO_DRAW_MS : own ? DOMINO_PLACE_OWN_MS : DOMINO_PLACE_OPPONENT_MS
        if (flight.kind === 'place') {
          const tile = flight.tile
          if (startFlight(node, plan, ms, () => onPlaceLanded(tile))) landing.add(tile)
        } else startFlight(node, plan, ms)
      } catch { /* анимацията е само украса — никога не прекъсва играта */ }
    }
    return landing
  }

  function wire(): void {
    if (root === null) return
    const q = <T extends HTMLElement = HTMLElement>(selector: string): T | null => root!.querySelector<T>(selector)
    onClick(q('[data-dm-back]'), () => { requestBack() })
    onClick(q('[data-dm-menu]'), () => { modal = modal === 'menu' ? null : 'menu'; schedule() })
    root.querySelectorAll<HTMLElement>('[data-dm-menu-close]').forEach((element) => onClick(element, (event) => {
      if (event.target !== element) return
      modal = null; schedule()
    }))
    onClick(q('[data-dm-open-leave]'), () => { modal = 'leave'; schedule() })
    onClick(q('[data-dm-stay]'), () => { modal = null; schedule() })
    onClick(q('[data-dm-leave-confirm]'), () => {
      if (pending !== null) return
      modal = null
      send({ type: 'leave' }, 'leave')
    })
    onClick(q('[data-dm-resume]'), () => {
      const status = view === null ? null : computeDominoSelfStatus(view, deps.localProfileId)
      if (status === null || !status.canResume) return
      send({ type: 'resume', controlEpoch: status.controlEpoch }, 'resume')
    })
    onClick(q('[data-dm-close-screen]'), () => finishAndClose('closed'))
    onClick(q('[data-dm-annulled-close]'), () => closeAnnulled())
    onClick(q('[data-dm-cancel-close]'), () => closeStandaloneCancellation())
    onClick(q('[data-dm-sound-toggle]'), () => { if (deps.audio === undefined) return; deps.audio.setEnabled(!deps.audio.isEnabled()); schedule() })
    onClick(q('[data-dm-finish]'), () => finishAndClose('finished'))
    root.querySelectorAll<HTMLElement>('[data-dm-tile]').forEach((element) => onClick(element, () => onTileTap(Number(element.dataset.dmTile))))
    wireEnds()
    root.querySelectorAll<HTMLElement>('[data-dm-draw]').forEach((element) => onClick(element, () => {
      if (view === null || pending !== null) return
      const slotId = element.dataset.dmDraw ?? ''
      const command = buildDominoDrawCommand(computeDominoTurnInfo(view, deps.localProfileId), slotId)
      if (command === null) return
      // Командата тръгва веднага; позицията се помни само за анимацията (плочката излита от нея, когато дойде отговорът).
      pickedDraw = slotId
      send(command, 'draw')
      if (pending === null) pickedDraw = null
    }))
  }

  /** Слушател на натискане, закачан най-много веднъж на възел (секциите на екрана се преизползват между рисуванията). */
  const wiredElements = new WeakSet<Element>()
  function onClick(element: HTMLElement | null, handler: (event: MouseEvent) => void): void {
    if (element === null || wiredElements.has(element)) return
    wiredElements.add(element)
    element.addEventListener('click', handler)
  }

  function requestBack(): void {
    // Зрителят излиза направо (няма какво да се напуска/губи): без потвърждение.
    if (spectator) { closeSpectator(); return }
    if (view === null) { finishAndClose('closed'); return }
    const selfStatus = computeDominoSelfStatus(view, deps.localProfileId)
    if (view.phase === 'finished') { finishAndClose('finished'); return }
    if (selfStatus === null || selfStatus.left || selfStatus.eliminated) { finishAndClose('closed'); return }
    modal = 'leave'
    schedule()
  }

  // ── Back guard (системното „Назад“ не напуска мача без потвърждение) ──
  function onPopState(): void {
    if (closed) return
    // Предпазният запис е изразходван → възстановява се (историята не расте) и се показва потвърждението.
    history.pushState({ dominoMatchGuard: true }, '', window.location.pathname + window.location.search)
    requestBack()
  }
  function installGuard(): void {
    if (guardActive) return
    const state = history.state as { dominoMatchGuard?: boolean } | null
    if (state?.dominoMatchGuard !== true) history.pushState({ dominoMatchGuard: true }, '', window.location.pathname + window.location.search)
    window.addEventListener('popstate', onPopState)
    guardActive = true
  }
  function removeGuard(): void {
    if (!guardActive) return
    window.removeEventListener('popstate', onPopState)
    guardActive = false
    // Записът се превръща в обикновен (без да се връща назад — историята не расте повече).
    try { history.replaceState(null, '', window.location.pathname + window.location.search) } catch { /* без значение */ }
  }

  // ── Отваряне/затваряне ──
  function open(): void {
    if (root !== null) return
    closed = false
    root = document.createElement('div')
    root.className = 'dmx'
    root.setAttribute('data-domino-match', '1')
    root.setAttribute('role', 'application')
    root.setAttribute('aria-label', 'Домино')
    host.appendChild(root)
    document.documentElement.classList.add('dmx-open')
    layer = buildLayer()
    root.appendChild(layer)
    giftLayer = buildGiftLayer()
    root.insertBefore(giftLayer, layer)
    gifts = createGiftModule()
    // Отвореният избор на емотикон се затваря при натискане другаде; първият жест отключва звука.
    root.addEventListener('pointerdown', (event) => {
      primeAudioOnce()
      if (!emojiOpen) return
      const target = event.target as Element | null
      if (target !== null && target.closest('[data-dm-emoji-picker], [data-dm-emoji-button]') !== null) return
      closeEmoji()
    })
    try { deps.onControlsReady?.() } catch { /* гласът никога не прекъсва играта */ }
    ticker = setInterval(updateTimers, 250)
    try { stopClockSync = deps.startClockSync?.() ?? null } catch { stopClockSync = null /* калибрирането е помощно — никога не спира играта */ }
    window.addEventListener('resize', onResize)
    if (typeof ResizeObserver !== 'undefined') { resizeObserver = new ResizeObserver(() => onResize()); resizeObserver.observe(root) }
    installGuard()
    try { deps.onViewChanged?.() } catch { /* известието никога не спира играта */ }
  }
  function onResize(): void {
    if (closed || root === null || (view === null && standaloneResult === null && standaloneCancellation === null)) return
    schedule()
  }
  function destroy(): void {
    if (closed && root === null) return
    closed = true
    if (ticker !== null) { clearInterval(ticker); ticker = null }
    if (stopClockSync !== null) { try { stopClockSync() } catch { /* без значение */ } stopClockSync = null }
    window.removeEventListener('resize', onResize)
    resizeObserver?.disconnect()
    resizeObserver = null
    removeGuard()
    endDealRun()
    cancelRoundEndReveal()
    clearBubbles()
    try { gifts?.destroy() } catch { /* подаръците никога не прекъсват затварянето */ }
    gifts = null
    giftButtons.clear()
    giftOverlays.clear()
    giftLayer = null
    if (chatTargetId !== null) { chatTargetId = null; try { deps.chat?.setTarget(null) } catch { /* без значение */ } }
    chatOpen = false
    emojiOpen = false
    unreadChat = 0
    viewersState = null
    viewersOpen = false
    viewersBaselinePending = false
    viewersKey = ''
    try { deps.audio?.stop() } catch { /* без значение */ }
    trackViewport(false)
    chainCache.clear()
    chainMeta.clear()
    drawGrid = null
    clearDrawGate()
    pickedDraw = null
    partHtml.clear()
    voiceSlotObserver?.disconnect()
    voiceSlotObserver = null
    document.documentElement.classList.remove('dmx-open')
    standaloneResult = null
    finishPrize = null
    standaloneCancellation = null
    annulled = false
    annulledNotice = null
    goneProbe = null
    clearCampaignCreditTimer()
    campaignCreditState = null
    root?.remove()
    root = null
    layer = null
    view = null
    previousView = null
    try { deps.onViewChanged?.() } catch { /* известието никога не спира играта */ }
  }

  /**
   * Общата част на новото състояние (участник и зрител): ръчно почистване при смяна на мач/рунд, звуци, край на рунда, пасове, полети на плочките, раздаване и рисуване. Участникът я вика след проверките на мястото си,
   * зрителят — след проверката на публичния изглед. `revisionBefore` е ревизията, която екранът показваше ПРЕДИ това състояние.
   */
  function presentState(message: DominoMatchStateMessage, next: DominoBoardView, revisionBefore: number): void {
    if (previousView !== null && previousView.matchId !== next.matchId) { previousView = null; selectedTile = null; rowTiles = null; placementKey = null }
    if (previousView !== null && previousView.roundNo !== next.roundNo) { selectedTile = null; rowTiles = null; placementKey = null; clearPasses() }
    // Текущите известия върху полето („Име пасува“, „напусна мача“, „Времето изтече“) са премахнати: пасът се вижда по осветяването, а изтичането/поемането от бот — от диалога „Ботът поде играта“.
    if (!spectator && next.phase === 'finished') deps.onWalletRefresh?.()
    if (!spectator && next.phase === 'finished' && next.result !== null) requestCampaignCredit(next.matchId)
    // Звуци само за живо `update` (възстановено/поискано състояние е безмълвно). `previousView` е изгледът ПРЕДИ това състояние.
    // Край на рунда: резултатите се задържат до кацането на последната плочка и до края на надписа (2 s); звукът за край на рунда звучи в мига на таблото (revealRoundEndResults), не тук.
    // Нов рунд/друг мач прекъсва остаряла последователност; reconnect/поискано състояние не създава последователност (резултатите са веднага и безмълвни).
    if (roundEndReveal !== null && (next.phase === 'round-active' || roundEndReveal.matchId !== next.matchId)) cancelRoundEndReveal()
    const reveal = roundEndRevealOf(message, next, previousView)
    if (reveal !== null) { cancelRoundEndReveal(); roundEndReveal = { key: reveal.key, matchId: next.matchId, kind: reveal.kind, startedAt: performance.now(), stage: 'hold', text: reveal.text, timer: null } }
    playTransitionSounds(next, message.events, message.cause === 'update', reveal !== null)
    // Пасовете на този преход — само за ЖИВ пряк следващ `update` на същия мач (reconnect, поискано/пълно или повторено състояние не обозначава нищо). Мери се преди рисуването (`previousView` е още старият изглед).
    const passes = previousView !== null && previousView.matchId === next.matchId && message.cause === 'update' && message.resync !== true && message.prevRevision === revisionBefore
      ? passEventsOf(message.events, next.matchId, next.roundNo)
      : []
    const placedEvents = placedEventsOf(message, next, previousView)
    // Откъде излитат плочките на този преход — измерва се в СТАРОТО рисуване (преди то да бъде заменено); анимацията тръгва върху вече готовите нови възли, без да забавя състоянието.
    const flights = captureMoveFlights(message, next, previousView, revisionBefore)
    // Ход със задължително теглене след плочка на противник: прозорецът (и червените знаци) чакат кацането ѝ (виж dominoDrawGate.ts). Решава се ПРЕДИ рисуването — иначе прозорецът би се появил под летящата плочка.
    reconcileDrawGate(next)
    const drawGatePlan = spectator ? null : planDominoDrawGate(previousView, next, deps.localProfileId, flights.flatMap((flight) => (flight.kind === 'place' && !flight.own ? [flight.tile] : [])))
    if (drawGatePlan !== null) startDrawGate(drawGatePlan)
    startDealRun(next, message.cause === 'update')
    render()
    // Звукът на поставянето — в кацането на плочката (края на полета); без полет — веднага. При край на рунда надписът следва кацането на последната плочка (и края на звука ѝ).
    let awaitingLanding = Number.POSITIVE_INFINITY
    const landing = startMoveFlights(flights, (landedTile) => {
      if (closed) return
      playOnce(null, () => deps.audio!.tilePlaced())
      awaitingLanding -= 1
      if (awaitingLanding <= 0 && reveal !== null) scheduleRoundEndBanner(reveal.key)
      // Плочката на противника е кацнала (със звука си): червените знаци се появяват, а прозорецът за теглене се отваря след DOMINO_DRAW_MODAL_DELAY_MS.
      if (drawGate !== null && drawGate.tile === landedTile) enterDrawMarkers(drawGate)
    })
    awaitingLanding = landing.size
    playPlacementSounds(placedEvents, landing)
    // Плочка без полет (непремерено място, анимацията не се поддържа): няма какво да се чака — звукът е вече пуснат, последователността продължава веднага. САМО за състоянието, което я е започнало
    // (`drawGatePlan`): дублирано състояние на същия ход, получено по време на полета, няма собствени полети и не бива да я ускорява (червените знаци и прозорецът чакат кацането на ОРИГИНАЛНАТА плочка).
    if (drawGatePlan !== null && drawGate !== null && drawGate.stage === 'landing' && !landing.has(drawGatePlan.tile)) enterDrawMarkers(drawGate)
    // Пасът следва поставената плочка от същия преход (кацането ѝ), ако има такава; иначе — веднага. Не променя и не бави нищо от играта.
    if (passes.length > 0) presentPasses(passes, landing.size > 0 ? Math.max(DOMINO_PLACE_OWN_MS, DOMINO_PLACE_OPPONENT_MS) : 0)
    // Без полет: със звук (плочка без анимация) — след края на звука; без плочка (блокиране с пас) — веднага.
    if (reveal !== null && landing.size === 0) scheduleRoundEndBanner(reveal.key, placedEvents.length > 0 ? DOMINO_ROUND_END_SOUND_TAIL_MS : 0)
    // Нова/възстановена връзка или пълно състояние: историята на чата се зарежда наново (мястото в мача вече е известно на сървъра).
    if (message.cause !== 'update' && chatTargetId !== null) { try { deps.chat?.resync() } catch { /* без значение */ } }
  }

  return {
    /** Защитеното състояние (domino_match_state). Отваря екрана само за участник, който още играе (или приключил мач с непоказан резултат). */
    applyState(message: DominoMatchStateMessage): void {
      if (spectator) return // зрителят получава само публичните `domino_spectator_*` съобщения (applySpectatorState)
      // Пълно състояние по заявка: сървърът го следва с начален списък на зрителите (domino_spectators) — той е без звук.
      if (message.cause === 'request') viewersBaselinePending = true
      const next = readDominoBoardView(message.view)
      if (next === null) { deps.requestState(message.matchId); return }
      if (matchId !== null && matchId !== next.matchId && root !== null) return // друг мач — не се смесва
      if (dismissed.has(next.matchId)) return
      const stale = matchId === next.matchId && message.revision < revision && message.cause === 'update'
      if (stale) return
      // Ревизията, която екранът показваше ПРЕДИ това състояние: само пряк следващ преход (`prevRevision`) носи събития за анимация — пълно/възстановено/повторено състояние не анимира нищо.
      const revisionBefore = revision
      const me = next.players.find((player) => player.playerId === deps.localProfileId)
      if (me === undefined) return
      // Живият мач има предимство пред стар непоказан резултат: резултатът остава на опашката и се показва след мача.
      if (root !== null && standaloneResult !== null && standaloneResult.matchId !== next.matchId) {
        queuedResults.unshift(standaloneResult)
        destroy()
      }
      let justOpened = false
      if (root === null) {
        const settledForMe = next.phase === 'finished' || me.status !== 'active'
        // Задължително връщане (Етап 7Г): активен мач, към който играчът още не се е върнал, не отваря полето сам — чака изричното „Върни се в играта“.
        if (settledForMe) deps.onReturnSettled?.(next.matchId)
        else if (deps.isReturnPending?.(next.matchId) === true) return
        const shouldOpen = me.status === 'active' || (next.phase === 'finished' && !acknowledged.has(next.matchId))
        if (!shouldOpen) return
        closed = false
        open()
        justOpened = true
      }
      // Мачът е жив за сървъра: отлага се евентуално заподозряно „липсва“.
      if (goneProbe === next.matchId) goneProbe = null
      matchId = next.matchId
      revision = message.revision
      previousView = view
      view = next
      standaloneResult = null
      // Реално изплатената награда на победителя (само във финалното състояние; от финансовия леджър на сървъра, след комисионата). Състояние без сума не изтрива вече получената за същия мач.
      const prize = next.phase === 'finished' ? validPrize(message.prizeAmount) : null
      if (prize !== null) finishPrize = { matchId: next.matchId, amount: prize }
      else if (finishPrize !== null && finishPrize.matchId !== next.matchId) finishPrize = null
      if (justOpened) deps.onBoardOpened?.(next.matchId)
      // Заключването на команда пада, когато ходът/фазата е сменена (новият ход е на сървъра); при напускане/връщане — със следващото състояние.
      if (pending !== null && (pending.kind === 'leave' || pending.kind === 'resume' || pending.turnKey !== turnKeyOf(next))) pending = null
      if (pending === null) pickedDraw = null
      if (leaveRequested && me.status !== 'active') {
        dismissed.add(next.matchId)
        const id = next.matchId
        destroy()
        deps.onWalletRefresh?.()
        deps.onClose('left', id)
        showNextQueuedResult()
        return
      }
      presentState(message, next, revisionBefore)
    },
    /**
     * Зрител: публичното състояние на мача (`domino_spectator_update`). Отваря полето при първото състояние; няма ръка, допустими ходове и купчина — гърбове по сървърния брой. Пълното състояние (`resync`) е безмълвно
     * и без полети; пряк следващ преход (живо) се анимира и звучи като при участник. Нищо от тук не променя мача и не праща команди. Изглед със собствена ръка (не бива да идва от сървъра) се отхвърля и не се рисува.
     */
    applySpectatorState(message: DominoSpectatorUpdateMessage): void {
      if (!spectator) return
      const next = readDominoBoardView(message.view)
      if (next === null) { deps.requestState(message.matchId); return }
      if (matchId !== null && matchId !== next.matchId && root !== null) return // друг мач — не се смесва
      if (next.round.own !== null) return
      if (matchId === next.matchId && !message.resync && message.revision < revision) return
      const revisionBefore = revision
      if (root === null) { closed = false; spectatorEnd = null; open() }
      matchId = next.matchId
      revision = message.revision
      previousView = view
      view = next
      presentState({ type: 'domino_match_state', matchId: next.matchId, cause: message.resync ? 'request' : 'update', revision: message.revision, prevRevision: message.prevRevision, resync: message.resync, view: message.view, events: message.events }, next, revisionBefore)
    },
    /**
     * Зрител: сървърът прекрати наблюдението (`domino_spectator_ended`). `finished` — крайният изглед с резултата вече е на екрана (остава „Към лобито“); `unavailable`/`forbidden`/`vip_required` — съобщение върху полето;
     * `left` (участникът започна свой мач) не се показва тук. Връща true, ако полето е отворено за този мач и е обработило съобщението.
     */
    applySpectatorEnded(message: DominoSpectatorEndedMessage): boolean {
      if (!spectator || root === null || closed || matchId !== message.matchId || message.reason === 'left') return false
      spectatorEnd = message.reason
      if (!(message.reason === 'finished' && view?.phase === 'finished')) render()
      return true
    },
    /**
     * Етап 9Б: отговор на request_campaign_match_credit (gameKind „domino“; roomId носи matchId). Чужд/стар мач и null се игнорират (null означава „още нищо за показване“ — повторните опити продължават);
     * получената награда се показва като ред „+N единици“ в прозореца на приключилия мач.
     */
    applyCampaignCredit(id: string, credit: CampaignMatchCreditSnapshot | null): void {
      const state = campaignCreditState
      if (state === null || state.matchId !== id || credit === null || !Number.isSafeInteger(credit.unitsAmount) || credit.unitsAmount <= 0) return
      state.credit = credit
      clearCampaignCreditTimer()
      if (root !== null && !closed) schedule()
    },
    /** Емотикон на играч към масата (domino_emoji_reaction). Само за отворения мач. */
    applyEmojiReaction(message: DominoEmojiReactionMessage): void {
      if (root === null || closed || matchId === null || message.matchId !== matchId) return
      showEmojiBubble(message.playerId, message.emojiId)
    },
    /**
     * Нов подарък в мача (domino_gift_sent): полет от изпращача към получателя, после подаръкът върху аватара за 60 s. Идва и към участниците, и към зрителите (те го виждат без икона и без прозорец).
     * Дублиран подарък (същата транзакция) се пренебрегва; чужд мач — също.
     */
    applyGiftSent(message: DominoGiftSentMessage): void {
      if (root === null || closed || gifts === null || matchId === null || message.matchId !== matchId) return
      gifts.applySent(message.matchId, {
        transactionId: message.transactionId,
        giftItemId: message.giftItemId,
        giftName: message.giftName,
        imageUrl: message.imageUrl,
        senderProfileId: message.senderProfileId,
        senderDisplayName: message.senderDisplayName,
        recipientProfileId: message.recipientProfileId,
        sentAt: message.sentAt,
        expiresAt: message.expiresAt,
      })
    },
    /** Активните подаръци при пресен изглед (domino_active_gifts — reconnect, заявка за състояние, начало на наблюдение): върху аватарите, без полет. */
    setActiveGifts(message: DominoActiveGiftsMessage): void {
      if (root === null || closed || gifts === null || matchId === null || message.matchId !== matchId || !Array.isArray(message.gifts)) return
      gifts.setActive(message.matchId, message.gifts)
    },
    /** Личният отговор на подарък (domino_gift_send_result) — към отворения прозорец за избор (същият requestId). */
    applyGiftSendResult(message: DominoGiftSendResultMessage): void {
      if (gifts === null || matchId === null || message.matchId !== matchId) return
      gifts.handleSendResult(message)
    },
    /** Общ отказ на сървъра (domino_match_error със същия requestId) за чакащ подарък; true — беше за него. */
    failPendingGift(requestId: string, text: string): boolean {
      return gifts?.failPending(requestId, text) ?? false
    },
    /**
     * Кой гледа мача (domino_spectators) — само за индикатора „Гледат“ при участник; зрителят никога не го получава (и го пренебрегва). Списъкът се помни по мач и се показва, когато полето е на този мач.
     * Звук — само при реален преход от 0 към ≥ 1 на отворено поле за неприключил мач; началният списък след пълно състояние (отваряне/презареждане) е безмълвен.
     */
    applySpectators(message: DominoSpectatorsMessage): void {
      if (spectator || typeof message.matchId !== 'string' || !Array.isArray(message.spectators)) return
      const viewers = message.spectators.flatMap((viewer) => (typeof viewer?.profileId === 'string' && typeof viewer.displayName === 'string' ? [{ profileId: viewer.profileId, displayName: viewer.displayName }] : []))
      const known = viewersState !== null && viewersState.matchId === message.matchId ? viewersState.viewers : []
      const baseline = viewersBaselinePending && matchId === message.matchId
      if (matchId === message.matchId) viewersBaselinePending = false
      viewersState = { matchId: message.matchId, viewers }
      if (viewers.length === 0) viewersOpen = false
      const live = root !== null && !closed && matchId === message.matchId && view !== null && view.phase !== 'finished' && !annulled && layer?.getAttribute('data-dm-layer-hidden') !== '1'
      if (!baseline && live && known.length === 0 && viewers.length > 0) { try { deps.audio?.spectatorViewerAppears?.() } catch { /* звукът никога не прекъсва играта */ } }
      syncViewers()
    },
    /** Ново входящо съобщение в чата на мача от друг участник (за броя непрочетени върху бутона). */
    noteIncomingChat(): void {
      if (layer === null || chatTargetId === null || chatOpen) return
      unreadChat = Math.min(100, unreadChat + 1)
      updateControlState()
    },
    applyActiveMatch(message: DominoActiveMatchMessage): void {
      if (spectator) return
      if (message.phase === 'finished') { deps.onReturnSettled?.(message.matchId); return }
      if (root !== null && !closed && matchId === message.matchId) return // вече на полето на този мач
      // Етап 7Г: задължителен прозорец „Върни се в играта“ вместо автоматично отваряне (по модела на „Свара“). Без него — досегашният път (директно състояние).
      if (deps.onReturnRequired !== undefined) { deps.onReturnRequired(message.matchId); return }
      deps.requestState(message.matchId)
    },
    /**
     * Сървърът не познава мача (`domino_match_error match_not_found`) или профилът няма активен мач (`domino_match_none`/`not_a_participant`/`domino_not_available`): задължителният прозорец отпада.
     * Само `match_not_found` за ОТВОРЕН, неприключил мач е основание за „анулиран“ — но първо се иска списъкът с резултати (мачът може да е приключил, докато връзката беше прекъсната).
     */
    applyMatchGone(info: { matchId: string | null; code: 'none' | 'match_not_found' | 'not_a_participant' | 'domino_not_available' }): void {
      if (spectator) return
      deps.onReturnSettled?.(info.matchId)
      if (info.code !== 'match_not_found') return
      if (root === null || closed || matchId === null || view === null || annulled || leaveRequested) return
      if (info.matchId !== null && info.matchId !== matchId) return
      if (view.phase === 'finished') return
      const status = computeDominoSelfStatus(view, deps.localProfileId)
      if (status === null || status.left || status.eliminated) return
      goneProbe = matchId
      // Сървърът е авторитетът за анулирането: известието му (със сумата) идва като отговор на тази заявка; изводът от „не е намерен“ остава само резервен път.
      deps.requestCancellations?.()
      if (deps.requestResults !== undefined) deps.requestResults()
      else concludeAnnulled()
    },
    applyCommandResult(message: DominoCommandResultMessage): void {
      if (pending === null || message.requestId !== pending.requestId) return
      if (message.status === 'rejected') {
        const kind = pending.kind
        pending = null
        pickedDraw = null
        if (kind === 'leave') { leaveRequested = false; modal = null }
        showToast(REJECTION_TEXT[message.reason ?? ''] ?? 'Командата не беше приета.', 'error')
        if (matchId !== null) deps.requestState(matchId)
        schedule()
        return
      }
      if (message.status === 'accepted') {
        const kind = pending.kind
        if (kind === 'leave') {
          // Напусках: екранът се затваря (мачът продължава без мен; входът е загубен). Обичайно затварянето става със състоянието на напусналия (applyState).
          const id = matchId
          if (id !== null) dismissed.add(id)
          destroy()
          if (id !== null) deps.onClose('left', id)
          showNextQueuedResult()
          return
        }
        // Новото състояние идва със следващото `domino_match_state`; заключването пада при него (или след таймаут).
      }
    },
    /**
     * Непоказани резултати (след прекъсване): подреждат се на опашка и се показват един по един, когато няма отворен мач (потвърденият резултат отпада от сървъра). Отговорът е и проверката
     * „приключил ли е мачът, докато връзката беше прекъсната“: ако отвореният мач е сред резултатите, показва се резултатът му; ако го няма — мачът е анулиран.
     */
    applyResults(message: DominoResultsMessage): void {
      if (spectator) return
      const probed = goneProbe
      if (probed !== null) {
        goneProbe = null
        const found = message.results.find((result) => result.matchId === probed && result.resultDue)
        if (root !== null && matchId === probed && view !== null && view.phase !== 'finished') {
          if (found === undefined) { concludeAnnulled(); return }
          // Мачът е приключил, докато връзката беше прекъсната: полето се сменя с кратък резултат; потвърждаването минава през обичайния път.
          queuedResults.unshift({ matchId: found.matchId, winnerId: found.winnerProfileId, finalScore: found.finalScore, reason: found.reason, prizeAmount: validPrize(found.prizeAmount) })
          dismissed.delete(probed)
          destroy()
          showNextQueuedResult()
          return
        }
      }
      const shownIds = new Set<string>([...queuedResults.map((entry) => entry.matchId)])
      if (standaloneResult !== null) shownIds.add(standaloneResult.matchId)
      if (matchId !== null) shownIds.add(matchId)
      for (const result of message.results) {
        if (!result.resultDue || shownIds.has(result.matchId) || acknowledged.has(result.matchId) || dismissed.has(result.matchId)) continue
        shownIds.add(result.matchId)
        queuedResults.push({ matchId: result.matchId, winnerId: result.winnerProfileId, finalScore: result.finalScore, reason: result.reason, prizeAmount: validPrize(result.prizeAmount) })
      }
      showNextQueuedResult()
    },
    /**
     * Етап 9А: известия за анулиран мач (domino_cancellations — при удостоверяване, при заявка и на живо). Задължителният прозорец за връщане отпада; за ОТВОРЕНИЯ мач прозорецът „Мачът е анулиран“ показва реално
     * върнатата сума от ledger-а на сървъра; без отворено поле известието се показва като кратък прозорец след повторно влизане. Потвърдено известие и вече затворен мач не се показват втори път.
     */
    applyCancellations(message: DominoCancellationsMessage): void {
      if (spectator) return
      for (const raw of message.cancellations) {
        const notice: CancellationNotice = { matchId: raw.matchId, refunded: raw.refunded === true, amount: Number.isSafeInteger(raw.amount) && raw.amount > 0 ? raw.amount : 0 }
        if (acknowledgedCancellations.has(notice.matchId)) continue
        deps.onReturnSettled?.(notice.matchId)
        if (root !== null && !closed && matchId === notice.matchId && (annulled || (view !== null && view.phase !== 'finished'))) {
          annulledNotice = notice
          goneProbe = null
          if (annulled) render()
          else concludeAnnulled()
          continue
        }
        if (standaloneCancellation?.matchId === notice.matchId || queuedCancellations.some((entry) => entry.matchId === notice.matchId)) continue
        queuedCancellations.push(notice)
      }
      deps.onWalletRefresh?.()
      showNextQueuedResult()
    },
    /** Отваря наново затворен мач („Върни се“ от задължителния прозорец) — иска ново състояние. Показаният старт резултат отива обратно на опашката (показва се след мача). */
    reopen(id: string): void {
      if (spectator) return
      dismissed.delete(id)
      acknowledged.delete(id)
      leaveRequested = false
      if (standaloneResult !== null && standaloneResult.matchId !== id) { queuedResults.unshift(standaloneResult); destroy() }
      deps.requestState(id)
    },
    isOpen: (): boolean => root !== null && !closed,
    getMatchId: (): string | null => matchId,
    getView: (): DominoBoardView | null => view,
    /** Служебно: ръчно затваряне (напр. при излизане от профила). */
    close(): void { destroy() },
    /** Само за проверки. */
    getLayoutKey: (): string => layoutKey,
    destroy,
  }
}

export type DominoMatchScreen = ReturnType<typeof createDominoMatchScreen>
export { DOMINO_BOARD_BACKGROUNDS }
