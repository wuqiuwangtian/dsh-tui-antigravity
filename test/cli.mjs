// Exercise the installed bin with an isolated profile and an unpacked 0.21.1 host.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'agy-cli-test-'))
const modules = join(root, 'profiles/dsh-tui/node_modules')
const host = join(modules, '@deepseek-harness-tui/dsh-tui')
const consumer = resolve(process.argv[3], 'node_modules')
const agy = join(root, 'agy')
const invoke = (args, status = 0) => {
  const result = spawnSync(join(consumer, '.bin/dsh-tui-antigravity'), args.split(' '), {
    cwd: root, encoding: 'utf8', env: { ...process.env, DSH_HOME: root, ANTIGRAVITY_EXECUTABLE: agy },
  })
  assert.equal(result.status, status, result.stderr + result.stdout)
  return result.stdout
}
const doctor = (status = 0) => JSON.parse(invoke('doctor --json', status))
try {
  assert.deepEqual(doctor(1).errors, ['agy_missing', 'plugin_absent', 'host_missing'])
  mkdirSync(modules, { recursive: true })
  symlinkSync(join(consumer, 'dsh-tui-antigravity'), join(modules, 'dsh-tui-antigravity'))
  writeFileSync(agy, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 })
  cpSync(resolve(process.argv[2]), host, { recursive: true })
  assert.equal(doctor().host.brand, 'absent')
  invoke('install-ui')
  invoke('install-ui')
  assert.equal(doctor().host.shortcuts, 'installed')
  invoke('uninstall-ui')
  assert.equal(doctor().host.brand, 'absent')
  invoke('repair')
  assert.equal(doctor().host.brand, 'installed')
  invoke('uninstall-ui')
  appendFileSync(join(host, 'lib/bundle/dsh-adapter/plugin.js'), '// local edit\n')
  assert.deepEqual(doctor(1).errors, ['host_drift'])
  invoke('repair', 1)
  writeFileSync(join(host, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.99.0' }))
  assert.equal(doctor(1).host.brand, 'unsupported')
  invoke('install-ui', 1)
  console.log('PASS packaged CLI diagnostics, install, repair, removal, drift and unsupported version')
} finally {
  rmSync(root, { recursive: true, force: true })
}
