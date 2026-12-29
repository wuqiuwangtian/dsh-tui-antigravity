import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { backend } from '../backend.js'
import { borrowCatalog, catalogLease, discardWarm, liveKey, prewarmMode } from '../prewarm.js'

function setup(t, extra = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-handoff-'))
  const config = join(cwd, '.gemini/antigravity-cli')
  mkdirSync(config, { recursive: true })
  const token = join(config, 'antigravity-oauth-token')
  writeFileSync(token, 'A')
  const log = join(cwd, 'calls')
  const env = {
    HOME: cwd, DSH_AGY_LIVE_CATALOG: '0', DSH_AGY_PREWARM: '1', AGY_FIXTURE_RPC_LOG: log, AGY_FIXTURE_IDENTITIES: token,
    ...extra,
    ANTIGRAVITY_EXECUTABLE: fileURLToPath(new URL('./agent.mjs', import.meta.url)),
  }
  const old = { ...process.env }
  Object.assign(process.env, env)
  t.after(() => {
    discardWarm()
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    rmSync(cwd, { recursive: true, force: true })
  })
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const open = async (target = { kind: 'create', cwd }, host = {}) => {
    const session = await backend.open(target, host)
    t.after(() => session.dispose())
    return session
  }
  return { cwd, config, token, calls, open }
}

test('catalog handoff rechecks the live catalog and forwards approvals and replies', async t => {
  const { cwd, calls, open } = setup(t)
  const [row] = await backend.catalog.list({ cwd })
  await backend.catalog.list({ cwd, allProjects: true })
  const session = await open({ kind: 'resume', cwd, sessionId: row.id })
  assert.deepEqual(calls().map(c => c.method), ['initialize', 'session/list', 'session/list', 'session/list', 'session/load'])
  assert.equal(new Set(calls().map(c => c.pid)).size, 1)
  const done = new Promise(resolve => session.subscribe(events => {
    for (const e of events) {
      if (e.type === 'permission.request') session.capabilities.permissions.respond(e.request.requestId, { kind: 'reject' })
      if (e.type === 'turn.end') resolve(e.reason.kind)
    }
  }))
  await session.submit({ text: 'edit', clientMessageId: 'approval' })
  assert.equal(await done, 'completed')
  assert.equal((await session.history()).find(e => e.type === 'assistant.message').blocks[0].text, 'no')
})

test('only one concurrent session can take the warm process', async t => {
  const { cwd, calls, open } = setup(t)
  await backend.catalog.list({ cwd })
  await Promise.all([open(), open()])
  const ids = calls().filter(c => c.method === 'session/new').map(c => c.pid)
  assert.equal(new Set(ids).size, 2)
  assert.ok(ids.includes(calls()[0].pid))
})

for (const change of ['account', 'settings', 'directory', 'full-access', 'disabled', 'missing credentials']) {
  test('do not hand off after ' + change, async t => {
    const { cwd, config, token, calls, open } = setup(t)
    if (change === 'missing credentials') rmSync(token)
    await backend.catalog.list({ cwd })
    const target = { kind: 'create', cwd }
    if (change === 'account') writeFileSync(token, 'B')
    if (change === 'settings') writeFileSync(join(config, 'settings.json'), '{}')
    if (change === 'directory') target.cwd = config
    if (change === 'full-access') writeFileSync(join(cwd, 'prefs.json'), '{"mode":"full-access"}')
    if (change === 'disabled') process.env.DSH_AGY_PREWARM = '0'
    const s = await open(target, { dataDir: cwd })
    const request = calls().find(c => c.method === 'session/new')
    assert.notEqual(request.pid, calls()[0].pid)
    assert.equal(request.skipPermissions, change === 'full-access')
    if (change === 'account') assert.equal(s.id, 'fixture-account-B')
  })
}

test('an idle connection does not delay process exit', t => {
  const { cwd } = setup(t)
  const script = 'import {backend} from ' + JSON.stringify(new URL('../backend.js', import.meta.url).href) +
    '; await backend.catalog.list({ cwd: process.cwd() })'
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, timeout: 4000, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
})

test('expiration closes an idle child and stale listings cannot replace a newer lease', t => {
  const { cwd } = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const closed = []
  const fake = name => ({ alive: () => true, setReferenced() {}, close: () => closed.push(name) })
  const old = catalogLease(cwd)
  const recent = catalogLease(cwd)
  recent.release(fake('recent'), true)
  old.release(fake('old'), true)
  assert.deepEqual(closed, ['old'])
  t.mock.timers.tick(15000)
  assert.deepEqual(closed, ['old', 'recent'])
  assert.equal(catalogLease(cwd).rpc, undefined)
})

