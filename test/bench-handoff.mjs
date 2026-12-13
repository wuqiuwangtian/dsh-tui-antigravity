// Opt-in lifecycle benchmark. Uses an isolated home and at most one short model turn.
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { backend } from '../backend.js'
const original = process.cwd()

async function timed(label, run) {
  const start = performance.now()
  const value = await run()
  console.log(label, Math.round(performance.now() - start), 'ms')
  return value
}

async function persist(session) {
  const ended = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Seed turn timed out')), 60000)
    session.subscribe(events => {
      const end = events.find(event => event.type === 'turn.end')
      if (!end) return
      clearTimeout(timer)
      resolve(end.reason.kind)
    })
  })
  const [result, reason] = await Promise.all([
    session.submit({ text: 'Reply OK only. Do not use tools.', clientMessageId: 'benchmark-seed' }), ended,
  ])
  assert.ok(result.accepted)
  assert.equal(reason, 'completed')
}

const source = join(homedir(), '.gemini/antigravity-cli/antigravity-oauth-token')
const root = await mkdtemp(join(tmpdir(), 'agy-bench-'))
const cwd = join(root, 'workspace')
try {
  process.env.HOME = join(root, 'home')
  const state = join(process.env.HOME, '.gemini/antigravity-cli')
  await mkdir(state, { recursive: true, mode: 0o700 })
  await copyFile(source, join(state, 'antigravity-oauth-token'))
  await mkdir(cwd)
  process.chdir(cwd)
  const seed = await backend.open({ kind: 'create', cwd }, { cwd })
  const id = seed.id
  try { await persist(seed) } finally { await seed.dispose() }
  for (const mode of ['0', '1', '1', '0', '0', '1']) {
    process.env.DSH_AGY_PREWARM = mode
    const measure = (key, run) => timed((mode === '1' ? 'warm.' : 'cold.') + key, run)
    const rows = await measure('list', () => backend.catalog.list({ cwd }))
    assert.ok(rows.some(row => row.id === id))
    await measure('all', () => backend.catalog.list({ allProjects: true }))
    const restored = await measure('resume', () => backend.open({ kind: 'resume', sessionId: id }, { cwd }))
    try {
      assert.equal(restored.ref.sessionId, id)
      assert.ok((await restored.history()).some(event => event.type === 'user.message'))
    } finally { await restored.dispose() }
    await backend.catalog.list({ cwd })
    const created = await measure('create', () => backend.open({ kind: 'create', cwd }, { cwd }))
    try { assert.ok(created.id && created.id !== id && !created.needsLogin) }
    finally { await created.dispose() }
  }
} finally {
  process.chdir(original)
  await rm(root, { recursive: true, force: true })
}
