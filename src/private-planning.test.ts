import assert from 'node:assert/strict'
import { once } from 'node:events'
import { get } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { privatePlanningServer } from './private-planning.ts'

test('private ingress exposes only planning without tokens and rejects rebinding hosts', async () => {
  let calls = 0
  const server = privatePlanningServer((request, response) => {
    calls++
    assert.equal(request.headers.host, 'consumables.localhost')
    response.writeHead(200)
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const hostStatus = (host: string) => new Promise<number | undefined>((resolve, reject) => {
    get(url + '/api/v1/planning/', { headers: { host } }, response => { response.resume(); resolve(response.statusCode) }).on('error', reject)
  })
  try {
    for (const path of ['/', '/api/model', '/_warpgate/status', '/api/v1/planning/../health', '/api/v1/planning%2fcatalog', '/api/v1/planning/commands/']) {
      assert.equal((await fetch(url + path, { headers: { host: 'jbp.localhost' } })).status, 404)
    }
    assert.equal(calls, 0)
    assert.equal(await hostStatus('evil.example'), 404)
    assert.equal((await fetch(url + '/api/v1/planning/')).status, 200)
    assert.equal(await hostStatus('alexs-air.tail6c131a.ts.net'), 200)
    assert.equal(await hostStatus('alexs-macbook-air.tail6c131a.ts.net'), 200)
    assert.equal((await fetch(url + '/api/v1/planning/commands', { method: 'POST', body: '{}' })).status, 200)
    for (const path of ['/diary?date=2026-10-28', '/diary/preferences', '/diary/foods?q=rice', '/diary/history?id=one', '/diary/job?id=one', '/voice?date=2026-10-28', '/voice/audio?id=one']) {
      assert.equal((await fetch(url + '/api/v1/planning' + path)).status, 200)
      assert.equal((await fetch(url + '/api/v1/planning' + path, { method: 'POST' })).status, 404)
    }
    for (const path of ['/diary/commands','/diary/preview','/voice/review']) {
      assert.equal((await fetch(url + '/api/v1/planning' + path, { method: 'POST', body: '{}' })).status, 200)
      assert.equal((await fetch(url + '/api/v1/planning' + path)).status, 404)
    }
    assert.equal((await fetch(url + '/api/v1/planning/voice/audio/')).status, 404)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
