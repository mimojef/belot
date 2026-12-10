// Целеви тест на турнирния финал върху временно копие на сървъра.
// Единствена добавка в копието: полуфиналите стартират от 150:150, за да
// стигнат по реалния път до финал за ~1-2 мин. Таймерите не се пипат.
// Употреба: node finalPhaseDriver.mjs <variantServerDir> <label>
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

const serverDir = process.argv[2]
const label = process.argv[3]
const LIMIT_MS = 40 * 60_000
const t0 = Date.now()
const log = (m) => console.log(`[${label} +${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${m}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) }) })

const port = await freePort()
const env = { ...process.env, PORT: String(port), BELOT_LOCAL_TOURNAMENT_TEST_MODE: '1', BELOT_LOCAL_TOURNAMENT_ATTENDANCE_MS: '4000', BELOT_LOCAL_TOURNAMENT_TRANSITION_MS: '2000', BELOT_LOCAL_BOT_ACTION_MIN_MS: '20', BELOT_LOCAL_BOT_ACTION_MAX_MS: '60' }
delete env.NODE_ENV
const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', (c) => { output += c })
child.stderr.on('data', (c) => { output += c })
let exitedEarly = null
child.on('exit', (code, signal) => { exitedEarly = { code, signal } })

const api = async (path, init) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(8000) })
  return r.json()
}

let ok = false
try {
  for (let i = 0; ; i++) {
    try { const h = await api('/health'); if (h.ok && h.gameWorkerLifecycle?.state === 'ready') break } catch {}
    if (i > 150 || exitedEarly) throw new Error('server not ready')
    await sleep(200)
  }
  log('server ready')
  const created = await api('/dev/tournament-test/api/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ teamCapacity: 4, mode: 'all_bots' }) })
  if (!created.ok) throw new Error(`create failed ${JSON.stringify(created)}`)
  const id = created.tournamentId
  const db = new DatabaseSync(join(serverDir, 'database', 'data', 'belot-v2-tournament-test.sqlite'), { readOnly: true })
  db.exec('PRAGMA busy_timeout = 8000;')

  const readRoom = (roomId) => {
    const row = db.prepare('SELECT room_status, state_version, is_active, snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId)
    if (!row) return null
    let state = null
    const walk = (node) => {
      if (state || node === null || typeof node !== 'object') return
      if (node.authoritativeState && node.authoritativeState.score) { state = node.authoritativeState; return }
      Object.values(node).forEach(walk)
    }
    walk(JSON.parse(row.snapshot_json))
    return { row, state }
  }

  const seen = new Set()
  let lastSampleAt = 0
  let finalSamples = 0
  let previousFinal = null
  let finalStalls = 0
  let finalStartedAt = null
  let state = null
  while (Date.now() - t0 < LIMIT_MS) {
    if (exitedEarly) throw new Error(`server exited ${JSON.stringify(exitedEarly)}`)
    state = (await api(`/dev/tournament-test/api/state?tournamentId=${encodeURIComponent(id)}`)).state
    for (const m of state.matches) {
      const key = `${m.matchId}:${m.status}`
      if (!seen.has(key)) {
        seen.add(key)
        log(`match ${m.roundType} → ${m.status}${m.resultKind ? '/' + m.resultKind : ''} attendance=${m.attendanceResolutionKind ?? '-'}`)
        if (m.status === 'in_progress') {
          if (m.roundType === 'final') finalStartedAt = Date.now()
          await sleep(1500)
          const r = readRoom(m.roomId)
          if (r?.state) log(`  ${m.roundType} start: match score ${r.state.score.match.teamA}:${r.state.score.match.teamB}, seat modes ${Object.values(r.state.players).map((p) => p.mode).join(',')}, timer.durationMs=${r.state.timer.durationMs ?? '-'}`)
        }
      }
    }
    const final = state.matches.find((m) => m.roundType === 'final')
    if (final?.status === 'in_progress' && Date.now() - lastSampleAt >= 30_000) {
      lastSampleAt = Date.now()
      const r = readRoom(final.roomId)
      if (r?.state) {
        finalSamples++
        const sample = { version: r.row.state_version, a: r.state.score.match.teamA, b: r.state.score.match.teamB, hand: r.state.antiBadLuck?.dealIndex, phase: r.state.phase, tricks: r.state.playing?.completedTricks?.length ?? 0 }
        if (previousFinal && sample.version <= previousFinal.version) finalStalls++
        log(`  final sample: stateVersion=${sample.version} score=${sample.a}:${sample.b} deal=${sample.hand} phase=${sample.phase} tricks=${sample.tricks}`)
        previousFinal = sample
      }
    }
    if (state.tournament.status === 'finished' && state.tournament.settlementState === 'settled') { ok = true; break }
    await sleep(1000)
  }

  const finalMatch = state.matches.find((m) => m.roundType === 'final')
  const payouts = db.prepare(`SELECT COUNT(*) AS c FROM tournament_economy_ledger WHERE tournament_id = ? AND entry_type = 'prize_payout'`).get(id).c
  const roomIds = db.prepare('SELECT room_id FROM tournament_matches WHERE tournament_id = ? AND room_id IS NOT NULL').all(id)
  const activeSnapshots = roomIds.filter((r) => db.prepare('SELECT 1 FROM active_room_snapshots WHERE room_id = ? AND is_active = 1').get(r.room_id)).length
  log(`RESULT settled=${ok} tournament=${state.tournament.status}/${state.tournament.settlementState} final=${finalMatch?.status}/${finalMatch?.resultKind} finalMinutes=${finalStartedAt ? ((Date.now() - finalStartedAt) / 60000).toFixed(1) : '-'}`)
  log(`RESULT champion=${state.tournament.championTeamId ? 'yes' : 'no'} runnerUp=${state.tournament.runnerUpTeamId ? 'yes' : 'no'} prize_payout_rows=${payouts} active_snapshots_left=${activeSnapshots} finalSamples=${finalSamples} samplesWithoutProgress=${finalStalls}`)
  const health = await api('/health')
  log(`health.tournamentCoordinator=${JSON.stringify(health.tournamentCoordinator)}`)
  db.close()
} catch (error) {
  log(`ERROR ${error.stack ?? error}`)
} finally {
  const suspicious = output.split('\n').filter((l) => /tick failed|Unexpected|Conflicting|\[sqlite-error\]|Error:|uncaught|write rejected|NOT confirmed/i.test(l))
  log(`server output suspicious lines: ${suspicious.length}`)
  suspicious.slice(0, 15).forEach((l) => log(`  | ${l.slice(0, 300)}`))
  child.kill('SIGTERM')
  process.exitCode = ok ? 0 : 1
}