test('a failed catalog callback cannot leave an eligible connection', async t => {
  const { cwd, calls, open } = setup(t)
  await assert.rejects(backend.catalog.list({ cwd }, () => { throw Error('listing cancelled') }), /listing cancelled/)
  await open()
  assert.notEqual(calls().at(-1).pid, calls()[0].pid)
})

function activeSetup(t, extra) {
  const fixture = setup(t, {
    DSH_AGY_PREWARM: 'active',
    AGY_FIXTURE_CONFIG: JSON.stringify([{ id: 'mode', currentValue: 'default',
      options: ['default', 'plan'].map(value => ({ value, name: value })) }]),
    ...extra,
  })
  const host = { dataDir: fixture.cwd }
  const prefs = join(host.dataDir, 'prefs.json')
  writeFileSync(prefs, '{"mode":"full-access"}')
  return { ...fixture, host, prefs }
}

test('active only hands off full access after explicit selection on the same profile', async t => {
  const { cwd, host, calls, open } = activeSetup(t)
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).skipPermissions, false)
  const first = await open(undefined, host)
  const [row] = await backend.catalog.list({ cwd })
  const query = calls().at(-1)
  assert.equal(query.skipPermissions, true)
  const next = await open({ kind: 'resume', cwd, sessionId: row.id }, host)
  assert.equal(next.currentMode(), 'full-access')
  assert.equal(calls().at(-1).pid, query.pid)
  await first.dispose()
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).skipPermissions, true)
  await next.capabilities.modes.set('default')
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).skipPermissions, false)
  await next.capabilities.modes.set('full-access')
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).skipPermissions, true)
})

for (const change of ['profile', 'preference', 'account', 'dispose', 'plan']) {
  test('active discards elevated candidate on change: ' + change, async t => {
    const { cwd, host, prefs, config, token, calls, open } = activeSetup(t)
    const first = await open(undefined, host)
    await backend.catalog.list({ cwd })
    const candidate = calls().at(-1)
    assert.equal(candidate.skipPermissions, true)
    if (change === 'profile') {
      host.dataDir = config
      writeFileSync(join(config, 'prefs.json'), '{"mode":"full-access"}')
    }
    if (change === 'preference') writeFileSync(prefs, '{"mode":"default"}')
    if (change === 'account') writeFileSync(token, 'B')
    if (change === 'dispose') await first.dispose()
    if (change === 'plan') await first.capabilities.modes.set('plan')
    const next = await open(undefined, host)
    assert.notEqual(calls().at(-1).pid, candidate.pid)
    assert.equal(calls().at(-1).skipPermissions, change !== 'preference')
    if (change === 'account') assert.equal(next.id, 'fixture-account-B')
  })
}

test('a stuck active probe never blocks direct create or receives user prompts', async t => {
  const { host, calls, open } = activeSetup(t, { AGY_FIXTURE_HANG_LIST: '1' })
  await open(undefined, host)
  for (let i = 0; i < 100 && !calls().some(c => c.method === 'session/list'); i++) await delay(40)
  const probe = calls().find(c => c.method === 'session/list')
  assert.ok(probe?.skipPermissions)
  await open(undefined, host)
  assert.notEqual(calls().at(-1).pid, probe.pid)
  assert.deepEqual(calls().filter(c => c.pid === probe.pid).map(c => c.method), ['initialize', 'session/list'])
})

test('active prepares one unprivileged child for ordinary direct create', async t => {
  const { host, prefs, calls, open } = activeSetup(t)
  writeFileSync(prefs, '{"mode":"default"}')
  const first = await open(undefined, host)
  for (let i = 0; i < 100 && !calls().some(c => c.method === 'session/list'); i++) await delay(40)
  const probe = calls().find(c => c.method === 'session/list')
  assert.ok(probe)
  await delay(80)
  const next = await open(undefined, host)
  assert.equal(next.currentMode(), 'default')
  assert.notEqual(first.rpc, next.rpc)
  assert.equal(calls().at(-1).pid, probe.pid)
  assert.ok(calls().every(c => !c.skipPermissions))
})

const liveEnv = { DSH_AGY_LIVE_CATALOG: '1', DSH_AGY_PREWARM: '0' }

