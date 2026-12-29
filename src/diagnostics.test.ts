import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Diagnostics } from './diagnostics.ts'
import { DevLeases } from './leases.ts'
import { APPS } from './config.ts'

test('diagnostics count completed, failed and aborted requests only once', () => {
  const diagnostics = new Diagnostics(() => {})
  const failed = diagnostics.begin()
  failed.appId = 'leetcode'
  diagnostics.finish(failed, 502)
  diagnostics.finish(failed, 502, true)
  const aborted = diagnostics.begin()
  diagnostics.finish(aborted, 200, true)
  const snapshot = diagnostics.snapshot()
  assert.deepEqual(snapshot.requests, { completed: 2, failed: 1, aborted: 1, active: 0 })
  assert.equal(snapshot.recentEvents[0]?.details['requestId'], failed.requestId)
  assert.equal(snapshot.recentEvents[0]?.details['appId'], 'leetcode')
})

test('recent history is bounded and does not discard aggregate counters', () => {
  const diagnostics = new Diagnostics(() => {})
  for (let i = 0; i < 150; i++) diagnostics.finish(diagnostics.begin(), 503)
  const snapshot = diagnostics.snapshot()
  assert.equal(snapshot.recentEvents.length, 100)
  assert.equal(snapshot.requests.failed, 150)
})

test('leases expose ownership and expiry without exposing tokens, and recover after expiration', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 })
  const events: string[] = []
  const leases = new DevLeases(event => events.push(event))
  const app = APPS[0]!
  const token = 'private-owner-token'
  const preview = {
    hostname: `foo.${app.hostname}`, projectDirectory: '/worktrees/foo/projects/flow-harness',
    worktree: 'foo', port: 5300, apiPort: 5300, pid: 123, token, ready: true,
  }
  leases.upsert(app, preview)
  assert.throws(() => leases.upsert(app, { ...preview, pid: 456, token: 'other-owner-token' }), /already has/)
  assert.equal(JSON.stringify(leases.snapshot()).includes(token), false)
  assert.equal(leases.snapshot()[0]?.expiresAt, 17000)
  t.mock.timers.tick(7001)
  assert.equal(leases.get(preview.hostname), undefined)
  leases.upsert(app, { ...preview, pid: 456, token: 'other-owner-token' })
  assert.deepEqual(events, ['lease.acquired', 'lease.expired', 'lease.acquired'])
})
