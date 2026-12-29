import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { APP_BY_ID, REPO_ROOT } from './config.ts'
import { writeCurrentRelease } from './releases.ts'
import { parseLocalListeners } from './local-listeners.ts'
import { previewPorts } from './previews.ts'

test('listener records retain IPv4, IPv6, process and port', () => {
  assert.deepEqual(parseLocalListeners('p42\ncnode\nn127.0.0.1:5213\nn[::1]:5213\np73\ncpostgres\nn*:5432\nn*:5432\n'), [
    { pid: 42, command: 'node', address: '127.0.0.1', port: 5213 },
    { pid: 42, command: 'node', address: '[::1]', port: 5213 },
    { pid: 73, command: 'postgres', address: '*', port: 5432 },
  ])
})

test('two Git worktrees get independent dev and WebSocket routes, with no built fallback', { timeout: 80_000 }, async t => {
  const root = await mkdtemp(path.join(REPO_ROOT, '+temp/warpgate-previews/fixtures-'))
  const children: ChildProcess[] = []
  const unknown = createServer((_req, res) => res.end('unmanaged'))
  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await exited
  }
  t.after(async () => {
    for (const child of children.reverse()) await stop(child)
    await new Promise<void>(resolve => unknown.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })

  const primary = path.join(root, 'primary')
  const fixtureProject = path.join(primary, 'projects/learnassess')
  await mkdir(path.join(fixtureProject, 'server'), { recursive: true })
  const fixtureSource = `
    import { createServer } from 'node:http';
    import { basename, resolve } from 'node:path';
    const id = basename(resolve('../..'));
    const server = createServer((req, res) => {
      if (req.url === '/page') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.setHeader('etag', '"fixture"');
        res.end('<html><head><title>Original title</title></head><body>' + id + '</body></html>');
      } else res.end(id);
    });
    server.on('upgrade', (_req, socket) => {
      socket.end('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\nX-Preview: ' + id + '\\r\\n\\r\\n');
    });
    server.listen(Number(process.env.WARPGATE_DEV_PORT), '127.0.0.1');
  `
  await writeFile(path.join(fixtureProject, 'server/dev.ts'), fixtureSource)
  const skillProject = path.join(primary, 'projects/skill-browser')
  await mkdir(path.join(skillProject, 'server'), { recursive: true })
  await writeFile(path.join(skillProject, 'server/dev.ts'), fixtureSource)
  const git = (...args: string[]) => execFileSync('git', ['-C', primary, ...args], { stdio: 'ignore' })
  git('init', '--quiet')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Preview fixture')
  for (const name of ['foo', 'bar', 'Invalid_Name']) {
    git('worktree', 'add', '--quiet', '--detach', path.join(root, name))
  }
  await symlink(path.join(REPO_ROOT, 'projects/warpgate/node_modules'), path.join(root, 'node_modules'), 'dir')
  for (const id of ['skills', 'sysync'] as const) {
    const configured = APP_BY_ID.get(id)!
    const local = { ...configured, projectDirectory: path.join(primary, 'projects', path.basename(configured.projectDirectory)) }
    const release = { releaseId: 'main', releaseDirectory: '.warpgate-release-main', builtAt: '2026-12-20T00:00:00Z' }
    const directory = path.join(local.projectDirectory, release.releaseDirectory)
    await mkdir(path.join(directory, 'frontend'), { recursive: true })
    await writeFile(path.join(directory, 'index.js'), "import Fastify from 'fastify'; export const app = Fastify(); app.get('/api/health', async () => ({ ok: true }));")
    await writeFile(path.join(directory, 'frontend/index.html'), `<html>${id} main build</html>`)
    await writeCurrentRelease(local, release)
  }
  unknown.listen(0, '127.0.0.1')
  await once(unknown, 'listening')
  const address = unknown.address()
  assert.ok(address && typeof address !== 'string')

  const { port } = await previewPorts(false)
  const source = path.join(REPO_ROOT, 'projects/warpgate/src')
  const env = { ...process.env, WARPGATE_PORT: String(port), WARPGATE_PRIVATE_PLANNING: '0', WARPGATE_SERVE_BUILDS: '0' }
  delete (env as NodeJS.ProcessEnv)['WARPGATE_PROJECTS_DIRECTORY']
  const output = new Map<ChildProcess, string>()
  function start(file: string, args: string[], cwd: string, extraEnv = {}) {
    const child = spawn(process.execPath, [path.join(source, file), ...args], { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    output.set(child, '')
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', data => output.set(child, output.get(child) + String(data)))
    return child
  }
  function call(host: string, url = '/', method = 'GET', body?: object, origin?: string) {
    return new Promise<{ code: number; body: string }>((resolve, reject) => {
      const payload = body && JSON.stringify(body)
      const outgoing = request({
        hostname: '127.0.0.1', port, method, path: url, headers: {
          host: `${host}:${port}`, 'content-type': 'application/json', accept: 'text/html',
          ...(origin ? { origin } : {}),
          ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        }, signal: AbortSignal.timeout(3_000),
      }, response => {
        let text = ''
        response.setEncoding('utf8').on('data', chunk => { text += String(chunk) })
        response.on('end', () => resolve({ code: response.statusCode!, body: text }))
        response.on('error', reject)
      })
      outgoing.on('error', reject)
      outgoing.end(payload)
    })
  }
  async function until(check: () => Promise<boolean>) {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* Service may still be starting. */ }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    assert.fail([...output.values()].join('\n'))
  }
  function upgrade(host: string) {
    return new Promise<string | string[] | undefined>((resolve, reject) => {
      const outgoing = request({
        host: '127.0.0.1', port, path: '/hmr', headers: { Host: host, Connection: 'Upgrade', Upgrade: 'websocket' },
        signal: AbortSignal.timeout(3_000),
      })
      outgoing.once('upgrade', (response, socket) => {
        socket.destroy()
        resolve(response.headers['x-preview'])
      })
      outgoing.once('response', response => { response.resume(); reject(new Error(`Unexpected ${response.statusCode}`)) })
      outgoing.once('error', reject)
      outgoing.end()
    })
  }

  const gateway = start('server.ts', [], primary, { WARPGATE_PROJECTS_DIRECTORY: path.join(primary, 'projects') })
  await until(async () => (await call('localhost', '/_warpgate/status')).code === 200)
  const foo = start('cli.ts', ['dev', 'learnassess'], path.join(root, 'foo/projects/learnassess'))
  const bar = start('cli.ts', ['dev', 'learnassess'], path.join(root, 'bar/projects/learnassess'))
  await until(async () => (await call('foo.learnassess.localhost')).body === 'foo'
    && (await call('bar.learnassess.localhost')).body === 'bar')
  assert.match(output.get(foo)!, /foo\.learnassess\.localhost/)
  assert.match(output.get(bar)!, /bar\.learnassess\.localhost/)
  assert.equal(await upgrade('foo.learnassess.localhost'), 'foo')
  assert.equal(await upgrade('bar.learnassess.localhost'), 'bar')

  const fooHost = 'foo.learnassess.localhost'
  const barHost = 'bar.learnassess.localhost'
  const toggle = `/_warpgate/preview-title?hostname=${fooHost}`
  assert.match((await call('localhost')).body, /Use app title/)
  assert.match((await call(fooHost, '/page')).body, /<title>foo<\/title>/)
  assert.match((await call(barHost, '/page')).body, /data-worktree="bar"/)
  assert.match((await call(fooHost, '/_warpgate/preview-title.js')).body, /MutationObserver/)
  assert.equal((await call('localhost', `${toggle}&mode=app`, 'POST', undefined, 'https://example.test')).code, 403)
  assert.equal((await call('warpgate.localhost', `${toggle}&mode=app`, 'POST')).code, 303)
  const takeLease = async () => {
    const { leases } = JSON.parse((await call('localhost', '/_warpgate/status')).body)
    return leases.find((lease: { hostname: string }) => lease.hostname === fooHost)
  }
  const updatedAt = (await takeLease()).updatedAt
  await until(async () => (await takeLease()).updatedAt > updatedAt)
  assert.equal((await takeLease()).useAppTitle, true)
  assert.match((await call(fooHost, '/page')).body, /<title>Original title<\/title>/)
  assert.match((await call('localhost')).body, /Use worktree title/)
  assert.match((await call(barHost, '/page')).body, /<title>bar<\/title>/)
  assert.equal((await call('localhost', `${toggle}&mode=worktree`, 'POST')).code, 303)
  assert.match((await call(fooHost, '/page')).body, /<title>foo<\/title>/)

  const fooDirectory = path.join(root, 'foo/projects/learnassess')
  const duplicate = start('cli.ts', ['dev', 'learnassess'], fooDirectory)
  assert.equal((await once(duplicate, 'exit'))[0], 0)
  assert.equal(output.get(duplicate)!.trim(), `http://foo.learnassess.localhost:${port}`)
  const { leases } = JSON.parse((await call('localhost', '/_warpgate/status')).body)
  assert.equal(leases.filter((lease: { hostname: string }) => lease.hostname === 'foo.learnassess.localhost').length, 1)
  assert.ok(leases.some((lease: { hostname: string, pid: number }) =>
    lease.hostname === 'foo.learnassess.localhost' && lease.pid === foo.pid))

  const requireNew = start('cli.ts', ['dev', 'learnassess'], fooDirectory, { WARPGATE_REQUIRE_NEW_DEV: '1' })
  assert.notEqual((await once(requireNew, 'exit'))[0], 0)
  assert.match(output.get(requireNew)!, /already has a dev lease/)
  assert.equal((await call('foo.learnassess.localhost')).body, 'foo')


  const invalid = start('cli.ts', ['dev', 'learnassess'], path.join(root, 'Invalid_Name/projects/learnassess'))
  assert.notEqual((await once(invalid, 'exit'))[0], 0)
  assert.match(output.get(invalid)!, /lowercase DNS label/)
  const denied = await call('localhost', '/_warpgate/dev-lease', 'PUT', {
    projectId: 'learnassess', hostname: 'invented.learnassess.localhost',
    projectDirectory: path.join(root, 'foo/projects/learnassess'),
  })
  assert.equal(denied.code, 409)
  assert.match(denied.body, /Hostname does not match/)
  await until(async () => (await call('skills.localhost')).body.includes('skills main build'))
  assert.match((await call('sysync.localhost')).body, /sysync main build/)
  const primarySkill = start('cli.ts', ['dev', 'skills'], skillProject)
  assert.notEqual((await once(primarySkill, 'exit'))[0], 0)
  assert.match(output.get(primarySkill)!, /built main version/)
  start('cli.ts', ['dev', 'skills'], path.join(root, 'foo/projects/skill-browser'))
  await until(async () => (await call('foo.skills.localhost')).body === 'foo')
  assert.match((await call('skills.localhost')).body, /skills main build/)
  const dashboard = await call('localhost')
  assert.match(dashboard.body, /foo\.learnassess\.localhost/)
  assert.match(dashboard.body, /bar\.learnassess\.localhost/)
  assert.match(dashboard.body, /Other local listeners/)
  assert.match(dashboard.body, /Local tools/)
  assert.match(dashboard.body, /<link rel="icon"[^>]+href="\/_warpgate\/icon-animated\.png">/)
  const icon = await fetch(`http://127.0.0.1:${port}/_warpgate/icon-animated.png`)
  assert.equal(icon.headers.get('content-type'), 'image/png')
  assert.ok(Buffer.from(await icon.arrayBuffer()).includes('acTL'), 'icon must stay animated')
  assert.match(dashboard.body, /foo\.skills\.localhost/)
  if (process.platform === 'darwin') assert.ok(dashboard.body.includes(`127.0.0.1:${address.port}`))

  await stop(foo)
  const stopped = await call('foo.learnassess.localhost')
  assert.equal(stopped.code, 503)
  assert.match(stopped.body, /Preview stopped/)
  assert.equal((await call('bar.learnassess.localhost')).body, 'bar')
  assert.equal((await call('learnassess.localhost')).code, 503)
  start('cli.ts', ['dev', 'learnassess'], path.join(root, 'foo/projects/learnassess'))
  await until(async () => (await call('foo.learnassess.localhost')).body === 'foo')

  // A killed launcher hands its running servers to the standby process.
  const leaseFor = async (hostname: string) => (JSON.parse((await call('localhost', '/_warpgate/status')).body)
    .leases as { hostname: string, pid: number, port: number, ready: boolean }[]).find(lease => lease.hostname === hostname)
  const before = await leaseFor(barHost)
  bar.kill('SIGKILL')
  await once(bar, 'exit')
  await until(async () => ((await leaseFor(barHost))?.pid ?? bar.pid) !== bar.pid)
  const adopted = await leaseFor(barHost)
  assert.ok(adopted)
  t.after(() => { try { process.kill(adopted.pid, 'SIGTERM') } catch { /* Already stopped below. */ } })
  assert.equal(adopted.port, before?.port)
  assert.equal((await call(barHost)).body, 'bar')
  // Worktree cleanup identifies the owner of a preview by this command shape.
  assert.match(execFileSync('ps', ['-p', String(adopted.pid), '-o', 'command='], { encoding: 'utf8' }), /cli\.ts\s+dev\s+learnassess(?:\s|$)/)

  // Both kinds of owner register again with a new gateway.
  await stop(gateway)
  start('server.ts', [], primary, { WARPGATE_PROJECTS_DIRECTORY: path.join(primary, 'projects') })
  await until(async () => (await call(barHost)).body === 'bar' && (await call(fooHost)).body === 'foo')
  assert.equal((await leaseFor(barHost))?.pid, adopted.pid)

  process.kill(adopted.pid, 'SIGTERM')
  await until(async () => (await call(barHost)).code === 503 && !await leaseFor(barHost))
  await assert.rejects(fetch(`http://127.0.0.1:${adopted.port}/`))
})