test('idle catalog reuses only a matching conversation and never hands it off', async t => {
  const { cwd, config, calls, open } = setup(t, liveEnv)
  const s = await open()
  const pid = calls()[0].pid
  const [row] = await backend.catalog.list({ cwd })
  assert.equal(row.id, s.id)
  assert.equal(calls().at(-1).pid, pid)
  await backend.catalog.list({ cwd: config })
  assert.notEqual(calls().at(-1).pid, pid)
  await backend.catalog.list({ cwd, allProjects: true })
  assert.equal(calls().at(-1).pid, pid)
  writeFileSync(join(config, 'settings.json'), '{}')
  await backend.catalog.list({ cwd })
  assert.notEqual(calls().at(-1).pid, pid)
  await s.dispose()
  await backend.catalog.list({ cwd })
  assert.notEqual(calls().at(-1).pid, pid)
})

test('idle catalog discards a response after account change before publishing', async t => {
  const { cwd, token, open } = setup(t, liveEnv)
  const s = await open()
  const request = s.rpc.request
  s.rpc.request = async (...args) => {
    const result = await request(...args)
    writeFileSync(token, 'B')
    return result
  }
  const partial = []
  const rows = await backend.catalog.list({ cwd }, page => partial.push(page[0].id))
  assert.deepEqual(partial, ['fixture-account-B'])
  assert.equal(rows[0].id, 'fixture-account-B')
})

test('live timeout never closes a chat or accepts another loan until the delayed reply', async t => {
  const { cwd, open, calls } = setup(t, liveEnv)
  const s = await open()
  const pid = calls()[0].pid
  const request = s.rpc.request
  let resolve, attempts = 0
  s.rpc.request = (method, ...args) => {
    if (method !== 'session/list') return request(method, ...args)
    attempts++
    return new Promise(done => { resolve = done })
  }
  const listing = backend.catalog.list({ cwd })
  const done = new Promise(finish => s.subscribe(batch => {
    for (const event of batch) if (event.type === 'turn.end') finish(event.reason.kind)
  }))
  assert.ok((await s.submit({ text: 'ok', clientMessageId: 'concurrent' }, 'turn')).accepted)
  assert.equal(await done, 'completed')
  assert.equal((await listing)[0].id, s.id)
  assert.notEqual(calls().at(-1).pid, pid)
  assert.equal((await backend.catalog.list({ cwd }))[0].id, s.id)
  assert.equal(attempts, 1)
  resolve({ sessions: [] })
  await delay(0)
  s.rpc.request = request
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).pid, pid)
  assert.ok(s.rpc.alive())
})

test('idle catalog skips active turns and does not retry consumer errors', async t => {
  const { cwd, calls, open } = setup(t, liveEnv)
  const s = await open()
  const pid = calls()[0].pid
  await assert.rejects(backend.catalog.list({ cwd }, () => { throw Error('callback failed') }), /callback failed/)
  assert.equal(calls().filter(c => c.method === 'session/list').length, 1)
  assert.ok((await s.submit({ text: 'wait', clientMessageId: 'busy' }, 'turn')).accepted)
  await backend.catalog.list({ cwd })
  assert.notEqual(calls().findLast(c => c.method === 'session/list').pid, pid)
})

test('idle catalog borrows explicitly elevated sessions but skips plan and unsupported sessions', async t => {
  const { cwd, host, calls, open } = activeSetup(t, liveEnv)
  const s = await open(undefined, host)
  const original = calls().find(c => c.method === 'session/new')
  assert.ok(original.skipPermissions)
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).pid, original.pid)
  await s.capabilities.modes.set('default')
  await s.capabilities.modes.set('plan')
  const plan = calls().findLast(c => c.method === 'session/load')
  await backend.catalog.list({ cwd })
  assert.notEqual(calls().at(-1).pid, plan.pid)
  await s.capabilities.modes.set('default')
  delete s.rpc.hello.agentCapabilities.sessionCapabilities.list
  await backend.catalog.list({ cwd })
  assert.notEqual(calls().at(-1).pid, plan.pid)
})

test('a live catalog page may finish during a foreground turn without opening another process', async t => {
  const { cwd, calls, open } = setup(t, liveEnv)
  const s = await open()
  const listing = backend.catalog.list({ cwd })
  assert.ok((await s.submit({ text: 'wait', clientMessageId: 'after-list' }, 'turn')).accepted)
  assert.equal((await listing)[0].id, s.id)
  assert.equal(calls().filter(c => c.method === 'initialize').length, 1)
  assert.equal(s.status, 'running')
})

