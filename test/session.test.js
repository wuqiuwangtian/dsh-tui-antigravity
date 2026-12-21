import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { backend } from '../backend.js'

function observe(session, type, match = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('Missing ' + type)) }, 4000)
    const unsubscribe = session.subscribe(events => {
      const found = events.find(e => e.type === type && match(e))
      if (found) { unsubscribe(); clearTimeout(timer); resolve(found) }
    })
  })
}
async function start(t) {
  const previousBrowser = process.env.BROWSER
  process.env.BROWSER = 'true'
  t.after(() => {
    if (previousBrowser === undefined) delete process.env.BROWSER
    else process.env.BROWSER = previousBrowser
  })
  process.env.ANTIGRAVITY_EXECUTABLE = fileURLToPath(new URL('./agent.mjs', import.meta.url))
  const s = await backend.open({ kind: 'create', cwd: process.cwd() }, {})
  t.after(() => s.dispose())
  return s
}
for (const [decision, expected] of [['reject', 'no'], ['allow-once', 'yes']]) {
  test('round-trip ' + decision + ' and keep conversation usable', async t => {
    const s = await start(t)
    const permission = observe(s, 'permission.request')
    await s.submit({ text: 'edit', clientMessageId: '1' })
    const { request } = await permission
    const end = observe(s, 'turn.end')
    s.capabilities.permissions.respond(request.requestId, { kind: decision })
    assert.equal((await end).reason.kind, 'completed')
    assert.equal((await s.history()).find(e => e.type === 'assistant.message').blocks[0].text, expected)
    const next = observe(s, 'turn.end')
    await s.submit({ text: 'hello', clientMessageId: '2' })
    assert.equal((await next).turn, 2)
  })
}
test('interrupt retracts queued inputs and settles the active turn', async t => {
  const s = await start(t)
  await s.submit({ text: 'wait', clientMessageId: '1' })
  await s.submit({ text: 'queued', clientMessageId: '2' }, 'followup')
  assert.deepEqual(await s.cancel('interrupt'), { outcome: 'confirmed', stillQueued: [] })
  assert.equal(s.status, 'idle')
  assert.equal((await s.history()).filter(e => e.type === 'user.message').length, 1)
})
test('unexpected process exit settles pending turn', async t => {
  const s = await start(t)
  const end = observe(s, 'turn.end')
  await s.submit({ text: 'exit', clientMessageId: '1' })
  assert.equal((await end).reason.kind, 'error')
})

test('ordinary cancellation preserves a queued follow-up exactly once', async t => {
  const s = await start(t)
  await s.submit({ text: 'wait', clientMessageId: 'a' })
  await s.submit({ text: 'later', clientMessageId: 'b' }, 'followup')
  let finish
  const second = new Promise(resolve => { finish = resolve })
  s.subscribe(events => { if (events.some(e => e.type === 'turn.end' && e.turn === 2)) finish() })
  assert.equal((await s.cancel('user')).outcome, 'confirmed')
  await second
  assert.deepEqual((await s.history()).filter(e => e.type === 'user.message').map(e => e.id), ['a', 'b'])
})

test('dispose settles an outstanding permission and closes the process', async t => {
  const s = await start(t)
  const asking = observe(s, 'permission.request')
  await s.submit({ text: 'edit', clientMessageId: '1' })
  await asking
  await s.dispose()
  assert.equal(s.status, 'disposed')
  assert.deepEqual(s.capabilities.permissions.pending(), [])
  assert.equal((await s.submit({ text: 'late', clientMessageId: '2' })).accepted, false)
})

test('scope listings locally and reject an unknown resume before session/load', async t => {
  await start(t)
  const cwd = process.cwd()
  const rows = await backend.catalog.list({ cwd })
  assert.deepEqual(rows.map(s => s.id), ['fixture-session'])
  await assert.rejects(backend.open({ kind: 'resume', sessionId: 'absent', cwd }, {}), /native Antigravity catalog/)
})

test('resume verifies the ID and loads on the same workspace process, stopping at the matching page', async t => {
  await start(t)
  const workspace = await mkdtemp(join(tmpdir(), 'resume-workspace-'))
  const log = join(workspace, 'rpc-log')
  t.after(async () => {
    delete process.env.AGY_FIXTURE_RPC_LOG
    delete process.env.AGY_FIXTURE_WORKSPACE
    await rm(workspace, { recursive: true, force: true })
  })
  process.env.AGY_FIXTURE_RPC_LOG = log
  process.env.AGY_FIXTURE_WORKSPACE = workspace
  for (const from of [workspace, process.cwd()]) {
    await writeFile(log, '')
    const session = await backend.open({ kind: 'resume', sessionId: 'fixture-session' }, { cwd: from })
    try {
      assert.equal(session.cwd, workspace)
      const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(calls.filter(c => c.cwd === workspace).map(c => c.method), ['initialize', 'session/list', 'session/load'])
      assert.equal(new Set(calls.filter(c => c.cwd === workspace).map(c => c.pid)).size, 1)
      if (from !== workspace) assert.deepEqual(calls.filter(c => c.cwd === from).map(c => c.method), ['initialize', 'session/list'])
    } finally { await session.dispose() }
  }
})

test('quota reports use transcript rows, share the cache across aliases, and support forced refresh', async t => {
  const s = await start(t)
  const home = await mkdtemp(join(tmpdir(), 'quota-test-'))
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(async () => { process.env.HOME = previous; await rm(home, { recursive: true, force: true }) })
  const dir = join(home, '.gemini', 'antigravity-cli')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'antigravity-oauth-token'), 'fixture marker')
  const report = s.report.bind(s)
  let calls = 0
  s.report = (...args) => { calls++; return report(...args) }
  async function query(text) {
    const next = observe(s, 'user.message', e => e.source === 'command-output')
    await s.submit({ text, clientMessageId: text })
    const row = await next
    assert.ok(row.displayLive)
    assert.match(row.text, /75%/)
    return row
  }
  assert.equal((await query('/usage')).label, '/usage')
  assert.match((await query('/agx quota')).text, /缓存/)
  assert.equal(calls, 1)
  await query('/usage refresh')
  assert.equal(calls, 2)
  await writeFile(join(dir, 'antigravity-oauth-token'), 'changed identity')
  await query('/quota')
  assert.equal(calls, 3)
  assert.equal(s.panels.pending.size, 0)
  assert.ok(!(await s.history()).some(e => e.type === 'turn.start'))
})

test('task-bearing plan commands preserve the native prompt and block boundaries', async t => {
  const s = await start(t)
  const prompts = []
  const request = s.rpc.request.bind(s.rpc)
  s.rpc.request = (method, params) => {
    if (method === 'session/prompt') prompts.push(params.prompt)
    return request(method, params)
  }
  s.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan', description: 'plan' }] })
  s.capabilities.modes = {}
  for (const prefix of ['/plan /grill-me ', '/agy plan /grill-me ', '/agx plan /grill-me ', '/grill-me /plan ']) {
    await s.submit({ clientMessageId: prefix, text: prefix + 'test', blocks: [{ type: 'text', text: prefix }, { type: 'text', text: 'test' }] })
    await s.active
    assert.deepEqual(prompts.at(-1).map(b => b.text), [prefix.replace(/^\/ag[xy] /, '/'), 'test'])
  }
})

test('every advertised native command is reachable via the agy namespace', async t => {
  const s = await start(t)
  const native = ['agy-customizations','antigravity-guide','browser','compact','goal','grill-me','learn','plan','run-workflow','schedule','swarm','workspace-skill']
  s.update({ sessionUpdate: 'available_commands_update', availableCommands: native.map(name => ({ name, description: name })) })
  const prompts = []
  const request = s.rpc.request.bind(s.rpc)
  s.rpc.request = (method, params) => {
    if (method === 'session/prompt') prompts.push(params.prompt[0].text)
    return request(method, params)
  }
  for (const name of native) {
    assert.ok((await s.submit({ text: '/agy ' + name + ' task', clientMessageId: name })).accepted)
    await s.active
  }
  assert.deepEqual(prompts, native.map(name => '/' + name + ' task'))
  assert.equal((await s.submit({text: '/agy unadvertised task', clientMessageId: 'unknown'})).accepted, false)
})

