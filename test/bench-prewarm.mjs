// Opt-in experiment: no prompts, no reuse across workspaces or existing sessions.
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from '../connection.js'

const root = await mkdtemp(join(tmpdir(), 'agy-prewarm-'))
const credential = '.gemini/antigravity-cli/antigravity-oauth-token'
const source = join(homedir(), credential)
const cwd = join(root, 'work')
try {
  process.env.HOME = join(root, 'home')
  await mkdir(cwd)
  await mkdir(join(process.env.HOME, '.gemini/antigravity-cli'), { recursive: true })
  await copyFile(source, join(process.env.HOME, credential))
  for (let round = 0; round < 3; round++) {
    const modes = ['cold', 'idle', 'list']
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(i + round) % modes.length]
      const start = performance.now()
      const rpc = await connect(cwd)
      try {
        const request = (method, params) => rpc.request(method, params, { signal: AbortSignal.timeout(30000) })
        if (mode === 'idle') await delay(5000)
        if (mode === 'list') await request('session/list', { cwd })
        const ready = performance.now()
        await request('session/new', { cwd, mcpServers: [] })
        console.log(mode, 'preparation', Math.round(ready - start), 'ms, new', Math.round(performance.now() - ready), 'ms')
      } finally { await rpc.close() }
    }
  }
} finally { await rm(root, { recursive: true, force: true }) }
