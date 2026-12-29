import { randomUUID } from 'node:crypto'

type Event = { at: string; event: string; level: 'info' | 'error'; details: Record<string, unknown> }
type RequestState = { method?: string; path?: string; target?: string; appId?: string; mode?: string; requestId: string; startedAt: number }

export function errorDetails(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? { message: error.message, stack: error.stack, code: 'code' in error ? error.code : undefined }
    : { message: String(error) }
}

export class Diagnostics {
  readonly instanceId = randomUUID()
  readonly startedAt = new Date().toISOString()
  readonly #events: Event[] = []
  readonly #active = new Map<string, RequestState>()
  readonly #counts = { completed: 0, failed: 0, aborted: 0 }

  readonly #write: (event: Event) => void

  constructor(write: (event: Event) => void = event => console.log(JSON.stringify(event))) { this.#write = write }

  event(event: string, details: Record<string, unknown> = {}, level: Event['level'] = 'info'): void {
    const entry = { at: new Date().toISOString(), event, level, details }
    this.#events.push(entry)
    if (this.#events.length > 100) this.#events.shift()
    this.#write(entry)
  }

  begin(): RequestState {
    const state = { requestId: randomUUID(), startedAt: Date.now() }
    this.#active.set(state.requestId, state)
    return state
  }

  finish(state: RequestState, status: number, aborted = false): void {
    if (!this.#active.delete(state.requestId)) return
    this.#counts.completed++
    if (aborted) this.#counts.aborted++
    if (status >= 500) this.#counts.failed++
    const durationMs = Date.now() - state.startedAt
    if (status >= 500 || aborted || durationMs >= 1000) {
      this.event('request.finished', { ...state, status, durationMs, aborted }, status >= 500 ? 'error' : 'info')
    }
  }

  snapshot() {
    return {
      instanceId: this.instanceId, pid: process.pid, startedAt: this.startedAt,
      uptimeSeconds: Math.floor(process.uptime()), requests: { ...this.#counts, active: this.#active.size },
      activeRequests: [...this.#active.values()].map(state => ({ ...state, durationMs: Date.now() - state.startedAt })),
      recentEvents: [...this.#events],
    }
  }
}