test('first login uses a secret host field and cancellation leaves the existing credential untouched', async t => {
  process.env.AGY_FIXTURE_SIGNIN = '1'
  t.after(() => { delete process.env.AGY_FIXTURE_SIGNIN })
  const s = await start(t)
  assert.ok(s.needsLogin)
  const prompt = observe(s, 'question.request')
  const signedIn = s.capabilities.auth.login()
  const {request} = await prompt
  assert.equal(request.questions[0].secret, true)
  s.capabilities.questions.cancel(request.requestId)
  await signedIn
  assert.equal(s.status, 'idle')
  assert.ok(!(await s.history()).some(e => e.type === 'question.request'))
})

test('login replaces the ACP connection only after native authorization and original session lookup', async t => {
  const s = await start(t)
  const previous = s.rpc
  const prompt = observe(s, 'question.request')
  const signedIn = s.capabilities.auth.login()
  const {request} = await prompt
  s.capabilities.questions.respond(request.requestId, { answers: [{ custom: 'fixture-code', selected: [] }] })
  await signedIn
  assert.notEqual(s.rpc, previous)
  assert.equal(s.status, 'idle')
  assert.ok(!JSON.stringify(await s.history()).includes('fixture-code'))
})

test('ACP elicitation maps displayed choices back to native values', async t => {
  const s = await start(t)
  const prompt = observe(s, 'question.request')
  const result = s.elicit({ mode: 'form', sessionId: s.id, message: 'Pick', requestedSchema: {
    properties: { language: { type: 'string', oneOf: [{ title: 'English', const: 'en' }] } }
  } })
  s.capabilities.questions.respond((await prompt).request.requestId, { answers: [{ selected: ['English'] }] })
  assert.equal((await result).content.language, 'en')
})

test('native interview choices and write-ins share one question and preserve ACP field names', async t => {
  const s = await start(t)
  for (const [answer, expected] of [
    [{ selected: ['Recommended'] }, { q1: '1' }],
    [{ selected: [], custom: 'Guests' }, { q1_other: 'Guests' }],
  ]) {
    const question = observe(s, 'question.request')
    const result = s.elicit({ mode: 'form', sessionId: s.id, message: 'The agent has a question.', requestedSchema: {
      properties: { q1: { type: 'string', title: 'Audience?', oneOf: [{ const: '1', title: 'Recommended' }] },
        q1_other: { type: 'string', title: 'Other' } },
    } }, new AbortController().signal)
    const { request } = await question
    assert.equal(request.questions.length, 1)
    assert.equal(request.questions[0].question, 'Audience?')
    assert.equal(request.questions[0].hideCustomInput, false)
    s.capabilities.questions.respond(request.requestId, { answers: [answer] })
    const response = await result
    assert.equal(response.action, 'accept')
    assert.deepEqual({ ...response.content }, expected)
  }
})

test('duplicate lookups share one query and disposal suppresses a late report', async t => {
  const s = await start(t)
  let release, started
  const pending = new Promise(resolve => { started = resolve })
  let calls = 0
  s.report = () => { calls++; started(); return new Promise(resolve => { release = resolve }) }
  await s.submit({ text: '/usage', clientMessageId: 'first' })
  await pending
  await s.submit({ text: '/quota refresh', clientMessageId: 'second' })
  assert.equal(calls, 1)
  assert.equal(s.localAction, undefined)
  await s.dispose()
  release({ text: 'late result' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!(await s.history()).some(e => e.source === 'command-output'))
})

test('long reports can be paged without another query or question dialog', async t => {
  const s = await start(t)
  let calls = 0
  s.report = async () => { calls++; return { text: Array.from({length: 32}, (_, i) => 'line-' + i).join('\n') } }
  const first = observe(s, 'user.message')
  await s.submit({ text: '/changelog', clientMessageId: 'one' })
  assert.match((await first).text, /1\/2 页/)
  const second = observe(s, 'user.message')
  await s.submit({ text: '/agx changelog page 2', clientMessageId: 'two' })
  assert.match((await second).text, /line-31/)
  assert.equal(calls, 1)
})

test('replay combines text and images from one user message and restores attachment bytes', async t => {
  const s = await start(t)
  s.status = 'starting'
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  s.update({ sessionUpdate: 'user_message_chunk', messageId: 'one', content: { type: 'text', text: 'Look' } })
  s.update({ sessionUpdate: 'user_message_chunk', messageId: 'one', content: { type: 'image', mimeType: 'image/png', data } })
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } })
  const rows = (await s.history()).filter(e => e.type === 'user.message')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'one')
  assert.equal(rows[0].images[0].width, 1)
  assert.equal((await rows[0].images[0].read()).toString('base64'), data)
})

test('a native browser callback completes the sign-in while the code field is still open', async t => {
  process.env.AGY_FIXTURE_CALLBACK = '1'
  t.after(() => { delete process.env.AGY_FIXTURE_CALLBACK })
  const s = await start(t)
  const previous = s.rpc
  await s.capabilities.auth.login()
  assert.notEqual(s.rpc, previous)
  assert.equal(s.panels.pending.size, 0)
})

test('local account and quota commands cannot become queued messages or model steering', async t => {
  const s = await start(t)
  assert.ok((await s.submit({ text: 'wait', clientMessageId: 'turn' })).accepted)
  for (const text of ['/usage', '/agy account', '/agy folders', '/codesearch needle', '/signin']) {
    assert.equal((await s.submit({ text, clientMessageId: 'panel' }, 'followup')).accepted, false)
  }
  assert.equal(s.queue.length, 0)
  await s.cancel('user')
})

test('a timer wake delivers its streamed reply and approval after the foreground prompt ends', async t => {
  const s = await start(t)
  await s.submit({ text: 'ready', clientMessageId: 'arm' })
  await s.active
  const turn = s.turn
  const request = observe(s, 'permission.request')
  const outcome = s.permission({ sessionId: s.id, toolCall: { toolCallId: 'wake-edit' },
    options: [{ optionId: 'no', kind: 'reject_once', name: 'Deny' }] })
  s.capabilities.permissions.respond((await request).request.requestId, { kind: 'reject' })
  assert.equal((await outcome).outcome.optionId, 'no')
  assert.equal(s.status, 'idle')
  for (const text of ['PINK ', 'ORANGE']) {
    s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  }
  s.update({ sessionUpdate: 'usage_update', used: 5, size: 120 })
  const events = await s.history()
  assert.equal(s.turn, turn)
  assert.equal(events.filter(e => e.type === 'user.message').length, 1)
  assert.equal(events.filter(e => e.type === 'assistant.message').at(-1).blocks[0].text, 'PINK ORANGE')
  assert.ok((await s.submit({ text: 'next', clientMessageId: 'next' })).accepted)
  await s.active
})

test('partial task updates retain their result, native task status and image until completion', async t => {
  const s = await start(t)
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  s.update({ sessionUpdate: 'tool_call', toolCallId: 'timer', name: 'schedule', status: 'in_progress', rawInput: { Prompt: 'read a file' } })
  assert.match((await s.report('tasks')).text, /计时器 · 运行中 · read a file/)
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'timer', content: [
    { type: 'content', content: { type: 'image', mimeType: 'image/png', data } },
    { type: 'diff', path: 'timer.txt', oldText: '', newText: 'fired' },
  ] })
  const end = { sessionUpdate: 'tool_call_update', toolCallId: 'timer', status: 'completed' }
  s.update(end)
  s.update(end)
  const events = await s.history()
  const result = events.find(e => e.type === 'tool.result')
  assert.equal((await result.images[0].read()).toString('base64'), data)
  assert.equal(result.presentation.diffs[0].newText, 'fired')
  assert.equal(events.filter(e => e.type === 'task.end').length, 1)
  assert.match((await s.report('tasks')).text, /计时器 · 已完成/)
})

