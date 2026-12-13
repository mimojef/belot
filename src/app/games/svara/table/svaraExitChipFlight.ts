// Свара — анимацията „чиповете на напусналия отиват при останалите“ (Етап 6, R27, R30).
//
// Само представяне: сървърът вече е преместил и записал чиповете (snapshot.pause.distributions) и държи играта на
// пауза ~2 s; клиентът рисува чипове от мястото на напусналия до мястото на всеки получател. Нищо не зависи от
// анимацията — прекъсване, презареждане или нов snapshot не променят сметките.
//
//  • Всяко напускане се анимира НАЙ-МНОГО ВЕДНЪЖ за мача (ключ: мач + напуснал) — повторно рисуване на същия snapshot,
//    ново пускане на масата или второ напускане по време на паузата (R49) не повтарят вече пуснатото.
//  • Оставащото време идва от срока 'exit-pause' в timing съобщението на същата ревизия; докато той не е известен, нищо не се
//    пуска. При късно откриване (reconnect по средата на паузата) анимацията започва от средата.
//  • Липсва мястото на напусналия или на получателя → тихо без анимация; никога не хвърля.
//  • Чиповете живеят в собствен слой върху сукното (pointer-events: none) и се махат след края.

import type { SvaraMatchSnapshotMessage, SvaraMatchTimingMessage, SvaraSnapshotExitDistribution } from '../../../network/createGameServerClient'
import { createSvaraChipSprite, setSvaraSpriteSize } from '../motion/svaraWaapiSprites'

/** Колко трае полетът (ms) — паузата на сървъра е 2 s (R30); последният чип кацва малко преди края ѝ. */
export const SVARA_EXIT_CHIP_FLIGHT_MS = 1_500
export const SVARA_EXIT_PAUSE_MS = 2_000
const MAX_CHIPS_PER_RECIPIENT = 6
const STAGGER_MS = 70
const CHIP_PX = 26
const COLORS = ['red', 'blue', 'green'] as const

/** Колко чипа да хвърчат към получател: по дела му от разпределеното (1..6). Чиста функция (за теста). */
export function svaraExitChipCount(amount: number, free: number): number {
  if (!(amount > 0) || !(free > 0)) return 0
  return Math.min(MAX_CHIPS_PER_RECIPIENT, Math.max(1, Math.round((amount / free) * MAX_CHIPS_PER_RECIPIENT * 2)))
}

type Point = { x: number; y: number }

function seatCenter(host: HTMLElement, hostRect: DOMRect, zoom: number, playerId: string): Point | null {
  const node = Array.from(host.querySelectorAll<HTMLElement>('[data-svara-scene-profile]')).find((el) => el.dataset.svaraSceneProfile === playerId)
  if (!node) return null
  const rect = node.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  return { x: (rect.left + rect.width / 2 - hostRect.left) / zoom, y: (rect.top + rect.height / 2 - hostRect.top) / zoom }
}

export type SvaraExitChipFlight = {
  /** Извиква се след всяко рендериране; пуска само още непуснатите напускания. Връща броя на новопуснатите. */
  sync(host: HTMLElement | null, snapshot: SvaraMatchSnapshotMessage | null, timing: SvaraMatchTimingMessage | null, serverNow: number): number
  /** Нова/друга маса: забравя пуснатите и маха слоя. */
  reset(): void
}

