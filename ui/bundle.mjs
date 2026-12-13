// Both optional patches touch plugin.js. Undo recognized edits on a private
// copy before comparing the original Git blob IDs embedded in the patches.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const [feature, action = 'install'] = process.argv.slice(2)
const host = JSON.parse(readFileSync('package.json', 'utf8'))
if (host.name !== '@deepseek-harness-tui/dsh-tui' || host.version !== '0.21.1')
  throw Error('Supported dsh-tui versions: 0.20.2, 0.21.1')
const features = ['dsh-tui', 'kernel-shortcuts']
if (!features.includes(feature) || !['install', 'remove'].includes(action))
  throw Error('Expected [install|remove]')
const patch = name => join(import.meta.dirname, name + '-' + host.version + '.patch')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
const stage = mkdtempSync(join(tmpdir(), 'agy-ui-'))
try {
  const originals = new Map()
  for (const name of features) {
    const diff = readFileSync(patch(name), 'utf8')
    for (const part of diff.split(/^diff --git a\//m).slice(1)) {
      const file = part.split(' ')[0]
      const [, hash] = part.match(/^index ([a-f0-9]{40})\.\./m)
      originals.set(file, hash)
    }
  }
  for (const file of originals.keys()) {
    if (!existsSync(file)) continue
    if (!lstatSync(file).isFile()) throw Error('Unexpected host file: ' + file)
    const target = join(stage, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file, target)
  }
  const installed = new Set()
  for (const name of features) {
    try {
      git(stage, 'apply', '--reverse', '--check', patch(name))
    } catch {
      continue // Absent or incomplete. The blob checks below distinguish these.
    }
    git(stage, 'apply', '--reverse', patch(name))
    installed.add(name)
  }
  for (const [file, expected] of originals) {
    const actual = existsSync(join(stage, file)) ? git(stage, 'hash-object', '--no-filters', file).trim() : '0'.repeat(40)
    if (actual !== expected) throw Error('Unrecognized dsh-tui file, no changes made: ' + file)
  }
  if (installed.has(feature) !== (action === 'install')) {
    const args = action === 'remove' ? ['--reverse'] : []
    git(process.cwd(), 'apply', '--check', ...args, patch(feature))
    git(process.cwd(), 'apply', ...args, patch(feature))
  }
  console.log(feature + (action === 'install' ? ' installed.' : ' removed.'))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