test('native artifact references and embedded resources survive transcript projection', async t => {
  const s = await start(t)
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', name: 'Plan', uri: 'file:///test/plan.md' } })
  s.update({ sessionUpdate: 'usage_update', used: 1, size: 100 })
  s.update({ sessionUpdate: 'tool_call', toolCallId: 'attachment', status: 'completed',
    content: [{ type: 'content', content: { type: 'resource', resource: { uri: 'example:notes', text: 'notes' } } }] })
  const events = await s.history()
  assert.equal(events.find(e => e.type === 'assistant.message').blocks[0].text, 'Plan · file:///test/plan.md')
  assert.equal(events.find(e => e.type === 'tool.result').text, 'example:notes\nnotes')
})

test('authorized account without the old conversation retires the old process and directs the user to /new', async t => {
  const s = await start(t)
  const previous = s.rpc
  process.env.AGY_FIXTURE_EMPTY_CATALOG = '1'
  t.after(() => { delete process.env.AGY_FIXTURE_EMPTY_CATALOG })
  const prompt = observe(s, 'question.request')
  const signingIn = s.capabilities.auth.login()
  s.capabilities.questions.respond((await prompt).request.requestId, { answers: [{ selected: [], custom: 'fixture-code' }] })
  await signingIn
  await previous.closed
  assert.equal(s.rpc, undefined)
  assert.equal(s.status, 'idle')
  assert.match((await s.report('account')).text, /授权已完成.*\/new/)
  assert.equal((await s.submit({ text: '/plan', clientMessageId: 'mode' })).accepted, false)
  assert.match((await s.submit({ text: 'hello', clientMessageId: 'work' })).reason, /\/new/)
  await assert.rejects(s.reconnect([], false), /\/new/)
})

test('successful first login keeps the placeholder and gives the host new-session instructions', async t => {
  process.env.AGY_FIXTURE_SIGNIN = '1'
  t.after(() => { delete process.env.AGY_FIXTURE_SIGNIN })
  const s = await start(t)
  const prompt = observe(s, 'question.request')
  const signingIn = s.capabilities.auth.login()
  s.capabilities.questions.respond((await prompt).request.requestId, { answers: [{ selected: [], custom: 'fixture-code' }] })
  await signingIn
  assert.match((await s.capabilities.auth.status()).lines[0], /已登录.*\/new/)
  assert.match((await s.submit({ text: 'hello', clientMessageId: 'early' })).reason, /已登录.*\/new/)
})

test('a failed native callback closes the code field, reports failure and leaves the original connection usable', async t => {
  process.env.AGY_FIXTURE_CALLBACK = 'failed'
  t.after(() => { delete process.env.AGY_FIXTURE_CALLBACK })
  const s = await start(t)
  const previous = s.rpc
  const notice = observe(s, 'notice', e => e.level === 'error')
  await s.capabilities.auth.login()
  assert.match((await notice).text, /重新运行 \/login/)
  assert.equal(s.rpc, previous)
  assert.equal(s.panels.pending.size, 0)
  assert.ok((await s.submit({ text: 'hello', clientMessageId: 'same' })).accepted)
  await s.active
})

test('percent-encoded non-ASCII workspaces decode in catalog listings and resume without ENOENT', async t => {
  await start(t)
  const root = await mkdtemp(join(tmpdir(), 'agy-cjk-'))
  const chineseDir = join(root, '计算机安全paper02')
  await mkdir(chineseDir, { recursive: true })
  t.after(async () => {
    delete process.env.AGY_FIXTURE_WORKSPACE
    delete process.env.AGY_FIXTURE_STRICT_LIST
    await rm(root, { recursive: true, force: true })
  })
  process.env.AGY_FIXTURE_WORKSPACE = encodeURI(chineseDir)
  process.env.AGY_FIXTURE_STRICT_LIST = '1'
  const all = await backend.catalog.list({ allProjects: true })
  assert.equal(all[0].cwd, chineseDir)
  const scoped = await backend.catalog.list({ cwd: chineseDir })
  assert.deepEqual(scoped.map(s => [s.id, s.cwd]), [['fixture-session', chineseDir]])
  const resumed = await backend.open({ kind: 'resume', sessionId: 'fixture-session' }, { cwd: process.cwd() })
  t.after(() => resumed.dispose())
  assert.equal(resumed.cwd, chineseDir)
  assert.equal(resumed.status, 'idle')
})

test('host paths stay literal and agy catalog paths are decoded only once', async t => {
  await start(t)
  const root = await mkdtemp(join(tmpdir(), 'agy-percent-'))
  const dirs = [join(root, 'team docs'), join(root, 'team%20docs')]
  t.after(async () => {
    delete process.env.AGY_FIXTURE_WORKSPACE
    await rm(root, { recursive: true, force: true })
  })
  for (const cwd of dirs) await mkdir(cwd)
  for (const cwd of dirs) {
    process.env.AGY_FIXTURE_WORKSPACE = encodeURI(cwd)
    const rows = await backend.catalog.list({ cwd })
    assert.deepEqual(rows.map(row => row.cwd), [cwd])
    assert.deepEqual(await backend.catalog.list({ cwd: dirs.find(dir => dir !== cwd) }), [])
    for (const target of [{ kind: 'create', cwd }, { kind: 'resume', sessionId: 'fixture-session', cwd }]) {
      const session = await backend.open(target, { cwd: root })
      try { assert.equal(session.cwd, cwd) } finally { await session.dispose() }
    }
  }
})

test('a missing workspace requires confirmation before loading history or running tools', async t => {
  await start(t)
  const dir = await mkdtemp(join(tmpdir(), 'agy-relocate-'))
  const missing = join(dir, 'old')
  const log = join(dir, 'rpc')
  process.env.AGY_FIXTURE_WORKSPACE = missing
  process.env.AGY_FIXTURE_RPC_LOG = log
  t.after(async () => {
    delete process.env.AGY_FIXTURE_WORKSPACE
    delete process.env.AGY_FIXTURE_RPC_LOG
    await rm(dir, { recursive: true, force: true })
  })
  const s = await backend.open({ kind: 'resume', sessionId: 'fixture-session' }, { cwd: process.cwd() })
  t.after(() => s.dispose())
  const answer = (event, a) => s.capabilities.questions.respond(event.request.requestId, { answers: [a] })
  const first = await observe(s, 'question.request')
  assert.ok(first.request.questions[0].detail.includes(missing))
  const cancelled = observe(s, 'notice')
  answer(first, { selected: ['取消'] })
  await cancelled
  assert.equal((await s.submit({ text: 'write something' })).accepted, false)
  assert.doesNotMatch(await readFile(log, 'utf8'), /session\/(load|prompt)/)
  const retry = observe(s, 'question.request')
  await s.submit({ text: '/workspace' })
  const input = observe(s, 'question.request')
  answer(await retry, { selected: ['输入其他目录'] })
  const confirm = observe(s, 'question.request', e => e.request.questions[0].question.includes('运行工具'))
  answer(await input, { custom: dir })
  const last = await confirm
  assert.equal(last.request.questions[0].detail, dir)
  const ready = observe(s, 'session.ready')
  answer(last, { selected: ['确认恢复'] })
  await ready
  assert.equal(s.cwd, dir)
  assert.ok((await readFile(log, 'utf8')).split('\n').filter(Boolean).map(JSON.parse).some(c => c.cwd === dir && c.method === 'session/load'))
})

