// Етап 13.5 — ограничена диагностика на отказаните игрови команди на „Свара“.
// Записва се САМО: matchId, commandId, expectedRevision, actualRevision и
// причината (кодът към клиента). Никакви карти, токени, играчи или snapshots.
//
// Честота: на прозорец от 60 s най-много 5 реда за маса и 30 общо; останалите
// само се броят и излизат като един ред при следващия отказ след прозореца.
// Памет: най-много 30 маси в паметта (колкото са редовете) и един брояч.

export const SVARA_REJECT_LOG_WINDOW_MS = 60_000
export const SVARA_REJECT_LOG_PER_MATCH = 5
export const SVARA_REJECT_LOG_TOTAL = 30

export type SvaraRejectedCommand = {
  matchId: string
  commandId: string | null
  expectedRevision: number | null
  actualRevision: number | null
  reason: string
}

export function createSvaraRejectedCommandLog(options: { now: () => number; write: (line: string) => void }) {
  const perMatch = new Map<string, number>()
  let windowStartedAt = options.now()
  let written = 0
  let suppressed = 0
  return {
    record(entry: SvaraRejectedCommand): void {
      const at = options.now()
      if (at - windowStartedAt >= SVARA_REJECT_LOG_WINDOW_MS) {
        if (suppressed > 0) options.write(`[svara-cmd-rejected] suppressed=${suppressed}`)
        windowStartedAt = at
        written = 0
        suppressed = 0
        perMatch.clear()
      }
      const count = perMatch.get(entry.matchId) ?? 0
      if (written >= SVARA_REJECT_LOG_TOTAL || count >= SVARA_REJECT_LOG_PER_MATCH) { suppressed += 1; return }
      written += 1
      perMatch.set(entry.matchId, count + 1)
      // Полетата се изброяват изрично — нищо друго не може да попадне в реда.
      options.write(`[svara-cmd-rejected] ${JSON.stringify({ matchId: entry.matchId, commandId: entry.commandId,
        expectedRevision: entry.expectedRevision, actualRevision: entry.actualRevision, reason: entry.reason })}`)
    },
    trackedMatches: () => perMatch.size,
  }
}
