# Warpgate local previews

Open [the local dashboard](http://localhost:4170) to see running previews, their worktrees and upstream ports, and other local TCP listeners visible to Warpgate.

From the project in the checkout you want to test, run `task dev` or the project’s Warpgate command, for example `node ../warpgate/src/cli.ts dev learnassess`. Warpgate prints the URL after the dev server is ready. Ctrl-C stops the preview and releases its route.

- Linked checkout `foo` for project `learnassess` uses `http://foo.learnassess.localhost:4170`.
- The primary checkout uses `http://learnassess.localhost:4170` when its preview is running, except for the two built local tools below.
- The project label comes from Warpgate’s registered project ID. A linked checkout uses its directory basename exactly. Use lowercase letters, digits, and interior hyphens, up to 63 characters. Duplicate hostnames are refused while they are leased.
- Internal ports are selected at launch. The browser address stays the same across restarts. A stopped preview returns HTTP 503 and never falls through to a different checkout or production.

Dev tabs use the worktree name. To check the original app title, select **Use app title** on the dashboard and reload the preview. This setting lasts for the running preview.

Use the Nucleus URL to test deployed app builds. **Skill Browser** and **Sysync** are local tools with built main-checkout versions at `skills.localhost:4170` and `sysync.localhost:4170`. Test changes to either tool from a linked worktree using its own preview hostname. Run the tool’s `task build` from the primary checkout on `main` to refresh its local version. Local release tooling can still create artifacts for existing consumers. Explicit legacy activation requires `WARPGATE_SERVE_BUILDS=1` in the gateway and build launcher.

## Direct starts are refused

Project dev servers stop with an error unless WarpGate started them. Builds, `vite preview` and Vitest are unaffected. Browser fixtures that manage their own server set `WARPGATE_BYPASS=1`. A new Vite project adds `warpgateOnly()` from `src/require-warpgate.mjs` to its plugins. Other servers call `requireWarpgate()` first. `src/require-warpgate.test.ts` fails when a project's Vite config leaves it out.

## If the launcher or gateway dies

Launchers renew their registration every two seconds, so a restarted gateway picks running previews up again. A standby process next to each launcher takes over if the launcher is killed. Its address can return HTTP 503 for up to ten seconds during the handover. Ctrl-C or SIGTERM still stops the whole preview. To stop one that the standby holds, send SIGTERM to the `pid` shown by `doctor`.

## Job Tracker

From `projects/job-tracker` in a linked worktree, run `task dev` for read-only access to live EMP. For an isolated writable copy, run `task dev:snapshot` with Docker available. Stop the preview before running `task dev:reset` to replace its snapshot.

## Diagnose

`task --dir projects/warpgate doctor` shows leases and recent diagnostics. The gateway proxies HTTP and WebSockets, including Vite hot reload. A lease identifies the server owner. An upstream failure returns an error and leaves other previews alone. The dashboard lists other TCP listeners as observations and creates no routes for them. Process names and working directories depend on the operating system and visibility of the process.

The private Consumest planning API remains a separate loopback listener on port 4171. It accepts only planning routes. Set `WARPGATE_PLANNING_AUTHORITY` to an HTTPS origin to forward requests to the production authority without opening a local planning database. With a stale resolver, `WARPGATE_PLANNING_ADDRESS` can provide a literal IP while preserving the authority hostname for TLS verification. Set `WARPGATE_PRIVATE_PLANNING=0` for an isolated preview-only instance.
