import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { trackGatewayHandlers } from './gateway-work.mjs'

test('tracked apps serve complete static JavaScript with its content type', async () => {
  const app = Fastify()
  const work = trackGatewayHandlers(app)
  await app.register(fastifyStatic, { root: import.meta.dirname, index: false })
  try {
    const response = await app.inject('/gateway-work.mjs')
    assert.equal(response.statusCode, 200)
    assert.match(response.headers['content-type'] ?? '', /javascript/)
    assert.match(response.body, /export function trackGatewayHandlers/)
    assert.equal(work.isBusy(), false)
  } finally { await app.close() }
})

test('reads remain idle, failed writes finish, detached jobs outlive their response', async () => {
  const app = Fastify()
  const work = trackGatewayHandlers(app)
  let releaseRead!: () => void
  let readEntered!: () => void
  const started = new Promise<void>(resolve => { readEntered = resolve })
  const pending = new Promise<void>(resolve => { releaseRead = resolve })
  let finishJob!: () => boolean
  app.get('/read', async () => { readEntered(); await pending; return { ok: true } })
  app.post('/fail', async () => { throw new Error('controlled failure') })
  app.post('/job', async () => { finishJob = work.begin('Detached test job'); return { started: true } })
  try {
    const reading = app.inject('/read')
    await started
    assert.equal(work.isBusy(), false)
    releaseRead(); await reading
    assert.equal((await app.inject({ method: 'POST', url: '/fail' })).statusCode, 500)
    assert.equal(work.isBusy(), false)
    assert.equal((await app.inject({ method: 'POST', url: '/job' })).statusCode, 200)
    assert.equal(work.isBusy(), true)
    assert.deepEqual(work.snapshot().map(item => item.name), ['Detached test job'])
    finishJob()
    assert.equal(work.isBusy(), false)
    assert.equal(finishJob(), false)
  } finally { releaseRead(); finishJob?.(); await app.close() }
})

test('an explicitly mutating GET is tracked until its handler completes', async () => {
  const app = Fastify()
  const work = trackGatewayHandlers(app, request => request.url === '/apply')
  let finish!: () => void
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const pending = new Promise<void>(resolve => { finish = resolve })
  app.get('/apply', async () => { entered(); await pending; return { ok: true } })
  try {
    const response = app.inject('/apply')
    await started
    assert.equal(work.isBusy(), true)
    finish(); await response
    assert.equal(work.isBusy(), false)
  } finally { finish(); await app.close() }
})
