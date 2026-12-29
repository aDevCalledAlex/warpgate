import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import type { BackendModule } from './built-app.ts'

import { APPS, APP_BY_ID, GATEWAY_PORT, servesLocalBuild, type AppConfig, type AppId } from './config.ts'
import { readCurrentRelease, writeCurrentRelease } from './releases.ts'
import { errorDetails } from './diagnostics.ts'
import { standBy, type StandbyState } from './standby.ts'
import { toolCommand } from './tool-command.ts'
import { assertPrimaryBuild, previewIdentity, previewPorts, projectInCheckout } from './previews.ts'

const warpgateOrigin = `http://127.0.0.1:${GATEWAY_PORT}`

function selectedApp(rawId: string | undefined): AppConfig {
  const app = APP_BY_ID.get(rawId as AppId)
  if (!app) throw new Error(`Unknown project: ${rawId ?? '(missing)'}`)
  return app
}

async function run(command: readonly string[], cwd: string): Promise<void> {
  const [file, ...args] = command
  if (!file) throw new Error('Missing command')
  await new Promise<void>((resolve, reject) => {
    const [executable, toolArgs] = toolCommand(file, args)
    const child = spawn(executable, toolArgs, { cwd, env: process.env, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command.join(' ')} exited with ${signal ?? code}`))
    })
  })
}

async function waitForDevServer(app: AppConfig, child: ReturnType<typeof spawn>): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Development command exited before it was ready')
    try {
      const [frontend, backend] = await Promise.all([
        fetch(`http://127.0.0.1:${app.devPort}/`, { signal: AbortSignal.timeout(750) }),
        fetch(`http://127.0.0.1:${app.apiPort}${app.healthPath}`, { signal: AbortSignal.timeout(750) }),
      ])
      await Promise.all([frontend.body?.cancel(), backend.body?.cancel()])
      if (frontend.status < 500 && backend.ok && child.exitCode === null && child.signalCode === null) return
    } catch {
      // The dev server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for ${app.id} dev server on port ${app.devPort}`)
}

async function dev(app: AppConfig): Promise<void> {
  const directory = process.env['WARPGATE_PROJECTS_DIRECTORY']
    ? app.projectDirectory
    : await projectInCheckout(app, process.cwd())
  const identity = await previewIdentity(app, directory)
  const ports = await previewPorts(app.devPort !== app.apiPort)
  const lease = { ...identity, ...ports, projectId: app.id, token: randomUUID(), pid: process.pid, ready: false }
  const target = { ...app, devPort: ports.port, apiPort: ports.apiPort }
  const [file, ...args] = app.devCommand.map(arg => arg.replaceAll('{port}', String(ports.port)))
  if (!file) throw new Error('Missing dev command')

  const previewUrl = `http://${identity.hostname}:${GATEWAY_PORT}`

  async function existingPreviewIsReady(): Promise<boolean> {
    const response = await fetch(`${warpgateOrigin}/_warpgate/status`, { signal: AbortSignal.timeout(2_000) })
    if (!response.ok) {
      await response.body?.cancel()
      return false
    }
    const { leases } = await response.json() as {
      leases: Array<{ hostname: string, projectId: string, projectDirectory: string, ready: boolean }>
    }
    const existing = leases.find(item => item.hostname === identity.hostname
      && item.projectId === app.id && item.projectDirectory === identity.projectDirectory && item.ready)
    if (!existing) return false

    const health = await fetch(`${warpgateOrigin}${app.healthPath}`, {
      headers: { host: new URL(previewUrl).host },
      redirect: 'manual',
      signal: AbortSignal.timeout(2_000),
    })
    await health.body?.cancel()
    return health.ok
  }

  async function updateLease(method: 'DELETE' | 'PUT', reuseReady = false): Promise<boolean> {
    const response = await fetch(`${warpgateOrigin}/_warpgate/dev-lease`, {
      method, headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lease), signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) {
      const detail = await response.text()
      if (reuseReady && response.status === 409 && await existingPreviewIsReady().catch(() => false)) {
        return false
      }
      throw new Error(`Warpgate lease ${method} failed: ${response.status} ${detail}`)
    }
    await response.body?.cancel()
    return true
  }

  if (!await updateLease('PUT', process.env['WARPGATE_REQUIRE_NEW_DEV'] !== '1')) {
    console.log(previewUrl)
    return
  }
  let stopping = false
  let heartbeatFailed = false
  let heartbeat: Promise<void> | undefined
  const timer = setInterval(() => {
    if (heartbeat || stopping) return
    heartbeat = updateLease('PUT').then(() => {
      if (heartbeatFailed) console.log(JSON.stringify({ event: 'lease.heartbeat-recovered', hostname: identity.hostname }))
      heartbeatFailed = false
    }).catch((error: unknown) => {
      if (!heartbeatFailed) console.error(JSON.stringify({ event: 'lease.heartbeat-failed', hostname: identity.hostname, ...errorDetails(error) }))
      heartbeatFailed = true
    }).finally(() => { heartbeat = undefined })
  }, 2_000)

  let child: ReturnType<typeof spawn> | undefined
  let standby: ReturnType<typeof spawn> | undefined
  const stop = (signal: NodeJS.Signals) => {
    stopping = true
    clearInterval(timer)
    if (!child?.pid) return
    try {
      if (process.platform === 'win32') child.kill(signal)
      else process.kill(-child.pid, signal)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }
  const interrupt = () => stop('SIGINT')
  const terminate = () => stop('SIGTERM')
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', terminate)

  try {
    const [executable, toolArgs] = toolCommand(file, args)
    child = spawn(executable, toolArgs, {
      cwd: identity.projectDirectory,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        WARPGATE_DEV_PORT: String(ports.port),
        WARPGATE_API_PORT: String(ports.apiPort),
        FLOW_PREVIEW_PORT: String(ports.port),
        FLOW_PREVIEW_HOSTNAME: identity.hostname,
        WARPGATE_PREVIEW_ORIGIN: `http://${identity.hostname}:${GATEWAY_PORT}`,
        LEARNASSESS_PUBLIC_ORIGIN: `http://${identity.hostname}:${GATEWAY_PORT}`,
        SETDEX_PUBLIC_ORIGIN: `http://${identity.hostname}:${GATEWAY_PORT}`,
        SETDEX_API_TARGET: `http://127.0.0.1:${ports.apiPort}`,
        PORT: String(ports.apiPort),
      },
      stdio: 'inherit', windowsHide: true, detached: process.platform !== 'win32',
    })
    if (child.pid && process.platform !== 'win32') {
      // Same command shape and directory as this launcher, so worktree cleanup recognises it.
      standby = spawn(process.execPath, [process.argv[1]!, 'dev', app.id, '--standby'], {
        cwd: identity.projectDirectory, env: process.env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
      standby.once('error', (error: unknown) => {
        console.error(JSON.stringify({ event: 'standby.failed', hostname: identity.hostname, ...errorDetails(error) }))
      })
      standby.unref()
      standby.channel?.unref()
    }
    const informStandby = () => {
      if (standby?.connected && child?.pid) standby.send({ lease, groupId: child.pid } satisfies StandbyState, () => undefined)
    }
    informStandby()
    const exit = new Promise<number>((resolve, reject) => {
      child!.once('error', reject)
      child!.once('exit', (code) => resolve(code ?? (stopping ? 0 : 1)))
    })
    const ready = await Promise.race([
      waitForDevServer(target, child).then(() => true),
      exit.then(code => {
        if (!stopping) throw new Error(`Development command exited before it was ready (${code})`)
        return false
      }),
    ])
    if (!ready || stopping) return
    await heartbeat
    lease.ready = true
    await updateLease('PUT')
    informStandby()
    console.log(previewUrl)
    process.exitCode = await exit
  } finally {
    stop('SIGTERM')
    standby?.kill('SIGKILL')
    await heartbeat
    await updateLease('DELETE').catch(() => undefined)
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
  }
}

function releaseId(): string {
  return `${new Date().toISOString().replaceAll(/[-:.TZ]/g, '')}-${randomUUID().slice(0, 8)}`
}

async function smokeTest(app: AppConfig, backendPath: string): Promise<void> {
  if (app.smokeCommand) {
    await run([...app.smokeCommand, backendPath], app.projectDirectory)
    return
  }
  const module = await import(pathToFileURL(backendPath).href) as BackendModule
  try {
    await module.app.ready()
    const responses = await Promise.all([
      module.app.inject({ method: 'GET', url: app.healthPath }),
      module.app.inject({ method: 'GET', url: app.smokePath }),
    ])
    for (const response of responses) {
      if (response.statusCode !== 200) {
        throw new Error(`${app.id} smoke test returned ${response.statusCode}: ${response.body}`)
      }
    }
  } finally { await module.app.close() }
}

async function waitForActivation(app: AppConfig, releaseId: string): Promise<void> {
  const deadline = Date.now() + 35_000
  while (Date.now() < deadline) {
    let response: Response
    try {
      response = await fetch(`${warpgateOrigin}/_warpgate/status`, {
        signal: AbortSignal.timeout(2_000),
      })
    } catch {
      await new Promise(resolve => setTimeout(resolve, 250))
      continue
    }
    if (response.ok) {
      const status = await response.json() as {
        projects?: { id?: string; release?: { releaseId?: string } | null }[]
      }
      const project = status.projects?.find(project => project.id === app.id)
      if ((await readCurrentRelease(app)).releaseId !== releaseId) throw new Error(`${app.id} build superseded before restart completed`)
      if (project?.release?.releaseId === releaseId) {
        console.log(`${app.id} activated ${releaseId}`)
        return
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`${app.id} release ${releaseId} is published, not yet activated. Check task -d projects/warpgate doctor; the build itself succeeded.`)
}

async function requestActivation(app: AppConfig, releaseId: string): Promise<void> {
  if (!servesLocalBuild(app)) return
  if (process.env['WARPGATE_DEFER_ACTIVATION'] === '1') {
    console.log(`${app.id} published; activation explicitly deferred`)
    return
  }
  let response: Response
  try {
    response = await fetch(`${warpgateOrigin}/_warpgate/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: app.id, releaseId }),
      signal: AbortSignal.timeout(2_000),
    })
  } catch (error) {
    console.log(`Release published; activation request did not reach Warpgate. It will load at next start (${String(error)})`)
    return
  }
  if (response.status === 409) {
    throw new Error(`Release published, not activated: ${await response.text()}. Choose wait or interrupt explicitly; task dev remains available.`)
  }
  if (!response.ok) throw new Error(`Release published; restart request returned ${response.status}: ${await response.text()}`)
  const result = await response.json() as { state?: string }
  console.log(`Warpgate activation ${result.state ?? 'requested'}`)
  await waitForActivation(app, releaseId)
}

async function build(app: AppConfig): Promise<void> {
  if (app.localTool && !process.env['WARPGATE_PROJECTS_DIRECTORY']) {
    await assertPrimaryBuild(app.projectDirectory)
  }
  if (app.devOnly) { console.log(`${app.title} uses dev mode. No release to build.`); return }
  if (app.staticDirectory) { console.log(`${app.title} serves source files directly; no build required`); return }
  if (app.remoteOrigin) { console.log(`${app.title} runs on Nucleus: ${app.remoteOrigin}. Deploy with projects/nucleus/scripts/27-deploy-setdex.sh.`); return }
  const id = releaseId()
  const releaseDirectory = `.warpgate-release-${id}`
  const releaseRoot = path.join(app.projectDirectory, releaseDirectory)
  const frontend = path.join(releaseRoot, 'frontend')
  await mkdir(releaseRoot)

  await run(['pnpm', 'exec', 'tsc', '-b'], app.projectDirectory)
  await run(['pnpm', 'exec', 'tsdown', 'server/index.ts', '--format', 'esm', '--target', app.id === 'setdex' ? 'node24' : 'node20', '--out-dir', releaseRoot], app.projectDirectory)
  await run(['pnpm', 'exec', 'vite', 'build', '--outDir', frontend, '--emptyOutDir'], app.projectDirectory)
  const backend = path.join(releaseRoot, 'index.js')
  await smokeTest(app, backend)
  await writeCurrentRelease(app, {
    releaseId: id,
    releaseDirectory,
    builtAt: new Date().toISOString(),
  })
  console.log(`${app.id} published ${releaseDirectory}`)
  await requestActivation(app, id)
}

const [command, rawAppId] = process.argv.slice(2)
if (command === 'restart') {
  if (rawAppId !== 'wait' && rawAppId !== 'interrupt') throw new Error('Usage: node src/cli.ts restart <wait|interrupt>')
  const restartToken = process.argv[4]
  if (rawAppId === 'interrupt' && !restartToken) throw new Error('Inspect doctor, then use restart interrupt <restartToken> to approve that exact work snapshot')
  const response = await fetch(`${warpgateOrigin}/_warpgate/restart`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: rawAppId, restartToken }), signal: AbortSignal.timeout(3000),
  })
  const result = await response.text()
  if (!response.ok) throw new Error(`Restart decision rejected: ${response.status} ${result}`)
  console.log(result)
} else if (command === 'build-local-tools') {
  for (const app of APPS.filter(project => project.localTool)) {
    try { await build(app) }
    catch (error) {
      console.error(`Warpgate: ${app.id} build failed; retaining its current release`, error)
      process.exitCode = 1
    }
  }
} else if (command === 'doctor') {
  try {
    const response = await fetch(`${warpgateOrigin}/_warpgate/status`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error(`Status endpoint returned HTTP ${response.status}`)
    console.log(JSON.stringify(await response.json(), null, 2))
  } catch (error) {
    console.error(`Warpgate is unreachable at ${warpgateOrigin}: ${String(error)}`)
    process.exitCode = 1
  }
} else {
  const app = selectedApp(rawAppId)
  if (command === 'dev' && process.argv[4] === '--standby') await standBy(warpgateOrigin)
  else if (command === 'dev') await dev(app)
  else if (command === 'build') await build(app)
  else throw new Error('Usage: node src/cli.ts doctor | build-local-tools | <build|dev> <project>')
}
