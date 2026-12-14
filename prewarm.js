import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { connect, executable } from './connection.js'

// Only park processes that have completed a catalog query and never opened
// a conversation. The active experiment binds elevated children to one profile.
let idle, active, pending, scheduled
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

function contextKey(cwd, profile) {
  const mode = process.env.DSH_AGY_PREWARM
  if (mode !== 'active' && (mode !== '1' || profile)) return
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
      profile, cwd, String(dir.dev), String(dir.ino), credentials, stamp(join(config, 'settings.json')),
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

function cancelProbe() {
  clearTimeout(scheduled)
  scheduled = undefined
  pending?.abort()
  pending = undefined
}

export function discardWarm() {
  cancelProbe()
  generation++
  void detach()?.rpc.close()
}

export function takeWarm(key) {
  cancelProbe()
  const entry = detach()
  if (!entry) return
  if (key && key === entry.key && performance.now() < entry.expires && entry.rpc.alive()) return entry
  void entry.rpc.close()
}

function fullProfile(cwd) {
  const s = active?.session
  if (!s || s.cwd !== cwd || !s.skipPermissions || s.currentMode() !== 'full-access' ||
      s.agent || s.directories.length || s.disposing || s.authHint || s.needsLogin ||
      s.prefs.read().mode !== 'full-access' || !s.rpc?.alive()) return
  if (active.key && active.key === contextKey(cwd)) return active.profile
}

export function sessionKey(s) {
  if (s.agent || s.directories.length) return
  if (!s.skipPermissions) return contextKey(s.cwd)
  if (!s.prefs?.profile || fullProfile(s.cwd) !== s.prefs.profile) return
  return contextKey(s.cwd, s.prefs.profile)
}

export function catalogLease(cwd) {
  const profile = fullProfile(cwd)
  const key = contextKey(cwd, profile)
  const ticket = ++generation
  const previous = takeWarm(key)
  const handlers = previous?.handlers ?? (key ? { elicit: () => ({ action: 'cancel' }) } : {})
  return {
    rpc: previous?.rpc, handlers, skipPermissions: Boolean(profile && key),
    release(rpc, completed) {
      if (!completed || !key || ticket !== generation || key !== contextKey(cwd, fullProfile(cwd)) || !rpc.alive()) {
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

// A single speculative request per successful open. Foreground work always
// wins, even if the child is still negotiating its ACP connection.
export function prepareNext(session) {
  if (process.env.DSH_AGY_PREWARM !== 'active') return
  discardWarm()
  const key = contextKey(session.cwd)
  active = undefined
  if (!key || session.agent || session.directories.length || session.disposing || session.currentMode() === 'plan') return
  active = { session, key, profile: session.prefs?.profile }
  scheduled = setTimeout(() => {
    scheduled = undefined
    if (session.status !== 'idle' || session.localAction || session.authHint ||
        session.needsLogin || !session.rpc?.alive() || key !== contextKey(session.cwd) ||
        (session.skipPermissions && !fullProfile(session.cwd))) return
    void probe(session.cwd)
  }, 1000).unref()
}

export function retireSession(session) {
  if (active?.session !== session) return
  active = undefined
  discardWarm()
}

async function probe(cwd) {
  const lease = catalogLease(cwd)
  const controller = new AbortController()
  pending = controller
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
  let rpc, completed = false
  try {
    rpc = lease.rpc ?? await connect(cwd, lease.handlers, [], undefined, { skipPermissions: lease.skipPermissions, signal })
    await rpc.request('session/list', { cwd }, { signal })
    completed = !signal.aborted
  } catch {
    // Speculation must never surface an error or invalidate a working session.
  } finally {
    if (pending === controller) pending = undefined
    if (rpc) lease.release(rpc, completed)
  }
}
