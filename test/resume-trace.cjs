// PTY benchmark only. Record timings and fixture labels, never RPC bodies.
const cp = require('node:child_process')
const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const spawn = cp.spawn
const labels = new Map(fs.readFileSync(process.env.BENCH_IDS, 'utf8').trim().split('\n').map(line => line.split(' ').reverse()))
function note(pid, event, label = '') {
  fs.appendFileSync(process.env.BENCH_TRACE, JSON.stringify([Number(process.hrtime.bigint() / 1000000n), pid, event, label]) + '\n')
}
function lines(onMessage) {
  let tail = ''
  return chunk => {
    const parts = (tail + Buffer.from(chunk).toString()).split('\n')
    tail = parts.pop()
    for (const line of parts) {
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      onMessage(msg)
    }
  }
}
cp.spawn = function (file, args, ...rest) {
  const p = spawn.call(this, file, args, ...rest)
  if (!Array.isArray(args) || args[0] !== 'acp' || !p.stdin || !p.stdout) return p
  const pid = p.pid
  note(pid, 'start', args.includes('--dangerously-skip-permissions') ? 'full' : 'ordinary')
  const requests = new Map()
  const sent = lines(m => {
    if (!['initialize', 'session/list', 'session/new', 'session/load', 'session/prompt'].includes(m.method)) return
    requests.set(m.id, m.method)
    note(pid, m.method, labels.get(m.params?.sessionId))
  })
  const received = lines(m => {
    if (!requests.has(m.id)) return
    note(pid, requests.get(m.id) + (m.error ? '!' : '='))
    requests.delete(m.id)
  })
  const write = p.stdin.write
  p.stdin.write = function (chunk, ...args) { sent(chunk); return write.call(this, chunk, ...args) }
  const emit = p.stdout.emit
  p.stdout.emit = function (name, ...args) {
    if (name === 'data') received(args[0])
    return emit.call(this, name, ...args)
  }
  p.once('exit', () => note(pid, 'exit'))
  return p
}
syncBuiltinESMExports()