test('model, reasoning effort, and permission mode persist across restarts without persisting temporary plan mode', async t => {
  await start(t)
  const dataDir = await mkdtemp(join(tmpdir(), 'agy-prefs-'))
  const fixtureConfig = [
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'claude-sonnet', name: 'Claude Sonnet' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }, { value: 'medium', name: 'Medium' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'yolo', name: 'Yolo' }, { value: 'plan', name: 'Plan' }] },
  ]
  process.env.AGY_FIXTURE_CONFIG = JSON.stringify(fixtureConfig)
  t.after(async () => {
    delete process.env.AGY_FIXTURE_CONFIG
    await rm(dataDir, { recursive: true, force: true })
  })
  const host = { cwd: process.cwd(), dataDir }
  const first = await backend.open({ kind: 'create', cwd: process.cwd() }, host)
  try {
    assert.equal(first.capabilities.models.current().model, 'gemini-4-neon')
    assert.equal(first.capabilities.effort.current(), 'high')
    assert.equal(first.capabilities.modes.current(), 'default')
    await first.capabilities.models.set({ model: 'claude-sonnet' })
    await first.capabilities.effort.set('medium')
    await first.capabilities.modes.set('yolo')
    // Temporary plan mode must not overwrite the saved permission mode, and /plan off restores yolo.
    await first.capabilities.modes.set('plan')
    assert.deepEqual(first.capabilities.modes.cycle().map(o => o.id), ['yolo', 'plan'])
    await first.submit({ text: '/plan off', clientMessageId: 'plan-off' })
    assert.equal(first.capabilities.modes.current(), 'yolo')
    await first.capabilities.modes.set('plan')
  } finally { await first.dispose() }

  // Restart with a fresh create session and a resumed session: both restore claude-sonnet / medium / yolo.
  for (const target of [{ kind: 'create', cwd: process.cwd() }, { kind: 'resume', sessionId: 'fixture-session', cwd: process.cwd() }]) {
    const reopened = await backend.open(target, host)
    try {
      assert.equal(reopened.capabilities.models.current().model, 'claude-sonnet')
      assert.equal(reopened.capabilities.effort.current(), 'medium')
      assert.equal(reopened.capabilities.modes.current(), 'yolo')
      const ready = (await reopened.history()).find(e => e.type === 'session.ready')
      assert.equal(ready.model, 'claude-sonnet')
      assert.equal(ready.effort, 'medium')
      assert.equal(ready.permissionMode, 'yolo')
    } finally { await reopened.dispose() }
  }

  // Unavailable saved options are ignored gracefully without failing open.
  await writeFile(join(dataDir, 'prefs.json'), JSON.stringify({ model: 'removed-model', effort: 'removed', mode: 'removed' }))
  const fallback = await backend.open({ kind: 'create', cwd: process.cwd() }, host)
  try {
    assert.equal(fallback.capabilities.models.current().model, 'gemini-4-neon')
    assert.equal(fallback.capabilities.effort.current(), 'high')
    assert.equal(fallback.capabilities.modes.current(), 'default')
  } finally { await fallback.dispose() }

  // Legacy last-session file is still readable and cleared on forget().
  await rm(join(dataDir, 'prefs.json'), { force: true })
  await writeFile(join(dataDir, 'last-session'), 'legacy-id\n')
  const sessionPrefs = backend.launch.sessionPrefs(host)
  assert.equal(sessionPrefs.lastSession(), 'legacy-id')
  sessionPrefs.forget('legacy-id')
  assert.equal(sessionPrefs.lastSession(), undefined)
})

test('tool call and result presentations use short names and structured cards without giant blank headers', async t => {
  const s = await start(t)
  const longCmd = 'node -e "const fs = require(\'node:fs\'); console.log(' + 'x'.repeat(180) + ')"\nsecond line'
  s.update({ sessionUpdate: 'tool_call', toolCallId: 'exec-1', kind: 'execute', title: longCmd, rawInput: { CommandLine: longCmd }, status: 'in_progress' })
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done output' } }] })

  const insideFile = join(process.cwd(), 'session.js')
  s.update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read', name: 'read_file', title: 'File ' + insideFile, rawInput: { Path: insideFile }, status: 'in_progress' })
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'line1\nline2' } }] })

  s.update({ sessionUpdate: 'tool_call', toolCallId: 'fail-1', kind: 'other', name: 'custom_tool', title: 'Run custom', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'boom' } }] })

  const events = await s.history()
  const execCall = events.find(e => e.type === 'tool.call' && e.callId === 'exec-1')
  const execResult = events.find(e => e.type === 'tool.result' && e.callId === 'exec-1')
  assert.equal(execCall.name, 'bash')
  assert.equal(execCall.presentation.card, 'terminal')
  assert.equal(execCall.presentation.displayKey, 'tool-name-bash')
  assert.ok(!execCall.presentation.title.includes('\n'))
  assert.equal(execResult.presentation.card, 'terminal')
  assert.equal(execResult.presentation.output, 'done output')
  assert.equal(execResult.presentation.title, undefined)

  const readCall = events.find(e => e.type === 'tool.call' && e.callId === 'read-1')
  const readResult = events.find(e => e.type === 'tool.result' && e.callId === 'read-1')
  assert.equal(readCall.name, 'read')
  assert.equal(readCall.presentation.card, 'generic')
  assert.equal(readCall.presentation.title, 'Read session.js')
  assert.equal(readResult.presentation.card, 'read')
  assert.equal(readResult.presentation.path, insideFile)

  const failResult = events.find(e => e.type === 'tool.result' && e.callId === 'fail-1')
  assert.equal(failResult.isError, true)
  assert.equal(failResult.errorText, 'boom')
})

test('steer stays pending until confirmed and Esc interrupt does not deadlock on a hung steer RPC', async t => {
  const s = await start(t)
  const pendingEvents = []
  s.subscribe(events => {
    for (const e of events) if (e.type === 'pending.changed') pendingEvents.push(e)
  })
  await s.submit({ text: 'wait', clientMessageId: 'turn-1' })
  await s.submit({ text: 'steer-hang', clientMessageId: 'steer-1' }, 'steer')
  // Steer must remain visible in pending (not prematurely claimed) so the UI shows a queued indicator.
  assert.ok(pendingEvents.some(e => e.items?.some(i => i.id === 'steer-1' && i.placement === 'steer')))
  assert.ok(!pendingEvents.some(e => e.claimed?.includes('steer-1')))
  assert.equal((await s.history()).filter(e => e.type === 'user.message').length, 1)

  // Esc with pending message sends cancel('interrupt'): discards backend copy cleanly without hanging.
  const receipt = await s.cancel('interrupt')
  assert.deepEqual(receipt, { outcome: 'confirmed', stillQueued: [] })
  assert.equal(s.status, 'idle')
  assert.ok(pendingEvents.some(e => e.discarded?.includes('steer-1')))
})

test('busy steer falls back between earlier and later followups in submission order', async t => {
  const s = await start(t)
  await s.submit({ text: 'wait', clientMessageId: 'primary' })
  const fallback = observe(s, 'notice', e => e.level === 'info')
  await s.submit({ text: 'before', clientMessageId: 'before' }, 'followup')
  await s.submit({ text: 'steer-fail', clientMessageId: 'steer' }, 'steer')
  await s.submit({ text: 'after', clientMessageId: 'after' }, 'followup')
  await fallback
  const done = observe(s, 'turn.end', e => e.turn === 4)
  await s.cancel('user')
  await done
  assert.deepEqual((await s.history()).filter(e => e.type === 'user.message').map(e => e.id),
    ['primary', 'before', 'steer', 'after'])
})

test('user cancel preserves an unclaimed steer as the next turn, and a failed steer falls back to the queue', async t => {
  const s = await start(t)
  await s.submit({ text: 'wait', clientMessageId: 't1' })
  const notice = observe(s, 'notice', e => e.level === 'info')
  await s.submit({ text: 'steer-fail', clientMessageId: 's-fail' }, 'steer')
  await notice
  const secondEnd = observe(s, 'turn.end', e => e.turn === 2)
  assert.equal((await s.cancel('user')).outcome, 'confirmed')
  await secondEnd
  assert.equal(s.status, 'idle')

  // Unclaimed hung steer survives cancel('user') by moving to the next turn instead of deadlocking.
  await s.submit({ text: 'wait', clientMessageId: 't3' })
  await s.submit({ text: 'steer-hang', clientMessageId: 's-hang' }, 'steer')
  const fourthStart = observe(s, 'turn.start', e => e.turn === 4 && e.userMessageId === 's-hang')
  assert.equal((await s.cancel('user')).outcome, 'confirmed')
  await fourthStart
  await s.cancel('interrupt')

  // When a steer succeeds mid-turn, it is claimed and emitted as a user message.
  await s.submit({ text: 'wait', clientMessageId: 't5' })
  const claimed = observe(s, 'pending.changed', e => e.claimed?.includes('s-ok'))
  await s.submit({ text: 'steer-ok', clientMessageId: 's-ok' }, 'steer')
  await claimed
  assert.ok((await s.history()).some(e => e.type === 'user.message' && e.id === 's-ok'))
  assert.equal((await s.cancel('user')).outcome, 'confirmed')
})

