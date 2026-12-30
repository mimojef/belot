// Домино — позиция на иконата „Изпрати подарък“ до аватара на играч. Чиста функция (без DOM): получава измерените правоъгълници (в px спрямо полето) и избира онова място около аватара,
// където иконата не закрива нищо важно — друг аватар, име/точки, скоринг таблото, бутоните на екрана, ръката, мястото на веригата. Така едно и също правило важи за 2, 3 и 4 играча,
// за портрет и пейзаж, и за всеки размер на екрана, без ръчно нагласени отмествания.
//
// Предпочитаното място е „встрани от аватара“ (като при „Човече“ и „Свара“); когато там няма място (тесен телефон), иконата се слага като значка върху ръба на аватара (ъгъл), а когато и това е
// заето — на най-малко лошото място. Иконата никога не излиза извън полето.

export type DominoGiftRect = { left: number; top: number; right: number; bottom: number }
export type DominoGiftSlot = 'top' | 'left' | 'right' | 'bottom'
/** Пречка: `hard` — интерактивно/информативно (не се закрива); `soft` — украса (гърбовете на плочките); `area` — запазено, но обикновено празно място (мястото на веригата край ръба). */
export type DominoGiftObstacle = DominoGiftRect & { kind: 'hard' | 'soft' | 'area' }

export type DominoGiftPlacement = {
  left: number
  top: number
  size: number
  /** Кое от местата е избрано (за проверки/отстраняване на грешки). */
  where: DominoGiftSpot
  /** Колко от иконата е закрита от пречки (0 — чисто място). */
  conflict: number
}

export type DominoGiftSpot = 'right' | 'left' | 'above' | 'below' | 'tr' | 'tl' | 'br' | 'bl'

const SPOT_ORDER: Readonly<Record<DominoGiftSlot, readonly DominoGiftSpot[]>> = {
  // Страничните играчи са до ръба на екрана: първо към масата, после значка по външния ръб на аватара.
  left: ['right', 'tr', 'br', 'below', 'above', 'bl', 'tl', 'left'],
  right: ['left', 'tl', 'bl', 'below', 'above', 'br', 'tr', 'right'],
  // Горният играч има името вдясно от аватара — свободната страна е вляво.
  top: ['left', 'tl', 'bl', 'above', 'below', 'tr', 'br', 'right'],
  bottom: ['right', 'left', 'above', 'tr', 'tl', 'below', 'br', 'bl'],
}

/** Размерът на иконата следва размера на аватара (в границите на удобното за натискане). */
export function dominoGiftButtonSize(avatarWidth: number): number {
  return Math.max(26, Math.min(44, Math.round(avatarWidth * 0.5)))
}

function overlapArea(a: DominoGiftRect, b: DominoGiftRect): number {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  return width > 0 && height > 0 ? width * height : 0
}

function boxFor(spot: DominoGiftSpot, avatar: DominoGiftRect, size: number, gap: number): { left: number; top: number } {
  const cx = (avatar.left + avatar.right) / 2
  const cy = (avatar.top + avatar.bottom) / 2
  const radius = Math.min(avatar.right - avatar.left, avatar.bottom - avatar.top) / 2
  // Значка: центърът на иконата е върху ръба на кръглия аватар по диагонала.
  const diag = radius * 0.74
  switch (spot) {
    case 'right': return { left: avatar.right + gap, top: cy - size / 2 }
    case 'left': return { left: avatar.left - gap - size, top: cy - size / 2 }
    case 'above': return { left: cx - size / 2, top: avatar.top - gap - size }
    case 'below': return { left: cx - size / 2, top: avatar.bottom + gap }
    case 'tr': return { left: cx + diag - size / 2, top: cy - diag - size / 2 }
    case 'tl': return { left: cx - diag - size / 2, top: cy - diag - size / 2 }
    case 'br': return { left: cx + diag - size / 2, top: cy + diag - size / 2 }
    case 'bl': return { left: cx - diag - size / 2, top: cy + diag - size / 2 }
  }
}

/**
 * Избира мястото на иконата. Оценката на всяко място е сумата от закритите части на иконата (твърдите пречки тежат много повече от украсата) плюс частта извън полето; при равенство печели
 * по-предпочитаното място от списъка за това място на масата. `obstacles` не съдържа самия аватар (иконата може да го припокрива като значка).
 */
export function placeDominoGiftButton(input: {
  slot: DominoGiftSlot
  avatar: DominoGiftRect
  size: number
  bounds: DominoGiftRect
  obstacles: readonly DominoGiftObstacle[]
}): DominoGiftPlacement {
  const { slot, avatar, size, bounds, obstacles } = input
  const gap = Math.max(4, Math.round(size * 0.2))
  const area = size * size
  let best: DominoGiftPlacement | null = null
  let bestScore = Number.POSITIVE_INFINITY
  SPOT_ORDER[slot].forEach((spot, index) => {
    const origin = boxFor(spot, avatar, size, gap)
    const left = Math.round(origin.left)
    const top = Math.round(origin.top)
    const box: DominoGiftRect = { left, top, right: left + size, bottom: top + size }
    const inside = overlapArea(box, bounds)
    let hard = (area - inside) / area
    let soft = 0
    let reserved = 0
    for (const obstacle of obstacles) {
      const fraction = overlapArea(box, obstacle) / area
      if (fraction <= 0) continue
      if (obstacle.kind === 'hard') hard += fraction
      else if (obstacle.kind === 'soft') soft += fraction
      else reserved += fraction
    }
    // Иконата може да стои върху ръба на аватара (значка), но място встрани, където е свободно, е за предпочитане: закритата част на самия аватар също има цена (по-малка от тази на украсата).
    const onAvatar = overlapArea(box, avatar) / area
    const score = hard * 100 + soft * 2 + reserved * 0.3 + onAvatar * 1.2 + index * 0.05
    if (score < bestScore) {
      bestScore = score
      best = { left, top, size, where: spot, conflict: hard }
    }
  })
  // SPOT_ORDER има поне едно място за всеки слот.
  const chosen = best as DominoGiftPlacement | null
  if (chosen === null) return { left: Math.round(avatar.right + gap), top: Math.round(avatar.top), size, where: 'right', conflict: 1 }
  // Иконата не излиза извън полето (дори да е най-доброто налично място).
  const clampedLeft = Math.max(bounds.left, Math.min(chosen.left, bounds.right - size))
  const clampedTop = Math.max(bounds.top, Math.min(chosen.top, bounds.bottom - size))
  return { ...chosen, left: Math.round(clampedLeft), top: Math.round(clampedTop) }
}
