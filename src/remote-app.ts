import Fastify from 'fastify'
import type { AppConfig } from './config.ts'
import type { BuiltApp } from './built-app.ts'

// A local launcher never initializes a second authoritative database.
export async function loadRemoteApp(config: AppConfig): Promise<BuiltApp> {
  const target = new URL(config.remoteOrigin!)
  if (target.protocol !== 'https:') throw new Error('Remote applications require HTTPS')
  const backend = Fastify({ logger: false })
  backend.setNotFoundHandler((request, reply) => {
    if (!['GET', 'HEAD'].includes(request.method)) return reply.code(409).send({ code: 'authority_moved', message: `Setdex moved to ${target.origin}. Reload this page.`, retryable: false })
    const path = new URL(request.url, 'http://localhost')
    return reply.code(307).header('cache-control', 'no-store').redirect(new URL(path.pathname + path.search, target.origin).href)
  })
  await backend.ready()
  return { backend, config, release: { releaseId: 'remote-nucleus', releaseDirectory: '.warpgate-release-remote-nucleus', builtAt: '2026-10-31T00:00:00Z' },
    isBusy: () => false, activeWork: () => [], prepareRestart: () => () => {}, responses: new Set(), mutations: new Set() }
}
