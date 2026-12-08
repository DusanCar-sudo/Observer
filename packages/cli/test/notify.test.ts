import test from 'node:test'
import assert from 'node:assert/strict'
import { notifyFindings } from '../src/notify.ts'

test('notifyFindings formats message and truncates beyond 8 lines in dryRun', async () => {
  const lines = Array.from({ length: 10 }, (_, i) => `finding ${i + 1}`)
  const res = await notifyFindings('Observer Alert', lines, {
    osd: true,
    telegram: true,
    dryRun: true,
  })
  assert.equal(res.osdSent, true)
  assert.equal(res.telegramSent, true)
  assert.equal(res.errors.length, 0)
  assert.match(res.message, /Observer Alert/)
  assert.match(res.message, /… \+2 more/)
})
