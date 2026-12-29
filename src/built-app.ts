import { access } from 'node:fs/promises'
import path from 'node:path'
import Fastify from 'fastify'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import fastifyStatic from '@fastify/static'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { GATEWAY_PORT } from './config.ts'
import type { AppConfig } from './config.ts'
import { releasePaths, type CurrentRelease } from './releases.ts'

export type BackendModule = {
  app: FastifyInstance
  isGatewayBusy?: () => boolean
  gatewayActiveWork?: () => { id?: string | number; name: string; startedAt?: number }[]
  prepareGatewayRestart?: () => (() => void)
  setGatewayFallback?: (handler: (request: FastifyRequest, reply: FastifyReply) => unknown) => void
  gatewayListen?: { host: string; port: number }
}

export type BuiltApp = {
  backend: BackendModule['app']
  config: AppConfig
  release: CurrentRelease
  isBusy: () => boolean
  activeWork: () => { id?: string | number; name: string; startedAt?: number }[]
  prepareRestart: () => (() => void)
  responses: Set<ServerResponse>
  mutations: Set<ServerResponse>
}

export async function loadBuiltApp(config: AppConfig, release: CurrentRelease): Promise<BuiltApp> {
  const paths = releasePaths(config, release)
  if (config.staticDirectory) paths.frontend = path.join(config.projectDirectory, config.staticDirectory)
  await access(`${paths.frontend}/index.html`)
  const module: BackendModule = config.staticDirectory
    ? { app: Fastify() }
    : (await access(paths.backend), await import(pathToFileURL(paths.backend).href) as BackendModule)
  try {
    // Serve on demand: glob-discovered routes can time out during concurrent app startup.
    await module.app.register(fastifyStatic, { root: paths.frontend, index: false, wildcard: true })
    module.app.get('/', async (_request, reply) => reply.sendFile('index.html', { immutable: false, maxAge: 0 }))
    if (module.setGatewayFallback) module.setGatewayFallback(async (_request, reply) => reply.sendFile('index.html', { immutable: false, maxAge: 0 }))
    else module.app.setNotFoundHandler(async (request, reply) => {
      if (request.url === '/api' || request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' })
      return reply.sendFile('index.html', { immutable: false, maxAge: 0 })
    })
    await module.app.ready()
    const health = await module.app.inject({ method: 'GET', url: config.healthPath, headers: { host: `${config.hostname}:${GATEWAY_PORT}` } })
    if (health.statusCode !== 200) throw new Error(`${config.id} candidate health returned ${health.statusCode}`)
    if (module.gatewayListen) await module.app.listen(module.gatewayListen)
  } catch (error) {
    try { await module.app.close() }
    catch (cleanupError) {
      throw Object.assign(new AggregateError([error, cleanupError], `${config.id} startup and cleanup failed`, { cause: cleanupError }), { cleanupFailed: true })
    }
    throw error
  }
  return { backend: module.app, config, release, prepareRestart: module.prepareGatewayRestart ?? (() => () => {}), isBusy: module.isGatewayBusy ?? (() => false), activeWork: module.gatewayActiveWork ?? (() => module.isGatewayBusy?.() ? [{ name: 'Background work' }] : []), responses: new Set(), mutations: new Set() }
}

export function isMutation(config: AppConfig, request: Pick<IncomingMessage, 'method' | 'url'>): boolean {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? 'GET')) return true
  // Existing Sysync GET API starts a real apply-updates process, not just an observer.
  return config.id === 'sysync' && new URL(request.url ?? '/', 'http://localhost').pathname === '/api/apply-updates/stream'
}

export function trackBuiltRequest(app: BuiltApp, request: IncomingMessage, response: ServerResponse): void {
  app.responses.add(response)
  if (isMutation(app.config, request)) { app.mutations.add(response); mutationIds.set(response, randomUUID()) }
  const finished = () => {
    app.responses.delete(response); app.mutations.delete(response)
    response.off('finish', finished); response.off('close', finished)
  }
  response.once('finish', finished)
  response.once('close', finished)
}

const mutationIds = new WeakMap<ServerResponse, string>()
export function activeMutationIds(app: BuiltApp): string[] {
  return [...app.mutations].map(response => mutationIds.get(response) ?? 'unknown').sort()
}

export async function retireBuiltApp(app: BuiltApp, options: { drainMs?: number; cleanupMs?: number } = {}): Promise<void> {
  if (app.isBusy() || app.mutations.size) throw new Error(`${app.config.id} cannot retire with active mutating work`)
  const deadline = Date.now() + (options.drainMs ?? 5000)
  while (app.responses.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
  // Only reconnectable/read requests remain; mutating work is never abandoned to meet a deadline.
  if (app.isBusy() || app.mutations.size) throw new Error(`${app.config.id} started mutating work during retirement`)
  for (const response of app.responses) response.end()
  let timeout: NodeJS.Timeout | undefined
  try {
    await Promise.race([app.backend.close(), new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`${app.config.id} cleanup timed out`)), options.cleanupMs ?? 5000)
    })])
  } finally { clearTimeout(timeout) }
}
