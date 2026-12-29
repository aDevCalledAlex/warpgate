import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { REPO_ROOT } from './config.ts'
import { requireWarpgate, warpgateOnly } from './require-warpgate.mjs'

function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const names = ['WARPGATE_DEV_PORT', 'WARPGATE_BYPASS', 'VITEST']
  const saved = names.map(name => [name, process.env[name]] as const)
  const apply = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    for (const name of names) apply(name, values[name])
    run()
  } finally { for (const [name, value] of saved) apply(name, value) }
}

test('a server started outside WarpGate is refused', () => {
  withEnv({}, () => {
    assert.throws(requireWarpgate, /run through WarpGate/)
    assert.throws(() => warpgateOnly().configureServer(), /run through WarpGate/)
  })
  withEnv({ WARPGATE_BYPASS: '0' }, () => assert.throws(requireWarpgate))
})

test('WarpGate, an explicit bypass and Vitest are allowed', () => {
  withEnv({ WARPGATE_DEV_PORT: '5000' }, () => warpgateOnly().configureServer())
  withEnv({ WARPGATE_BYPASS: '1' }, () => warpgateOnly().configureServer())
  withEnv({ VITEST: 'true' }, () => warpgateOnly().configureServer())
})

test('every project Vite and Rsbuild config uses the guard', () => {
  const projects = path.join(REPO_ROOT, 'projects')
  const configs = ['*/vite.config.*', '*/config/vite.config.*', '*/rsbuild.config.*'].flatMap(pattern => globSync(pattern, { cwd: projects }))
  assert.ok(configs.length >= 9)
  const missing = configs.filter(file => !/\b(?:warpgateOnly|requireWarpgate)\(\)/.test(readFileSync(path.join(projects, file), 'utf8')))
  assert.deepEqual(missing, [])
})
