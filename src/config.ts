import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export type AppId = 'consumables' | 'jbp' | 'leetcode' | 'setdex' | 'sysync' | 'learnassess' | 'skills' | 'wow' | 'warcraft' | 'flow' | 'job-tracker' | 'tof' | 'videodeck'

export type AppConfig = {
  devOnly?: boolean
  localTool?: boolean
  staticDirectory?: string
  remoteOrigin?: string
  apiPort: number
  devCommand: readonly string[]
  devPort: number
  healthPath: string
  hostname: string
  id: AppId
  projectDirectory: string
  smokePath: string
  smokeCommand?: readonly string[]
  title: string
}

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(sourceDirectory, '../../..')
export const GATEWAY_HOST = '127.0.0.1'
export const SERVE_LEGACY_BUILDS = process.env['WARPGATE_SERVE_BUILDS'] === '1'
export const GATEWAY_PORT = Number(process.env['WARPGATE_PORT'] ?? 4170)

function projectDirectory(name: string): string {
  return path.join(process.env['WARPGATE_PROJECTS_DIRECTORY'] ?? path.join(REPO_ROOT, 'projects'), name)
}

const PROJECTS: readonly Omit<AppConfig, 'hostname'>[] = [
  {
    id: 'job-tracker',
    title: 'Job Tracker',
    projectDirectory: projectDirectory('job-tracker'),
    devOnly: true,
    devPort: 4183,
    apiPort: 4184,
    healthPath: '/api/health',
    smokePath: '/api/v1/status',
    devCommand: ['bash', 'scripts/preview.sh'],
  },
  {
    id: 'flow',
    title: 'Flow Design Lab',
    projectDirectory: projectDirectory('flow-harness'),
    devOnly: true,
    devPort: 5192,
    apiPort: 5192,
    healthPath: '/',
    smokePath: '/',
    devCommand: ['bash', 'design-lab/start.sh'],
  },
  {
    id: 'wow',
    title: 'WoW Forever Guide',
    projectDirectory: projectDirectory('wow-forever-guide'),
    devPort: 4198,
    apiPort: 4198,
    healthPath: '/api/health',
    smokePath: '/api/health',
    devCommand: ['pnpm', 'exec', 'vite', '--host', '127.0.0.1', '--port', '{port}', '--strictPort'],
  },
  {
    id: 'skills',
    localTool: true,
    title: 'Skill Browser',
    projectDirectory: projectDirectory('skill-browser'),
    devPort: 4197,
    apiPort: 4197,
    healthPath: '/api/health',
    smokePath: '/api/skills',
    devCommand: ['node', '--watch', 'server/dev.ts'],
  },
  {
    id: 'warcraft',
    title: 'Warcraft · Allegiance',
    projectDirectory: projectDirectory('warcraft-allegiance'),
    staticDirectory: 'public',
    devPort: 4317,
    apiPort: 4317,
    healthPath: '/',
    smokePath: '/',
    devCommand: ['python3', '-m', 'http.server', '{port}', '--bind', '127.0.0.1', '--directory', 'public'],
  },
  {
    id: 'learnassess',
    title: 'LearnAssess',
    projectDirectory: projectDirectory('learnassess'),
    devPort: 4195,
    apiPort: 4195,
    healthPath: '/api/health',
    smokePath: '/api/quizzes',
    devCommand: ['node', '--watch', 'server/dev.ts'],
  },
  {
    id: 'jbp',
    title: "Jack's Bachelor Weekend",
    projectDirectory: projectDirectory('jbp'),
    devPort: 4193,
    apiPort: 4194,
    healthPath: '/api/health',
    smokePath: '/login',
    devCommand: ['pnpm', 'exec', 'concurrently', '-k', 'pnpm exec vite --host 127.0.0.1 --port {port} --strictPort', 'pnpm exec tsx watch server.ts'],
  },
  {
    id: 'leetcode',
    title: 'LeetCode',
    projectDirectory: projectDirectory('leetcode-ui'),
    devPort: 4173,
    apiPort: 4174,
    healthPath: '/api/health',
    smokePath: '/api/problems',
    devCommand: [
      'pnpm',
      'exec',
      'concurrently',
      '-k',
      '-n',
      'web,api',
      '-c',
      'cyan,green',
      'pnpm exec vite --host 127.0.0.1 --port {port} --strictPort',
      'pnpm exec tsx watch server/dev.ts',
    ],
  },
  {
    id: 'consumables',
    title: 'Consumables',
    projectDirectory: projectDirectory('consumables-ui'),
    devPort: 4273,
    apiPort: 4274,
    healthPath: '/api/health',
    smokePath: '/api/model',
    devCommand: [
      'pnpm',
      'exec',
      'concurrently',
      '-k',
      '-n',
      'web,api',
      '-c',
      'cyan,green',
      'pnpm exec vite --host 127.0.0.1 --port {port} --strictPort',
      'pnpm exec tsx watch server/dev.ts',
    ],
  },
  {
    id: 'setdex',
    remoteOrigin: process.env['SETDEX_GATEWAY_LOCAL'] === '1' ? undefined : (JSON.parse(readFileSync(new URL('../../setdex/authority.json', import.meta.url), 'utf8')) as { origin: string }).origin,
    title: 'Setdex',
    projectDirectory: projectDirectory('setdex-ui'),
    devPort: 4175,
    apiPort: 4176,
    healthPath: '/api/health',
    smokePath: '/api/v1/summary',
    smokeCommand: ['node', '--env-file-if-exists=../../.env', '--import', 'tsx', 'server/operations/smoke-build.ts'],
    devCommand: ['pnpm', 'exec', 'concurrently', '-k', 'pnpm exec vite --host 127.0.0.1 --port {port} --strictPort', 'pnpm exec tsx watch server/dev.ts'],
  },
  {
    id: 'sysync',
    localTool: true,
    title: 'Sysync',
    projectDirectory: projectDirectory('sysync-ui'),
    devPort: 4185,
    apiPort: 4186,
    healthPath: '/api/health',
    smokePath: '/api/resolve/current',
    devCommand: [
      'pnpm',
      'exec',
      'concurrently',
      '-k',
      '-n',
      'web,api',
      '-c',
      'cyan,green',
      'pnpm exec vite --host 127.0.0.1 --port {port} --strictPort',
      'node --import tsx --watch server/dev.ts',
    ],
  },
  {
    id: 'tof',
    title: 'Test of Faith Guide',
    projectDirectory: projectDirectory('test-of-faith-guide'),
    devOnly: true,
    devPort: 4199,
    apiPort: 4199,
    healthPath: '/',
    smokePath: '/',
    devCommand: ['pnpm', 'exec', 'vite', '--host', '127.0.0.1', '--port', '{port}', '--strictPort'],
  },
  {
    id: 'videodeck',
    title: 'VideoDeck',
    projectDirectory: projectDirectory('videodeck'),
    devOnly: true,
    devPort: 3081,
    apiPort: 3080,
    healthPath: '/api/health',
    smokePath: '/api/health',
    devCommand: ['pnpm', 'exec', 'concurrently', '-k', 'pnpm exec rsbuild dev', 'pnpm exec tsx watch src/main.ts'],
  },
]

export const APPS: readonly AppConfig[] = PROJECTS.map(project => ({
  ...project,
  hostname: `${project.id}.localhost`,
}))

export const APP_BY_ID = new Map(APPS.map((app) => [app.id, app]))
export const APP_BY_HOSTNAME = new Map(APPS.map((app) => [app.hostname, app]))

export function appUrl(app: AppConfig): string {
  return `http://${app.hostname}:${GATEWAY_PORT}`
}

export function servesLocalBuild(app: AppConfig): boolean {
  return !app.devOnly && (app.localTool === true || SERVE_LEGACY_BUILDS)
}
