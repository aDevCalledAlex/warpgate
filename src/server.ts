import { Agent as HttpsAgent } from 'node:https'
import { isIP } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import type { Duplex } from 'node:stream'

import httpProxy from 'http-proxy'

import {
  APPS,
  APP_BY_HOSTNAME,
  APP_BY_ID,
  GATEWAY_HOST,
  GATEWAY_PORT,
  SERVE_LEGACY_BUILDS,
  appUrl,
  servesLocalBuild,
  type AppConfig,
  type AppId,
} from './config.ts'
import { Diagnostics, errorDetails } from './diagnostics.ts'
import { loadRemoteApp } from './remote-app.ts'
import { DevLeases } from './leases.ts'
import { dnsLabel, previewIdentity } from './previews.ts'
import { forwardPreviewTitle, isPreviewNavigation, previewTitleScript, previewTitleScriptPath } from './preview-title.ts'
import { otherLocalListeners } from './local-listeners.ts'
import { privatePlanningServer } from './private-planning.ts'
import { loadApps } from './load-apps.ts'
import { readCurrentRelease, readGoodRelease, writeGoodRelease, type CurrentRelease } from './releases.ts'
import { activeMutationIds, loadBuiltApp, trackBuiltRequest, type BuiltApp as LoadedApp } from './built-app.ts'

const diagnostics = new Diagnostics()
const leases = new DevLeases((event, details) => diagnostics.event(event, details))
const loadErrors = new Map<AppId, Record<string, unknown>>()
const requestStates = new WeakMap<IncomingMessage, ReturnType<Diagnostics['begin']>>()
const loadedApps = new Map<AppId, LoadedApp>()
const retiringApps = new Set<LoadedApp>()
const proxy = httpProxy.createProxyServer({ changeOrigin: true, ws: true, xfwd: true, proxyTimeout: 60_000 })
const previewTitles = new WeakMap<IncomingMessage, string>()
const upgradedSockets = new Set<Duplex>()
const planningPort = Number(process.env['WARPGATE_PLANNING_PORT'] ?? 4171)
const planningEnabled = process.env['WARPGATE_PRIVATE_PLANNING'] !== '0'
const planningAuthority = process.env['WARPGATE_PLANNING_AUTHORITY']
if (planningAuthority && new URL(planningAuthority).origin !== planningAuthority) {
  throw new Error('WARPGATE_PLANNING_AUTHORITY must be an origin with no path')
}
if (planningAuthority && !planningAuthority.startsWith('https://')) {
  throw new Error('WARPGATE_PLANNING_AUTHORITY must use HTTPS')
}
const planningAddress = process.env['WARPGATE_PLANNING_ADDRESS']
if (planningAddress && (!planningAuthority || !isIP(planningAddress))) {
  throw new Error('WARPGATE_PLANNING_ADDRESS requires an authority and a literal IP')
}
const planningUpstream = planningAuthority ? new URL(planningAuthority) : undefined
const planningAgent = planningAddress && planningUpstream
  ? new HttpsAgent({ servername: planningUpstream.hostname })
  : undefined
const planningTarget = planningAddress && planningUpstream
  ? `https://${isIP(planningAddress) === 6 ? `[${planningAddress}]` : planningAddress}${planningUpstream.port ? `:${planningUpstream.port}` : ''}`
  : planningAuthority

let restartRequested = false
let restartDecision: 'wait' | 'interrupt' | undefined
let shuttingDown = false

function restartToken(): string {
  const work = [...loadedApps.values()].map(app => ({ projectId: app.config.id, busy: app.isBusy(), work: app.activeWork(), mutations: activeMutationIds(app) }))
  return createHash('sha256').update(JSON.stringify(work)).digest('hex')
}


function hostnameOf(request: IncomingMessage): string {
  return (request.headers.host ?? '').toLowerCase().split(':', 1)[0] ?? ''
}

