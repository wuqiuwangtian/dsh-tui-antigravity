import { reminder, startupCheck } from './ui/reminder.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { connect, executable, normalizeWorkspaceCwd } from './connection.js'
import { borrowCatalog, catalogLease, liveKey, openingCatalogOwner, sessionKey, takeWarm } from './prewarm.js'
import { createPrefs } from './prefs.js'
import { chooseWorkspace } from './workspace-choice.js'
import { isHiddenSideSession } from './side-query.js'
import { Session } from './session.js'

export { normalizeWorkspaceCwd }

const run = promisify(execFile)
// One explicit preset choice applies to the next new conversation in this workspace.
const nextAgents = new Map()

function isDirectory(path) {
  if (!path) return false
  try { return statSync(path).isDirectory() } catch { return false }
}

async function* rawCatalogPages(rpc, cwd) {
  const cursors = new Set()
  let cursor
  do {
    const page = await rpc.request('session/list', { cwd, cursor }, { signal: AbortSignal.timeout(20000) })
    const sessions = (Array.isArray(page?.sessions) ? page.sessions : []).filter(row => !isHiddenSideSession(row?.sessionId))
    yield sessions.map(row => row?.cwd ? { ...row, cwd: normalizeWorkspaceCwd(row.cwd) } : row)
    cursor = page?.nextCursor
    if (cursor && cursors.has(cursor)) throw new Error('Repeated ACP catalog cursor')
    cursors.add(cursor)
  } while (cursor)
}

async function* catalogPages(rpc, cwd) {
  let matched = false
  for await (const page of rawCatalogPages(rpc, cwd)) {
    const filtered = page.filter(row => !cwd || (row.cwd && resolve(row.cwd) === cwd))
    if (filtered.length) matched = true
    yield filtered
  }
  // agy may store percent-encoded file:// URIs internally and miss a server-side
  // cwd filter for non-ASCII paths. Fall back to local filtering when needed.
  if (cwd && !matched && encodeURI(cwd) !== cwd) {
    for await (const page of rawCatalogPages(rpc, undefined)) {
      yield page.filter(row => row.cwd && resolve(row.cwd) === cwd)
    }
  }
}

function summary(s) {
  const updatedAt = Date.parse(s.updatedAt) || 0
  return { id: s.sessionId, backendId: 'antigravity', kind: { kind: 'root' },
    title: { text: s.title || s.sessionId, source: 'auto' }, cwd: s.cwd, updatedAt,
    createdAt: updatedAt, hasPrompt: true, childCount: 0 }
}

async function findSession(rpc, id, cwd) {
  for await (const page of catalogPages(rpc, cwd)) {
    const row = page.find(s => s.sessionId === id)
    if (row) return row
  }
  if (cwd) {
    for await (const page of catalogPages(rpc, undefined)) {
      const row = page.find(s => s.sessionId === id)
      if (row) return row
    }
  }
}

async function collectCatalog(rpc, filter, onPartial, current) {
  const rows = []
  for await (const page of catalogPages(rpc, filter)) {
    if (current && !current()) throw Error('Catalog connection changed')
    for (const item of page) rows.push(summary(item))
    onPartial?.([...rows])
  }
  if (current && !current()) throw Error('Catalog connection changed')
  return rows
}

async function list(scope = {}, onPartial) {
  const requested = resolve(scope.cwd ?? process.cwd())
  const spawnCwd = isDirectory(requested) ? requested : process.cwd()
  const filter = scope.allProjects ? undefined : requested
  const borrowed = spawnCwd === requested && borrowCatalog(requested)
  if (borrowed) {
    let published = false
    try {
      return await collectCatalog(borrowed, filter, onPartial && (rows => {
        published = true
        onPartial(rows)
      }), borrowed.current)
    } catch (error) {
      // Never mix partial results or replay a throwing consumer callback.
      if (published) throw error
    } finally { borrowed.release() }
  }
  const lease = catalogLease(spawnCwd)
  const rpc = lease.rpc ?? await connect(spawnCwd, lease.handlers, [], undefined, { skipPermissions: lease.skipPermissions })
  let completed = false
  try {
    const rows = await collectCatalog(rpc, filter, onPartial, lease.current)
    completed = true
    return rows
  } finally {
    lease.release(rpc, completed)
  }
}

function workspaceSession(dir, agent, prefs) {
  return new Session(dir, { agent, stageAgent: name => nextAgents.set(dir, name), prefs })
}

function claimCatalog(session) {
  const entry = takeWarm(sessionKey(session))
  if (!entry) return
  Object.assign(entry.handlers, session.agentHandlers())
  return entry
}

// dst 0.22.1 passes only the ID. Resolve it on the idle conversation
// instead of starting a disposable worker in the launch directory. Never
// launch from a cached row; verify the ID again on the destination worker.
async function locateWorkspace(id, initial, prefs) {
  const loan = borrowCatalog(initial, prefs)
  if (!loan) return
  try {
    const row = await findSession(loan, id)
    if (!loan.current() || !row?.cwd || !isAbsolute(row.cwd) || !isDirectory(row.cwd)) return
    const cwd = resolve(row.cwd)
    const key = liveKey(cwd)
    if (key && cwd !== initial) return { cwd, key }
  } catch {
    // Busy, expired or unavailable: let the normal authenticated lookup decide.
  } finally { loan.release() }
}

