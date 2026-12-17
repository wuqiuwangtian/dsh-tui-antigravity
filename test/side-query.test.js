import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backend } from '../backend.js'

function fixtureSetup(t, extraEnv = {}) {
  const prev = {}
  const env = {
    ANTIGRAVITY_EXECUTABLE: fileURLToPath(new URL('./agent.mjs', import.meta.url)),
    ...extraEnv,
  }
  for (const [key, value] of Object.entries(env)) {
    prev[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

test('sideQuery streams forked side answers without polluting main chat, syncs model/effort/default mode, and cleans up forks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-query-'))
  const rpcLog = join(dir, 'rpc.log')
  const cleanLog = join(dir, 'clean.log')
  const fixtureConfig = [
    { id: 'model', currentValue: 'gemini-4-neon', options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    ] },
    { id: 'thought_level', currentValue: 'high', options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ] },
    { id: 'mode', currentValue: 'auto', options: [
      { value: 'default', name: 'Default' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ] },
  ]
  fixtureSetup(t, {
    AGY_FIXTURE_CONFIG: JSON.stringify(fixtureConfig),
    AGY_FIXTURE_RPC_LOG: rpcLog,
    AGY_FIXTURE_CLEAN_LOG: cleanLog,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(rpcLog, '')
  await writeFile(cleanLog, '')

  const s = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => s.dispose())

  assert.ok(s.capabilities.sideQuery, 'session must expose capabilities.sideQuery')
  // Switch model & effort on main session; side query must inherit them and force mode=default.
  await s.capabilities.models.set({ model: 'gemini-4-hydrogen' })
  await s.capabilities.effort.set('low')

  // Run side query CONCURRENTLY while main turn is blocked in `wait`.
  await s.submit({ text: 'wait', clientMessageId: 'main-1' })
  assert.equal(s.status, 'running')

  const deltas = []
  const outcome = await s.capabilities.sideQuery.ask('What is 2+2?', {
    onText: delta => deltas.push(delta),
  })
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.answer, 'SIDE_ANSWER:fork-1')
  // Visible text deltas streamed cleanly; thought chunks were ignored.
  assert.deepEqual(deltas, ['SIDE_', 'ANSWER:fork-1'])

  // Main turn was NOT interrupted and main history has ZERO side-query messages.
  assert.equal(s.status, 'running')
  const history = await s.history()
  assert.ok(!history.some(e => JSON.stringify(e).includes('SIDE_ANSWER')))
  assert.ok(!history.some(e => JSON.stringify(e).includes('What is 2+2?')))

  await s.sideQueries.flushCleanups()
  const rpcs = (await readFile(rpcLog, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  // Reused main connection (single PID) in non-full-access mode.
  assert.equal(new Set(rpcs.map(r => r.pid)).size, 1)
  assert.ok(rpcs.some(r => r.method === 'session/fork' && r.sessionId === 'fixture-session' && r.hasSideSystemPrompt === true))
  assert.ok(rpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-1' && r.configId === 'mode' && r.value === 'default'))
  assert.ok(rpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-1' && r.configId === 'model' && r.value === 'gemini-4-hydrogen'))
  assert.ok(rpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-1' && r.configId === 'thought_level' && r.value === 'low'))
  assert.ok(rpcs.some(r => r.method === 'session/close' && r.sessionId === 'fork-1'))

  const cleaned = (await readFile(cleanLog, 'utf8')).trim()
  assert.equal(cleaned, 'clean --yes fork-1')

  // Hidden side forks are also filtered out of backend.catalog.list() catalog results.
  const listed = await backend.catalog.list({ cwd: process.cwd() })
  assert.ok(!listed.some(row => row.id === 'fork-1'))

  assert.equal((await s.cancel('interrupt')).outcome, 'confirmed')
})

test('sideQuery aborts cleanly without cancelling main turn, rejects tools/permissions, and falls back when fork is unavailable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-edge-'))
  const rpcLog = join(dir, 'rpc.log')
  const cleanLog = join(dir, 'clean.log')
  fixtureSetup(t, {
    AGY_FIXTURE_RPC_LOG: rpcLog,
    AGY_FIXTURE_CLEAN_LOG: cleanLog,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(rpcLog, '')
  await writeFile(cleanLog, '')

  const s = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => s.dispose())

  // 1. Aborting an in-flight side query cancels ONLY the child fork; main turn keeps running.
  await s.submit({ text: 'wait', clientMessageId: 'main-keep' })
  const ac = new AbortController()
  const slowOutcome = s.capabilities.sideQuery.ask('side-slow', {
    signal: ac.signal,
    onText: () => ac.abort(),
  })
  assert.deepEqual(await slowOutcome, { answer: null })
  assert.equal(s.status, 'running')

  // 2. Side query attempting a tool_call is immediately cancelled with an error.
  const toolOutcome = await s.capabilities.sideQuery.ask('side-tool-call')
  assert.equal(toolOutcome.answer, null)
  assert.match(toolOutcome.error, /不允许调用工具/)

  // 3. Side query requesting tool permission is silently rejected without opening a main permission prompt.
  const mainPermissions = []
  s.subscribe(events => {
    for (const e of events) if (e.type === 'permission.request') mainPermissions.push(e)
  })
  const permOutcome = await s.capabilities.sideQuery.ask('side-perm')
  assert.equal(permOutcome.answer, null)
  assert.equal(mainPermissions.length, 0)
  assert.match(permOutcome.error, /不允许调用工具/)

  assert.equal((await s.cancel('interrupt')).outcome, 'confirmed')

  // 4. Aborting while session/fork is still in flight cleans up the late-arriving orphan fork.
  process.env.AGY_FIXTURE_SLOW_FORK = '1'
  const slowSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => slowSession.dispose())
  delete process.env.AGY_FIXTURE_SLOW_FORK
  const slowAc = new AbortController()
  const midForkAbort = slowSession.capabilities.sideQuery.ask('late fork', { signal: slowAc.signal })
  setTimeout(() => slowAc.abort(), 30)
  assert.deepEqual(await midForkAbort, { answer: null })
  await new Promise(r => setTimeout(r, 180))
  await slowSession.sideQueries.flushCleanups()
  const cleanedAfterAbort = await readFile(cleanLog, 'utf8')
  assert.match(cleanedAfterAbort, /clean --yes fork-1/)

  // 5. Fallback to session/new when session/fork returns -32002 (e.g. brand-new unpersisted session).
  process.env.AGY_FIXTURE_FORK_MISSING = '1'
  const fallbackSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => fallbackSession.dispose())
  delete process.env.AGY_FIXTURE_FORK_MISSING
  const fallback = await fallbackSession.capabilities.sideQuery.ask('fallback question')
  assert.equal(fallback.error, undefined)
  assert.equal(fallback.answer, 'SIDE_ANSWER:side-new-1')
  await fallbackSession.sideQueries.flushCleanups()
  assert.match(await readFile(cleanLog, 'utf8'), /clean --yes side-new-1/)
})