function pathnameOf(request: IncomingMessage): string {
  return new URL(request.url ?? '/', 'http://localhost').pathname
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(`${JSON.stringify(value)}\n`)
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 16_384) throw new Error('Request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.length === 0) return {}
  try { return JSON.parse(text) as Record<string, unknown> }
  catch { throw new Error('Invalid JSON control request') }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function appForPreviewHost(hostname: string): AppConfig | undefined {
  return APP_BY_HOSTNAME.get(hostname) ?? APPS.find(app => {
    const suffix = `.${app.hostname}`
    return hostname.endsWith(suffix) && dnsLabel.test(hostname.slice(0, -suffix.length))
  })
}

// Animated PNG. Browsers without animated tab icons show its first frame.
const iconPath = '/_warpgate/icon-animated.png'
const iconFile = new URL('../assets/warpgate.png', import.meta.url)

async function directoryHtml(): Promise<string> {
  const localTools = APPS.filter(app => app.localTool).map(app => {
    const available = loadedApps.has(app.id)
    return `<tr><td><a href="${escapeHtml(appUrl(app))}">${escapeHtml(app.title)}</a></td><td><code>${escapeHtml(app.hostname)}:${GATEWAY_PORT}</code></td><td><span class="status ${available ? 'ready' : ''}">${available ? 'Available' : 'Unavailable'}</span></td></tr>`
  }).join('')
  const previews = leases.snapshot().sort((left, right) => left.hostname.localeCompare(right.hostname))
  const managedPorts = new Set([GATEWAY_PORT, ...(planningEnabled ? [planningPort] : []),
    ...previews.flatMap(preview => [preview.port, preview.apiPort])])
  const listeners = await otherLocalListeners(managedPorts)
  const previewRows = previews.map(preview => {
    const url = `http://${preview.hostname}:${GATEWAY_PORT}`
    const titleAction = preview.useAppTitle ? 'Use worktree title' : 'Use app title'
    const toggle = `<form method="post" action="/_warpgate/preview-title?hostname=${encodeURIComponent(preview.hostname)}&amp;mode=${preview.useAppTitle ? 'worktree' : 'app'}"><button type="submit">${titleAction}</button></form>`
    return `<tr><td><a href="${escapeHtml(url)}">${escapeHtml(preview.hostname)}:${GATEWAY_PORT}</a></td><td>${escapeHtml(preview.projectId)}</td><td title="${escapeHtml(preview.projectDirectory)}">${escapeHtml(preview.worktree)}</td><td><code>${preview.port}</code></td><td><span class="status ${preview.ready ? 'ready' : ''}">${preview.ready ? 'Running' : 'Starting'}</span></td><td>${toggle}</td></tr>`
  }).join('')
  const listenerRows = listeners?.map(listener =>
    `<tr><td><code>${escapeHtml(listener.address)}:${listener.port}</code></td><td>${escapeHtml(listener.command || 'Unknown')}</td><td>${listener.pid}</td><td>${escapeHtml(listener.cwd ?? '—')}</td></tr>`
  ).join('')
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Warpgate</title><link rel="icon" type="image/png" href="${iconPath}"><style>
  :root{color-scheme:dark;font:15px system-ui,sans-serif;background:#15171b;color:#eef0f4}body{margin:0}main{max-width:1060px;margin:auto;padding:56px 24px}
  header{display:flex;justify-content:space-between;align-items:center;gap:16px}h1{display:flex;align-items:center;gap:12px;font-size:2.3rem;margin:0}h1 img{display:block}h2{font-size:1.15rem;margin:36px 0 12px}
  a{color:#a9c7ff}header a{padding:6px 12px;border:1px solid #393e49;border-radius:6px;text-decoration:none}a:hover{text-decoration:underline}a:focus-visible{outline:2px solid #a9c7ff;outline-offset:3px}
  .panel{overflow:auto;border:1px solid #30343d;border-radius:9px;background:#1c1f25}table{width:100%;border-collapse:collapse;text-align:left}th,td{padding:12px 16px;vertical-align:top}th{color:#b6becb;font-size:.82rem;white-space:nowrap}td{border-top:1px solid #30343d;overflow-wrap:anywhere}td:first-child{white-space:nowrap}code{font-size:.87rem}
  button{font:inherit;cursor:pointer;white-space:nowrap}.status{color:#ecc779}.status.ready{color:#96d6b2}p{color:#b6becb;margin:14px 16px}
  </style></head><body><main><header><h1><img src="${iconPath}" alt="" width="48" height="48">Warpgate</h1><a href="/">Refresh</a></header>
  <section><h2>Dev previews</h2><div class="panel">${previewRows ? `<table><thead><tr><th>Preview</th><th>Project</th><th>Worktree</th><th>Port</th><th>Status</th><th>Tab title</th></tr></thead><tbody>${previewRows}</tbody></table>` : '<p>No running dev previews.</p>'}</div></section>
  <section><h2>Local tools</h2><div class="panel"><table><thead><tr><th>Tool</th><th>Address</th><th>Status</th></tr></thead><tbody>${localTools}</tbody></table></div></section>
  <section><h2>Other local listeners</h2><div class="panel">${listenerRows ? `<table><thead><tr><th>Address</th><th>Process</th><th>PID</th><th>Working directory</th></tr></thead><tbody>${listenerRows}</tbody></table>` : `<p>${listeners ? 'No other listeners found.' : 'Local listener inventory is unavailable.'}</p>`}</div></section>
  </main></body></html>`
}

async function loadApp(config: AppConfig): Promise<LoadedApp> {
  if (config.remoteOrigin) return loadRemoteApp(config)
  if (config.staticDirectory) return loadBuiltApp(config, {
    releaseId: 'source', releaseDirectory: config.staticDirectory, builtAt: new Date().toISOString(),
  })
  let desired: CurrentRelease | undefined
  try {
    desired = await readCurrentRelease(config)
    return await loadBuiltApp(config, desired)
  } catch (error) {
    const good = await readGoodRelease(config).catch(() => undefined)
    if (!good || good.releaseId === desired?.releaseId) throw error
    diagnostics.event('app.startup-fallback', { projectId: config.id, releaseId: good.releaseId, ...errorDetails(error) }, 'error')
    loadErrors.set(config.id, errorDetails(error))
    return loadBuiltApp(config, good)
  }
}

async function loadAllApps(): Promise<void> {
  diagnostics.event('startup.loading')
  const loaded = await loadApps(APPS.filter(app => servesLocalBuild(app) || (planningEnabled && !planningAuthority && app.id === 'consumables')), loadApp, (id, error) => {
    const details = errorDetails(error)
    loadErrors.set(id, details)
    diagnostics.event('app.load-failed', { projectId: id, ...details }, 'error')
  }, { closeLate: async app => {
    try { await app.backend.close() }
    catch (error) { diagnostics.event('app.cleanup-failed', { projectId: app.config.id, ...errorDetails(error) }, 'error') }
  } })
  for (const [id, app] of loaded) {
    loadedApps.set(id, app)
    if (!app.config.staticDirectory) await writeGoodRelease(app.config, app.release).catch((error: unknown) => diagnostics.event('app.good-pointer-failed', { projectId: id, ...errorDetails(error) }, 'error'))
    diagnostics.event('app.loaded', { projectId: id, releaseId: app.release.releaseId })
  }
}

async function handleControl(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const pathname = pathnameOf(request)
  const origin = request.headers.origin
  const trustedOrigins = new Set([
    `http://${GATEWAY_HOST}:${GATEWAY_PORT}`,
    `http://warpgate.localhost:${GATEWAY_PORT}`,
    `http://localhost:${GATEWAY_PORT}`,
  ])
  if (origin && !trustedOrigins.has(origin)) {
    sendJson(response, 403, { error: 'Untrusted control request origin' })
    return
  }
  if (request.method === 'POST' && pathname === '/_warpgate/preview-title') {
    const params = new URL(request.url ?? '/', 'http://localhost').searchParams
    const lease = leases.get(params.get('hostname') ?? '')
    const mode = params.get('mode')
    if (!lease || (mode !== 'app' && mode !== 'worktree')) {
      sendJson(response, 404, { error: 'Unknown preview or title mode' })
      return
    }
    lease.useAppTitle = mode === 'app'
    response.writeHead(303, { location: '/', 'cache-control': 'no-store' })
    response.end()
    return
  }
  if (request.method === 'GET' && pathname === iconPath) {
    const body = await readFile(iconFile)
    response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600' })
    response.end(body)
    return
  }
  if (request.method === 'GET' && pathname === '/_warpgate/status') {
    const active = leases.activeIds()
    sendJson(response, 200, {
      ...diagnostics.snapshot(), serveLegacyBuilds: SERVE_LEGACY_BUILDS, restartRequested, restartToken: restartToken(), restartDecision: restartDecision ?? null, shuttingDown, leases: leases.snapshot(),
      restartBlockedBy: [...new Set([...loadedApps.values(), ...retiringApps].filter(app => app.isBusy() || app.mutations.size).map(app => app.config.id))],
      retiring: [...retiringApps].map(app => ({ projectId: app.config.id, releaseId: app.release.releaseId, requests: app.responses.size, busy: app.isBusy() })),
      projects: APPS.map((app) => ({
        id: app.id,
        mode: active.has(app.id) ? 'dev' : servesLocalBuild(app) && loadedApps.has(app.id) ? 'built' : 'unavailable',
        available: active.has(app.id) || (servesLocalBuild(app) && loadedApps.has(app.id)),
        loadError: loadErrors.get(app.id) ?? null,
        release: loadedApps.get(app.id)?.release ?? null,
        activeWork: loadedApps.get(app.id)?.activeWork() ?? [],
        url: appUrl(app),
      })),
    })
    return
  }
  if (pathname === '/_warpgate/dev-lease' && (request.method === 'PUT' || request.method === 'DELETE')) {
    try {
      const body = await readJson(request)
      const config = APP_BY_ID.get(body['projectId'] as AppId)
      if (!config) throw new Error('Unknown project')
      const token = typeof body['token'] === 'string' ? body['token'] : ''
      if (request.method === 'DELETE') {
        const hostname = typeof body['hostname'] === 'string' ? body['hostname'] : SERVE_LEGACY_BUILDS ? config.hostname : ''
        if (appForPreviewHost(hostname)?.id !== config.id) throw new Error('Invalid preview hostname')
        sendJson(response, leases.remove(hostname, token) ? 200 : 404, { ok: true })
        return
      }
      const legacy = SERVE_LEGACY_BUILDS && !config.localTool && body['projectDirectory'] === undefined
      if (!legacy && typeof body['projectDirectory'] !== 'string') throw new Error('Missing project directory')
      const identity = legacy
        ? { projectDirectory: config.projectDirectory, worktree: 'primary', hostname: config.hostname }
        : await previewIdentity(config, String(body['projectDirectory']))
      if (!legacy && body['hostname'] !== identity.hostname) throw new Error('Hostname does not match the Git checkout')
      const port = legacy ? config.devPort : Number(body['port'])
      const apiPort = legacy ? config.apiPort : Number(body['apiPort'])
      if ([port, apiPort].some(value => value === GATEWAY_PORT || (planningEnabled && value === planningPort))) {
        throw new Error('Preview port is reserved by Warpgate')
      }
      const lease = leases.upsert(config, {
        ...identity, port, apiPort, pid: Number(body['pid']), token, ready: legacy || body['ready'] === true,
      })
      sendJson(response, 200, { projectId: lease.projectId, hostname: lease.hostname, target: lease.target })
    } catch (error) {
      sendJson(response, 409, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (request.method === 'POST' && pathname === '/_warpgate/restart') {
    const body = await readJson(request)
    const decision = body['decision']
    if (decision !== undefined && decision !== 'wait' && decision !== 'interrupt') {
      sendJson(response, 400, { error: 'decision must be wait or interrupt' }); return
    }
    const blockers = [...new Set([...loadedApps.values(), ...retiringApps]
      .filter(app => app.isBusy() || app.mutations.size > 0)
      .map(app => app.config.id))]
    if (blockers.length && decision === undefined || decision === 'interrupt' && body['restartToken'] !== restartToken()) {
      sendJson(response, 409, { status: 'decision-required', restartToken: restartToken(), activeProjects: blockers, activeWork: blockers.map(id => ({ projectId: id, work: loadedApps.get(id)?.activeWork() ?? [] })), choices: ['wait', 'interrupt'] }); return
    }
    if (!restartRequested) diagnostics.event('restart.requested')
    restartRequested = true
    restartDecision = decision as typeof restartDecision
    sendJson(response, 202, {
      status: decision === 'interrupt' ? 'interrupt-authorized' : blockers.length ? 'waiting-for-active-work' : 'scheduled',
      activeProjects: blockers,
    })
    if (decision === 'interrupt') {
      diagnostics.event('restart.interrupt-authorized', { activeProjects: blockers })
      void shutdown('build activation')
    } else setTimeout(checkRestart, 50)
    return
  }
  sendJson(response, 404, { error: 'Not found' })
}

function checkRestart(): void {
  if (!restartRequested || shuttingDown) return
  if ([...loadedApps.values(), ...retiringApps].some((app) => app.isBusy() || app.mutations.size)) {
    if (restartDecision !== 'wait') {
      restartRequested = false
      diagnostics.event('restart.decision-required', { reason: 'Work began after the restart request; choose wait or interrupt' })
      return
    }
    setTimeout(checkRestart, 1_000)
    return
  }
  void shutdown('build activation')
}

proxy.on('proxyReq', (outgoing, request) => {
  if (!previewTitles.has(request)) return
  outgoing.setHeader('accept-encoding', 'identity')
  outgoing.removeHeader('if-none-match')
  outgoing.removeHeader('if-modified-since')
})

proxy.on('proxyRes', (upstream, request, response) => {
  const title = previewTitles.get(request)
  if (title === undefined) return
  void forwardPreviewTitle(upstream, response, title).catch(error => {
    diagnostics.event('proxy.preview-title-error', { ...requestStates.get(request), ...errorDetails(error) }, 'error')
    response.destroy()
  })
})

proxy.on('error', (error, request, responseOrSocket) => {
  const state = requestStates.get(request)
  diagnostics.event('proxy.error', { ...state, ...errorDetails(error) }, 'error')
  if ('writeHead' in responseOrSocket) {
    if (!responseOrSocket.headersSent) sendJson(responseOrSocket, 502, { error: 'Development server unavailable', projectId: state?.appId, requestId: state?.requestId })
    else responseOrSocket.destroy()
  } else {
    responseOrSocket.destroy()
  }
})

const server = createServer((request, response) => {
  const state = diagnostics.begin()
  requestStates.set(request, state)
  request.headers['x-warpgate-request-id'] = state.requestId
  response.setHeader('x-warpgate-request-id', state.requestId)
  response.once('finish', () => diagnostics.finish(state, response.statusCode))
  response.once('close', () => diagnostics.finish(state, response.statusCode, !response.writableFinished))
  void (async () => {
    if (shuttingDown) {
      sendJson(response, 503, { error: 'Gateway is restarting', requestId: state.requestId })
      return
    }
    const hostname = hostnameOf(request)
    const pathname = pathnameOf(request)
    state.method = request.method
    state.path = pathname
    if ((hostname === 'localhost' || hostname === GATEWAY_HOST || hostname === 'warpgate.localhost') && pathname.startsWith('/_warpgate/')) {
      await handleControl(request, response)
      return
    }
    if (hostname === 'localhost' || hostname === GATEWAY_HOST || hostname === 'warpgate.localhost') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(await directoryHtml())
      return
    }
    const config = appForPreviewHost(hostname)
    if (!config) {
      sendJson(response, 404, { error: `Unknown gateway host: ${hostname}` })
      return
    }
    state.appId = config.id
    const lease = leases.get(hostname)
    if (lease?.ready) {
      state.mode = 'dev'
      state.target = lease.target
      if (pathname === previewTitleScriptPath && request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        response.end(previewTitleScript)
        return
      }
      const overrideTitle = !lease.useAppTitle && isPreviewNavigation(request)
      if (overrideTitle) previewTitles.set(request, lease.worktree)
      proxy.web(request, response, { target: lease.target, selfHandleResponse: overrideTitle })
      return
    }
    if (lease) {
      sendJson(response, 503, { error: 'Preview starting', hostname, projectId: config.id })
      return
    }
    const loaded = servesLocalBuild(config) && hostname === config.hostname ? loadedApps.get(config.id) : undefined
    if (!loaded) {
      sendJson(response, 503, { error: config.localTool && hostname === config.hostname ? 'Local tool unavailable' : 'Preview stopped', hostname, projectId: config.id })
      return
    }
    state.mode = 'built'
    trackBuiltRequest(loaded, request, response)
    loaded.backend.server.emit('request', request, response)
  })().catch((error: unknown) => {
    diagnostics.event('request.error', { ...state, ...errorDetails(error) }, 'error')
    if (!response.headersSent) sendJson(response, 500, { error: error instanceof Error ? error.message : String(error), requestId: state.requestId })
    else response.end()
  })
})

const planningIngress = privatePlanningServer((request, response) => {
  if (planningTarget && planningUpstream) {
    if (shuttingDown) {
      sendJson(response, 503, { error: 'Planning API unavailable' })
      return
    }
    proxy.web(request, response, {
      target: planningTarget,
      agent: planningAgent,
      changeOrigin: false,
      headers: { host: planningUpstream.host },
    })
    return
  }
  const loaded = loadedApps.get('consumables')
  if (shuttingDown || !loaded) {
    sendJson(response, 503, { error: 'Planning API unavailable' })
    return
  }
  // Never expose a development lease, control API, or another application.
  trackBuiltRequest(loaded, request, response)
  loaded.backend.server.emit('request', request, response)
})

server.on('upgrade', (request, socket, head) => {
  upgradedSockets.add(socket)
  socket.once('close', () => upgradedSockets.delete(socket))
  const lease = leases.get(hostnameOf(request))
  if (!lease?.ready) {
    socket.destroy()
    return
  }
  requestStates.set(request, { requestId: randomUUID(), startedAt: Date.now(), appId: lease.projectId, mode: 'dev', target: lease.target, method: request.method })
  proxy.ws(request, socket, head, { target: lease.target })
})

async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  const resume: (() => void)[] = []
  try {
    for (const app of loadedApps.values()) resume.push(app.prepareRestart())
  } catch (error) {
    for (const restart of resume) restart()
    shuttingDown = false
    restartRequested = false
    diagnostics.event('restart.prepare-failed', errorDetails(error), 'error')
    return
  }
  diagnostics.event('shutdown.started', { reason })
  if (reason === 'build activation') {
    const activationMarker = process.env['WARPGATE_ACTIVATION_MARKER']
    if (activationMarker) {
      await writeFile(activationMarker, '').catch((error: unknown) => {
        console.error('Unable to mark the activation restart:', error)
      })
    }
  }
  const forcedExit = setTimeout(() => {
    diagnostics.event('shutdown.forced', { activeRequests: diagnostics.snapshot().activeRequests }, 'error')
    process.exit(process.exitCode ?? 0)
  }, 5_000)
  forcedExit.unref()
  for (const socket of upgradedSockets) socket.destroy()
  // Reconnectable streams must not prevent app onClose hooks from releasing leases.
  // Mutating responses remain protected unless interruption was explicitly approved.
  for (const app of loadedApps.values()) {
    for (const response of app.responses) if (!app.mutations.has(response)) response.end()
  }
  await Promise.all([server, planningIngress].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))))
  await Promise.allSettled([...new Set([...loadedApps.values(), ...retiringApps])].map(async loaded => {
    try { await loaded.backend.close() }
    catch (error) { diagnostics.event('app.close-failed', { projectId: loaded.config.id, ...errorDetails(error) }, 'error') }
  }))
  clearTimeout(forcedExit)
  process.exit(process.exitCode ?? 0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

server.on('error', error => {
  diagnostics.event('server.error', errorDetails(error), 'error')
  process.exitCode = 1
  void shutdown('server error')
})

if (SERVE_LEGACY_BUILDS) await loadAllApps()
else void loadAllApps()
planningIngress.on('error', error => {
  diagnostics.event('planning-ingress.error', errorDetails(error), 'error')
  process.exitCode = 1
  void shutdown('planning ingress error')
})
if (planningEnabled) planningIngress.listen(planningPort, GATEWAY_HOST)
server.listen(GATEWAY_PORT, GATEWAY_HOST, () => {
  diagnostics.event('startup.ready', { port: GATEWAY_PORT, loaded: loadedApps.size, failed: loadErrors.size })
})