async function resume(target, dir, prefs, routeKey) {
  const spawnDir = isDirectory(dir) ? dir : process.cwd()
  const session = workspaceSession(spawnDir, undefined, prefs)
  let rpc
  try {
    if (routeKey && (dir !== spawnDir || routeKey !== liveKey(spawnDir))) {
      throw Error('目标工作区或账号已变化，请重新打开会话。')
    }
    const warm = claimCatalog(session)
    if (!warm && !target.cwd && process.env.DSH_AGY_PREWARM === 'passive') {
      const route = await locateWorkspace(target.sessionId, spawnDir, prefs)
      if (session.skipPermissions !== (prefs.read().mode === 'full-access')) {
        throw Error('权限设置已变化，请重新打开会话。')
      }
      if (route) return resume({ ...target, cwd: route.cwd }, route.cwd, prefs, route.key)
    }
    rpc = warm?.rpc ?? await session.connectAgent()
    // agy may acknowledge a load for a nonexistent ID. Check the live catalog on the
    // same authenticated connection that will replay history.
    const row = await findSession(rpc, target.sessionId, target.cwd ? spawnDir : undefined)
    if (warm && warm.key !== sessionKey(session)) throw Error('账号或工作区配置已变化，请重新打开会话。')
    if (routeKey && (routeKey !== liveKey(spawnDir) || session.skipPermissions !== (prefs.read().mode === 'full-access') ||
        !row?.cwd || resolve(row.cwd) !== spawnDir)) {
      throw Error('会话目录、账号或配置已变化，请重新打开会话。')
    }
    if (!row) throw new Error('Cannot locate this session in the native Antigravity catalog.')
    if (!isDirectory(row.cwd)) {
      void rpc.close()
      return chooseWorkspace(target.sessionId, row.cwd, spawnDir, async dir => {
        const chosen = workspaceSession(dir, undefined, prefs)
        const connection = await chosen.connectAgent()
        try {
          const current = await findSession(connection, target.sessionId)
          if (!current || current.cwd !== row.cwd) throw Error('会话目录或账号已变化，请重新打开会话。')
          chosen.catalogCwd = row.cwd
          await chosen.open(target, connection)
          if (chosen.needsLogin) throw Error('请先登录，再重新打开会话。')
          return chosen
        } catch (error) { await connection.close(); throw error }
      })
    }
    const workspace = resolve(row.cwd)
    if (workspace !== spawnDir) {
      // The child must run in the original workspace for tools and project settings.
      void rpc.close()
      return resume({ ...target, cwd: workspace }, workspace, prefs)
    }
  } catch (error) {
    await rpc?.close()
    if (error.code !== -32000) throw error
    session.enterLogin(target)
    return session
  }
  await session.open(target, rpc)
  return session
}

export const backend = {
  id: 'antigravity',
  descriptor: { label: 'Antigravity+' },
  async detect() {
    try {
      const patches = startupCheck()
      const { stdout } = await run(executable(), ['--version'], { timeout: 5000 })
      await run(executable(), ['acp', '--help'], { timeout: 5000 })
      // The launchpad hides hint for available kernels, leaving only the version line.
      const state = await patches
      const suffix = reminder(state) ? (state.error ? ' · 补丁异常 /kernel' : ' · 缺补丁 /agx repair') : ''
      return { installed: true, version: stdout.trim() + suffix, auth: 'unknown', loginInSession: true }
    } catch { return { installed: false, hint: 'Install Antigravity CLI with ACP support (agy acp --help).' } }
  },
  launch: {
    sessionPrefs(host) {
      const prefs = createPrefs(host)
      const lastSession = () => prefs.read().lastSession
      const setLastSession = id => {
        if (typeof id !== 'string' || id.startsWith('signin-')) return
        prefs.write({ lastSession: id || null })
      }
      return { lastSession, setLastSession, touch: setLastSession,
        forget(id) { if (lastSession() === id) setLastSession('') } }
    },
    resumeCommand(id) {
      const quoted = String(id).replaceAll("'", "'\\''")
      return "dsh-tui --backend antigravity --resume '" + quoted + "'"
    },
  },
  catalog: {
    list,
    deleteHint: {
      zh: '在会话所属目录运行 agy，输入 /resume，选中对话后按 F4，核对标题并按 Y 确认。',
      en: 'Run agy in the conversation directory. Enter /resume, select the conversation, press F4, check the title and confirm with Y.',
    },
    async info(id, cwd) { return (await list({ cwd, allProjects: !cwd })).find(s => s.id === id) },
  },
  async open(target, host = {}) {
    const prefs = createPrefs(host)
    if (target.kind === 'resume') {
      const initial = resolve(target.cwd ?? host.cwd ?? process.cwd())
      return resume(target, initial, prefs)
    }
    const dir = resolve(target.cwd)
    const agent = nextAgents.get(dir)
    const session = workspaceSession(dir, agent, prefs)
    const rpc = claimCatalog(session)?.rpc
    const finish = openingCatalogOwner(session)
    try { await session.open(target, rpc) } finally { finish?.() }
    if (!session.needsLogin && agent && nextAgents.get(dir) === agent) nextAgents.delete(dir)
    return session
  },
}
export default function antigravityBundle() {}