test('sideQuery isolates full-access sessions onto a non-skip-permissions ACP worker', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-full-access-'))
  const rpcLog = join(dir, 'rpc.log')
  const cleanLog = join(dir, 'clean.log')
  const fixtureConfig = [
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
  ]
  fixtureSetup(t, {
    AGY_FIXTURE_CONFIG: JSON.stringify(fixtureConfig),
    AGY_FIXTURE_RPC_LOG: rpcLog,
    AGY_FIXTURE_CLEAN_LOG: cleanLog,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(rpcLog, '')
  await writeFile(cleanLog, '')

  const s = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => s.dispose())

  // Enter full-access mode (restarts main process WITH --dangerously-skip-permissions).
  await s.capabilities.modes.set('full-access')
  assert.equal(s.skipPermissions, true)
  await writeFile(rpcLog, '')

  const res1 = await s.capabilities.sideQuery.ask('first full-access side question')
  const res2 = await s.capabilities.sideQuery.ask('second full-access side question')
  assert.equal(res1.answer, 'SIDE_ANSWER:fork-1')
  assert.equal(res2.answer, 'SIDE_ANSWER:fork-2')

  await s.sideQueries.flushCleanups()
  const rpcs = (await readFile(rpcLog, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  const forkCalls = rpcs.filter(r => r.method === 'session/fork')
  assert.equal(forkCalls.length, 2)
  // Both side queries ran on a dedicated worker WITHOUT --dangerously-skip-permissions,
  // and reused that single safe worker across multiple side questions.
  assert.ok(forkCalls.every(r => r.skipPermissions === false))
  assert.equal(new Set(forkCalls.map(r => r.pid)).size, 1)
})
