// Генератор на натоварване за reproWsMassReconnectLoad.ts — отделен процес, за да
// не влияе на измерването (ping/игра) в основния процес.
// IPC: { cmd: 'connect'|'reconnect'|'close', n, port, wsModule, probes? }
//   -> { statuses, probeMs, wsConnected, wsErrors, ms }
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'

let WebSocket = null
let guests = []
let wsErrors = {}

function probe(port) {
  const t0 = performance.now()
  return new Promise((res) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/belot-lag/probe', method: 'GET', agent: false, timeout: 3_000 }, (resp) => {
      resp.resume()
      resp.on('end', () => res({ status: resp.statusCode ?? 0, ms: performance.now() - t0 }))
    })
    req.on('timeout', () => { req.destroy(); res({ status: -1, ms: performance.now() - t0 }) })
    req.on('error', (e) => res({ status: e.code ?? 'ERR', ms: performance.now() - t0 }))
    req.end()
  })
}

async function burst(port, n) {
  const results = await Promise.all(Array.from({ length: n }, () => probe(port)))
  const statuses = {}
  for (const x of results) statuses[x.status] = (statuses[x.status] ?? 0) + 1
  return { statuses, probeMs: results.map((x) => x.ms) }
}

function openGuests(port, n) {
  return Promise.all(Array.from({ length: n }, () => new Promise((res) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    const timer = setTimeout(() => res(null), 15_000)
    ws.on('message', (d) => { if (JSON.parse(d.toString()).type === 'connected') { clearTimeout(timer); res(ws) } })
    ws.on('error', (e) => {
      clearTimeout(timer)
      const key = e.code ?? e.message
      wsErrors[key] = (wsErrors[key] ?? 0) + 1
      res(null)
    })
    ws.on('close', () => { clearTimeout(timer); res(null) })
  })))
}

process.on('message', async (m) => {
  WebSocket ??= createRequire(m.wsModule)('ws')
  const t0 = performance.now()
  let out = { statuses: {}, probeMs: [] }
  if (m.cmd === 'connect' || m.cmd === 'reconnect') {
    if (m.cmd === 'reconnect') {
      // Масово прекъсване без close handshake (сървърът вижда 1006).
      for (const ws of guests) ws?.terminate()
      guests = []
      await new Promise((r) => setTimeout(r, 200))
    }
    const [opened, probes] = await Promise.all([openGuests(m.port, m.n), m.probes ? burst(m.port, m.n) : Promise.resolve(out)])
    guests = opened
    out = { ...probes, wsConnected: opened.filter(Boolean).length, wsErrors }
    wsErrors = {}
  } else if (m.cmd === 'close') {
    for (const ws of guests) ws?.terminate()
    guests = []
  }
  process.send({ ...out, ms: performance.now() - t0 })
})