test('elevated catalog loan is read-only and bound to explicit profile preferences', async t => {
  const { cwd, host, prefs, open, calls } = activeSetup(t, liveEnv)
  const s = await open(undefined, host)
  const loan = borrowCatalog(cwd)
  assert.ok(loan)
  const count = calls().length
  try {
    await assert.rejects(loan.request('session/prompt', {}), /connection changed/)
    await assert.rejects(loan.request('session/list', { cwd: '/other' }), /scope changed/)
    assert.equal(calls().length, count)
    writeFileSync(prefs, '{"mode":"default"}')
    assert.equal(loan.current(), false)
  } finally { loan.release() }
  await backend.catalog.list({ cwd })
  assert.equal(calls().at(-1).skipPermissions, false)
  writeFileSync(prefs, '{"mode":"full-access"}')
  s.prefs.profile = join(cwd, 'other')
  assert.equal(borrowCatalog(cwd), undefined)
})

for (const warm of ['0', '1', 'active', 'passive']) {
  test('credential changes use a separate list-only child, never a conversation: ' + warm, async t => {
    const { cwd, host, token, open, calls } = activeSetup(t, { ...liveEnv, DSH_AGY_PREWARM: warm })
    const s = await open(undefined, host)
    assert.equal(s.currentMode(), 'full-access')
    const original = calls().find(c => c.method === 'session/new').pid
    writeFileSync(token, 'B')
    for (let i = 0; i < 2; i++) assert.equal((await backend.catalog.list({ cwd }))[0].id, 'fixture-account-B')
    const pid = calls().at(-1).pid
    assert.notEqual(pid, original)
    const used = calls().filter(c => c.pid === pid)
    assert.deepEqual(used.map(c => c.method), ['initialize', 'session/list', 'session/list'])
    assert.ok(used.every(c => !c.skipPermissions))
    writeFileSync(token, 'C')
    assert.equal((await backend.catalog.list({ cwd }))[0].id, 'fixture-account-C')
    const next = calls().at(-1).pid
    assert.notEqual(next, pid)
    const other = await open(undefined, host)
    assert.equal(other.id, 'fixture-account-C')
    assert.notEqual(calls().at(-1).pid, next)
    assert.equal(calls().filter(c => c.pid === original && c.method === 'session/list').length, 0)
  })
}

test('do not publish later pages from a stale list-only child after identity changes', async t => {
  const { cwd, token, open } = setup(t, { ...liveEnv, AGY_FIXTURE_WORKSPACE: '/scope' })
  await open()
  writeFileSync(token, 'B')
  const partial = []
  await assert.rejects(backend.catalog.list({ cwd, allProjects: true }, rows => {
    partial.push(rows[0].id)
    writeFileSync(token, 'C')
  }), /Catalog connection changed/)
  assert.deepEqual(partial, ['fixture-account-B'])
  const rows = await backend.catalog.list({ cwd, allProjects: true })
  assert.equal(rows[0].id, 'fixture-account-C')
})

const passive = { ...liveEnv, DSH_AGY_PREWARM: 'passive' }

for (const full of [false, true]) {
  test('passive startup reuses only the directory worker, full=' + full, async t => {
    const { cwd, calls, open, host } = full ? activeSetup(t, passive) : setup(t, passive)
    const start = open(undefined, host)
    const [row] = await backend.catalog.list({ cwd })
    const first = await start
    const worker = calls().find(c => c.method === 'session/list')
    assert.equal(worker.skipPermissions, full)
    assert.notEqual(worker.pid, calls().find(c => c.method === 'session/new').pid)
    await open({ kind: 'resume', sessionId: row.id }, { cwd, ...host })
    assert.equal(calls().at(-1).pid, worker.pid)
    assert.equal(calls().at(-1).method, 'session/load')
    assert.equal(calls().filter(c => c.method === 'initialize').length, 2)
    assert.equal(calls().filter(c => c.method === 'session/list').length, 2)
    assert.ok(first.rpc.alive())
  })

  test('passive directory switch validates the destination without a throwaway process, full=' + full, async t => {
    const { cwd, calls, open, host } = full ? activeSetup(t, passive) : setup(t, passive)
    const destination = join(cwd, 'another')
    mkdirSync(destination)
    const previous = process.env.AGY_FIXTURE_WORKSPACE
    process.env.AGY_FIXTURE_WORKSPACE = destination
    t.after(() => {
      if (previous === undefined) delete process.env.AGY_FIXTURE_WORKSPACE
      else process.env.AGY_FIXTURE_WORKSPACE = previous
    })
    const s = await open(undefined, host)
    const resumed = await open({ kind: 'resume', sessionId: s.id }, { cwd, ...host })
    assert.equal(resumed.cwd, destination)
    const starts = calls().filter(c => c.method === 'initialize')
    assert.deepEqual(starts.map(c => c.cwd), [cwd, destination])
    assert.ok(starts.every(c => c.skipPermissions === full))
    assert.deepEqual(calls().filter(c => c.pid === starts[1].pid).map(c => c.method),
      ['initialize', 'session/list', 'session/load'])
  })
}

