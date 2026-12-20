// net-recovery S1Φ — браузърен fixture за ИСТИНСКИЯ createGameServerClient + TransportControl
// (само тест; не е част от приложението). Реален WebSocket в Chromium; адресът идва от ?url=.
import { createGameServerClient } from '/src/app/network/createGameServerClient.ts'
import { createTransportControl } from '/src/app/network/reconnect/transportControl.ts'

type NetEvent = { at: number; type: string; detail?: string }

const params = new URLSearchParams(window.location.search)
const url = params.get('url') ?? ''
const events: NetEvent[] = []
let cancelledBackoffs = 0

function push(type: string, detail?: string): void {
  events.push({ at: Date.now(), type, detail })
}

const client = createGameServerClient({
  url,
  onOpen: () => push('open'),
  onClose: () => push('close'),
  onError: () => push('error'),
  onMessage: (message) => push('msg', message.type),
})

const transport = createTransportControl({
  getClient: () => client,
  cancelPendingReconnect: () => { cancelledBackoffs += 1 },
  now: () => Date.now(),
})

// T-TC8: реалното браузърно събитие `online` води до изричен опит (в приложението в S1Φ няма такъв път).
window.addEventListener('online', () => {
  push('online-result', transport.reconnectNow('online'))
})

;(window as unknown as { __net: unknown }).__net = {
  events,
  info: () => client.getConnectionInfo(),
  connect: () => client.connect(),
  abort: (reason?: string) => client.abortConnecting(reason),
  reconnectNow: (reason: Parameters<typeof transport.reconnectNow>[0]) => transport.reconnectNow(reason),
  cancelledBackoffs: () => cancelledBackoffs,
}
