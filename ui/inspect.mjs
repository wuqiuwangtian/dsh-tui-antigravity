// Both optional patches touch plugin.js. Undo recognized edits on a private
// copy before comparing the original Git blob IDs embedded in the patches.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const versions = ['0.21.1', '0.21.2', '0.21.3', '0.21.4', '0.22.0', '0.22.1', '0.22.2']
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
const status = installed => installed ? 'installed' : 'absent'

function legacy(root, name, last = name) {
  for (const reverse of [true, false]) {
    const file = join(import.meta.dirname, (reverse ? last : name) + '.patch')
    try {
      git(root, 'apply', '--check', ...(reverse ? ['--reverse'] : []), file)
      return status(reverse)
    } catch { /* Try the other state. */ }
  }
  throw Error('Cannot recognize legacy patch state: ' + name)
}

export function inspectHost(root) {
  const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (name !== '@deepseek-harness-tui/dsh-tui') throw Error('Unexpected host package')
  if (version === '0.20.2') return {
    version, brand: legacy(root, 'dsh-tui-0.20.2', 'title-proportion'),
    shortcuts: legacy(root, 'kernel-shortcuts-0.20.2'),
  }
  if (!versions.includes(version)) return { version, brand: 'unsupported', shortcuts: 'unsupported' }
  const features = ['dsh-tui', 'kernel-shortcuts']
  const patch = name => join(import.meta.dirname, name + '-' + version + '.patch')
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
      const source = join(root, file)
      if (!existsSync(source)) continue
      if (!lstatSync(source).isFile()) throw Error('Unexpected host file: ' + file)
      const target = join(stage, file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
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
    return { version, brand: status(installed.has('dsh-tui')), shortcuts: status(installed.has('kernel-shortcuts')) }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
