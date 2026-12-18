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

async function readRpcs(path) {
  return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
}

test('sideQuery streams forked side answers without polluting main chat, syncs model/effort/plan mode, and cleans up forks', async t => {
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
  // Switch model & effort on main session; side query must inherit them and enforce mode=plan.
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
  const rpcs = await readRpcs(rpcLog)
  // Reused main connection (single PID) in non-full-access mode.
  assert.equal(new Set(rpcs.map(r => r.pid)).size, 1)
  assert.ok(rpcs.some(r => r.method === 'session/fork' && r.sessionId === 'fixture-session' && r.hasSideSystemPrompt === true))
  assert.ok(rpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-1' && r.configId === 'mode' && r.value === 'plan'))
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

test('sideQuery aborts cleanly without cancelling main turn and unconditionally rejects tools and permissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-edge-'))
  const rpcLog = join(dir, 'rpc.log')
  const cleanLog = join(dir, 'clean.log')
  fixtureSetup(t, {
    AGY_FIXTURE_CONFIG: JSON.stringify([{ id: 'mode', currentValue: 'default' }]),
    AGY_FIXTURE_SLOW_FORK: undefined,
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

  // 3. Even if the model completes with end_turn and text after tool_call before
  // cancel arrives, sideQuery must STILL return an error and stop streaming text.
  const toolDeltas = []
  const fastToolOutcome = await s.capabilities.sideQuery.ask('side-tool-then-answer', {
    onText: delta => toolDeltas.push(delta),
  })
  assert.equal(fastToolOutcome.answer, null)
  assert.match(fastToolOutcome.error, /不允许调用工具/)
  assert.deepEqual(toolDeltas, ['BEFORE_TOOL'])

  // 4. Side query requesting tool permission is silently rejected without opening a main permission prompt.
  const mainPermissions = []
  s.subscribe(events => {
    for (const e of events) if (e.type === 'permission.request') mainPermissions.push(e)
  })
  const permOutcome = await s.capabilities.sideQuery.ask('side-perm')
  assert.equal(permOutcome.answer, null)
  assert.equal(mainPermissions.length, 0)
  assert.match(permOutcome.error, /不允许调用工具/)

  assert.equal((await s.cancel('interrupt')).outcome, 'confirmed')

  // 5. Aborting while session/fork is still in flight cleans up the late-arriving orphan fork.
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
})

test('sideQuery fails closed when permission downgrade fails or is ignored, and uses default when plan is absent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-mode-'))
  const rpcLog = join(dir, 'rpc.log')
  const cleanLog = join(dir, 'clean.log')
  const autoWithPlan = [
    { id: 'mode', currentValue: 'auto', options: [
      { value: 'default', name: 'Default' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ] },
  ]
  fixtureSetup(t, {
    AGY_FIXTURE_CONFIG: JSON.stringify(autoWithPlan),
    AGY_FIXTURE_FAIL_SIDE_MODE: 'error',
    AGY_FIXTURE_RPC_LOG: rpcLog,
    AGY_FIXTURE_CLEAN_LOG: cleanLog,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(rpcLog, '')
  await writeFile(cleanLog, '')

  // 1. RPC error during mode downgrade aborts BEFORE session/prompt and cleans up fork.
  const errSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => errSession.dispose())
  const errRes = await errSession.capabilities.sideQuery.ask('should not run')
  assert.equal(errRes.answer, null)
  assert.match(errRes.error, /权限降级失败/)
  await errSession.sideQueries.flushCleanups()
  const errRpcs = await readRpcs(rpcLog)
  assert.ok(!errRpcs.some(r => r.method === 'session/prompt' && r.sessionId === 'fork-1'))
  assert.ok(errRpcs.some(r => r.method === 'session/close' && r.sessionId === 'fork-1'))
  assert.match(await readFile(cleanLog, 'utf8'), /clean --yes fork-1/)

  // 2. Silent no-op mode downgrade (currentValue stays auto) also aborts BEFORE session/prompt.
  await writeFile(rpcLog, '')
  await writeFile(cleanLog, '')
  process.env.AGY_FIXTURE_FAIL_SIDE_MODE = 'noop'
  const noopSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => noopSession.dispose())
  const noopRes = await noopSession.capabilities.sideQuery.ask('should not run either')
  assert.equal(noopRes.answer, null)
  assert.match(noopRes.error, /权限降级未生效/)
  await noopSession.sideQueries.flushCleanups()
  const noopRpcs = await readRpcs(rpcLog)
  assert.ok(!noopRpcs.some(r => r.method === 'session/prompt' && r.sessionId === 'fork-1'))
  assert.ok(noopRpcs.some(r => r.method === 'session/close' && r.sessionId === 'fork-1'))
  assert.match(await readFile(cleanLog, 'utf8'), /clean --yes fork-1/)

  // 3. When plan mode is unavailable, downgrade falls back to default and succeeds.
  await writeFile(rpcLog, '')
  delete process.env.AGY_FIXTURE_FAIL_SIDE_MODE
  process.env.AGY_FIXTURE_CONFIG = JSON.stringify([
    { id: 'mode', currentValue: 'auto', options: [
      { value: 'default', name: 'Default' },
      { value: 'auto', name: 'Auto' },
    ] },
  ])
  const defaultOnlySession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => defaultOnlySession.dispose())
  const okRes = await defaultOnlySession.capabilities.sideQuery.ask('use default')
  assert.equal(okRes.error, undefined)
  assert.equal(okRes.answer, 'SIDE_ANSWER:fork-1')
  const okRpcs = await readRpcs(rpcLog)
  assert.ok(okRpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-1' && r.configId === 'mode' && r.value === 'default'))
})