test('full-access mode restarts agy with --dangerously-skip-permissions, persists across restarts, and stays out of Shift+Tab by default', async t => {
  await start(t)
  const dir = await mkdtemp(join(tmpdir(), 'agy-full-access-'))
  const log = join(dir, 'rpc-log')
  const fixtureConfig = [
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { id: 'mode', currentValue: 'default', options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ] },
  ]
  process.env.AGY_FIXTURE_CONFIG = JSON.stringify(fixtureConfig)
  process.env.AGY_FIXTURE_RPC_LOG = log
  t.after(async () => {
    delete process.env.AGY_FIXTURE_CONFIG
    delete process.env.AGY_FIXTURE_RPC_LOG
    await rm(dir, { recursive: true, force: true })
  })
  const host = { cwd: process.cwd(), dataDir: dir }
  const readLog = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))

  // 1. Default session exposes full-access in /permission list, but Shift+Tab cycle excludes it.
  await writeFile(log, '')
  const first = await backend.open({ kind: 'create', cwd: process.cwd() }, host)
  try {
    assert.deepEqual(first.capabilities.modes.list().map(o => o.id), ['default', 'accept-edits', 'auto', 'full-access', 'plan'])
    assert.deepEqual(first.capabilities.modes.cycle().map(o => o.id), ['default', 'plan'])
    assert.equal(first.capabilities.modes.current(), 'default')
    assert.equal((await readLog()).at(-1).skipPermissions, false)

    // Cannot toggle full-access while a turn is running.
    await first.submit({ text: 'wait', clientMessageId: 'busy' })
    await assert.rejects(first.capabilities.modes.set('full-access'), /结束当前回合/)
    await first.cancel('user')

    // 2. Selecting full-access reconnects agy acp with --dangerously-skip-permissions on the same session ID.
    await writeFile(log, '')
    await first.capabilities.modes.set('full-access')
    assert.equal(first.capabilities.modes.current(), 'full-access')
    assert.deepEqual(first.capabilities.modes.cycle().map(o => o.id), ['full-access', 'plan'])
    assert.ok(first.capabilities.diagnostics.lines().some(l => l.includes('--dangerously-skip-permissions')))
    const enterCalls = await readLog()
    assert.ok(enterCalls.some(c => c.method === 'session/load' && c.skipPermissions === true))

    // 3. Entering and leaving /plan from full-access stays on the same process without respawning.
    await writeFile(log, '')
    await first.capabilities.modes.set('plan')
    assert.equal(first.capabilities.modes.current(), 'plan')
    await first.submit({ text: '/plan off', clientMessageId: 'plan-off' })
    assert.equal(first.capabilities.modes.current(), 'full-access')
    const planCalls = await readLog()
    assert.ok(!planCalls.some(c => c.method === 'initialize'))
  } finally { await first.dispose() }

  // 4. Restarting with persisted full-access launches directly with --dangerously-skip-permissions.
  await writeFile(log, '')
  const restarted = await backend.open({ kind: 'create', cwd: process.cwd() }, host)
  try {
    assert.equal(restarted.capabilities.modes.current(), 'full-access')
    const ready = (await restarted.history()).find(e => e.type === 'session.ready')
    assert.equal(ready.permissionMode, 'full-access')
    const bootCalls = await readLog()
    assert.equal(new Set(bootCalls.map(c => c.pid)).size, 1)
    assert.ok(bootCalls.every(c => c.skipPermissions === true))

    // 5. Leaving full-access for auto reconnects WITHOUT --dangerously-skip-permissions and updates prefs.
    await writeFile(log, '')
    await restarted.capabilities.modes.set('auto')
    assert.equal(restarted.capabilities.modes.current(), 'auto')
    const exitCalls = await readLog()
    assert.ok(exitCalls.some(c => c.method === 'session/load' && c.skipPermissions === false))
    assert.ok(exitCalls.some(c => c.method === 'session/set_config_option' && c.configId === 'mode' && c.value === 'auto'))
  } finally { await restarted.dispose() }
})

test('assistant Markdown image embeds and image read_file results attach local TranscriptImage facades within session roots only', async t => {
  const previousHome = process.env.HOME
  const sandbox = await mkdtemp(join(tmpdir(), 'agy-images-'))
  const fakeHome = join(sandbox, 'home')
  const workspace = join(sandbox, 'workspace')
  const outside = join(sandbox, 'outside')
  const brainDir = join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'fixture-session', 'scratch')
  const otherBrainDir = join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'other-session')
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(outside, { recursive: true }),
    mkdir(brainDir, { recursive: true }),
    mkdir(otherBrainDir, { recursive: true }),
  ])
  process.env.HOME = fakeHome
  process.env.ANTIGRAVITY_EXECUTABLE = fileURLToPath(new URL('./agent.mjs', import.meta.url))
  t.after(async () => {
    process.env.HOME = previousHome
    await rm(sandbox, { recursive: true, force: true })
  })

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const brainPng = join(brainDir, 'style_A.png')
  const workspacePng = join(workspace, '示例图.png')
  const outsidePng = join(outside, 'secret.png')
  const otherBrainPng = join(otherBrainDir, 'foreign.png')
  const fakePng = join(workspace, 'not-an-image.png')
  const escapedLink = join(workspace, 'escape.png')
  await Promise.all([
    writeFile(brainPng, png),
    writeFile(workspacePng, png),
    writeFile(outsidePng, png),
    writeFile(otherBrainPng, png),
    writeFile(fakePng, 'plain text pretending to be png'),
  ])
  await symlink(outsidePng, escapedLink)

  const s = await backend.open({ kind: 'create', cwd: workspace }, { cwd: workspace })
  t.after(() => s.dispose())

  const reply = [
    '直接看下面风格：',
    `![风格 A：Windows Terminal](${pathToFileURL(brainPng).href})`,
    `![重复引用](${pathToFileURL(brainPng).href})`,
    '![工作区中文图](示例图.png)',
    `![外部文件](${pathToFileURL(outsidePng).href})`,
    `![其他会话](${pathToFileURL(otherBrainPng).href})`,
    '![符号链接越界](escape.png)',
    '![伪造图片](not-an-image.png)',
    '![远程图片](https://example.com/a.png)',
    '`![行内代码](示例图.png)`',
    '```md',
    `![代码块内](${pathToFileURL(brainPng).href})`,
    '```',
    `[普通链接不是内嵌图](${pathToFileURL(workspacePng).href})`,
  ].join('\n')
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } })
  s.flush()

  // read_file on a local image attaches a tool.result image; out-of-scope read_file does not.
  s.update({ sessionUpdate: 'tool_call', toolCallId: 'read-img', kind: 'read', name: 'read_file', title: 'File ' + brainPng, rawInput: { Path: brainPng }, status: 'in_progress' })
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-img', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Showing binary file of type image/png' } }] })

  s.update({ sessionUpdate: 'tool_call', toolCallId: 'read-outside', kind: 'read', name: 'read_file', title: 'File ' + outsidePng, rawInput: { Path: outsidePng }, status: 'in_progress' })
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-outside', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Showing binary file of type image/png' } }] })

  const events = await s.history()
  const assistant = events.find(e => e.type === 'assistant.message')
  assert.equal(assistant.images.length, 2)
  assert.equal(assistant.images[0].name, '风格 A：Windows Terminal')
  assert.equal(assistant.images[0].mediaType, 'image/png')
  assert.equal(assistant.images[0].width, 1)
  assert.equal(assistant.images[0].height, 1)
  assert.deepEqual(Buffer.from(await assistant.images[0].read()), png)
  assert.equal(assistant.images[1].name, '工作区中文图')
  assert.equal(assistant.images[1].path, workspacePng)

  const readImgResult = events.find(e => e.type === 'tool.result' && e.callId === 'read-img')
  assert.equal(readImgResult.images.length, 1)
  assert.equal(readImgResult.images[0].path, brainPng)
  assert.deepEqual(Buffer.from(await readImgResult.images[0].read()), png)

  const readOutsideResult = events.find(e => e.type === 'tool.result' && e.callId === 'read-outside')
  assert.equal(readOutsideResult.images, undefined)
})

