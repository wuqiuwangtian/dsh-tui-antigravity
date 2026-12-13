import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { inspectHost } from './inspect.mjs'

const [feature, action = 'install'] = process.argv.slice(2)
if (!['dsh-tui', 'kernel-shortcuts'].includes(feature) || !['install', 'remove'].includes(action))
  throw Error('Expected [install|remove]')
const state = inspectHost(process.cwd())
const current = feature === 'dsh-tui' ? state.brand : state.shortcuts
if (current === 'unsupported' || state.version === '0.20.2')
  throw Error('Unsupported dsh-tui bundle: ' + state.version)
if ((current === 'installed') !== (action === 'install')) {
  const patch = join(import.meta.dirname, feature + '-' + state.version + '.patch')
  const args = action === 'remove' ? ['--reverse'] : []
  execFileSync('git', ['apply', '--check', ...args, patch])
  execFileSync('git', ['apply', ...args, patch])
}
console.log(feature + (action === 'install' ? ' installed.' : ' removed.'))
