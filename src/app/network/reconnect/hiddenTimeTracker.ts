// Натрупано време със скрита страница в прозорец (net-recovery S1Φ; поле `hid` в адреса на
// презареждането). Само събитийно — без таймери: стойността се изчислява при поискване.
//
//   markWindow()          — началото на прозореца (затваряне на сокета / ново отваряне)
//   onVisibilityChange()  — извиква се при `visibilitychange`
//   getHiddenSeconds()    — скрито време от началото на прозореца (секунди, закръглено)

export type HiddenTimeTracker = {
  markWindow: () => void
  onVisibilityChange: () => void
  getHiddenSeconds: () => number
}

export function createHiddenTimeTracker(deps: { isHidden: () => boolean; now: () => number }): HiddenTimeTracker {
  let accumulatedMs = 0
  let hiddenSince: number | null = deps.isHidden() ? deps.now() : null

  return {
    markWindow() {
      accumulatedMs = 0
      hiddenSince = deps.isHidden() ? deps.now() : null
    },
    onVisibilityChange() {
      const current = deps.now()
      if (deps.isHidden()) {
        if (hiddenSince === null) hiddenSince = current
      } else if (hiddenSince !== null) {
        accumulatedMs += Math.max(0, current - hiddenSince)
        hiddenSince = null
      }
    },
    getHiddenSeconds() {
      const open = hiddenSince === null ? 0 : Math.max(0, deps.now() - hiddenSince)
      return Math.round((accumulatedMs + open) / 1000)
    },
  }
}