test('local image attachments use content-hashed IDs, detected mediaType, version-checked reads, and ignore indented code examples', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agy-image-review-'))
  process.env.ANTIGRAVITY_EXECUTABLE = fileURLToPath(new URL('./agent.mjs', import.meta.url))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  // 1x1 PNG (68 bytes) and 1x1 GIF (42 bytes).
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const target = join(workspace, 'preview.png')
  await writeFile(target, png)

  const s = await backend.open({ kind: 'create', cwd: workspace }, { cwd: workspace })
  t.after(() => s.dispose())

  // Four-space and tab indented Markdown examples (including right after a heading),
  // tilde fences inside blockquotes, and `>` lines inside fenced code blocks must not attach images.
  const docsExample = [
    '# Markdown 写法示例',
    '    ![after-heading](preview.png)',
    '',
    '    ![example](preview.png)',
    '\t![tab-example](preview.png)',
    '',
    '> ~~~md',
    '> ![quoted-fence](preview.png)',
    '> ~~~',
    '',
    '~~~md',
    '> ![](preview.png)',
    '~~~',
  ].join('\n')
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: docsExample } })
  s.flush()

  // A `>` line inside a fenced code block must not break fence closing and swallow a real image after it.
  const fenceThenReal = [
    '~~~md',
    '> example',
    '~~~',
    '![after-quoted-code](preview.png)',
  ].join('\n')
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fenceThenReal } })
  s.flush()

  // Repeated references to the same image in one message deduplicate before hashing
  // (also verify real image inside a blockquote outside a fence still renders).
  const repeated = Array.from({ length: 20 }, (_, i) => `![dup-${i}](preview.png)`).join('\n') + '\n> ![quoted-real](preview.png)'
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: repeated } })
  s.flush()
  await writeFile(target, gif)
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '![v2](preview.png)' } })
  s.flush()

  // Duplicate ACP resource_link entries in both assistant chunks and tool results deduplicate
  // before hashing/reading, keeping a single attachment.
  const targetUri = pathToFileURL(target).href
  for (let i = 0; i < 5; i++) {
    s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', name: 'link-' + i, uri: targetUri } })
  }
  s.flush()
  s.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'dup-links',
    kind: 'other',
    name: 'image_tool',
    status: 'completed',
    content: Array.from({ length: 5 }, (_, i) => ({ type: 'content', content: { type: 'resource_link', name: 'tool-link-' + i, uri: targetUri } })),
  })

  const history = await s.history()
  const replies = history.filter(e => e.type === 'assistant.message')
  assert.equal(replies[0].images, undefined)
  assert.equal(replies[1].images.length, 1)
  assert.equal(replies[1].images[0].name, 'after-quoted-code')
  assert.equal(replies[2].images.length, 1)
  const [v1] = replies[2].images
  const [v2] = replies[3].images
  assert.notEqual(v1.id, v2.id)
  assert.equal(v1.mediaType, 'image/png')
  assert.equal(v1.bytes, png.length)
  assert.equal(v2.mediaType, 'image/gif')
  assert.equal(v2.bytes, gif.length)
  // v1 detects that the underlying file was overwritten; v2 reads the exact current bytes.
  await assert.rejects(v1.read(), /changed since it was recorded/)
  assert.deepEqual(Buffer.from(await v2.read()), gif)
  assert.equal(replies[4].images.length, 1)
  assert.equal(replies[4].images[0].name, 'link-0')
  const dupLinkTool = history.find(e => e.type === 'tool.result' && e.callId === 'dup-links')
  assert.equal(dupLinkTool.images.length, 1)
  assert.equal(dupLinkTool.images[0].name, 'tool-link-0')

  // Distinct resource_link images stop loading after the 8-image cap (never hashing images 9..12).
  const cappedFiles = []
  for (let i = 0; i < 12; i++) {
    const p = join(workspace, `cap-${i}.png`)
    await writeFile(p, png)
    cappedFiles.push(p)
  }
  for (let i = 0; i < cappedFiles.length; i++) {
    s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', name: 'cap-' + i, uri: pathToFileURL(cappedFiles[i]).href } })
  }
  assert.equal(s.replyImagePaths.size, 8)
  s.flush()
  const cappedReply = (await s.history()).filter(e => e.type === 'assistant.message').at(-1)
  assert.equal(cappedReply.images.length, 8)

  // Replacing a parent directory with a symlink pointing outside the workspace
  // is rejected by handle verification even if the symlink target has matching bytes.
  const subDir = join(workspace, 'sub')
  const outsideDir = await mkdtemp(join(tmpdir(), 'agy-outside-dir-'))
  t.after(async () => { await rm(outsideDir, { recursive: true, force: true }) })
  await mkdir(subDir, { recursive: true })
  await writeFile(join(subDir, 'pic.png'), png)
  await writeFile(join(outsideDir, 'pic.png'), png)
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '![sub](sub/pic.png)' } })
  s.flush()
  const subImage = (await s.history()).filter(e => e.type === 'assistant.message').at(-1).images[0]
  await rm(subDir, { recursive: true, force: true })
  await symlink(outsideDir, subDir)
  await assert.rejects(subImage.read(), /outside session roots/)
})

test('edit diffs emit compact unified patches so SplitDiffView does not duplicate unchanged file tops', async t => {
  const s = await start(t)
  const before = Array.from({ length: 400 }, (_, i) => `const line_${i + 1} = ${i + 1}`).join('\n') + '\n'
  const after = before.replace('const line_250 = 250', 'const line_250 = 999')

  s.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'edit-1',
    kind: 'edit',
    name: 'edit_file',
    title: 'Edit session.js',
    status: 'in_progress',
  })
  s.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'edit-1',
    status: 'completed',
    content: [{ type: 'diff', path: join(s.cwd, 'session.js'), oldText: before, newText: after }],
  })
  s.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'write-1',
    kind: 'edit',
    name: 'write_file',
    title: 'Write added.js',
    status: 'completed',
    content: [{ type: 'diff', path: join(s.cwd, 'added.js'), oldText: null, newText: 'export const x = 1\n' }],
  })

  const events = await s.history()
  const editResult = events.find(e => e.type === 'tool.result' && e.callId === 'edit-1')
  assert.equal(editResult.presentation.card, 'diff')
  assert.equal(editResult.presentation.displayKey, 'tool-name-edit')
  assert.equal(editResult.presentation.title, 'Edit session.js')
  assert.equal(editResult.presentation.diffs.length, 1)
  assert.equal(editResult.presentation.diffs[0].change, 'update')
  assert.equal('oldText' in editResult.presentation.diffs[0], false)
  assert.match(editResult.presentation.diffs[0].patch, /^@@ -247,7 \+247,7 @@/)
  assert.ok(editResult.presentation.diffs[0].patch.includes('-const line_250 = 250\n+const line_250 = 999'))
  assert.ok(!editResult.presentation.diffs[0].patch.includes('line_1 = 1'))

  const writeResult = events.find(e => e.type === 'tool.result' && e.callId === 'write-1')
  assert.equal(writeResult.presentation.displayKey, 'tool-name-write')
  assert.equal(writeResult.presentation.title, 'Write added.js')
  assert.equal(writeResult.presentation.diffs[0].oldText, null)
  assert.equal(writeResult.presentation.diffs[0].newStart, 1)

  const diffReport = (await s.report('diff')).text
  assert.match(diffReport, /@@ -247,7 \+247,7 @@/)
  assert.ok(!diffReport.includes('undefined'))
})

