// Run with tsx and a separate upstream source checkout. No user credentials.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

if (!process.argv[2]) throw Error('Provide the path to a dsh-TUI source checkout.')
const source = file => import(pathToFileURL(resolve(process.argv[2], 'src', file)))
const cwd = await mkdtemp(join(tmpdir(), 'agy-main-'))
try {
  process.env.HOME = process.env.USERPROFILE = cwd
  process.env.DSH_HOME = join(cwd, '.dsh')
  const fixture = join(import.meta.dirname, 'agent.mjs')
  process.env.ANTIGRAVITY_EXECUTABLE = fixture
  const { backend } = await import('../backend.js')
  const plugin = JSON.parse(await readFile(new URL('../dsh-plugin.json', import.meta.url)))
  const spec = plugin.contributes['x-dsh-tui'].find(c => c.kind === 'Backend').spec
  const { isLocalCommandName, normalizeAcpBackendTarget, parseCommandName } = await source('commands.ts')
  const { manifest, ACP_PRESETS } = await source('backends/acp/manifest.ts')
  const { createAcpBackend } = await source('backends/acp/backend.ts')
  const { backendManifestOf } = await source('dsh-adapter/backend-contribution.ts')
  const { kernelEntriesOf } = await source('components/kernelCatalog.ts')
  const builtin = manifest.find(m => m.id === 'acp-agy')
  assert.ok(builtin)
  assert.equal(spec.id, backend.id)
  assert.equal(spec.id, 'antigravity')
  assert.equal(normalizeAcpBackendTarget('agy'), builtin.id)
  assert.ok(isLocalCommandName('agy'))
  for (const name of ['agx', 'antigravity']) {
    assert.ok(!isLocalCommandName(name), 'Upstream now owns /' + name)
  }
  assert.equal(parseCommandName('/agx repair')?.name, 'agx')
  const entries = [...manifest, backendManifestOf(spec)]
  const rows = kernelEntriesOf(entries.map(manifest => ({ id: manifest.id, manifest, installable: false })))
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length)
  assert.equal(rows.filter(r => r.shortLabel === spec.shortLabel).length, 1)
  assert.equal(spec.shortLabel, 'Antigravity+')
  console.log('PASS distinct kernel IDs, labels and command names')

  const native = createAcpBackend(ACP_PRESETS.find(p => p.key === 'agy'), builtin.id)
  for (const be of [native, backend]) {
    const host = { cwd, locale: () => 'en', debug() {}, warn() {}, executableOverride: fixture }
    assert.ok((await be.detect(host)).installed)
    const session = await be.open({ kind: 'create', cwd }, host)
    try {
      assert.equal(session.ref.backendId, be.id)
      if (be === backend) {
        assert.ok((await session.capabilities.commands.list()).some(c => c.name === 'agx'))
        const events = []
        session.subscribe(batch => events.push(...batch))
        assert.ok((await session.submit({ text: '/agx commands', clientMessageId: 'local' })).accepted)
        await new Promise(resolve => setImmediate(resolve))
        assert.ok(events.some(e => e.source === 'command-output' && e.text.includes('/agx')))
        assert.ok(!events.some(e => e.type === 'turn.start'))
      }
      // Exercise a growing transcript without a live account or model calls.
      const turns = 100
      let replies = 0
      for (let i = 0; i < turns; i++) {
        let finish
        const ended = new Promise(resolve => { finish = resolve })
        const off = session.subscribe(batch => {
          replies += batch.filter(e => e.type === "assistant.message").length
          const end = batch.find(e => e.type === 'turn.end')
          if (end) finish(end.reason.kind)
        })
        const timer = setTimeout(() => finish('timeout'), 5000)
        try {
          assert.ok((await session.submit({ text: 'fixture ' + i, clientMessageId: randomUUID() }, 'turn')).accepted)
          assert.equal(await ended, 'completed')
        } finally {
          clearTimeout(timer)
          off()
        }
      }
      assert.equal(replies, turns)
      console.log('PASS fixture session', be.id, turns, 'turns')
    } finally { await session.dispose() }
  }
} finally { await rm(cwd, { recursive: true, force: true }) }
