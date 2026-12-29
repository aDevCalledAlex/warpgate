import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AppConfig } from './config.ts'

const git = promisify(execFile)
export const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

async function checkoutInfo(directory: string) {
  const { stdout } = await git('git', ['-C', directory, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'])
  const [root, gitDir, commonDir] = stdout.trimEnd().split('\n')
  if (!root || !gitDir || !commonDir) throw new Error('Cannot identify Git checkout')
  return { root: await realpath(root), primary: gitDir === commonDir }
}

export async function projectInCheckout(app: AppConfig, caller: string): Promise<string> {
  const { root } = await checkoutInfo(caller)
  return path.join(root, 'projects', path.basename(app.projectDirectory))
}

export async function assertPrimaryBuild(directory: string): Promise<void> {
  const { primary, root } = await checkoutInfo(directory)
  const { stdout } = await git('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'])
  if (!primary || stdout.trim() !== 'main') {
    throw new Error('Build the permanent local tool from main in the primary checkout')
  }
}

export async function previewIdentity(app: AppConfig, directory: string) {
  const projectDirectory = await realpath(directory)
  const { root, primary } = await checkoutInfo(projectDirectory)
  if (projectDirectory !== path.join(root, 'projects', path.basename(app.projectDirectory))) {
    throw new Error(`${projectDirectory} is not the registered project ${app.id} in that checkout`)
  }
  if (primary && app.localTool) {
    throw new Error(`${app.hostname} serves the built main version; start its dev preview from a linked worktree`)
  }
  const worktree = path.basename(root)
  if (!primary && !dnsLabel.test(worktree)) {
    throw new Error(`Worktree name "${worktree}" must be a lowercase DNS label (letters, digits, hyphens; at most 63 characters)`)
  }
  return { projectDirectory, worktree, hostname: primary ? app.hostname : `${worktree}.${app.hostname}` }
}

/** Hold both sockets until distinct ports have been chosen. Dev commands bind strictly. */
export async function previewPorts(separateApi: boolean): Promise<{ port: number; apiPort: number }> {
  const reservations = [createServer(), ...(separateApi ? [createServer()] : [])]
  try {
    const ports = await Promise.all(reservations.map(server => new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') reject(new Error('Could not allocate a preview port'))
        else resolve(address.port)
      })
    })))
    return { port: ports[0]!, apiPort: ports[1] ?? ports[0]! }
  } finally {
    await Promise.all(reservations.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  }
}
