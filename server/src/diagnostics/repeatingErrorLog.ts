// Етап 11.2 — ограничаване на ЕДНАКВИ грешки от бързите цикли (250 ms – 4 s).
// Първата и всяка РАЗЛИЧНА грешка се пише веднага (с целия error → stack).
// Еднаквите повторения само се броят и на всеки 60 s излиза един ред с точния
// брой. Нищо не се скрива: сборът от пълните редове и броячите = всички грешки.
//
// Само за логване — не променя обработката на грешката при извикващия. НЕ се
// ползва за фатални, финансови, защитни и административни грешки.
//
// Памет: само hash на подписа + кратък етикет; таван на ключовете (при
// препълване най-старият се обобщава и изхвърля); тихите ключове изтичат.

import { createHash } from 'node:crypto'
import { inspect } from 'node:util'

export const REPEATING_ERROR_WINDOW_MS = 60_000
export const REPEATING_ERROR_MAX_KEYS = 500
const LABEL_MAX_CHARS = 300
const CAUSE_MAX_DEPTH = 3

export type RepeatingErrorLog = {
  // prefix — същият текст, с който редът се е писал досега. key — по избор,
  // разделя еднакви грешки по обект (напр. по стая).
  error(prefix: string, error: unknown, key?: string): void
  // Пише обобщенията на изтеклите прозорци и изхвърля тихите ключове.
  flush(): void
  // При спиране: обобщава всичко натрупано, за да не се губят бройки.
  flushAll(): void
  size(): number
}

export type RepeatingErrorLogOptions = {
  windowMs?: number
  maxKeys?: number
  now?: () => number
  write?: (...args: unknown[]) => void
}

type Entry = {
  prefix: string
  label: string
  windowStartMs: number
  suppressed: number
}

function describeForSignature(error: unknown, depth: number): string {
  if (error instanceof Error) {
    const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown }
    const own = `${error.name}|${error.message}|${String(code ?? '')}|${String(errcode ?? '')}|${error.stack ?? ''}`
    return error.cause !== undefined && depth < CAUSE_MAX_DEPTH
      ? `${own}|cause:${describeForSignature(error.cause, depth + 1)}`
      : own
  }
  return typeof error === 'string' ? error : inspect(error, { depth: 2 })
}

function shortLabel(error: unknown): string {
  const text = error instanceof Error
    ? `${error.name}: ${error.message}`
    : typeof error === 'string' ? error : inspect(error, { depth: 1 })
  const firstLine = text.split('\n', 1)[0] ?? ''
  return firstLine.length > LABEL_MAX_CHARS ? `${firstLine.slice(0, LABEL_MAX_CHARS)}…` : firstLine
}

export function createRepeatingErrorLog(options: RepeatingErrorLogOptions = {}): RepeatingErrorLog {
  const windowMs = options.windowMs ?? REPEATING_ERROR_WINDOW_MS
  const maxKeys = options.maxKeys ?? REPEATING_ERROR_MAX_KEYS
  const now = options.now ?? Date.now
  const write = options.write ?? ((...args: unknown[]) => console.error(...args))
  const entries = new Map<string, Entry>()

  function summarize(entry: Entry, atMs: number): void {
    if (entry.suppressed === 0) return
    const seconds = Math.max(1, Math.round((atMs - entry.windowStartMs) / 1000))
    write(`${entry.prefix} [repeated ${entry.suppressed}x in ${seconds}s] ${entry.label}`)
    entry.suppressed = 0
  }

  // Изтекъл прозорец: с повторения → обобщение и нов прозорец; без → ключът
  // изтича и следващата поява пак се пише изцяло.
  function roll(signature: string, entry: Entry, atMs: number): boolean {
    if (atMs - entry.windowStartMs < windowMs) return true
    if (entry.suppressed === 0) {
      entries.delete(signature)
      return false
    }
    summarize(entry, atMs)
    entry.windowStartMs = atMs
    return true
  }

  return {
    error(prefix, error, key) {
      const atMs = now()
      const signature = createHash('sha1')
        .update(`${prefix}\n${key ?? ''}\n${describeForSignature(error, 0)}`)
        .digest('base64')
      const entry = entries.get(signature)
      if (entry !== undefined && roll(signature, entry, atMs)) {
        entry.suppressed += 1
        return
      }

      if (entries.size >= maxKeys) {
        const oldest = entries.entries().next().value
        if (oldest !== undefined) {
          summarize(oldest[1], atMs)
          entries.delete(oldest[0])
        }
      }
      entries.set(signature, { prefix, label: shortLabel(error), windowStartMs: atMs, suppressed: 0 })
      write(prefix, error)
    },
    flush() {
      const atMs = now()
      for (const [signature, entry] of entries) roll(signature, entry, atMs)
    },
    flushAll() {
      const atMs = now()
      for (const entry of entries.values()) summarize(entry, atMs)
      entries.clear()
    },
    size() {
      return entries.size
    },
  }
}
