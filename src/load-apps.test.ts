import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APPS } from './config.ts'
import { loadApps } from './load-apps.ts'

test('an unavailable app does not block other apps from loading', async () => {
  const failure = new Error('Missing release')
  const errors: unknown[] = []
  const loaded = await loadApps(APPS, async (config) => {
    if (config.id === 'leetcode') throw failure
    return config.id
  }, (id, error) => errors.push([id, error]))
  assert.equal(loaded.get('sysync'), 'sysync')
  assert.equal(loaded.size, APPS.length - 1)
  assert.equal(loaded.has('leetcode'), false)
  assert.deepEqual(errors, [['leetcode', failure]])
})

test('a hung app cannot block startup and a late successful load is closed', async () => {
  let resolveLate!: (value: string) => void
  const errors: unknown[] = []
  const closed: string[] = []
  const loaded = await loadApps(APPS, config => config.id === 'leetcode'
    ? new Promise<string>(resolve => { resolveLate = resolve })
    : Promise.resolve(config.id), (_id, error) => errors.push(error), {
    timeoutMs: 10,
    closeLate: async value => { closed.push(value) },
  })
  assert.equal(loaded.size, APPS.length - 1)
  assert.match(String(errors[0]), /leetcode startup timed out/)
  resolveLate('late-backend')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closed, ['late-backend'])
  assert.equal(loaded.has('leetcode'), false)
})

test('late cleanup failure is reported instead of being hidden by the expired race', async () => {
  let resolveLate!: (value: string) => void
  const errors: unknown[] = []
  const cleanupError = new Error('late backend could not close')
  const loaded = await loadApps([APPS[0]!], () => new Promise<string>(resolve => { resolveLate = resolve }),
    (_id, error) => errors.push(error), { timeoutMs: 5, closeLate: async () => { throw cleanupError } })
  assert.equal(loaded.size, 0)
  assert.equal(errors.length, 1)
  resolveLate('late-backend')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(errors[1], cleanupError)
})
