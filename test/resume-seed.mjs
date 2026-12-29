// Invoked by resume_pty.py in an empty, isolated benchmark directory.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

assert.equal(process.env.HOME, resolve('home'))
assert.equal(process.env.DSH_HOME, resolve('profile'))
assert.equal(existsSync('ids'), false)
const { backend } = await import(pathToFileURL(resolve('profile/profiles/dsh-tui/node_modules/dsh-tui-antigravity/backend.js')))
for (const [folder, mark] of [['alpha', 'APPLE'], ['alpha', 'PEACH'], ['beta', 'OLIVE']]) {
  const cwd = resolve('work', folder)
  const session = await backend.open({ kind: 'create', cwd }, { cwd })
  let timer
  try {
    const done = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Seed turn timeout')), 90000)
      session.subscribe(batch => {
        for (const event of batch) {
          if (event.type === 'permission.request')
            session.capabilities.permissions.respond(event.request.requestId, { kind: 'reject' })
          if (event.type === 'turn.end') resolve(event.reason.kind)
        }
      })
    })
    const [result, reason] = await Promise.all([
      session.submit({ text: 'Benchmark ' + mark + '. No tools. Reply only with FRUIT' + mark, clientMessageId: 'sample-' + mark }, 'turn'),
      done,
    ])
    assert.ok(result.accepted && reason === 'completed')
    appendFileSync('ids', mark + ' ' + session.id + '\n')
  } finally {
    clearTimeout(timer)
    await session.dispose()
  }
}
