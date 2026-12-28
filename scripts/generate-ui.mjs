// Rebase the reviewed 0.21.4 patches in a private Git index. Never write the
// supplied host or enable a generated candidate for installation automatically.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [source, output] = process.argv.slice(2)
if (!source || !output) throw Error('Usage: node scripts/generate-ui.mjs <clean host directory> <new output directory>')
const host = resolve(source)
const { name, version } = JSON.parse(readFileSync(join(host, 'package.json')))
if (name !== '@deepseek-harness-tui/dsh-tui' || !/^0\.\d+\.\d+$/.test(version))
  throw Error('Expected stable dsh-tui 0.x package')

const anchors = {
  'SessionSupervisor-K7KXXCYN.js': 'screens/SessionSupervisor.tsx',
  'chunk-JVFYJFWD.js': 'dsh-adapter/backend-assembly.ts',
  'chunk-OCRFPWLE.js': 'dsh-adapter/plugin-declaration.ts',
  'chunk-OO4LVX4E.js': 'components/maidPortrait.tsx',
  'chunk-SWE3VCQK.js': 'components/kernelCatalog.ts',
  'chunk-3UFTXGSN.js': 'commands.ts',
  'chunk-QVF4LUFG.js': 'i18n.ts',
  'chunk-U7DTL7FC.js': 'branding.ts',
  'chunk-5RSMDQFP.js': 'channel/capabilities.ts',
  'chunk-ZZA7RZOI.js': 'components/splashFonts.ts',
  'chunk-INDE5HDV.js': 'channel/sanitize.ts',
}
const chunks = 'lib/bundle/chunks'
const files = new Map()
for (const file of readdirSync(join(host, chunks))) {
  if (/^[\w-]+\.js$/.test(file))
    files.set(file, readFileSync(join(host, chunks, file), 'utf8'))
}
const mapping = new Map()
for (const [file, anchor] of Object.entries(anchors)) {
  const matches = [...files].filter(([, code]) => code.includes('// src/' + anchor + '\n'))
  if (matches.length !== 1) throw Error(anchor + ': expected one chunk, found ' + matches.length)
  mapping.set(file, matches[0][0])
}
if (new Set(mapping.values()).size !== mapping.size) throw Error('Merged chunks require review')

// Only tolerate the bundler's numeric React alias in this unchanged context line.
const supervisor = files.get(mapping.get('SessionSupervisor-K7KXXCYN.js'))
const inset = supervisor.match(/^  const inset = React\d*\.useContext\(PageInsetContext\);$/gm)
if (inset?.length !== 1) throw Error('SessionSupervisor: missing or ambiguous PageInsetContext')

const root = mkdtempSync(join(tmpdir(), 'agy-generate-'))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const results = new Map()
try {
  git('init', '-q', '--object-format=sha1')
  mkdirSync(join(root, chunks), { recursive: true })
  mkdirSync(join(root, 'lib/bundle/dsh-adapter'))
  for (const file of mapping.values()) writeFileSync(join(root, chunks, file), files.get(file))
  const plugin = 'lib/bundle/dsh-adapter/plugin.js'
  writeFileSync(join(root, plugin), readFileSync(join(host, plugin)))
  git('add', '-f', 'lib')
  for (const feature of ['dsh-tui', 'kernel-shortcuts']) {
    const template = readFileSync(join(import.meta.dirname, '../ui', feature + '-0.21.4.patch'), 'utf8')
    const patch = template.replace(/[\w-]+-[A-Z0-9]{8}\.js/g, file => mapping.get(file) ?? file)
      .replace(/^   const inset = React7\.useContext\(PageInsetContext\);$/m, ' ' + inset[0])
    for (const part of patch.split(/^diff --git a\//m).slice(1)) {
      const file = part.split(' ')[0]
      if (!file.endsWith('.js')) continue
      const original = readFileSync(join(root, file), 'utf8')
      for (const hunk of part.split(/^@@ .*@@.*\n/m).slice(1)) {
        const before = hunk.split('\n').filter(line => /^[ -]/.test(line)).map(line => line.slice(1)).join('\n')
        if (!before || original.split(before).length !== 2)
          throw Error(file + ': missing or ambiguous context near ' + before.slice(0, 100))
      }
    }
    writeFileSync(join(root, 'input.patch'), patch)
    git('apply', 'input.patch')
    for (const file of git('diff', '--name-only').trim().split('\n')) {
      execFileSync(process.execPath, ['--input-type=module', '--check'], { input: readFileSync(join(root, file)) })
    }
    if (feature === 'dsh-tui') git('add', '-N', '-f', 'assets/antigravity/cat.png')
    results.set(feature + '-' + version + '.patch', git('diff', '--no-ext-diff', '--binary', '--full-index', '-U2'))
    git('apply', '--reverse', 'input.patch')
    if (feature === 'dsh-tui') git('rm', '--cached', '-q', 'assets/antigravity/cat.png')
    git('diff', '--exit-code')
  }
  mkdirSync(output)
  for (const [file, diff] of results) writeFileSync(join(output, file), diff)
  console.log('Generated review candidates:', ...results.keys())
} finally {
  rmSync(root, { recursive: true, force: true })
}