test('an unverified live directory never allows loading a missing target', async t => {
  const { cwd, config, open, calls } = setup(t, passive)
  const s = await open()
  s.rpc.request = async () => ({ sessions: [{ sessionId: 'missing', cwd: config }] })
  await assert.rejects(open({ kind: 'resume', sessionId: 'missing' }, { cwd }), /会话目录/)
  assert.ok(!calls().some(c => c.method === 'session/load'))
})

test('a stale directory response after account switch falls back without using the old path', async t => {
  const { cwd, config, token, open, calls } = setup(t, passive)
  const s = await open()
  s.rpc.request = async () => {
    writeFileSync(token, 'B')
    return { sessions: [{ sessionId: s.id, cwd: config }] }
  }
  await assert.rejects(open({ kind: 'resume', sessionId: s.id }, { cwd }), /Cannot locate/)
  assert.ok(calls().every(c => c.cwd === cwd && c.method !== 'session/load'))
})

test('passive full access never leaks into another profile or a downgraded session', async t => {
  const { cwd, host, config, prefs, calls, open } = activeSetup(t, passive)
  const start = open(undefined, host)
  await backend.catalog.list({ cwd })
  await start
  const parked = calls().find(c => c.method === 'session/list')
  assert.ok(parked.skipPermissions)
  writeFileSync(join(config, 'prefs.json'), '{"mode":"full-access"}')
  await open(undefined, { dataDir: config })
  assert.notEqual(calls().at(-1).pid, parked.pid)
  writeFileSync(prefs, '{"mode":"default"}')
  await open(undefined, host)
  assert.equal(calls().at(-1).skipPermissions, false)
})

test('passive directory reads cannot infer full access from a saved preference alone', async t => {
  const { cwd, host, calls, open } = activeSetup(t, passive)
  await backend.catalog.list({ cwd })
  const parked = calls().at(-1)
  assert.equal(parked.skipPermissions, false)
  await open(undefined, host)
  assert.equal(calls().at(-1).skipPermissions, true)
  assert.notEqual(calls().at(-1).pid, parked.pid)
})

test('passive startup discards a full-access worker after downgrade', async t => {
  const { cwd, host, prefs, calls, open } = activeSetup(t, passive)
  const start = open(undefined, host)
  await backend.catalog.list({ cwd })
  await start
  const parked = calls().find(c => c.method === 'session/list')
  assert.equal(parked.skipPermissions, true)
  writeFileSync(prefs, '{"mode":"default"}')
  await open(undefined, host)
  assert.notEqual(calls().at(-1).pid, parked.pid)
  assert.equal(calls().at(-1).skipPermissions, false)
})

test('downgrade during directory discovery cannot start a stale full-access worker', async t => {
  const { cwd, host, prefs, open, calls } = activeSetup(t, passive)
  const s = await open(undefined, host)
  s.rpc.request = async () => {
    writeFileSync(prefs, '{"mode":"default"}')
    return { sessions: [{ sessionId: s.id, cwd }] }
  }
  await assert.rejects(open({ kind: 'resume', sessionId: s.id }, { cwd, ...host }), /权限设置/)
  assert.equal(calls().filter(c => c.method === 'initialize').length, 1)
})

test('passive marker only affects the matching profile and respects explicit overrides', t => {
  const { cwd } = setup(t, { DSH_HOME: '' })
  delete process.env.DSH_AGY_PREWARM
  delete process.env.DSH_AGY_LIVE_CATALOG
  const profile = join(cwd, '.dsh/profiles/dsh-tui')
  mkdirSync(join(profile, 'node_modules'), { recursive: true })
  writeFileSync(join(profile, '.antigravity-passive'), '')
  assert.equal(prewarmMode(), undefined)
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), join(profile, 'node_modules/dsh-tui-antigravity'), 'junction')
  assert.equal(prewarmMode(), 'passive')
  assert.ok(liveKey(cwd))
  process.env.DSH_HOME = join(cwd, 'other')
  assert.equal(prewarmMode(), undefined)
  process.env.DSH_HOME = join(cwd, '.dsh')
  process.env.DSH_AGY_PREWARM = '0'
  assert.equal(prewarmMode(), '0')
  assert.equal(liveKey(cwd), undefined)
  delete process.env.DSH_AGY_PREWARM
  process.env.DSH_AGY_LIVE_CATALOG = '0'
  assert.equal(prewarmMode(), undefined)
  assert.equal(liveKey(cwd), undefined)
})
