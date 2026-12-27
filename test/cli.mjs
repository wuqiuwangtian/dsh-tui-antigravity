// Exercise the installed bin with an isolated profile and an unpacked supported host.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  process.env.DSH_HOME = root
  const { repairPanel } = await import(join(consumer, 'dsh-tui-antigravity/ui/reminder.mjs'))
  async function panel(choice) {
    let message
    const panels = { ask: async ([question]) => {
      assert.equal(question.options[0].label, '取消')
      assert.match(question.detail, /快捷命令/)
      assert.doesNotMatch(question.detail, /启动页/)
      return [{ selected: [choice] }]
    } }
    await repairPanel(panels, new AbortController().signal, text => { message = text })
    return message
  }
  const status = () => JSON.parse(invoke('ui-status'))
  assert.deepEqual(status().expected, [])
  invoke('install-ui')
  invoke('install-ui')
  const keys = ['brand', 'shortcuts']
  // Simulate an in-place host replacement while preserving profile settings.
  const replace = () => {
    rmSync(host, { recursive: true })
    cpSync(resolve(process.argv[2]), host, { recursive: true })
  }
  const version = JSON.parse(readFileSync(join(host, 'package.json'))).version
  for (const key of keys) rmSync(join(modules, '..', '.antigravity-' + key))
  assert.deepEqual(status().expected, keys) // existing installations are adopted
  replace()
  assert.deepEqual(status().missing, keys)
  assert.deepEqual(doctor(1).errors, ['brand_missing', 'shortcuts_missing'])
  invoke('repair --confirmed 0.99.0 shortcuts', 1)
  assert.deepEqual(status().missing, keys)
  invoke('uninstall-ui')
  assert.deepEqual(status().expected, [])
  invoke('repair --confirmed ' + version + ' shortcuts')
  replace()
  assert.deepEqual(status().missing, ['shortcuts'])
  assert.equal(await panel('取消'), undefined)
  assert.deepEqual(status().missing, ['shortcuts'])
  assert.match(await panel('确认应用'), /重启/)
  assert.equal(doctor().host.brand, 'absent')
  assert.deepEqual(status().missing, [])
  assert.equal(doctor().host.shortcuts, 'installed')
  invoke('uninstall-ui')
  assert.equal(doctor().host.brand, 'absent')
  invoke('repair')
  assert.equal(doctor().host.brand, 'installed')
  invoke('uninstall-ui')
  appendFileSync(join(host, 'lib/bundle/dsh-adapter/plugin.js'), '// local edit\n')
  assert.deepEqual(doctor(1).errors, ['host_drift'])
  await assert.rejects(panel('确认应用'), /无法识别/)
  invoke('repair', 1)
  writeFileSync(join(host, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.99.0' }))
  assert.equal(doctor(1).host.brand, 'unsupported')
  await assert.rejects(panel('确认应用'), /未适配/)
  invoke('install-ui', 1)
  console.log('PASS packaged CLI diagnostics, install, repair, removal, drift and unsupported version')
} finally {
  rmSync(root, { recursive: true, force: true })
}