export function createSvaraExitChipFlight(): SvaraExitChipFlight {
  const played = new Set<string>()
  let layer: HTMLElement | null = null
  let layerMatchId: string | null = null

  function ensureLayer(host: HTMLElement): HTMLElement {
    if (layer && layer.parentElement === host) return layer
    layer?.remove()
    layer = document.createElement('div')
    layer.dataset.svaraExitChips = '1'
    layer.setAttribute('aria-hidden', 'true')
    layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:visible;z-index:43;'
    host.appendChild(layer)
    return layer
  }

  function fly(host: HTMLElement, entry: SvaraSnapshotExitDistribution, elapsedMs: number): boolean {
    const hostRect = host.getBoundingClientRect()
    const zoom = host.offsetWidth > 0 ? hostRect.width / host.offsetWidth : 1
    const from = seatCenter(host, hostRect, zoom > 0 ? zoom : 1, entry.leaverId)
    if (!from) return false
    const target = ensureLayer(host)
    let started = false
    let index = 0
    for (const transfer of entry.transfers) {
      const to = seatCenter(host, hostRect, zoom > 0 ? zoom : 1, transfer.playerId)
      const count = svaraExitChipCount(transfer.amount, entry.free)
      if (!to || count === 0) continue
      for (let n = 0; n < count; n++) {
        const chip = createSvaraChipSprite(COLORS[index % COLORS.length]!)
        setSvaraSpriteSize(chip, CHIP_PX, CHIP_PX)
        chip.root.dataset.svaraExitChip = transfer.playerId
        chip.root.style.opacity = '0'
        target.appendChild(chip.root)
        const delay = n * STAGGER_MS + index * 25 - elapsedMs
        // Лек разброс, за да не се наслагват чиповете на един получател.
        const jitter = ((n * 37 + index * 11) % 17) - 8
        const start = `translate3d(${(from.x - CHIP_PX / 2).toFixed(1)}px,${(from.y - CHIP_PX / 2).toFixed(1)}px,0) scale(.7)`
        const end = `translate3d(${(to.x - CHIP_PX / 2 + jitter).toFixed(1)}px,${(to.y - CHIP_PX / 2 + jitter / 2).toFixed(1)}px,0) scale(1)`
        const animation = chip.root.animate(
          [{ transform: start, opacity: 0, offset: 0 }, { transform: start, opacity: 1, offset: 0.08 }, { transform: end, opacity: 1, offset: 0.9 }, { transform: end, opacity: 0, offset: 1 }],
          { duration: SVARA_EXIT_CHIP_FLIGHT_MS, delay, easing: 'cubic-bezier(.3,.1,.3,1)', fill: 'both' },
        )
        const remove = () => chip.root.remove()
        animation.onfinish = remove
        animation.oncancel = remove
        started = true
      }
      index++
    }
    return started
  }

  return {
    sync(host, snapshot, timing, serverNow) {
      if (!host || !snapshot || !snapshot.pause || snapshot.pause.distributions.length === 0) return 0
      if (layerMatchId !== snapshot.matchId) { this.reset(); layerMatchId = snapshot.matchId }
      // Времето на паузата идва САМО от срока 'exit-pause' на същата ревизия (snapshot и timing пристигат отделно: докато
      // срокът не е известен, нищо не се пуска и не се отбелязва като пуснато). Така reconnect по средата на паузата продължава
      // от средата, а срок от по-стара ревизия (предишна пауза) никога не се прилага към ново напускане.
      const deadline = timing && timing.matchId === snapshot.matchId && timing.revision === snapshot.revision ? timing.deadlines.find((d) => d.kind === 'exit-pause') : undefined
      if (!deadline || !Number.isFinite(deadline.deadlineAt)) return 0
      // Колко от паузата вече е минало; минала пауза не се рисува.
      const elapsed = Math.max(0, SVARA_EXIT_PAUSE_MS - Math.max(0, deadline.deadlineAt - serverNow))
      if (elapsed >= SVARA_EXIT_PAUSE_MS) return 0
      let launched = 0
      for (const entry of snapshot.pause.distributions) {
        const key = `${snapshot.matchId}:${entry.leaverId}`
        if (played.has(key)) continue
        try {
          if (fly(host, entry, elapsed)) { played.add(key); launched++ }
        } catch { /* само представяне: никога не пречи на масата */ }
      }
      return launched
    },
    reset() {
      played.clear()
      layer?.remove()
      layer = null
      layerMatchId = null
    },
  }
}
