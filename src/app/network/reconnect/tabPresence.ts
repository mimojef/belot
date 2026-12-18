// Колко таба на приложението са отворени (net-recovery S1Φ; поле `tabs` в адреса на
// презареждането, 1–3). Събитийно, без таймери: BroadcastChannel с hello/here/bye.
// Приблизително: таб, който не е изпратил `bye` (срив), остава в броя до затварянето на
// другите табове; без BroadcastChannel → 1. Само за диагностика — никога не влияе на решения.

export type TabPresenceMessage = { t: 'hello' | 'here' | 'bye'; id: string }

export type TabChannelLike = {
  postMessage: (message: TabPresenceMessage) => void
  addEventListener: (type: 'message', listener: (event: { data: unknown }) => void) => void
  close: () => void
}

export type TabPresence = {
  /** 1..3 (горна граница за адреса). */
  count: () => 1 | 2 | 3
  /** Страницата се показва отново от bfcache — съобщава наново присъствието си. */
  announce: () => void
  /** Страницата си отива (pagehide). */
  leave: () => void
  dispose: () => void
}

export type TabPresenceDeps = {
  createChannel?: () => TabChannelLike | null
  randomId?: () => string
}

function defaultCreateChannel(): TabChannelLike | null {
  try {
    if (typeof BroadcastChannel === 'undefined') return null
    return new BroadcastChannel('pika.net.tabs') as unknown as TabChannelLike
  } catch {
    return null
  }
}

function defaultRandomId(): string {
  try {
    const bytes = new Uint8Array(8)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return String(Math.random()).slice(2, 12)
  }
}

function isPresenceMessage(value: unknown): value is TabPresenceMessage {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (record.t === 'hello' || record.t === 'here' || record.t === 'bye') && typeof record.id === 'string' && record.id.length > 0 && record.id.length <= 32
}

const MAX_PEERS = 16

export function createTabPresence(deps: TabPresenceDeps = {}): TabPresence {
  const selfId = (deps.randomId ?? defaultRandomId)()
  const peers = new Set<string>()
  // След `leave()` страницата не участва (замразена в bfcache или затваряща се) — не отговаря на `hello`.
  let present = true
  let channel: TabChannelLike | null = null
  try {
    channel = (deps.createChannel ?? defaultCreateChannel)()
  } catch {
    channel = null
  }

  function post(t: TabPresenceMessage['t']): void {
    try {
      channel?.postMessage({ t, id: selfId })
    } catch { /* без значение */ }
  }

  channel?.addEventListener('message', (event) => {
    const message = event.data
    if (!present || !isPresenceMessage(message) || message.id === selfId) return
    if (message.t === 'bye') {
      peers.delete(message.id)
      return
    }
    if (peers.size < MAX_PEERS || peers.has(message.id)) peers.add(message.id)
    if (message.t === 'hello') post('here')
  })
  post('hello')

  return {
    count: () => (Math.min(3, 1 + peers.size) as 1 | 2 | 3),
    announce() {
      present = true
      post('hello')
    },
    leave() {
      present = false
      peers.clear()
      post('bye')
    },
    dispose() {
      present = false
      post('bye')
      try { channel?.close() } catch { /* без значение */ }
      channel = null
      peers.clear()
    },
  }
}
