import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { backend } from '../backend.js'
import { catalogLease, discardWarm } from '../prewarm.js'

function setup(t, extra = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-handoff-'))
  const config = join(cwd, '.gemini/antigravity-cli')
  mkdirSync(config, { recursive: true })
  const token = join(config, 'antigravity-oauth-token')
  writeFileSync(token, 'A')
  const log = join(cwd, 'calls')
  const env = {
    HOME: cwd, DSH_AGY_PREWARM: '1', AGY_FIXTURE_RPC_LOG: log, AGY_FIXTURE_IDENTITIES: token,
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
