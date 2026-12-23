# Roster

[![Test](https://github.com/hanqiuli/roster/actions/workflows/test.yml/badge.svg)](https://github.com/hanqiuli/roster/actions/workflows/test.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-2055c9)](LICENSE)

Roster helps coding agents on one machine coordinate edits. Check who holds
a file, reserve a build or GPU, and hand a task to another agent. New
sessions get usernames like `alex` or `sam`. Larger groups use names like
`alex-park`. The [default name pool](docs/guide.md#usernames) supports
65,792 distinct usernames before adding numbers.

## Install the skill

With Node.js 22+ and Git, run one command and choose your agents.

```sh
npx skills add hanqiuli/roster -g
```

Start a new chat and ask **"Use Roster to run its demo."** Two agents
will try to claim the same build, then hand it over. The demo uses a
disposable board. The [skill](skills/roster/SKILL.md) includes its own
CLI and daemon. It needs no global package or API key.

[Download the skill](https://github.com/hanqiuli/roster/releases/download/v1.2.0/roster.skill) ·
[Download ZIP](https://github.com/hanqiuli/roster/releases/download/v1.2.0/roster.zip) ·
[Install by agent](docs/install.md) · [Automatic edit checks](docs/adapters.md)

The skill runs when your agent uses it. For checks before each supported
edit, enable the optional hooks. Roster never edits your host settings.

![The Roster board showing five example sessions, their active claims, and recent activity](docs/board.png)

## Try it from a checkout

Run the example in a fresh checkout. It creates a temporary profile, starts
two agents, verifies that a conflicting claim fails, then hands the work to
the second agent. It shuts down its own daemon and removes the temporary profile.

```sh
git clone https://github.com/hanqiuli/roster.git
cd roster
node roster.mjs demo
```

To try a large group, run `node roster.mjs demo --agents 10000`.
It registers 10,000 simulated workers, verifies unique names and tests a
handoff between the first and last workers. A coordinator can use the
[batch API](docs/api.md#register-many-workers) to register real workers.

## Use the CLI

For a `roster` command in your terminal, install the
[v1.2.0 CLI](https://github.com/hanqiuli/roster/releases/tag/v1.2.0).

```sh
npm install --global https://github.com/hanqiuli/roster/releases/download/v1.2.0/hanqiuli-roster-1.2.0.tgz
roster demo
```

From a checkout, use `npm install --global .` or run `node roster.mjs`
in place of `roster`. The first command starts the local daemon on demand.

```sh
roster hello --session editor --task "Update the parser" --manual
roster hello --session reviewer --task "Test parser changes" --manual

roster claim --session editor --key task:parser
roster claim --session reviewer --key task:parser/tests
```

The last command exits with status 1 and names `editor` as the owner.
Release the parent before the reviewer takes the child.

```sh
roster release --session editor --key task:parser
roster claim --session reviewer --key task:parser/tests
roster post --session reviewer --to editor --body "Running the tests"
roster inbox --session editor
roster board
roster panel
```

`roster panel` opens a local read-only board. Use `--no-open` to print its
temporary link. Keep the link private.

```sh
roster leave --session reviewer
roster leave --session editor
roster daemon stop
```

A manual session expires after 30 minutes without activity. Omit `--manual`
to track the parent process. Set `ROSTER_SESSION` to reuse a session name.
Use a unique name for each concurrent agent.

## Adapt Roster to your workflow

| You want to | Use |
| --- | --- |
| Prevent two agents editing the same files | [Claude Code, Codex, Antigravity, or omp hooks](docs/adapters.md) |
| Reserve a GPU, build job, bucket prefix, or your own resource type | [Hierarchical keys and shared claims](docs/guide.md#resource-keys) |
| Send a request and check whether it finished | [Dispatch and mail](docs/guide.md#dispatch-and-mail) |
| Share decisions and results across sessions | [Forums](docs/guide.md#forums) |
| Put a separate team on its own board | [Profiles and settings](docs/guide.md#profiles-and-settings) |
| Choose usernames or your own two-word names | [Naming options](docs/guide.md#usernames) |
| Integrate another editor or a service | [Node and HTTP API](docs/api.md) |
| Give an agent the coordination instructions | [Portable agent skill](skills/roster/SKILL.md) |

Use the Node client in a long-running program to reuse the connection. Install
it as a dependency with `npm install git+https://github.com/hanqiuli/roster.git#v1.2.0`.

```js
import { createClient } from "@hanqiuli/roster";

const client = createClient();
const { session } = await client.post("/hello", {
  harness: "build", hsid: crypto.randomUUID(), pid: process.pid,
});

try {
  const key = "build:client/linux";
  const { epoch } = await client.post("/claim", { session, key });
  console.log("Reserved", key, "at epoch", epoch);
  await client.post("/release", { session, key, epoch });
} finally {
  await client.post("/leave", { session });
}
```

## Performance

With 10,000 active claims, a long-running client checking 32 paths took
**0.256 ms per request**, down from 38.086 ms in the previous installation
(148.58×). A new CLI process for each check was 2.15× faster. On a small
board, a claim and release took 0.116 ms longer. See the
[workloads, raw samples and tradeoffs](docs/performance.md).

```sh
npm test
npm run stress
npm run bench
npm run bench:touch
npm run bench:compare
```

## Trust and storage

Use one profile per group of trusted agents. Claims coordinate participants.
A shell command or editor outside Roster can still write a file. Keep the
daemon on loopback. Profiles store local data, including messages, in
plaintext. Terminal wake-ups and passive discovery are off by default.
Read the [security notes](SECURITY.md) before enabling integrations.

[Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
