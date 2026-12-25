// Домино — игровото поле (Етап 7Б): цял екран върху защитения изглед на мача. Синьо-лилав дизайн по одобрения макет; 2, 3 и 4 оставащи играчи; скоринг табло горе вляво; собствените плочки винаги долу;
// гърбове и брой при противниците; зелено осветяване на допустимите ходове; таймер от реалния срок на сървъра; змиевидна верига с автоматично центриране и мащаб; поставяне с натискане
// (при два допустими края — избор върху кой); теглене от купчината; край на рунд/мач; напускане; „Върни се“ при поет от бот ход.
//
// Сървърът е авторитетен: екранът НЕ решава правила и не променя състоянието — показва последния изглед и праща команди (`submit_domino_command`) с идентичността на хода. Нищо не се пише в
// локално състояние преди отговора на сървъра (никакъв оптимистичен ход). Неясен изход (`pending`) не се повтаря автоматично — чака се окончателният резултат/новото състояние.

import type { DominoMatchStateMessage, DominoActiveMatchMessage, DominoCommandResultMessage, DominoResultsMessage, DominoWireCommand } from '../../../network/createGameServerClient'
import { readDominoBoardView, type DominoBoardMove, type DominoBoardView } from './dominoBoardTypes'
import {
  buildDominoDrawCommand,
  buildDominoPlaceCommand,
  computeDominoScoreboard,
  computeDominoSeats,
  computeDominoSelfStatus,
  computeDominoTimer,
  computeDominoTurnInfo,
  dominoEndsForTile,
  formatDominoClock,
  visibleBackCount,
  type DominoSeat,
  type DominoTimerView,
} from './dominoBoardModel'
import { chooseDominoLayout, dominoTileValues, type DominoChainLayout, type DominoFit } from './dominoChainLayout'
import { DOMINO_BOARD_BACKGROUNDS, ensureDominoBoardStyles } from './dominoBoardStyles'
import { renderDominoBackHtml, renderDominoTileHtml } from './renderDominoTile'

export type DominoProfileInfo = { displayName: string; avatarUrl: string | null }
export type DominoMatchCloseReason = 'closed' | 'left' | 'finished'

export type DominoMatchScreenDeps = {
  localProfileId: string
  getServerNow: () => number
  /** Име и аватар на участник (по профил); null — непознат. Резултатите се кешират. */
  loadProfile: (profileId: string) => Promise<DominoProfileInfo | null>
  /** Вече известни имена/аватари (напр. от чакалнята) — без заявка. */
  knownProfiles?: () => ReadonlyMap<string, DominoProfileInfo>
  /** Изпраща команда; false — сокетът не е отворен. */
  sendCommand: (matchId: string, command: DominoWireCommand, requestId: string) => boolean
  requestState: (matchId: string) => void
  acknowledgeResult: (matchId: string) => void
  onClose: (reason: DominoMatchCloseReason, matchId: string) => void
  onWalletRefresh?: () => void
  /** Мястото на монтиране (по подразбиране document.body). */
  host?: HTMLElement
}

