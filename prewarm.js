import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { executable } from './connection.js'

// Only a completed, read-only catalog connection is eligible. Never park an
// interactive session or a process started with extra privileges.
let idle
let generation = 0
const lifetime = 15_000

function stamp(path) {
  try {
    const s = statSync(path, { bigint: true })
    return [s.dev, s.ino, s.ctimeNs].join(':')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export function contextKey(cwd) {
  if (process.env.DSH_AGY_PREWARM !== '1') return
  try {
    const config = join(homedir(), '.gemini/antigravity-cli')
    const credentials = stamp(join(config, 'antigravity-oauth-token'))
    if (!credentials) return
    const command = executable()
    const binary = command.includes('/') ? resolve(cwd, command)
      : process.env.PATH.split(delimiter).map(dir => resolve(cwd, dir, command)).find(stamp)
    if (!binary) return
    const dir = statSync(cwd, { bigint: true })
    return createHash('sha256').update(JSON.stringify([
      cwd, String(dir.dev), String(dir.ino), credentials, stamp(join(config, 'settings.json')),
      stamp(join(cwd, '.gemini/settings.json')), stamp(join(cwd, '.agents/settings.json')),
      binary, stamp(binary), process.env,
    ])).digest('hex')
  } catch { return undefined }
}

function detach() {
  const entry = idle
  if (entry) {
    idle = undefined
    clearTimeout(entry.timer)
    process.off('beforeExit', discardWarm)
    entry.rpc.setReferenced(true)
  }
  return entry
}

export function discardWarm() {
  generation++
  void detach()?.rpc.close()
}

export function takeWarm(key) {
  const entry = detach()
  if (!entry) return
  if (key && key === entry.key && performance.now() < entry.expires && entry.rpc.alive()) return entry
  void entry.rpc.close()
}

export function catalogLease(cwd) {
  const key = contextKey(cwd)
  const ticket = ++generation
  const previous = takeWarm(key)
  const handlers = previous?.handlers ?? (key ? { elicit: () => ({ action: 'cancel' }) } : {})
  return {
    rpc: previous?.rpc, handlers,
    release(rpc, completed) {
      if (!completed || !key || ticket !== generation || key !== contextKey(cwd) || !rpc.alive()) {
        void rpc.close()
        return
      }
      const timer = setTimeout(discardWarm, lifetime).unref()
      idle = { rpc, handlers, key, timer, expires: performance.now() + lifetime }
      process.once('beforeExit', discardWarm)
      rpc.setReferenced(false)
    },
  }
}
