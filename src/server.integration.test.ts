import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, request } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { APPS, REPO_ROOT } from './config.ts'
import { writeCurrentRelease } from './releases.ts'

test('isolated gateway requires restart decisions, preserves waiting service and recovers last-good', { timeout: 90000 }, async () => {
  const root = await mkdtemp(path.join(REPO_ROOT, '+temp/warpgate-integration-'))
  const apps = APPS.map(app => ({ ...app, projectDirectory: path.join(root, path.basename(app.projectDirectory)) }))
  const target = apps.find(app => app.id === 'consumables')!, other = apps.find(app => app.id === 'sysync')!
  const source = (version: string, wait = 0) => `import Fastify from 'fastify';
    import {writeFile} from 'node:fs/promises';
    import {trackGatewayHandlers} from ${JSON.stringify(path.join(REPO_ROOT, 'projects/warpgate/src/gateway-work.mjs'))};
    await new Promise(resolve=>setTimeout(resolve,${wait}));
    export const app=Fastify(); let busy=false;const work=trackGatewayHandlers(app);
    export function isGatewayBusy(){return busy||work.isBusy();}
    export const gatewayActiveWork=work.snapshot;
    app.addHook('onClose',async()=>{await writeFile(new URL('./closed.marker',import.meta.url),'closed');});
    app.get('/api/events',async(_request,reply)=>{reply.hijack();reply.raw.writeHead(200,{'content-type':'text/event-stream'});reply.raw.write('ready');return reply;});
    app.get('/api/health',async()=>({ok:true}));
    app.get('/api/version',async()=>({version:${JSON.stringify(version)}}));
    app.get('/api/model',async()=>({version:${JSON.stringify(version)}}));
    app.post('/api/slow-write',async()=>{await new Promise(resolve=>setTimeout(resolve,1000));return {written:true};});
    app.post('/api/work',async()=>{busy=true;const done=work.begin('Synthetic background job');setTimeout(()=>{busy=false;done();},3000);return {started:true};});`
  async function publish(app: typeof target, version: string, body = source(version)) {
    const release = { releaseId: version, releaseDirectory: '.warpgate-release-' + version, builtAt: '2026-10-14T00:00:00Z' }
    const directory = path.join(app.projectDirectory, release.releaseDirectory)
    await mkdir(path.join(directory, 'frontend'), { recursive: true })
    await writeFile(path.join(directory, 'index.js'), body)
    await writeFile(path.join(directory, 'frontend/index.html'), '<html>isolated</html>')
    await writeCurrentRelease(app, release)
  }
  for (const app of apps) {
    await mkdir(app.projectDirectory, { recursive: true })
    if (app.staticDirectory) {
      await mkdir(path.join(app.projectDirectory, app.staticDirectory))
      await writeFile(path.join(app.projectDirectory, app.staticDirectory, 'index.html'), '<html>static</html>')
      continue
    }
    await symlink(path.join(REPO_ROOT, 'projects/warpgate/node_modules'), path.join(app.projectDirectory, 'node_modules'), 'dir')
    await publish(app, 'initial')
  }
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening')
  const address = reservation.address(); assert.ok(address && typeof address === 'object')
  const port = address.port; await new Promise<void>(resolve => reservation.close(() => resolve()))
  const env = { ...process.env, SETDEX_GATEWAY_LOCAL: '1', WARPGATE_SERVE_BUILDS: '1', WARPGATE_PRIVATE_PLANNING: '1', WARPGATE_PORT: String(port), WARPGATE_PLANNING_PORT: '0', WARPGATE_PROJECTS_DIRECTORY: root }
  let child: ReturnType<typeof spawn> | undefined
  async function start() {
    child = spawn(process.execPath, ['src/server.ts'], { cwd: path.join(REPO_ROOT, 'projects/warpgate'), env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout!.on('data', () => {}); child.stderr!.on('data', () => {})
    await until(async () => { const status = await call('GET', '/_warpgate/status'); return status.code === 200 })
  }
  async function stop() {
    if (child && child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit }
  }
  async function call(method: string, url: string, body?: unknown, host = 'localhost') {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    return new Promise<{ code: number; body: Record<string, unknown> }>((resolve, reject) => {
      const outgoing = request({ hostname: '127.0.0.1', port, method, path: url, headers: { host: `${host}:${port}`, 'content-type': 'application/json', ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }) } }, response => {
        let text = ''; response.on('data', data => { text += data }); response.on('end', () => resolve({ code: response.statusCode!, body: JSON.parse(text) as Record<string, unknown> }))
      })
      outgoing.on('error', reject); outgoing.end(payload)
    })
  }
  async function until(check: () => Promise<boolean>) {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* listener may still be starting */ }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('Isolated gateway condition timed out')
  }
  async function cliBuild() {
    return new Promise<{ code: number; output: string }>((resolve, reject) => {
      const builder = spawn(process.execPath, ['src/cli.ts', 'build', target.id], { cwd: path.join(REPO_ROOT, 'projects/warpgate'), env: { ...env, WARPGATE_DEFER_ACTIVATION: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      builder.stdout.on('data', value => { output += value }); builder.stderr.on('data', value => { output += value })
      builder.once('error', reject); builder.once('exit', code => resolve({ code: code ?? 1, output }))
    })
  }
  try {
    await start()
    const pid = child!.pid
    const events = request({ hostname: '127.0.0.1', port, path: '/api/events', headers: { host: target.hostname } })
    const eventsReady = once(events, 'response'); events.end()
    const [eventResponse] = await eventsReady
    eventResponse.resume()
    assert.equal((await call('POST', '/_warpgate/restart')).code, 202)
    await call('POST', '/api/work', {}, other.hostname)
    await until(async () => (await call('GET', '/_warpgate/status')).body['restartRequested'] === false)
    const decision = await call('POST', '/_warpgate/restart')
    assert.equal(decision.code, 409)
    assert.equal(decision.body['status'], 'decision-required')
    assert.deepEqual(decision.body['activeProjects'], [other.id])
    assert.equal((await call('GET', '/_warpgate/status')).body['restartRequested'], false)
    const aborted = request({ hostname: '127.0.0.1', port, method: 'POST', path: '/api/slow-write', headers: { host: target.hostname } })
    aborted.on('error', () => {}); aborted.end()
    await until(async () => {
      const status = await call('GET', '/_warpgate/status')
      return (status.body['projects'] as {id: string; activeWork: {name: string}[]}[]).find(p=>p.id===target.id)?.activeWork.some(work=>work.name==='POST /api/slow-write') ?? false
    })
    aborted.destroy()
    const afterAbort = await call('POST', '/_warpgate/restart')
    assert.equal(afterAbort.code, 409)
    assert.ok((afterAbort.body['activeProjects'] as string[]).includes(target.id))
    await publish(target, 'latest')
    assert.equal((await call('POST', '/_warpgate/restart', { decision: 'wait' })).code, 202)
    assert.equal((await call('GET', '/api/version', undefined, target.hostname)).body['version'], 'initial')
    const lease = { projectId: target.id, pid: process.pid, token: 'isolated-development-lease-token' }
    assert.equal((await call('PUT', '/_warpgate/dev-lease', lease)).code, 200)
    const waitingStatus = await call('GET', '/_warpgate/status')
    assert.equal((waitingStatus.body['projects'] as {id: string; mode: string}[]).find(p=>p.id===target.id)?.mode, 'dev')
    assert.equal(child!.pid, pid)
    assert.equal((await call('DELETE', '/_warpgate/dev-lease', lease)).code, 200)
    await until(async () => child!.exitCode !== null)
    assert.equal(await readFile(path.join(target.projectDirectory, '.warpgate-release-initial/closed.marker'), 'utf8'), 'closed')
    await start()
    assert.equal((await call('GET', '/api/version', undefined, target.hostname)).body['version'], 'latest')
    await stop()
    await publish(target, 'broken', 'throw new Error("deliberate startup failure");')
    await start()
    assert.equal((await call('GET', '/api/version', undefined, target.hostname)).body['version'], 'latest')
    await stop()
    await publish(target, 'latest')
    await start()
    // Genuine CLI failure before publication must preserve current and accepted pointers.
    const failed = await cliBuild()
    assert.notEqual(failed.code, 0)
    assert.equal(JSON.parse(await readFile(path.join(target.projectDirectory, '.warpgate-current.json'), 'utf8')).releaseId, 'latest')
    // Build two real, isolated releases concurrently using the normal toolchain.
    await rm(path.join(target.projectDirectory, 'node_modules'))
    const modules = path.join(target.projectDirectory, 'node_modules')
    const installed = path.join(REPO_ROOT, 'projects/consumables-ui/node_modules')
    await mkdir(path.join(modules, '.bin'), { recursive: true })
    for (const entry of await readdir(installed)) {
      if (!entry.startsWith('.')) await symlink(path.join(installed, entry), path.join(modules, entry))
    }
    const require = createRequire(path.join(REPO_ROOT, 'projects/consumables-ui/package.json'))
    for (const [command, dependency] of [['tsc', 'typescript'], ['tsdown', 'tsdown'], ['vite', 'vite']] as const) {
      if (command === 'tsc') {
        await symlink(path.join(REPO_ROOT, 'node_modules/.bin/tsc'), path.join(modules, '.bin', command))
        continue
      }
      const manifest = require.resolve(dependency + '/package.json')
      const packageJson = JSON.parse(await readFile(manifest, 'utf8'))
      const bin = typeof packageJson.bin === 'string' ? packageJson.bin : packageJson.bin[command]
      await symlink(path.join(path.dirname(manifest), bin), path.join(modules, '.bin', command))
    }
    await mkdir(path.join(target.projectDirectory, 'server'), { recursive: true })
    await writeFile(path.join(target.projectDirectory, 'server/index.ts'), source('cli-built'))
    await writeFile(path.join(target.projectDirectory, 'index.html'), '<html><body>build fixture</body></html>')
    await writeFile(path.join(target.projectDirectory, 'package.json'), JSON.stringify({ name: 'warpgate-fixture', type: 'module', dependencies: { fastify: '*' } }))
    await writeFile(path.join(target.projectDirectory, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: false\n')
    await writeFile(path.join(target.projectDirectory, 'tsdown.config.ts'), await readFile(path.join(REPO_ROOT, 'projects/consumables-ui/tsdown.config.ts'), 'utf8'))
    await writeFile(path.join(target.projectDirectory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true, skipLibCheck: true, types: ['node'] }, include: ['server/index.ts'] }))
    // Compilation can succeed while the smoke health check fails: neither pointer may advance.
    const beforeSmoke = await readFile(path.join(target.projectDirectory, '.warpgate-current.json'), 'utf8')
    const goodBeforeSmoke = await readFile(path.join(target.projectDirectory, '.warpgate-good.json'), 'utf8')
    await writeFile(path.join(target.projectDirectory, 'server/index.ts'), source('unhealthy').replace('async()=>({ok:true})', 'async(_request,reply)=>reply.code(500).send({ok:false})'))
    const unhealthy = await cliBuild()
    assert.notEqual(unhealthy.code, 0)
    assert.match(unhealthy.output, /health|smoke/i)
    assert.equal(await readFile(path.join(target.projectDirectory, '.warpgate-current.json'), 'utf8'), beforeSmoke)
    assert.equal(await readFile(path.join(target.projectDirectory, '.warpgate-good.json'), 'utf8'), goodBeforeSmoke)
    await writeFile(path.join(target.projectDirectory, 'server/index.ts'), source('cli-built'))
    const results = await Promise.all([cliBuild(), cliBuild()])
    assert.ok(results.some(result => result.code === 0), JSON.stringify(results))
    for (const result of results) assert.ok(result.code === 0 || result.output.toLowerCase().includes('supersed'), result.output)
    const published = JSON.parse(await readFile(path.join(target.projectDirectory, '.warpgate-current.json'), 'utf8'))
    await stop(); await start()
    const restartedStatus = await call('GET', '/_warpgate/status')
    assert.equal((restartedStatus.body['projects'] as {id: string; release: {releaseId: string}}[]).find(p=>p.id===target.id)?.release.releaseId, published.releaseId)
    assert.equal((await call('GET', '/api/version', undefined, target.hostname)).body['version'], 'cli-built')
    await call('POST', '/api/work', {}, other.hostname)
    const snapshot = (await call('GET', '/_warpgate/status')).body['restartToken']
    await call('POST', '/api/work', {}, target.hostname)
    assert.equal((await call('POST', '/_warpgate/restart', { decision: 'interrupt', restartToken: snapshot })).code, 409)
    const latestSnapshot = (await call('GET', '/_warpgate/status')).body['restartToken']
    assert.equal((await call('POST', '/_warpgate/restart', { decision: 'interrupt', restartToken: latestSnapshot })).body['status'], 'interrupt-authorized')
    await until(async () => child!.exitCode !== null)
  } finally { await stop(); await rm(root, { recursive: true, force: true }) }
})
