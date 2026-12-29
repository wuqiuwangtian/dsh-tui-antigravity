import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { connect, executable } from './connection.js'

// Only park processes that have completed a catalog query and never opened
// a conversation. Elevated children are bound to one profile.
let idle, active, pending, scheduled, opening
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

// Profile opt-in does not alter the environment inherited by agy or other kernels.
export function prewarmMode() {
  if (process.env.DSH_AGY_PREWARM !== undefined || process.env.DSH_AGY_LIVE_CATALOG !== undefined)
    return process.env.DSH_AGY_PREWARM
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const profile = resolve(home, 'profiles/dsh-tui')
  if (!existsSync(join(profile, '.antigravity-passive'))) return
  try {
    if (realpathSync(join(profile, 'node_modules/dsh-tui-antigravity')) === import.meta.dirname) return 'passive'
  } catch { /* Uninstalled or inaccessible profile. */ }
}

function contextKey(cwd, profile) {
  const mode = prewarmMode()
  if (mode !== 'active' && mode !== 'passive' && (mode !== '1' || profile)) return
  return fingerprint(cwd, profile)
}

function fingerprint(cwd, profile) {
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

// A live connection is owned by the conversation, never by the warm pool.
const liveKeys = new WeakMap()
const querying = new WeakSet()
let live

export function liveKey(cwd) {
  const enabled = process.env.DSH_AGY_LIVE_CATALOG
  if (enabled === '1' || (enabled === undefined && prewarmMode() === 'passive')) return fingerprint(cwd)
}

export function rememberConnection(rpc, key) {
  if (key) liveKeys.set(rpc, key)
  return rpc
}

export function trackSession(session) {
  live = liveKeys.has(session.rpc) ? { session, profile: session.prefs?.profile } : undefined
}

export function borrowCatalog(cwd, prefs) {
  const owner = live
  const s = owner?.session
  const rpc = s?.rpc
  const key = liveKeys.get(rpc)
  if (!key || s.cwd !== cwd || querying.has(rpc) ||
      !rpc.hello.agentCapabilities?.sessionCapabilities?.list) return
  const sameProfile = () => !prefs || (owner.profile === prefs.profile &&
    s.skipPermissions === (prefs.read().mode === 'full-access'))
  const allowed = () => !s.skipPermissions || (owner.profile && s.prefs?.profile === owner.profile &&
    s.currentMode() === 'full-access' && s.prefs.read().mode === 'full-access')
  const current = () => live === owner && s.rpc === rpc && rpc.alive() && key === liveKey(cwd) &&
    !s.disposing && !s.needsLogin && !s.authHint && sameProfile() && allowed() && !s.agent &&
    !s.directories.length && !s.localAction && s.currentMode() !== 'plan'
  const idle = () => !s.sideSinks.size && !s.active && !s.quotaRequest && !s.cancelling && s.status === 'idle'
  if (!current() || !idle()) return
  querying.add(rpc)
  let pending
  return {
    current,
    async request(method, params) {
      if (method !== 'session/list' || !idle() || !current()) throw Error('Catalog connection changed')
      // Never pass a setup timeout to the live RPC: it closes the transport.
      // A late response must settle before another list can borrow this RPC.
      if (params.cwd !== undefined && params.cwd !== cwd) throw Error('Catalog scope changed')
      pending = rpc.request('session/list', { cwd: params.cwd, cursor: params.cursor })
      let timer
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('Live catalog timeout')), 1500)
        })
        const page = await Promise.race([pending, timeout])
        if (!Array.isArray(page?.sessions)) throw Error('Invalid live catalog')
        return page
      } finally { clearTimeout(timer) }
    },
    release() {
      const done = () => querying.delete(rpc)
      if (pending) pending.then(done, done)
      else done()
    },
  }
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

// The host starts the initial catalog read concurrently with session/new.
// Bind it to the actual foreground launch, never to a preference read alone.
export function openingCatalogOwner(session) {
  if (prewarmMode() !== 'passive' || !session.skipPermissions ||
      !session.prefs?.profile || session.agent || live || opening) return
  const key = liveKey(session.cwd)
  if (!key) return
  const owner = { session, key }
  opening = owner
  return () => {
    if (opening !== owner) return
    opening = undefined
    if (live?.session !== session) discardWarm()
  }
}

function fullProfile(cwd) {
  if (prewarmMode() === 'passive') {
    const s = opening?.session ?? live?.session
    if (!s || !s.skipPermissions || s.cwd !== cwd || s.agent || s.directories.length ||
        s.disposing || s.needsLogin || s.authHint || s.prefs?.read().mode !== 'full-access') return
    const key = opening?.key ?? liveKeys.get(s.rpc)
    if (!key || key !== liveKey(cwd)) return
    if (!opening && (s.status !== 'idle' || !s.rpc?.alive() || s.currentMode() !== 'full-access' ||
        live.profile !== s.prefs.profile)) return
    return s.prefs.profile
  }
  const s = active?.session
  if (!s || s.cwd !== cwd || !s.skipPermissions || s.currentMode() !== 'full-access' ||
      s.agent || s.directories.length || s.disposing || s.authHint || s.needsLogin ||
      s.prefs.read().mode !== 'full-access' || !s.rpc?.alive()) return
  if (active.key && active.key === contextKey(cwd)) return active.profile
}

export function sessionKey(s) {
  if (s.agent || s.directories.length) return
  // A racing second open must not claim an elevated process before sign-in finishes.
  if (opening && s.skipPermissions) return
  if (!s.skipPermissions) return contextKey(s.cwd)
  if (!s.prefs?.profile || fullProfile(s.cwd) !== s.prefs.profile) return
  return contextKey(s.cwd, s.prefs.profile)
}

export function catalogLease(cwd) {
  const original = liveKey(cwd)
  // A changed credential stamp cannot establish the owner of the old conversation.
  // Keep only a fresh, unprivileged list process under a non-handoff key.
  const owner = live
  const isolated = original && owner?.session.cwd === cwd && liveKeys.get(owner.session.rpc) !== original
  const profile = isolated ? undefined : fullProfile(cwd)
  const key = isolated ? 'list:' + original : contextKey(cwd, profile)
  const current = isolated ? () => original === liveKey(cwd) : undefined
  const ticket = ++generation
  const previous = takeWarm(key)
  const handlers = previous?.handlers ?? (key && !isolated ? { elicit: () => ({ action: 'cancel' }) } : {})
  return {
    rpc: previous?.rpc, handlers, current, skipPermissions: Boolean(profile && key),
    release(rpc, completed) {
      const valid = isolated ? live === owner && current() : key && key === contextKey(cwd, fullProfile(cwd))
      if (!completed || !valid || ticket !== generation || !rpc.alive()) {
        void rpc.close()
        return
      }
      if (!isolated) rememberConnection(rpc, original)
      const timer = setTimeout(discardWarm, lifetime).unref()
      idle = { rpc, handlers, key, isolated, elevated: Boolean(profile), timer, expires: performance.now() + lifetime }
      process.once('beforeExit', discardWarm)
      rpc.setReferenced(false)
    },
  }
}

// A single speculative request per successful open. Foreground work always
// wins, even if the child is still negotiating its ACP connection.
export function prepareNext(session) {
  trackSession(session)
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
  if (live?.session === session) {
    live = undefined
    if (idle?.isolated || idle?.elevated) discardWarm()
  }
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
