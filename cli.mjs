#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { inspectHost } from './ui/inspect.mjs'

const dir = import.meta.dirname
const dshHome = resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
const profileDir = join(dshHome, 'profiles', 'dsh-tui')
const hostDir = join(profileDir, 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
const scripts = [['brand', 'brand.sh'], ['shortcuts', 'kernel-shortcuts.sh']]
const labels = { installed: '已启用', absent: '未安装', unsupported: '版本未适配', missing: '未找到',
  unchecked: '补丁未检查', timeout: '超时', error: '无法执行', drift: '文件与补丁不匹配', ok: '正常', no_acp: '无法启动 ACP 帮助' }

function version(root) {
  try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version }
  catch { return null }
}

function checkAgy() {
  const bin = process.env.ANTIGRAVITY_EXECUTABLE || 'agy'
  const run = args => spawnSync(bin, args, { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] })
  const result = run(['--version'])
  const value = result.stdout?.trim().match(/^(?:agy\s+)?v?(\d+\.\d+\.\d+[^\s]*)/i)?.[1]
  if (result.status !== 0 || !value) {
    const status = { ENOENT: 'missing', ETIMEDOUT: 'timeout' }[result.error?.code] ?? 'error'
    return { ok: false, version: null, status }
  }
  const ok = run(['acp', '--help']).status === 0
  return { ok, version: value, status: ok ? 'ok' : 'no_acp' }
}

function readHost() {
  const fail = status => ({ ok: false, status, version: version(hostDir), brand: null, shortcuts: null })
  if (!existsSync(hostDir)) return fail('missing')
  if (!hasGit) return fail('unchecked')
  try { return { ok: true, status: 'ok', ...inspectHost(hostDir) } }
  catch { return fail('drift') }
}

const pluginVer = version(join(profileDir, 'node_modules/dsh-tui-antigravity'))
const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore', timeout: 3000 }).status === 0

function runDoctor(asJson) {
  const cliVer = version(dir)
  const agy = checkAgy()
  const host = readHost()
  const errors = []
  const missing = keys.filter(key => host[key] === 'absent' && existsSync(marker(key)))
  if (missing.length) errors.push(...missing.map(key => key + '_missing'))
  if (!cliVer) errors.push('cli_package_invalid')
  if (!agy.ok) errors.push(`agy_${agy.status}`)
  if (!pluginVer) errors.push('plugin_absent')
  if (!host.ok) errors.push(`host_${host.status}`)
  if (host.brand === 'unsupported') errors.push('brand_unsupported')
  if (host.shortcuts === 'unsupported') errors.push('shortcuts_unsupported')
  if (!hasGit) errors.push('git_missing')
  const report = {
    git: hasGit, ok: errors.length === 0, cli: { version: cliVer }, agy,
    plugin: { ok: Boolean(pluginVer), version: pluginVer }, host, errors,
  }
  if (asJson) console.log(JSON.stringify(report, null, 2))
  else console.log([
    `诊断工具  ${cliVer}    已安装插件  ${pluginVer ?? '未安装'}`,
    `agy  ${agy.version ?? ''} ${labels[agy.status]}    Git  ${hasGit ? '正常' : '未找到'}`,
    `dsh-tui  ${host.version ?? ''} ${labels[host.status]}`,
    ...(host.ok ? [`启动页  ${labels[host.brand]}    快捷命令  ${labels[host.shortcuts]}`] : []),
    host.brand === 'unsupported' ? '此版本可先使用 /kernel 切换，等待 UI 适配。' : '',
    missing.length ? '已启用的补丁缺失。请用 /kernel 进入 Antigravity+，输入 /agx repair。' : '',
    !hasGit ? '检查补丁状态需要 Git。' : '',
    report.ok ? '诊断通过。' : '请检查以上异常项。',
  ].filter(Boolean).join('\n'))
  return report.ok ? 0 : 1
}

const keys = scripts.map(([key]) => key)
const marker = key => join(profileDir, '.antigravity-' + key)

function uiStatus() {
  const host = readHost()
  const expected = keys.filter(key => {
    if (existsSync(marker(key))) return true
    if (host[key] !== 'installed') return false
    // Adopt installations made before the reminder existed.
    try { writeFileSync(marker(key), '', { flag: 'wx' }) } catch { /* read-only profile */ }
    return true
  })
  const error = !hasGit ? '检查补丁需要 Git。' : !host.ok ? '宿主文件无法识别，请运行 doctor。'
    : host.brand === 'unsupported' ? '当前 dsh-tui 版本未适配补丁。' : undefined
  console.log(JSON.stringify({ version: host.version, expected, error,
    missing: expected.filter(key => host[key] === 'absent') }))
}

function runUi(remove, selected = keys, version) {
  if (!hasGit) throw Error('需要先安装 Git。')
  if (!remove && !pluginVer) throw Error('请先在 dsh-tui profile 安装插件。')
  const host = readHost()
  if (!host.ok) throw Error('dsh-tui ' + labels[host.status] + '，操作已停止。')
  if (host.brand === 'unsupported') throw Error('当前版本未适配，请先使用 /kernel 切换。')
  if (version && version !== host.version) throw Error('宿主版本已变化。')
  const want = remove ? 'absent' : 'installed'
  for (const [key, file] of scripts) {
    if (!selected.includes(key)) continue
    if (host[key] === want && existsSync(marker(key)) === !remove) continue
    const result = spawnSync('sh', [join(dir, 'ui', file), remove ? 'remove' : 'install'], {
      env: { ...process.env, DSH_HOME: dshHome }, stdio: 'inherit',
    })
    if (result.status !== 0) throw Error(`执行 ${file} 失败，请运行 doctor 检查。`)
  }
  const after = readHost()
  if (selected.some(key => after[key] !== want)) throw Error('补丁状态校验失败。')
  console.log(remove ? '已撤销两项 UI 补丁。' : '所选 UI 补丁已启用。')
}

const [cmd, ...rest] = process.argv.slice(2)
try {
  if (cmd === 'ui-status' && !rest.length) uiStatus()
  else if (cmd === 'repair' && rest[0] === '--confirmed' && rest[1] && rest.length > 2 && rest.slice(2).every(key => keys.includes(key)))
    runUi(false, rest.slice(2), rest[1])
  else if (cmd === 'doctor' && (!rest.length || (rest.length === 1 && rest[0] === '--json')))
    process.exitCode = runDoctor(rest.length > 0)
  else if (['install-ui', 'uninstall-ui', 'repair'].includes(cmd) && !rest.length)
    runUi(cmd === 'uninstall-ui')
  else {
    console.log('dsh-tui-antigravity <doctor [--json] | install-ui | uninstall-ui | repair>')
    if (!['-h', '--help'].includes(cmd)) process.exitCode = 2
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
