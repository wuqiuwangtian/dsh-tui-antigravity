// Run on an unpacked, pristine 0.21.1 host, never modify the provided tree.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'agy-rebase-test-'))
const repo = resolve(import.meta.dirname, '..')
const generate = (host, output) => execFileSync(process.execPath, [
  join(repo, 'scripts/generate-ui.mjs'), host, join(dir, output),
], { stdio: 'pipe' })
try {
  const original = resolve(process.argv[2])
  generate(original, 'baseline')
  // Git versions can encode the same binary or hunk headers differently.
  // Compare every resulting byte, including the portrait, after each patch.
  const trees = [join(dir, 'reviewed'), join(dir, 'generated')]
  for (const tree of trees) cpSync(join(original, 'lib/bundle'), join(tree, 'lib/bundle'), { recursive: true })
  for (const name of ['dsh-tui', 'kernel-shortcuts']) {
    const file = name + '-0.21.1.patch'
    execFileSync('git', ['apply', join(repo, 'ui', file)], { cwd: trees[0] })
    execFileSync('git', ['apply', join(dir, 'baseline', file)], { cwd: trees[1] })
    execFileSync('diff', ['-qr', ...trees])
  }
  const copy = join(dir, 'fixture')
  cpSync(join(original, 'lib/bundle'), join(copy, 'lib/bundle'), { recursive: true })
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.21.99' }))
  const chunks = join(copy, 'lib/bundle/chunks')
  const newFile = join(chunks, 'chunk-TEST1234.js')
  renameSync(join(chunks, 'chunk-QXQ7PYWR.js'), newFile)
  const code = readFileSync(newFile, 'utf8')
  writeFileSync(newFile, '// harmless offset\n' + code)
  generate(copy, 'candidate')
  const patch = join(dir, 'candidate/kernel-shortcuts-0.21.99.patch')
  const diff = readFileSync(patch, 'utf8')
  assert.match(diff, /import .*getLang.*chunk-TEST1234\.js/)
  assert.doesNotMatch(diff, /chunk-QXQ7PYWR/)
  execFileSync('git', ['apply', '--check', patch], { cwd: copy })
  writeFileSync(newFile, code.replace('supervisor-hint-list-backend', 'renamed-hint'))
  assert.throws(() => generate(copy, 'drift'), /missing or ambiguous context/)
  writeFileSync(join(chunks, 'duplicate.js'), code)
  assert.throws(() => generate(copy, 'ambiguous'), /expected one chunk/)
  console.log('PASS identical patched trees, renamed chunk, changed and ambiguous anchors')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
