import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const HEARTBEAT_MS = 2_000
/** Long enough for the dead launcher's lease to expire before another owner is assumed. */
const CONFLICT_LIMIT_MS = 15_000

export type StandbyLease = {
  hostname: string
  projectDirectory: string
  worktree: string
  port: number
  apiPort: number
  projectId: string
  token: string
  pid: number
  ready: boolean
}

export type StandbyState = { lease: StandbyLease; groupId: number }

function signalGroup(groupId: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-groupId, signal)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

/**
 * Wait beside a preview launcher. If the launcher dies without cleaning up, keep its
 * servers registered under this process. SIGTERM or SIGINT then stops the servers.
 */
export async function standBy(gatewayOrigin: string): Promise<void> {
  let state: StandbyState | undefined
  process.on('message', message => { state = message as StandbyState })
  await once(process, 'disconnect')
  if (!state) return

  const { groupId } = state
  if (!state.lease.ready) {
    signalGroup(groupId, 'SIGTERM')
    return
  }

  const lease = { ...state.lease, pid: process.pid, token: randomUUID() }
  const stop = () => { signalGroup(groupId, 'SIGTERM') }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  const send = (method: 'DELETE' | 'PUT') => fetch(`${gatewayOrigin}/_warpgate/dev-lease`, {
    method, headers: { 'content-type': 'application/json' },
    body: JSON.stringify(lease), signal: AbortSignal.timeout(2_000),
  })

  let conflictSince: number | undefined
  while (signalGroup(groupId, 0)) {
    try {
      const response = await send('PUT')
      await response.body?.cancel()
      if (response.status !== 409) conflictSince = undefined
      else {
        conflictSince ??= Date.now()
        // Another preview owns this address, so these servers can never be reached through it.
        if (Date.now() - conflictSince > CONFLICT_LIMIT_MS) stop()
      }
    } catch { /* The gateway may be restarting. Keep trying while the servers run. */ }
    for (let waited = 0; waited < HEARTBEAT_MS && signalGroup(groupId, 0); waited += 200) await sleep(200)
  }
  await send('DELETE').catch(() => undefined)
}
