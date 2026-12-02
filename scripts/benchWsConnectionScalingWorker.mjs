// Генератор на натоварване за benchWsConnectionScaling.ts — отделен процес, за
// да не изкривява измерването (ping/игра) в основния процес.
// IPC команди:
//   { cmd: 'connect', port, wsModule, cookies: (string|null)[], batch }
//   { cmd: 'heartbeat', intervalMs }      — всяка връзка праща 'ping' на intervalMs (разпределено)
//   { cmd: 'stopHeartbeat' }
//   { cmd: 'reconnect', port }             — всички прекъсват (1006) и се свързват наново
//   { cmd: 'close' }
// Отговор: { ok, ... } (виж по-долу). Отчита РЕАЛНО свързаните, не заявения N.
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'

let WebSocket = null
let conns = [] // { cookie, ws }
let heartbeatTimers = []
const MAX_ATTEMPTS = 40

const pct = (xs, p) => { if (xs.length === 0) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Една връзка с повторни опити при ECONNREFUSED/ECONNRESET (като реален клиент с backoff). */
function openOne(port, cookie, stats) {
  return new Promise((resolve) => {
    let attempt = 0
    const tryOnce = () => {
      attempt += 1
      stats.attempts += 1
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, cookie ? { headers: { Cookie: cookie } } : {})
      let settled = false
      const timer = setTimeout(() => fail('timeout'), 30_000)
      const fail = (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        stats.errors[code] = (stats.errors[code] ?? 0) + 1
        try { ws.terminate() } catch {}
        if (attempt < MAX_ATTEMPTS && (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'timeout')) {
          setTimeout(tryOnce, 100 + Math.random() * 900)
        } else {
          resolve(null)
        }
      }
      ws.on('message', (data) => {
        if (settled) return
        let type = null
        try { type = JSON.parse(data.toString()).type } catch {}
        if (type !== 'connected') return
        settled = true
        clearTimeout(timer)
        resolve(ws)
      })
      ws.on('error', (e) => fail(e.code ?? e.message))
      ws.on('close', () => fail('closed-before-connected'))
    }
    tryOnce()
  })
}

async function connectAll(port, cookies, batch, t0) {
  const stats = { attempts: 0, errors: {}, readyMs: [] }
  const out = new Array(cookies.length).fill(null)
  for (let start = 0; start < cookies.length; start += batch) {
    const slice = cookies.slice(start, start + batch)
    const opened = await Promise.all(slice.map((cookie) => openOne(port, cookie, stats).then((ws) => { if (ws) stats.readyMs.push(performance.now() - t0); return ws })))
    opened.forEach((ws, i) => { out[start + i] = ws })
  }
  return { out, stats }
}

function summary(stats, connected, requested) {
  return {
    requested,
    connected,
    attempts: stats.attempts,
    errors: stats.errors,
    readyP50: pct(stats.readyMs, 0.5),
    readyP99: pct(stats.readyMs, 0.99),
    readyMax: stats.readyMs.length ? Math.max(...stats.readyMs) : null,
  }
}

function stopHeartbeat() {
  for (const t of heartbeatTimers) { clearTimeout(t); clearInterval(t) }
  heartbeatTimers = []
}

process.on('message', async (m) => {
  try {
    WebSocket ??= createRequire(m.wsModule ?? process.env.WS_MODULE)('ws')
    if (m.cmd === 'connect') {
      const t0 = performance.now()
      const { out, stats } = await connectAll(m.port, m.cookies, m.batch ?? 100, t0)
      conns = m.cookies.map((cookie, i) => ({ cookie, ws: out[i] }))
      const connected = out.filter(Boolean).length
      process.send({ ok: true, ms: performance.now() - t0, ...summary(stats, connected, m.cookies.length) })
    } else if (m.cmd === 'heartbeat') {
      stopHeartbeat()
      const live = conns.filter((c) => c.ws && c.ws.readyState === 1)
      live.forEach((c, i) => {
        // Разпределено равномерно в интервала (като независими клиенти).
        const offset = (i / Math.max(1, live.length)) * m.intervalMs
        heartbeatTimers.push(setTimeout(() => {
          const send = () => { if (c.ws.readyState === 1) c.ws.send('{"type":"ping"}') }
          send()
          heartbeatTimers.push(setInterval(send, m.intervalMs))
        }, offset))
      })
      process.send({ ok: true, clients: live.length })
    } else if (m.cmd === 'stopHeartbeat') {
      stopHeartbeat()
      process.send({ ok: true })
    } else if (m.cmd === 'reconnect') {
      stopHeartbeat()
      const previouslyConnected = conns.filter((c) => c.ws && c.ws.readyState === 1).length
      const t0Epoch = Date.now()
      const t0 = performance.now()
      // Масово прекъсване без close handshake (сървърът вижда 1006).
      for (const c of conns) c.ws?.terminate()
      await sleep(200)
      const { out, stats } = await connectAll(m.port, conns.map((c) => c.cookie), conns.length, t0)
      conns = conns.map((c, i) => ({ cookie: c.cookie, ws: out[i] }))
      const connected = out.filter(Boolean).length
      process.send({ ok: true, t0Epoch, previouslyConnected, ms: performance.now() - t0, ...summary(stats, connected, conns.length) })
    } else if (m.cmd === 'close') {
      stopHeartbeat()
      for (const c of conns) c.ws?.terminate()
      conns = []
      process.send({ ok: true })
    }
  } catch (error) {
    process.send({ ok: false, error: String(error?.stack ?? error) })
  }
})