test('steer handoff keeps the turn active across multiple steers, propagates handed-off errors, and preserves unconfirmed cancel tracking', async t => {
  const s = await start(t)
  const pendingEvents = []
  s.subscribe(events => {
    for (const e of events) if (e.type === 'pending.changed') pendingEvents.push(e)
  })

  // 1. Start a tool-running turn, send two steers (handoff chain) plus one followup.
  const toolStarted = observe(s, 'tool.call', e => e.callId === 'step-1')
  await s.submit({ text: 'step-tool', clientMessageId: 't1' })
  await toolStarted
  await s.submit({ text: 'steer-handoff-1', clientMessageId: 'st-1' }, 'steer')
  await new Promise(r => setTimeout(r, 30))
  // Turn must STILL be running after prompt1 handed off to st-1.
  assert.equal(s.status, 'running')
  await s.submit({ text: 'steer-handoff-finish', clientMessageId: 'st-2' }, 'steer')
  await s.submit({ text: 'followup-after-steer', clientMessageId: 'fu-1' }, 'followup')

  const turn1End = observe(s, 'turn.end', e => e.turn === 1)
  const turn2End = observe(s, 'turn.end', e => e.turn === 2)
  const end1 = await turn1End
  assert.equal(end1.reason.kind, 'completed')
  assert.equal(end1.usage?.output, 12)
  await turn2End
  assert.equal(s.status, 'idle')

  // Neither steer was dropped; both were claimed in order AFTER tool.result and BEFORE assistant reply.
  assert.ok(!pendingEvents.some(e => e.dropped?.length))
  const history = await s.history()
  const turn1Events = history.filter(e => e.turn === 1)
  const idxToolRes = turn1Events.findIndex(e => e.type === 'tool.result' && e.callId === 'step-1')
  const idxSt1 = turn1Events.findIndex(e => e.type === 'user.message' && e.id === 'st-1')
  const idxSt2 = turn1Events.findIndex(e => e.type === 'user.message' && e.id === 'st-2')
  const idxReply = turn1Events.findIndex(e => e.type === 'assistant.message' && e.blocks?.[0]?.text === 'HANDOFF_REPLY')
  assert.ok(idxToolRes >= 0 && idxSt1 > idxToolRes && idxSt2 > idxSt1 && idxReply > idxSt2)
  assert.ok(history.some(e => e.type === 'user.message' && e.turn === 2 && e.id === 'fu-1'))

  // 2. Handed-off steer streams partial text (already claimed) and then fails:
  //    turn.end MUST report error (not completed), and the claimed steer MUST NOT be resent.
  const turn3End = observe(s, 'turn.end', e => e.turn === 3)
  await s.submit({ text: 'wait', clientMessageId: 't3' })
  await s.submit({ text: 'steer-handoff-partial-error', clientMessageId: 'st-err' }, 'steer')
  const end3 = await turn3End
  assert.equal(end3.reason.kind, 'error')
  assert.match(end3.reason.message, /connection interrupted/)
  assert.equal(s.status, 'idle')
  assert.equal(s.queue.length, 0)
  const turn3History = (await s.history()).filter(e => e.turn === 3)
  assert.equal(turn3History.filter(e => e.type === 'user.message' && e.id === 'st-err').length, 1)
  assert.ok(turn3History.some(e => e.type === 'assistant.message' && e.blocks?.[0]?.text === 'PARTIAL_TEXT'))
  assert.equal((await s.history()).filter(e => e.turn === 4).length, 0)

  // 3. Cancelling a handed-off steer that takes longer than cancelTimeoutMs:
  //    cancel() MUST return outcome: 'unknown' while keeping tracking alive, and
  //    once the steer finally returns cancelled, turn.end records interrupted (not completed).
  s.cancelTimeoutMs = 120
  await s.submit({ text: 'wait', clientMessageId: 't4' })
  await s.submit({ text: 'steer-handoff-slow-cancel', clientMessageId: 'st-slow' }, 'steer')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(s.status, 'running')
  const turn4End = observe(s, 'turn.end', e => e.turn === 4)
  const receipt = await s.cancel('interrupt')
  assert.equal(receipt.outcome, 'unknown')
  assert.equal(s.status, 'running')
  const end4 = await turn4End
  assert.equal(end4.reason.kind, 'interrupted')
  assert.equal(s.status, 'idle')

  // 4. First steer owns the turn and is streaming; a second steer arrives, first steer
  //    emits another chunk, second steer is rejected with busy, then first steer finishes.
  //    Second steer MUST NOT be prematurely claimed into turn 5; it falls back to turn 6.
  const part1Seen = observe(s, 'assistant.delta', e => e.delta?.text === 'STREAM_PART_1')
  const notice = observe(s, 'notice', e => e.level === 'info')
  const turn5End = observe(s, 'turn.end', e => e.turn === 5)
  const turn6End = observe(s, 'turn.end', e => e.turn === 6)
  await s.submit({ text: 'wait', clientMessageId: 't5' })
  await s.submit({ text: 'steer-handoff-streaming', clientMessageId: 'st-owner' }, 'steer')
  await part1Seen
  await s.submit({ text: 'steer-reject-after-chunk', clientMessageId: 'st-rejected' }, 'steer')
  await notice
  const end5 = await turn5End
  assert.equal(end5.reason.kind, 'completed')
  const end6 = await turn6End
  assert.equal(end6.reason.kind, 'completed')
  assert.equal(s.status, 'idle')

  const allHistory = await s.history()
  const turn5Users = allHistory.filter(e => e.turn === 5 && e.type === 'user.message').map(e => e.id)
  const turn6Users = allHistory.filter(e => e.turn === 6 && e.type === 'user.message').map(e => e.id)
  assert.deepEqual(turn5Users, ['t5', 'st-owner'])
  assert.deepEqual(turn6Users, ['st-rejected'])

  // 5. Slow-image steer A followed immediately by plain-text steer B:
  //    B must wait until A dispatches its RPC so wire order stays A -> B.
  //    5a: A takes ownership, B is rejected with busy (falls back to turn 8),
  //        A streams partial output and fails -> turn 7 ends error and A is NEVER resent.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  let slowImageReads = 0
  const slowImage = {
    id: 'slow-steer-img',
    name: 'slow.png',
    mediaType: 'image/png',
    read: () => {
      slowImageReads++
      return new Promise(resolve => setTimeout(() => resolve(png), 80))
    },
  }
  const turn7End = observe(s, 'turn.end', e => e.turn === 7)
  const turn8End = observe(s, 'turn.end', e => e.turn === 8)
  await s.submit({ text: 'wait', clientMessageId: 't7' })
  await s.submit({ text: 'steer-handoff-partial-error', clientMessageId: 'st-img-a', images: [slowImage] }, 'steer')
  await s.submit({ text: 'steer-fail', clientMessageId: 'st-text-b' }, 'steer')
  const end7 = await turn7End
  assert.equal(end7.reason.kind, 'error')
  assert.match(end7.reason.message, /connection interrupted/)
  await turn8End
  assert.equal(s.status, 'idle')
  assert.equal(slowImageReads, 1)
  const postHistory = await s.history()
  assert.deepEqual(postHistory.filter(e => e.turn === 7 && e.type === 'user.message').map(e => e.id), ['t7', 'st-img-a'])
  assert.deepEqual(postHistory.filter(e => e.turn === 8 && e.type === 'user.message').map(e => e.id), ['st-text-b'])
  assert.equal(postHistory.filter(e => e.type === 'user.message' && e.id === 'st-img-a').length, 1)

  //    5b: Slow-image A hands off cleanly to immediate text B which then streams partial output and fails:
  //        A and B are dispatched and claimed in submission order A -> B, turn 9 ends error, neither is resent.
  let slowImageReadsB = 0
  const slowImageB = {
    id: 'slow-steer-img-2',
    name: 'slow2.png',
    mediaType: 'image/png',
    read: () => {
      slowImageReadsB++
      return new Promise(resolve => setTimeout(() => resolve(png), 80))
    },
  }
  const turn9End = observe(s, 'turn.end', e => e.turn === 9)
  await s.submit({ text: 'wait', clientMessageId: 't9' })
  await s.submit({ text: 'steer-handoff-1', clientMessageId: 'st-img-a2', images: [slowImageB] }, 'steer')
  await s.submit({ text: 'steer-handoff-partial-error', clientMessageId: 'st-text-b2' }, 'steer')
  const end9 = await turn9End
  assert.equal(end9.reason.kind, 'error')
  assert.match(end9.reason.message, /connection interrupted/)
  assert.equal(s.status, 'idle')
  assert.equal(s.queue.length, 0)
  assert.equal(slowImageReadsB, 1)
  const finalHistory = await s.history()
  assert.deepEqual(finalHistory.filter(e => e.turn === 9 && e.type === 'user.message').map(e => e.id), ['t9', 'st-img-a2', 'st-text-b2'])
  assert.equal(finalHistory.filter(e => e.turn === 10).length, 0)

  // 6. Primary prompt finishes while steer A is still blocked reading its image and
  //    steer B is waiting behind A (neither RPC sent yet). Pressing Esc MUST confirm
  //    cancellation and return to idle WITHOUT releasing A's image read, and neither
  //    A nor B may ever be sent (even if A's image read resolves later).
  const sentPrompts = []
  const origRequest = s.rpc.request.bind(s.rpc)
  s.rpc.request = (method, params, options) => {
    if (method === 'session/prompt') sentPrompts.push(params.prompt?.[0]?.text)
    return origRequest(method, params, options)
  }
  let releaseHungImage
  const hungImage = {
    id: 'hung-steer-img',
    name: 'hung.png',
    mediaType: 'image/png',
    // Deliberately ignore AbortSignal to verify cancellation does not depend on reader cooperation.
    read: () => new Promise(resolve => { releaseHungImage = () => resolve(png) }),
  }
  await s.submit({ text: 'slow-ok', clientMessageId: 't10' })
  await s.submit({ text: 'never-send-a', clientMessageId: 'st-hung-a', images: [hungImage] }, 'steer')
  await s.submit({ text: 'never-send-b', clientMessageId: 'st-hung-b' }, 'steer')
  // Wait for primary 'slow-ok' (40ms) to finish while A is still stuck in image.read().
  await new Promise(r => setTimeout(r, 80))
  assert.equal(s.status, 'running')
  const cancelReceipt = await s.cancel('interrupt')
  assert.deepEqual(cancelReceipt, { outcome: 'confirmed', stillQueued: [] })
  assert.equal(s.status, 'idle')
  assert.deepEqual(sentPrompts, ['slow-ok'])
  // Even after the blocked image read eventually resolves, A and B are never sent.
  releaseHungImage?.()
  await new Promise(r => setTimeout(r, 40))
  assert.deepEqual(sentPrompts, ['slow-ok'])

  // 7. Primary prompt already sent, user presses Esc, and agy returns -32000
  //    Authentication required: MUST report auth error & set authHint, NOT mask as interrupted.
  const turn11End = observe(s, 'turn.end', e => e.turn === 11)
  await s.submit({ text: 'wait-auth-error', clientMessageId: 't11' })
  const authCancelReceipt = await s.cancel('interrupt')
  assert.deepEqual(authCancelReceipt, { outcome: 'confirmed', stillQueued: [] })
  const end11 = await turn11End
  assert.equal(end11.reason.kind, 'error')
  assert.match(end11.reason.message, /\/login/)
  assert.match(s.authHint, /\/login/)
})

