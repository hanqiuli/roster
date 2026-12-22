# Contributing

Start with Node.js 22 or newer and Git. The repository has no package
dependencies or build step.

```sh
git clone https://github.com/hanqiuli/roster.git
cd roster
npm ci --ignore-scripts
npm test
npm run stress
node examples/handoff.mjs
npm run check:pack
```

The [agent skill](skills/roster/SKILL.md) contains the runtime. The root
CLI, daemon and integration files delegate to it. Keep the skill runnable
when copied out of the repository. Use relative imports and Node built-ins.

Run `npm run pack:skill` from a Git checkout to build `roster.skill` from
the last commit. It is a ZIP archive with a single `roster/` folder.
Uncommitted edits are excluded. Run `node skills/roster/scripts/roster.mjs demo`
to test the working tree. Bump the version in `package.json`, the lockfile
and [the bundled CLI](skills/roster/scripts/src/version.mjs) together.

## Where to make a change

| Area | Entry points |
| --- | --- |
| CLI and typed client | [roster.mjs](roster.mjs), [client](skills/roster/scripts/src/client.mjs), [types](skills/roster/scripts/src/client.d.mts) |
| Local HTTP, tokens and profile discovery | [rosterd.mjs](rosterd.mjs), [config](skills/roster/scripts/src/config.mjs) |
| Sessions, mail, dispatch and events | [roster](skills/roster/scripts/src/roster.mjs), [presence](skills/roster/scripts/src/presence.mjs) |
| Resource parsing, overlap checks and edit grants | [claims](skills/roster/scripts/src/claims.mjs), [leases](skills/roster/scripts/src/leases.mjs) |
| Snapshots, journals and forum storage | [state](skills/roster/scripts/src/state.mjs), [forums](skills/roster/scripts/src/forums.mjs) |
| Host integration | [adapters](docs/adapters.md), [hooks](skills/roster/scripts/src/hooks.mjs), [tool inputs](skills/roster/scripts/src/resources.mjs) |
| Local board | [panel](skills/roster/scripts/src/panel), [board data](skills/roster/scripts/src/board.mjs) |

## Testing a change

Use [the sandbox helper](tests/sandbox.mjs) to start disposable daemons.
Register cleanup with the test runner, and use synthetic files and messages.
Never point fixtures at an active profile. Run one suite with
`node --test tests/service.test.mjs`. The CI matrix runs the suite on
Linux (x64 and Arm64), macOS (Intel) and Windows.

`npm run check:pack` builds a tarball, installs it offline into a temporary
directory and runs the installed example. It also checks the CLI version,
exported entry points, board assets and links in the bundled documentation.

`npm run stress` runs 16 clients in an isolated profile. It checks that
64 contested edits each have exactly one winner, verifies all 960 conflict
reports, kills and restarts the test daemon 11 times, and checks 180 messages
for omissions, reordering or duplicates.

For a new host, test an allowed edit, a conflicting edit, a daemon outage,
a resumed session and shutdown. For a change to resource parsing include
aliases, unrelated siblings, parent claims and releases. Verify that a
failed multi-file guard leaves no partial claims. Check a storage change
across both a clean restart and a killed process.

For performance work, run the [benchmarks](docs/performance.md). Describe
the machine, workload and comparison. Include slower cases and full samples.
A change that skips required work or weakens a conflict check fails even
when the timing improves.

## Pull requests

Explain the observed problem, the change and the verification commands.
Add a regression test for a bug and update the guide and type declarations
for any API changes. Keep examples free of real logs, paths, tokens and
session names. Report security concerns [privately](SECURITY.md#reporting-a-vulnerability).
