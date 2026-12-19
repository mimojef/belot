// Imported explicitly by the isolated test child's private runner. No HTTP
// endpoint, auth override, fake game clock, RNG or runtime replacement.
import { Server } from 'node:http'

const nonce = process.env.SVARA_HARNESS_NONCE
if (process.env.NODE_ENV !== 'test' || !nonce || typeof process.send !== 'function'
  || Number(process.env.SVARA_HARNESS_PARENT_PID) !== process.ppid) {
  throw new Error('Svara harness hook requires test mode and a private parent IPC channel')
}
const send = (event, fields = {}) => process.send?.({ event, nonce, pid: process.pid, parentPid: process.ppid, ...fields })
const shutdown = () => {
  // A parent can disappear before the real server installs its signal handler.
  if (process.listenerCount('SIGTERM') === 0) process.exit(1)
  process.emit('SIGTERM', 'SIGTERM')
}
send('identity')
const listen = Server.prototype.listen
// Е3 (само тестова инфраструктура; приложният код не се пипа): SVARA_HARNESS_LOOPBACK=1 → backend-ът слуша на 127.0.0.1 вместо на 0.0.0.0.
// Подава се от `startIsolatedSvaraBackend({ loopbackOnly: true })` (напр. сървърът за реални устройства през публичен tunnel).
const loopbackOnly = process.env.SVARA_HARNESS_LOOPBACK === '1'
Server.prototype.listen = function (...args) {
  if (loopbackOnly && args[1] === '0.0.0.0') args[1] = '127.0.0.1'
  this.once('listening', () => send('listening', { address: this.address() }))
  return Reflect.apply(listen, this, args)
}
process.on('message', (message) => {
  if (message?.nonce === nonce && message.command === 'shutdown') shutdown()
})
process.once('disconnect', shutdown)
