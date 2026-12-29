import type { AppConfig, AppId } from './config.ts'

const LEASE_TTL_MS = 7_000

type LeaseInput = {
  hostname: string
  projectDirectory: string
  worktree: string
  port: number
  apiPort: number
  pid: number
  token: string
  ready: boolean
}

type Lease = LeaseInput & {
  projectId: AppId
  target: string
  updatedAt: number
  useAppTitle: boolean
}

export class DevLeases {
  readonly #leases = new Map<string, Lease>()
  readonly #report: (event: string, details: Record<string, unknown>) => void

  constructor(report: (event: string, details: Record<string, unknown>) => void = () => {}) { this.#report = report }

  upsert(app: AppConfig, input: LeaseInput): Lease {
    this.prune()
    const existing = this.#leases.get(input.hostname)
    if (existing && (existing.token !== input.token || existing.pid !== input.pid ||
      existing.projectDirectory !== input.projectDirectory || existing.port !== input.port || existing.apiPort !== input.apiPort)) {
      throw new Error(`${input.hostname} already has a dev lease owned by PID ${existing.pid}`)
    }
    if (!Number.isInteger(input.pid) || input.pid <= 0 || input.token.length < 16) {
      throw new Error('Invalid dev lease owner')
    }
    for (const port of [input.port, input.apiPort]) {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid preview port')
      if ([...this.#leases.values()].some(lease => lease !== existing && (lease.port === port || lease.apiPort === port))) {
        throw new Error(`Preview port ${port} is already leased`)
      }
    }
    const lease: Lease = {
      ...input,
      projectId: app.id,
      target: `http://127.0.0.1:${input.port}`,
      updatedAt: Date.now(),
      useAppTitle: existing?.useAppTitle ?? false,
    }
    this.#leases.set(input.hostname, lease)
    if (!existing) this.#report('lease.acquired', { projectId: app.id, hostname: lease.hostname, pid: lease.pid, target: lease.target })
    return lease
  }

  remove(hostname: string, token: string): boolean {
    const existing = this.#leases.get(hostname)
    if (!existing || existing.token !== token) return false
    this.#leases.delete(hostname)
    this.#report('lease.released', { projectId: existing.projectId, hostname, pid: existing.pid })
    return true
  }

  get(hostname: string): Lease | undefined {
    this.prune()
    return this.#leases.get(hostname)
  }

  activeIds(): Set<AppId> {
    this.prune()
    return new Set([...this.#leases.values()].map(lease => lease.projectId))
  }

  snapshot() {
    this.prune()
    return [...this.#leases.values()].map(lease => ({
      projectId: lease.projectId, hostname: lease.hostname, worktree: lease.worktree,
      projectDirectory: lease.projectDirectory, target: lease.target,
      pid: lease.pid, port: lease.port, apiPort: lease.apiPort, ready: lease.ready,
      useAppTitle: lease.useAppTitle, updatedAt: lease.updatedAt, expiresAt: lease.updatedAt + LEASE_TTL_MS,
    }))
  }

  private prune(): void {
    const cutoff = Date.now() - LEASE_TTL_MS
    for (const [hostname, lease] of this.#leases) {
      if (lease.updatedAt < cutoff) {
        this.#leases.delete(hostname)
        this.#report('lease.expired', { projectId: lease.projectId, hostname, pid: lease.pid })
      }
    }
  }
}