async function quotaSession(t) {
  const home = await mkdtemp(join(tmpdir(), 'acp-quota-'))
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(async () => { process.env.HOME = previous; await rm(home, { recursive: true, force: true }) })
  const dir = join(home, '.gemini', 'antigravity-cli')
  await mkdir(dir, { recursive: true })
  const token = join(dir, 'antigravity-oauth-token')
  await writeFile(token, 'test identity')
  const s = await start(t)
  const advertise = (description = 'Show session token usage and account quota') =>
    s.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage', description }] })
  const reply = (text = '### Session\n- Total tokens: 0\n\n### Quota\n- **Gemini**\n  - Week: 83% (resets 2026-12-27 13:11 CST)\n- **Other**\n  - Day: 0%') =>
    s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  return { s, token, advertise, reply }
}

test('cold ACP quota waits for discovery, preserves reset text and serializes the next prompt', async t => {
  const { s, advertise, reply } = await quotaSession(t)
  const request = s.rpc.request
  let finish, started
  const ready = new Promise(resolve => { started = resolve })
  const calls = []
  s.rpc.request = async (method, params, opts) => {
    if (method === 'session/prompt') {
      calls.push(params.prompt[0].text)
      if (calls.length === 1) {
        reply()
        return new Promise(resolve => { finish = resolve; started() })
      }
    }
    return request(method, params, opts)
  }
  const row = observe(s, 'user.message', e => e.source === 'command-output')
  const limit = observe(s, 'rate-limit')
  await s.submit({ text: '/usage', clientMessageId: 'first' })
  await new Promise(resolve => setTimeout(resolve, 30))
  advertise()
  await ready
  const end = observe(s, 'turn.end')
  const next = s.submit({ text: 'hello', clientMessageId: 'second' })
  assert.deepEqual(calls, ['/usage'])
  finish({ stopReason: 'end_turn' })
  assert.ok((await next).accepted)
  await end
  assert.match((await row).text, /83% · 2026-12-27 13:11 CST 重置/)
  assert.deepEqual((await limit).info.windows.map(w => w.utilization), [0.17, 1])
  assert.deepEqual(calls, ['/usage', 'hello'])
  const history = await s.history()
  assert.equal(history.filter(e => e.type === 'turn.start').length, 1)
  assert.ok(!JSON.stringify(history).includes('### Quota'))
})

test('workflow collisions, invalid ACP results and changed identity use verified headless quota', async t => {
  const { s, advertise, token, reply } = await quotaSession(t)
  let calls = 0
  s.rpc.request = async () => {
    calls++
    reply('### Session\n### Quota\n- **Group**\n  - Day: 101%')
    return { stopReason: 'end_turn' }
  }
  async function query() {
    const row = observe(s, 'user.message', e => e.source === 'command-output')
    await s.submit({ text: '/quota refresh', clientMessageId: 'refresh-' + calls })
    assert.match((await row).text, /75%/)
  }
  advertise('custom workflow')
  await query()
  assert.equal(calls, 0)
  advertise()
  await query()
  assert.equal(calls, 1)
  await writeFile(token, 'different identity')
  await query()
  assert.equal(calls, 1)
  assert.ok(!JSON.stringify(await s.history()).includes('101%'))
})

test('cancelling an ACP quota lookup keeps the slot until confirmation and drops late results', async t => {
  const { s, advertise, reply } = await quotaSession(t)
  advertise()
  const realRequest = s.rpc.request
  let started, finish, cancelled = 0
  const ready = new Promise(resolve => { started = resolve })
  s.rpc.request = () => new Promise(resolve => { finish = resolve; started() })
  s.rpc.notify = async method => { if (method === 'session/cancel') cancelled++ }
  await s.submit({ text: '/usage', clientMessageId: 'q' })
  await ready
  const pending = s.submit({ text: 'during', clientMessageId: 'cancelled' })
  await s.cancel('user')
  assert.equal(cancelled, 1)
  assert.ok(s.quotaRequest)
  reply()
  finish({ stopReason: 'cancelled' })
  assert.equal((await pending).accepted, false)
  assert.equal(s.lastQuota, undefined)
  assert.ok(!(await s.history()).some(e => e.source === 'command-output' || e.type === 'turn.start'))
  s.rpc.request = realRequest
  const end = observe(s, 'turn.end')
  assert.ok((await s.submit({ text: 'after', clientMessageId: 'next' })).accepted)
  await end
})
