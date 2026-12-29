import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import path from 'node:path'
import { APPS, REPO_ROOT } from './config.ts'
import { loadBuiltApp, trackBuiltRequest, retireBuiltApp, isMutation } from './built-app.ts'
import { readCurrentRelease, readGoodRelease, writeCurrentRelease, writeGoodRelease } from './releases.ts'

async function fixture() {
  const directory = await mkdtemp(path.join(REPO_ROOT, '+temp/warpgate-runtime-test-'))
  const config = { ...APPS.find(app => app.id === 'consumables')!, projectDirectory: directory }
  const release = { releaseId: 'fixture', releaseDirectory: '.warpgate-release-fixture', builtAt: '2026-10-14T00:00:00Z' }
  const root = path.join(directory, release.releaseDirectory)
  await mkdir(path.join(root, 'frontend'), { recursive: true })
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ type: 'module' }))
  await symlink(path.join(REPO_ROOT, 'projects/warpgate/node_modules'), path.join(directory, 'node_modules'), 'dir')
  await writeFile(path.join(root, 'frontend/index.html'), '<html>fixture</html>')
  const source = `import Fastify from 'fastify'; export const app=Fastify();
    app.get('/api/health', async()=>({ok:true}));
    app.get('/api/events', async(_request,reply)=>{reply.hijack();reply.raw.writeHead(200,{'content-type':'text/event-stream'});reply.raw.write('data: ready\\n\\n');});`
  await writeFile(path.join(root, 'index.js'), source)
  return { directory, config, release, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

test('static apps serve source edits without a release or separate server', async () => {
  const directory = await mkdtemp(path.join(REPO_ROOT, '+temp/warpgate-static-test-'))
  await mkdir(path.join(directory, 'public'))
  await writeFile(path.join(directory, 'public/index.html'), '<html>Warcraft</html>')
  await writeFile(path.join(directory, 'public/app.js'), 'original')
  const config = { ...APPS.find(app => app.id === 'warcraft')!, projectDirectory: directory }
  const app = await loadBuiltApp(config, { releaseId: 'source', releaseDirectory: 'public', builtAt: new Date().toISOString() })
  try {
    assert.equal((await app.backend.inject('/')).body, '<html>Warcraft</html>')
    assert.equal((await app.backend.inject('/app.js')).body, 'original')
    await writeFile(path.join(directory, 'public/app.js'), 'edited')
    assert.equal((await app.backend.inject('/app.js')).body, 'edited')
    assert.equal((await app.backend.inject('/api/missing')).statusCode, 404)
  } finally { await app.backend.close(); await rm(directory, { recursive: true, force: true }) }
})

test('actual HTTP stream drains on retirement without closing the shared listener', async () => {
  const f = await fixture()
  const app = await loadBuiltApp(f.config, f.release)
  const server = createServer((req, res) => { trackBuiltRequest(app, req, res); app.backend.server.emit('request', req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  try {
    const outgoing = request({ hostname: '127.0.0.1', port: address.port, path: '/api/events' })
    const responseReady = once(outgoing, 'response'); outgoing.end()
    const [response] = await responseReady
    const ended = once(response, 'end'); response.resume()
    while (!app.responses.size) await new Promise(resolve => setImmediate(resolve))
    await retireBuiltApp(app, { drainMs: 1 })
    await ended
    assert.equal(app.responses.size, 0)
    assert.equal(app.mutations.size, 0)
    assert.equal(server.listening, true)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup() }
})

test('static wildcard preserves API priority, SPA fallback, and private file boundaries', async () => {
  const f = await fixture()
  const root = path.join(f.directory, f.release.releaseDirectory)
  await mkdir(path.join(root, 'frontend/assets'))
  await writeFile(path.join(root, 'frontend/assets/app.js'), 'window.fixture=true;')
  await writeFile(path.join(root, 'private.json'), '{"secret":true}')
  const app = await loadBuiltApp(f.config, f.release)
  try {
    assert.equal((await app.backend.inject('/api/health')).json().ok, true)
    const asset = await app.backend.inject('/assets/app.js')
    assert.equal(asset.statusCode, 200)
    assert.equal(asset.body, 'window.fixture=true;')
    assert.equal((await app.backend.inject('/client/route')).body, '<html>fixture</html>')
    assert.equal((await app.backend.inject('/api/missing')).statusCode, 404)
    assert.ok(!(await app.backend.inject('/private.json')).body.includes('secret'))
    await writeFile(path.join(root, 'frontend/assets/later.js'), 'later')
    assert.equal((await app.backend.inject('/assets/later.js')).body, 'later')
  } finally { await app.backend.close(); await f.cleanup() }
})

test('retirement never closes active mutating work', async () => {
  const f = await fixture(), app = await loadBuiltApp(f.config, f.release)
  app.isBusy = () => true
  await assert.rejects(retireBuiltApp(app), /mutating work/)
  assert.equal((await app.backend.inject('/api/health')).statusCode, 200)
  app.isBusy = () => false; await retireBuiltApp(app); await f.cleanup()
})

test('legacy GET apply-updates endpoint is treated as mutation, ordinary streams are not', () => {
  const config = APPS.find(app => app.id === 'sysync')!
  assert.equal(isMutation(config, { method: 'GET', url: '/api/apply-updates/stream?x=1' }), true)
  assert.equal(isMutation(config, { method: 'GET', url: '/api/state/updates/stream' }), false)
  assert.equal(isMutation(config, { method: 'POST', url: '/api/apply' }), true)
})

test('concurrent atomic publications do not corrupt current or accepted pointers', async () => {
  const f = await fixture()
  try {
    await writeGoodRelease(f.config, f.release)
    await Promise.all(Array.from({ length: 20 }, (_value, index) => writeCurrentRelease(f.config, { ...f.release, releaseId: String(index) })))
    assert.match((await readCurrentRelease(f.config)).releaseId, /^\d+$/)
    assert.equal((await readGoodRelease(f.config)).releaseId, 'fixture')
  } finally { await f.cleanup() }
})