const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
const CROWN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18l-1.4-9.2-4.4 3.7L12 5.5 8.8 12.5 4.4 8.8z" fill="currentColor"/><rect x="3.5" y="19" width="17" height="2" rx="1" fill="currentColor"/></svg>'
const TROPHY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v4a5 5 0 0 1-10 0z M5 4H2v2a4 4 0 0 0 4 4 M19 4h3v2a4 4 0 0 1-4 4 M10 13h4v3h3v3H7v-3h3z" fill="currentColor"/></svg>'
const STOPWATCH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="13.5" r="7.5"/><path d="M12 9v4.5l3 2M9.5 2.5h5M12 2.5V6"/></svg>'
const BACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>'
const MENU_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>'
/** Иконка до „Домино“ — истинска домино плочка (6:4), нарисувана със същия програмен рисунък като плочките на масата. */
const TITLE_TILE_HTML = `<span class="dmx-title-tile" aria-hidden="true">${renderDominoTileHtml({ first: 6, second: 4, orient: 'v', attrs: 'data-dm-title-tile="1"' })}</span>`
const LAUREL_SVG = '<svg class="dmx-laurel" viewBox="0 0 24 40" aria-hidden="true"><path d="M20 38C8 32 3 20 5 4 M5 12c3 0 5-2 5-5-3 0-5 2-5 5z M4 22c3 0 6-2 6-5-3 0-6 2-6 5z M7 31c3-1 5-3 5-6-3 1-5 3-5 6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M5 12c3 0 5-2 5-5-3 0-5 2-5 5z M4 22c3 0 6-2 6-5-3 0-6 2-6 5z M7 31c3-1 5-3 5-6-3 1-5 3-5 6z" fill="currentColor"/></svg>'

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
  let toast: { text: string; kind: 'info' | 'error'; until: number } | null = null
  let ticker: ReturnType<typeof setInterval> | null = null
  let resizeObserver: ResizeObserver | null = null
  let rowTiles: number | null = null
  let layoutKey = ''
  let closed = false
  let requestCounter = 0
  let guardActive = false
  let finishAcknowledged = false
  /** Затворени мачове (приключен/напуснат): последващи състояния не отварят екрана наново. */
  const dismissed = new Set<string>()
  let leaveRequested = false
  let standaloneResult: { matchId: string; winnerId: string; finalScore: number | null; reason: 'target' | 'last-remaining' } | null = null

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

  // ── Рамка и размери ──
  function metrics(): { width: number; height: number; landscape: boolean; k: number; d: number } {
    const width = root?.clientWidth || window.innerWidth
    const height = root?.clientHeight || window.innerHeight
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
    return `<div class="dmx-avatar ${extraClasses}"${style} data-dm-avatar="${esc(playerId)}">${info.avatarUrl !== null ? '' : initial}</div>`
  }

  function timerChipHtml(playerId: string, timer: DominoTimerView, mine: boolean): string {
    if (timer.kind === 'turn' && timer.playerId === playerId) {
      const low = timer.remainingMs <= 5000
      const cls = `dmx-timer${mine ? '' : ' dmx-timer--other'}${low ? ' dmx-timer--low' : ''}`
      return `<div class="${cls}" data-dm-timer="turn" data-started="${timer.startedAt}" data-deadline="${timer.deadlineAt}" data-owner="${esc(playerId)}" style="--frac:${timer.fraction.toFixed(4)}">${STOPWATCH_SVG}<span data-dm-clock>${formatDominoClock(timer.remainingMs)}</span></div>`
    }
    if (timer.kind === 'bot' && timer.playerId === playerId) return `<div class="dmx-timer dmx-timer--other dmx-timer--bot dmx-timer--text" data-dm-timer="bot">Ботът играе</div>`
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

  function handHtml(v: DominoBoardView, canAct: boolean, movesByTile: Set<number>, hu: number, fresh: Set<number>): string {
    const own = v.round.own
    if (own === null) return ''
    const tiles = own.hand.map((id) => {
      const playable = canAct && movesByTile.has(id)
      const classes = `${playable ? 'dt--playable' : canAct ? 'dt--idle' : ''}${selectedTile === id ? ' dt--selected' : ''}${fresh.has(id) ? ' dt--new' : ''}`.trim()
      const { low, high } = dominoTileValues(id)
      return renderDominoTileHtml({ first: low, second: high, orient: 'v', tag: 'button', classes, attrs: `data-dm-tile="${id}"${playable ? '' : ' aria-disabled="true"'}` })
    }).join('')
    return `<div class="dmx-hand" data-dm-hand style="--hu:${hu}px">${tiles}</div>`
  }

  function handUnit(count: number, width: number, k: number, landscape: boolean): { hu: number; perRow: number } {
    const maxU = (landscape ? 92 : 116) * k
    const perRow = count <= 10 ? Math.max(1, count) : Math.ceil(count / 2)
    const avail = Math.max(120, width - (landscape ? 420 * k : 48 * k))
    return { hu: Math.floor(Math.max(26, Math.min(maxU, avail / (perRow * 1.2)))), perRow }
  }

  function render(): void {
    if (closed || root === null) return
    const v = view
    if (v === null) { root.innerHTML = standaloneResult === null ? '' : standaloneResultHtml(standaloneResult); wire(); return }
    const m = metrics()
    root.style.setProperty('--k', String(m.k))
    root.style.setProperty('--dm-d', String(m.d))
    root.dataset.dmLayout = m.landscape ? 'landscape' : 'portrait'
    root.dataset.dmBg = m.landscape ? 'desktop' : 'mobile'
    const { seats } = computeDominoSeats(v, deps.localProfileId)
    const turn = computeDominoTurnInfo(v, deps.localProfileId)
    const selfStatus = computeDominoSelfStatus(v, deps.localProfileId)
    const timer = computeDominoTimer(v, deps.getServerNow())
    const replaced = selfStatus?.replaced === true
    const canAct = turn.canAct && !replaced && pending === null
    const moveTiles = new Set(turn.moves.map((move) => move.tile))
    ensureProfiles(v.players.map((player) => player.playerId))
    // Избраната плочка е валидна само докато е в ръката и има избор на край.
    if (selectedTile !== null && (!turn.canAct || dominoEndsForTile(turn.moves, selectedTile).length < 2)) selectedTile = null

    const self = seats.find((seat) => seat.slot === 'bottom') ?? null
    const opponents = seats.filter((seat) => seat.slot !== 'bottom')
    const bySlot = (slot: string): DominoSeat | undefined => opponents.find((seat) => seat.slot === slot)
    const ownCount = v.round.own?.hand.length ?? 0
    const { hu } = handUnit(ownCount, m.width, m.k, m.landscape)
    const fresh = new Set<number>()
    if (previousView !== null && previousView.matchId === v.matchId && previousView.roundNo === v.roundNo && v.round.own !== null) {
      const before = new Set(previousView.round.own?.hand ?? [])
      if (before.size > 0) for (const id of v.round.own.hand) if (!before.has(id)) fresh.add(id)
    }

    const topSeat = bySlot('top')
    const myTimer = self === null ? '' : timerChipHtml(self.playerId, timer, true)
    const meRow = self === null
      ? ''
      : `<div class="dmx-me-row" data-dm-me><div class="dmx-me-id">${avatarHtml(self.playerId, `${self.isCurrent && v.phase === 'round-active' ? 'dmx-avatar--turn' : ''}`)}<div class="dmx-me-text"><div class="dmx-name">${esc(profileOf(self.playerId).displayName)}</div><div class="dmx-pill">${CROWN_SVG}<span data-dm-score="${esc(self.playerId)}">${self.score}</span></div></div></div>${myTimer}</div>`
    const sideL = bySlot('left') ? `${(150 + 40) * m.k}px` : `${30 * m.k}px`
    const sideR = bySlot('right') ? `${(150 + 40) * m.k}px` : `${30 * m.k}px`

    root.innerHTML = `
      <header class="dmx-head">
        <button type="button" class="dmx-round dmx-back" data-dm-back aria-label="Назад">${BACK_SVG}</button>
        <div class="dmx-brand"><div class="dmx-brand-row"><span class="dmx-brand-crown">${CROWN_SVG}</span><img class="dmx-logo" src="/assets/lobby-mobile/logo-pika-text.webp" alt="Pika.bg"></div><div class="dmx-title" data-dm-title><span class="dmx-title-laurel">${LAUREL_SVG}</span>${TITLE_TILE_HTML}<span>Домино</span><span class="dmx-title-laurel dmx-title-laurel--r">${LAUREL_SVG}</span></div></div>
        <button type="button" class="dmx-round dmx-menu" data-dm-menu aria-label="Меню">${MENU_SVG}</button>
      </header>
      <div class="dmx-top" style="--rows:${v.players.length}">${scoreboardHtml(v)}${topSeat ? seatHtml(topSeat, timer) : ''}</div>
      <div class="dmx-mid" data-dm-mid>
        ${bySlot('left') ? seatHtml(bySlot('left')!, timer) : ''}${bySlot('right') ? seatHtml(bySlot('right')!, timer) : ''}
        <div class="dmx-chain" data-dm-chain style="--dm-side-l:${sideL};--dm-side-r:${sideR}"></div>
      </div>
      <div class="dmx-bottom" data-dm-bottom>${meRow}${handHtml(v, canAct, moveTiles, hu, fresh)}<div class="dmx-hand-rail"></div></div>
      ${overlaysHtml(v, turn, selfStatus, timer)}
      ${toast !== null && toast.until > Date.now() ? `<div class="dmx-toast${toast.kind === 'error' ? ' dmx-toast--error' : ''}" role="status" data-dm-toast>${esc(toast.text)}</div>` : ''}`
    // Мащабът на плочките в ръката е в px; веригата се подрежда след като мястото е измерено.
    renderChain(v, turn.isMyTurn && !replaced && v.phase === 'round-active', turn.moves)
    fitSideSeats(m.k)
    wire()
    updateTimers()
    previousView = v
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
    const bottomItems = Array.from(root.querySelectorAll<HTMLElement>('[data-dm-me], [data-dm-hand]')).map((element) => element.getBoundingClientRect()).filter((rect) => rect.width > 0 && rect.height > 0)
    const clearance = Math.max(6, 8 * k)
    for (const seat of seats) {
      const rect = seat.getBoundingClientRect()
      if (rect.height < 1) continue
      let limit = rootRect.bottom - clearance
      for (const item of bottomItems) {
        if (item.left < rect.right + clearance && item.right > rect.left - clearance) limit = Math.min(limit, item.top - clearance)
      }
      const scale = Math.max(0.4, Math.min(1, (limit - rect.top) / rect.height))
      if (scale < 0.999) seat.style.transform = `scale(${scale.toFixed(3)})`
    }
  }

  function overlaysHtml(v: DominoBoardView, turn: ReturnType<typeof computeDominoTurnInfo>, selfStatus: ReturnType<typeof computeDominoSelfStatus>, timer: DominoTimerView): string {
    if (v.phase === 'finished' && v.result !== null) return finishHtml(v)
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
      return `<div class="dmx-modal" data-dm-modal="menu-backdrop" style="background:transparent" data-dm-menu-close><div class="dmx-menu-sheet" data-dm-menu-sheet><button type="button" data-dm-open-leave>Напусни мача</button><button type="button" data-dm-menu-close>Затвори менюто</button></div></div>`
    }
    if (v.phase === 'round-pause' && v.lastRound !== null) return roundEndHtml(v, timer)
    if (turn.drawSlotIds !== null && turn.canAct && pending === null) {
      const slots = turn.drawSlotIds.map((slotId) => renderDominoBackHtml({ orient: 'v', tag: 'button', attrs: `data-dm-draw="${esc(slotId)}"` })).join('')
      return `<div class="dmx-modal" data-dm-modal="draw"><div class="dmx-card"><h2>Теглене</h2><p>Нямаш ход. Избери плочка от купчината.</p><div class="dmx-draw-grid">${slots}</div>${timer.kind === 'turn' ? `<div class="dmx-timer" data-dm-timer="turn" data-started="${timer.startedAt}" data-deadline="${timer.deadlineAt}" style="--frac:${timer.fraction.toFixed(4)};margin-top:calc(var(--k)*8px)">${STOPWATCH_SVG}<span data-dm-clock>${formatDominoClock(timer.remainingMs)}</span></div>` : ''}</div></div>`
    }
    return ''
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

  function finishHtml(v: DominoBoardView): string {
    const result = v.result!
    const won = result.winnerId === deps.localProfileId
    const winnerName = esc(profileOf(result.winnerId).displayName)
    const table = computeDominoScoreboard(v, deps.localProfileId).sort((a, b) => b.score - a.score).map((row) => `<tr class="${row.playerId === result.winnerId ? 'is-win' : ''}"><td>${esc(profileOf(row.playerId).displayName)}</td><td>${row.score}</td></tr>`).join('')
    const reason = result.reason === 'last-remaining' ? 'Останалите играчи напуснаха.' : `Достигнати са ${v.targetScore} точки.`
    return `<div class="dmx-modal" data-dm-modal="finish"><div class="dmx-card"><div class="dmx-trophy">${won ? '🏆' : '🎲'}</div><h2>${won ? 'Победа!' : `Победител: ${winnerName}`}</h2><p>${won ? `${reason} Наградата е отразена по сметката ти.` : reason}</p><table class="dmx-table">${table}</table><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-finish>Към лобито</button></div></div></div>`
  }

  function standaloneResultHtml(result: NonNullable<typeof standaloneResult>): string {
    const won = result.winnerId === deps.localProfileId
    return `<div class="dmx-modal" data-dm-modal="finish"><div class="dmx-card"><div class="dmx-trophy">${won ? '🏆' : '🎲'}</div><h2>${won ? 'Победа!' : `Победител: ${esc(profileOf(result.winnerId).displayName)}`}</h2><p>Мачът е приключил.${result.finalScore !== null ? ` Краен резултат: ${result.finalScore}.` : ''}</p><div class="dmx-actions"><button type="button" class="dmx-btn dmx-btn--gold" data-dm-finish>Затвори</button></div></div></div>`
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
      const text = v.phase === 'round-active' && v.round.status === 'playing' ? (myTurn ? 'Постави първата плочка' : 'Очаква се първата плочка') : v.timing?.kind === 'deal' ? 'Раздаване…' : ''
      area.innerHTML = text === '' ? '' : `<div class="dmx-note">${esc(text)}</div>`
      return
    }
    const wantsChoice = myTurn && selectedTile !== null && dominoEndsForTile(moves, selectedTile).length >= 2
    const maxUnit = (m.landscape ? 84 : 68) * m.k * 1.15
    const choice = chooseDominoLayout(chain, { width, height }, { padding: 8 * m.k + 4, maxUnit, minUnit: 8, endMarkers: myTurn && moves.some((move) => dominoEndsForTile(moves, move.tile).length >= 2), previousRowTiles: rowTiles })
    rowTiles = choice.layout.rowTiles
    const newFrom = previousView !== null && previousView.matchId === v.matchId && previousView.roundNo === v.roundNo ? previousView.round.chain.tiles.length : chain.tiles.length
    area.innerHTML = chainHtml(choice.layout, choice.fit, newFrom, wantsChoice)
    layoutKey = `${v.matchId}:${v.roundNo}:${chain.tiles.length}:${Math.round(width)}x${Math.round(height)}`
  }

  function chainHtml(layout: DominoChainLayout, fit: DominoFit, newFrom: number, markers: boolean): string {
    const unit = fit.unit
    const px = (value: number): number => Math.round(value)
    const parts: string[] = layout.tiles.map((placed) => {
      const left = px(fit.offsetX + (placed.x - 0) * unit)
      const top = px(fit.offsetY + (placed.y - 0) * unit)
      const right = px(fit.offsetX + (placed.x + placed.w) * unit)
      const bottom = px(fit.offsetY + (placed.y + placed.h) * unit)
      return renderDominoTileHtml({
        first: placed.first,
        second: placed.second,
        orient: placed.orient,
        classes: placed.index >= newFrom ? 'dt--new' : '',
        style: `left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px;--u:${unit.toFixed(2)}px`,
        attrs: `data-dm-chain-tile="${placed.tile}"`,
      })
    })
    if (markers && layout.ends !== null) {
      const size = Math.round(unit * 1.1)
      for (const side of ['left', 'right'] as const) {
        const end = layout.ends[side]
        const cx = fit.offsetX + (end.x + end.dx * 1) * unit
        const cy = fit.offsetY + (end.y + end.dy * 1) * unit
        parts.push(`<button type="button" class="dmx-end" data-dm-end="${side}" aria-label="${side === 'left' ? 'Ляв' : 'Десен'} край (${end.value})" style="left:${Math.round(cx - size / 2)}px;top:${Math.round(cy - size / 2)}px;width:${size}px;height:${size}px;--u:${unit.toFixed(2)}px"><span>+</span></button>`)
      }
    }
    return parts.join('')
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
    if (pending !== null && Date.now() - pending.since > 8000) { pending = null; schedule() }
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
    schedule()
  }

  function onEndTap(end: 'left' | 'right'): void {
    if (view === null || selectedTile === null || pending !== null) return
    const turn = computeDominoTurnInfo(view, deps.localProfileId)
    const command = buildDominoPlaceCommand(turn, selectedTile, end)
    selectedTile = null
    if (command !== null) send(command, 'place')
    else schedule()
  }

  function finishAndClose(reason: DominoMatchCloseReason): void {
    const id = matchId ?? standaloneResult?.matchId ?? null
    if (id !== null && !finishAcknowledged && (reason === 'finished' || standaloneResult !== null)) { finishAcknowledged = true; deps.acknowledgeResult(id); deps.onWalletRefresh?.() }
    if (id !== null) dismissed.add(id)
    destroy()
    if (id !== null) deps.onClose(reason, id)
  }

  function wire(): void {
    if (root === null) return
    const q = <T extends HTMLElement = HTMLElement>(selector: string): T | null => root!.querySelector<T>(selector)
    q('[data-dm-back]')?.addEventListener('click', () => { requestBack() })
    q('[data-dm-menu]')?.addEventListener('click', () => { modal = modal === 'menu' ? null : 'menu'; schedule() })
    root.querySelectorAll<HTMLElement>('[data-dm-menu-close]').forEach((element) => element.addEventListener('click', (event) => {
      if (event.target !== element) return
      modal = null; schedule()
    }))
    q('[data-dm-open-leave]')?.addEventListener('click', () => { modal = 'leave'; schedule() })
    q('[data-dm-stay]')?.addEventListener('click', () => { modal = null; schedule() })
    q('[data-dm-leave-confirm]')?.addEventListener('click', () => {
      if (pending !== null) return
      modal = null
      send({ type: 'leave' }, 'leave')
    })
    q('[data-dm-resume]')?.addEventListener('click', () => {
      const status = view === null ? null : computeDominoSelfStatus(view, deps.localProfileId)
      if (status === null || !status.canResume) return
      send({ type: 'resume', controlEpoch: status.controlEpoch }, 'resume')
    })
    q('[data-dm-close-screen]')?.addEventListener('click', () => finishAndClose('closed'))
    q('[data-dm-finish]')?.addEventListener('click', () => finishAndClose('finished'))
    root.querySelectorAll<HTMLElement>('[data-dm-tile]').forEach((element) => element.addEventListener('click', () => onTileTap(Number(element.dataset.dmTile))))
    root.querySelectorAll<HTMLElement>('[data-dm-end]').forEach((element) => element.addEventListener('click', () => onEndTap(element.dataset.dmEnd as 'left' | 'right')))
    root.querySelectorAll<HTMLElement>('[data-dm-draw]').forEach((element) => element.addEventListener('click', () => {
      if (view === null || pending !== null) return
      const command = buildDominoDrawCommand(computeDominoTurnInfo(view, deps.localProfileId), element.dataset.dmDraw ?? '')
      if (command !== null) send(command, 'draw')
    }))
  }

  function requestBack(): void {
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
    ticker = setInterval(updateTimers, 250)
    window.addEventListener('resize', onResize)
    if (typeof ResizeObserver !== 'undefined') { resizeObserver = new ResizeObserver(() => onResize()); resizeObserver.observe(root) }
    installGuard()
  }
  function onResize(): void {
    if (closed || root === null || view === null) return
    schedule()
  }
  function destroy(): void {
    if (closed && root === null) return
    closed = true
    if (ticker !== null) { clearInterval(ticker); ticker = null }
    window.removeEventListener('resize', onResize)
    resizeObserver?.disconnect()
    resizeObserver = null
    removeGuard()
    root?.remove()
    root = null
    view = null
    previousView = null
  }

  return {
    /** Защитеното състояние (domino_match_state). Отваря екрана само за участник, който още играе (или приключил мач с непоказан резултат). */
    applyState(message: DominoMatchStateMessage): void {
      const next = readDominoBoardView(message.view)
      if (next === null) { deps.requestState(message.matchId); return }
      if (matchId !== null && matchId !== next.matchId && root !== null) return // друг мач — не се смесва
      if (dismissed.has(next.matchId)) return
      const stale = matchId === next.matchId && message.revision < revision && message.cause === 'update'
      if (stale) return
      const me = next.players.find((player) => player.playerId === deps.localProfileId)
      if (me === undefined) return
      if (root === null) {
        const shouldOpen = me.status === 'active' || (next.phase === 'finished' && !finishAcknowledged)
        if (!shouldOpen) return
        closed = false
        open()
      }
      matchId = next.matchId
      revision = message.revision
      previousView = view
      view = next
      standaloneResult = null
      // Заключването на команда пада, когато ходът/фазата е сменена (новият ход е на сървъра); при напускане/връщане — със следващото състояние.
      if (pending !== null && (pending.kind === 'leave' || pending.kind === 'resume' || pending.turnKey !== turnKeyOf(next))) pending = null
      if (leaveRequested && me.status !== 'active') {
        dismissed.add(next.matchId)
        const id = next.matchId
        destroy()
        deps.onWalletRefresh?.()
        deps.onClose('left', id)
        return
      }
      if (previousView !== null && previousView.matchId !== next.matchId) { previousView = null; selectedTile = null; rowTiles = null }
      if (previousView !== null && previousView.roundNo !== next.roundNo) { selectedTile = null; rowTiles = null }
      for (const event of message.events) {
        const type = String((event as { type?: unknown }).type ?? '')
        const playerId = String((event as { playerId?: unknown }).playerId ?? '')
        if (type === 'turn-passed' && playerId !== '') showToast(`${profileOf(playerId).displayName} пасува`)
        else if (type === 'turn-expired' && playerId === deps.localProfileId) showToast('Времето за хода изтече', 'error')
        else if (type === 'player-left' && playerId !== '' && playerId !== deps.localProfileId) showToast(`${profileOf(playerId).displayName} напусна мача`)
      }
      if (next.phase === 'finished') deps.onWalletRefresh?.()
      render()
    },
    applyActiveMatch(message: DominoActiveMatchMessage): void {
      if (message.phase === 'finished') return
      if (root === null || matchId !== message.matchId) deps.requestState(message.matchId)
    },
    applyCommandResult(message: DominoCommandResultMessage): void {
      if (pending === null || message.requestId !== pending.requestId) return
      if (message.status === 'rejected') {
        const kind = pending.kind
        pending = null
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
          return
        }
        // Новото състояние идва със следващото `domino_match_state`; заключването пада при него (или след таймаут).
      }
    },
    /** Непоказани резултати (след прекъсване): ако няма отворен мач — кратък екран с победителя. */
    applyResults(message: DominoResultsMessage): void {
      if (root !== null) return
      const due = message.results.find((result) => result.resultDue)
      if (due === undefined) return
      standaloneResult = { matchId: due.matchId, winnerId: due.winnerProfileId, finalScore: due.finalScore, reason: due.reason }
      ensureProfiles([due.winnerProfileId])
      matchId = null
      closed = false
      open()
      render()
    },
    /** Отваря наново затворен мач (напр. „Върни се“ от лобито) — иска ново състояние. */
    reopen(id: string): void { dismissed.delete(id); finishAcknowledged = false; leaveRequested = false; deps.requestState(id) },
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
