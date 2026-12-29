import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export type LocalListener = { pid: number; command: string; address: string; port: number; cwd?: string }

export function parseLocalListeners(output: string): LocalListener[] {
  const listeners = new Map<string, LocalListener>()
  let pid = 0
  let command = ''
  for (const line of output.split('\n')) {
    const value = line.slice(1)
    if (line.startsWith('p')) { pid = Number(value); command = '' }
    if (line.startsWith('c')) command = value
    if (line.startsWith('n') && pid > 0) {
      const match = /^(.*):(\d+)$/.exec(value)
      if (match) listeners.set(`${pid}:${value}`, { pid, command, address: match[1]!, port: Number(match[2]) })
    }
  }
  return [...listeners.values()]
}

export async function otherLocalListeners(managedPorts: ReadonlySet<number>): Promise<LocalListener[] | null> {
  const command = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
  try {
    const { stdout } = await exec(command, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], { timeout: 2_000, maxBuffer: 512_000 })
    const listeners = parseLocalListeners(stdout).filter(listener => !managedPorts.has(listener.port))
    if (!listeners.length) return []
    const pids = [...new Set(listeners.map(listener => listener.pid))]
    const cwdByPid = new Map<number, string>()
    try {
      const paths = await exec(command, ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'], { timeout: 1_500, maxBuffer: 512_000 })
      let pid = 0
      for (const line of paths.stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        else if (line.startsWith('n')) cwdByPid.set(pid, line.slice(1))
      }
    } catch { /* A listener may stop or its working directory may be private. */ }
    return listeners.map(listener => ({ ...listener, cwd: cwdByPid.get(listener.pid) }))
      .sort((left, right) => left.port - right.port || left.pid - right.pid)
  } catch {
    return null
  }
}
