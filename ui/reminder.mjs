import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const home = resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
const profile = join(home, 'profiles/dsh-tui')
const labels = { brand: '启动页', shortcuts: '/antigravity 快捷命令' }
const invoke = (...args) => run(process.execPath, [join(root, 'cli.mjs'), ...args], {
  cwd: profile, timeout: 15000, env: { ...process.env, DSH_HOME: home },
})

// A backend loaded outside the installed profile must not manage another copy.
async function check() {
  try {
    if (realpathSync(join(profile, 'node_modules/dsh-tui-antigravity')) !== root) return
  } catch { return }
  try {
    const { stdout } = await invoke('ui-status')
    return JSON.parse(stdout)
  } catch {
    const expected = Object.keys(labels).filter(key => existsSync(join(profile, '.antigravity-' + key)))
    return { error: '补丁检查失败，请运行 doctor。', expected }
  }
}

let startup
let notified = false
export function startupCheck() {
  return startup ??= check()
}

export function reminder(state) {
  if (!state?.expected.length) return
  if (state.error) return state.error + ' 可用 /kernel 切换。'
  if (state.missing.length) return state.missing.map(key => labels[key]).join('、') + ' 补丁缺失。输入 /agx repair 修复，或用 /kernel 切换。'
}

export async function notifyOnce(session) {
  if (notified) return
  const text = reminder(await startupCheck())
  if (!text || notified || !session.listeners.size || session.status === 'disposed') return
  notified = true
  session.emit({ type: 'notice', level: 'info', text })
}

export async function repairPanel(panels, signal, emit) {
  const state = await check()
  if (signal.aborted) return
  if (!state) throw Error('未找到对应的 dsh-tui 插件安装目录。')
  if (state.error) throw Error(state.error + ' 可用 /kernel 切换。')
  const keys = state.expected.length ? state.missing : Object.keys(labels)
  if (!keys.length) return emit('已启用的补丁均正常，无需修复。')
  const answer = await panels.ask([{
    header: 'Antigravity', question: '确认' + (state.expected.length ? '恢复' : '启用') + '以下宿主补丁？',
    detail: 'dsh-tui ' + state.version + ' · ' + keys.map(key => labels[key]).join('、') + '\n将修改本机宿主文件，重启 dsh-tui 后生效。',
    options: [{ label: '取消' }, { label: '确认应用' }], hideCustomInput: true,
  }], signal)
  if (signal.aborted || answer?.[0]?.selected?.[0] !== '确认应用') return
  // Once confirmed let the CLI finish and verify, even if the panel is closed.
  try {
    await invoke('repair', '--confirmed', state.version, ...keys)
  } catch {
    throw Error('修复未完成，请运行 doctor 检查宿主版本和文件状态。')
  }
  startup = undefined
  notified = true
  if (!signal.aborted) emit('补丁已验证，请重启 dsh-tui 使其生效。')
}
