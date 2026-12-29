import { readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { AppConfig } from './config.ts'

export type CurrentRelease = {
  builtAt: string
  releaseDirectory: string
  releaseId: string
}

export function currentReleasePath(app: AppConfig): string {
  return path.join(app.projectDirectory, '.warpgate-current.json')
}

async function readReleasePointer(app: AppConfig, filename: string): Promise<CurrentRelease> {
  const contents = await readFile(path.join(app.projectDirectory, filename), 'utf8')
  const value = JSON.parse(contents) as Partial<CurrentRelease>
  if (
    typeof value.releaseId !== 'string'
    || typeof value.releaseDirectory !== 'string'
    || typeof value.builtAt !== 'string'
    || path.basename(value.releaseDirectory) !== value.releaseDirectory
    || !value.releaseDirectory.startsWith('.warpgate-release-')
  ) {
    throw new Error(`Invalid Warpgate release pointer for ${app.id}`)
  }
  return value as CurrentRelease
}

export function readCurrentRelease(app: AppConfig): Promise<CurrentRelease> {
  return readReleasePointer(app, '.warpgate-current.json')
}

export function readGoodRelease(app: AppConfig): Promise<CurrentRelease> {
  return readReleasePointer(app, '.warpgate-good.json')
}

async function writePointer(target: string, release: CurrentRelease): Promise<void> {
  const temporary = `${target}.${process.pid}.${randomUUID()}.next`
  await writeFile(temporary, `${JSON.stringify(release, null, 2)}\n`, 'utf8')
  await rename(temporary, target)
}

export async function writeCurrentRelease(app: AppConfig, release: CurrentRelease): Promise<void> {
  const target = currentReleasePath(app)
  await writePointer(target, release)
}

export function writeGoodRelease(app: AppConfig, release: CurrentRelease): Promise<void> {
  return writePointer(path.join(app.projectDirectory, '.warpgate-good.json'), release)
}

export function releasePaths(app: AppConfig, release: CurrentRelease): {
  backend: string
  frontend: string
  root: string
} {
  const root = path.join(app.projectDirectory, release.releaseDirectory)
  return {
    root,
    backend: path.join(root, 'index.js'),
    frontend: path.join(root, 'frontend'),
  }
}
