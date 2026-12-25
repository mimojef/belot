// Домино — програмно изградени плочки (Етап 7Б): гланцови бели 3D плочки с черни точки и гръб със „корона“. Без изображения — само HTML/CSS (евтино за мобилни устройства; един вид за ръка, маса, теглене).
//
// Плочката се мащабира от CSS променливата `--u` (дебелина на плочката в px; дължината е 2·`--u`). Точките са на проценти в своята половина, затова един и същи HTML работи във всеки размер и ориентация.
// Ориентацията определя къде е „първата“ половина: хоризонтална — лява, вертикална — горна. Подреждането на точките е като на реалните плочки (6 = две колони/редове по три).

export type DominoTileOrient = 'h' | 'v'

/** Позиции на точките (проценти) за вертикална половина (две колони по три за „6“). Хоризонталната половина е същото с разменени оси. */
const PIPS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [],
  [[50, 50]],
  [[28, 28], [72, 72]],
  [[28, 28], [50, 50], [72, 72]],
  [[28, 28], [72, 28], [28, 72], [72, 72]],
  [[28, 28], [72, 28], [50, 50], [28, 72], [72, 72]],
  [[28, 20], [28, 50], [28, 80], [72, 20], [72, 50], [72, 80]],
]

/** Позициите на точките за стойност 0..6 в половина с дадена ориентация на плочката. */
export function dominoPipPositions(value: number, orient: DominoTileOrient): Array<{ left: number; top: number }> {
  const base = PIPS[value]
  if (base === undefined) return []
  return base.map(([x, y]) => (orient === 'v' ? { left: x, top: y } : { left: y, top: x }))
}

function halfHtml(value: number, orient: DominoTileOrient): string {
  const pips = dominoPipPositions(value, orient).map((pip) => `<b class="dp" style="left:${pip.left}%;top:${pip.top}%"></b>`).join('')
  return `<span class="dt-half" data-pips="${value}">${pips}</span>`
}

export type DominoTileHtmlOptions = {
  first: number
  second: number
  orient: DominoTileOrient
  /** Допълнителни класове (напр. dt--playable, dt--selected, dt--new). */
  classes?: string
  /** Вграден стил (позиция/размер/--u). */
  style?: string
  /** Допълнителни атрибути (data-*). */
  attrs?: string
  /** Тагът на елемента: бутон за интерактивни плочки. */
  tag?: 'div' | 'button'
}

/** Лицето на плочката. */
export function renderDominoTileHtml(options: DominoTileHtmlOptions): string {
  const tag = options.tag ?? 'div'
  const type = tag === 'button' ? ' type="button"' : ''
  const label = `Плочка ${options.first}:${options.second}`
  return `<${tag}${type} class="dt dt-${options.orient}${options.classes ? ` ${options.classes}` : ''}" style="${options.style ?? ''}" aria-label="${label}" ${options.attrs ?? ''}>${halfHtml(options.first, options.orient)}<i class="dt-line"></i>${halfHtml(options.second, options.orient)}</${tag}>`
}

export type DominoBackHtmlOptions = { orient: DominoTileOrient; classes?: string; style?: string; attrs?: string; tag?: 'div' | 'button' }

/** Гърбът на плочка (за противниците и купчината): синьо-лилав, със „корона“. */
export function renderDominoBackHtml(options: DominoBackHtmlOptions): string {
  const tag = options.tag ?? 'div'
  const type = tag === 'button' ? ' type="button"' : ''
  return `<${tag}${type} class="dtb dtb-${options.orient}${options.classes ? ` ${options.classes}` : ''}" style="${options.style ?? ''}" aria-label="Плочка с гръб" ${options.attrs ?? ''}><svg class="dtb-crown" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18l-1.4-9.2-4.4 3.7L12 5.5 8.8 12.5 4.4 8.8z" fill="currentColor"/><rect x="3.5" y="19" width="17" height="2" rx="1" fill="currentColor"/></svg></${tag}>`
}