test('sideQuery never prompts when the child mode cannot be verified', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-unverified-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  fixtureSetup(t, { AGY_FIXTURE_CONFIG: undefined })
  const session = await backend.open({ kind: 'create', cwd: dir }, { dataDir: dir })
  t.after(() => session.dispose())
  const calls = []
  for (const scenario of ['missing', 'empty-response', 'model-reset']) {
    const mode = { id: 'mode', currentValue: 'auto', options: [{ value: 'plan' }] }
    const model = { id: 'model', currentValue: 'other', options: [{ value: 'preferred' }] }
    session.option = id => id === 'model' ? { currentValue: 'preferred' } : undefined
    session.rpc.request = async (method, params) => {
      calls.push(method)
      if (method === 'session/fork') return { sessionId: scenario,
        configOptions: scenario === 'missing' ? [] : [mode, model] }
      if (method === 'session/set_config_option' && scenario === 'model-reset') {
        return { configOptions: [{ ...mode, currentValue: params.configId === 'mode' ? 'plan' : 'auto' }, model] }
      }
      return {}
    }
    const result = await session.capabilities.sideQuery.ask('do not send')
    await session.sideQueries.flushCleanups()
    assert.equal(result.answer, null)
    assert.ok(!calls.includes('session/prompt'), scenario)
    assert.match(result.error, /权限/)
  }
})

test('sideQuery cleans up late-arriving fork after fork timeout and reports explicit errors when fork is unavailable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-side-timeout-'))
  const rpcLog = join(dir, 'rpc.log')
  const cleanLog = join(dir, 'clean.log')
  fixtureSetup(t, {
    AGY_FIXTURE_SLOW_FORK: '1',
    AGY_FIXTURE_NO_FORK: undefined,
    AGY_FIXTURE_FORK_MISSING: undefined,
    AGY_FIXTURE_RPC_LOG: rpcLog,
    AGY_FIXTURE_CLEAN_LOG: cleanLog,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(rpcLog, '')
  await writeFile(cleanLog, '')

  // 1. Fork timeout (controlTimeoutMs < 120ms slow fork) must hide, close, and clean the late child session.
  const timeoutSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => timeoutSession.dispose())
  timeoutSession.sideQueries.controlTimeoutMs = 40
  const timeoutRes = await timeoutSession.capabilities.sideQuery.ask('slow fork timeout')
  assert.equal(timeoutRes.answer, null)
  assert.match(timeoutRes.error, /超时/)

  // Wait for the late session/fork response (120ms) and its async cleanup to complete.
  await new Promise(r => setTimeout(r, 200))
  await timeoutSession.sideQueries.flushCleanups()
  const timeoutRpcs = await readRpcs(rpcLog)
  assert.ok(timeoutRpcs.some(r => r.method === 'session/close' && r.sessionId === 'fork-1'))
  assert.match(await readFile(cleanLog, 'utf8'), /clean --yes fork-1/)
  const listed = await backend.catalog.list({ cwd: process.cwd() })
  assert.ok(!listed.some(row => row.id === 'fork-1'))

  // 2. When ACP session/fork capability is absent, report explicit error instead of opening a blank session/new.
  delete process.env.AGY_FIXTURE_SLOW_FORK
  process.env.AGY_FIXTURE_NO_FORK = '1'
  await writeFile(rpcLog, '')
  const noForkSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => noForkSession.dispose())
  const noForkRes = await noForkSession.capabilities.sideQuery.ask('recap without fork support')
  assert.equal(noForkRes.answer, null)
  assert.match(noForkRes.error, /不支持 ACP session\/fork/)
  const noForkRpcs = await readRpcs(rpcLog)
  assert.equal(noForkRpcs.filter(r => r.method === 'session/new').length, 1)

  // 3. When session/fork returns -32002 (no trajectory), report explicit error instead of blank session/new.
  delete process.env.AGY_FIXTURE_NO_FORK
  process.env.AGY_FIXTURE_FORK_MISSING = '1'
  await writeFile(rpcLog, '')
  const missingSession = await backend.open({ kind: 'create', cwd: process.cwd() }, { cwd: process.cwd(), dataDir: dir })
  t.after(() => missingSession.dispose())
  const missingRes = await missingSession.capabilities.sideQuery.ask('recap missing context')
  assert.equal(missingRes.answer, null)
  assert.match(missingRes.error, /不可用于分叉/)
  const missingRpcs = await readRpcs(rpcLog)
  assert.equal(missingRpcs.filter(r => r.method === 'session/new').length, 1)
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
  const rpcs = await readRpcs(rpcLog)
  const forkCalls = rpcs.filter(r => r.method === 'session/fork')
  assert.equal(forkCalls.length, 2)
  // Both side queries ran on a dedicated worker WITHOUT --dangerously-skip-permissions,
  // enforced plan mode, and reused that single safe worker across multiple side questions.
  assert.ok(forkCalls.every(r => r.skipPermissions === false))
  assert.equal(new Set(forkCalls.map(r => r.pid)).size, 1)
  assert.ok(rpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-1' && r.configId === 'mode' && r.value === 'plan'))
  assert.ok(rpcs.some(r => r.method === 'session/set_config_option' && r.sessionId === 'fork-2' && r.configId === 'mode' && r.value === 'plan'))
})
