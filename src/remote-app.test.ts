import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadRemoteApp } from './remote-app.ts'
import { APP_BY_ID } from './config.ts'

test('Setdex remote launcher preserves deep links, cannot redirect to another host, and never replays writes', async () => {
  const app = await loadRemoteApp({ ...APP_BY_ID.get('setdex')!, remoteOrigin: 'https://general.tail6c131a.ts.net:9443' })
  try {
    const response = await app.backend.inject('/sets/one?view=moments')
    assert.equal(response.statusCode, 307)
    assert.equal(response.headers.location, 'https://general.tail6c131a.ts.net:9443/sets/one?view=moments')
    const external = await app.backend.inject('//evil.example/sets')
    assert.ok(String(external.headers.location).startsWith('https://general.tail6c131a.ts.net:9443/'))
    assert.equal((await app.backend.inject({ method: 'POST', url: '/api/v1/jobs', payload: {} })).statusCode, 409)
    assert.equal(app.isBusy(), false)
  } finally { await app.backend.close() }
})
