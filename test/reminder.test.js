import test from 'node:test'
import assert from 'node:assert/strict'
import { reminder } from '../ui/reminder.mjs'

test('only missing opted-in patches produce a repair reminder', () => {
  assert.equal(reminder(undefined), undefined)
  assert.equal(reminder({ expected: [], missing: [] }), undefined)
  assert.equal(reminder({ expected: ['brand'], missing: [] }), undefined)
  const text = reminder({ expected: ['shortcuts'], missing: ['shortcuts'] })
  assert.match(text, /antigravity.*\/agx repair/)
  assert.doesNotMatch(text, /启动页/)
  assert.doesNotMatch(reminder({ expected: ['brand'], error: '未适配' }), /repair/)
})
