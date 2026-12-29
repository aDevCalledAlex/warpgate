import { createServer, type RequestListener } from 'node:http'

// This listener is only an ingress for Tailscale Serve, never a second gateway.
// Match raw paths deliberately: encoded separators and normalization tricks fail closed.
export function privatePlanningServer(dispatch: RequestListener) {
  const reads = new Set(['/api/v1/planning', '/api/v1/planning/', '/api/v1/planning/catalog', '/api/v1/planning/diary', '/api/v1/planning/diary/foods', '/api/v1/planning/diary/history', '/api/v1/planning/diary/preferences', '/api/v1/planning/diary/job', '/api/v1/planning/voice', '/api/v1/planning/voice/audio'])
  const writes = new Set(['/api/v1/planning/commands', '/api/v1/planning/diary/commands', '/api/v1/planning/diary/preview', '/api/v1/planning/voice/review'])
  const server = createServer((request, response) => {
    const path = (request.url ?? '').split('?', 1)[0] ?? ''
    const host = (request.headers.host ?? '').toLowerCase().split(':', 1)[0]
    const trustedHost = ['localhost', '127.0.0.1', 'consumables.localhost', 'alexs-air.tail6c131a.ts.net', 'alexs-macbook-air.tail6c131a.ts.net'].includes(host ?? '')
    const allowed = request.method === 'GET' ? reads.has(path) : request.method === 'POST' && writes.has(path)
    if (!trustedHost || !allowed) {
      response.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end('{"error":"Not found"}\n')
      return
    }
    request.headers.host = 'consumables.localhost'
    dispatch(request, response)
  })
  server.on('upgrade', (_request, socket) => socket.destroy())
  return server
}
