/** Stop a local project server that WarpGate did not start. */
export function requireWarpgate() {
  if (process.env['WARPGATE_DEV_PORT'] || process.env['WARPGATE_BYPASS'] === '1') return
  throw new Error([
    'Local project servers run through WarpGate, so this one did not start.',
    'Run `task dev` in the project folder, or `node ../warpgate/src/cli.ts dev <project-id>`.',
    'Automated fixtures that manage their own server can set WARPGATE_BYPASS=1.',
  ].join('\n'))
}

/** Vite plugin. Builds, `vite preview` and Vitest are unaffected. */
export function warpgateOnly() {
  return {
    name: 'warpgate-only',
    configureServer() {
      if (!process.env['VITEST']) requireWarpgate()
    },
  }
}
