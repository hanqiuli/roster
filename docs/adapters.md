# Connecting a host

[Install the skill](install.md) for on-demand use. Add the hooks below if
you want the host to register sessions and check edits automatically.
Use one set of hooks per host. Keep an existing working configuration.

Roster can coordinate any program that can call the CLI or its Node client. These
adapters cover hosts with lifecycle events. All participants need the same
state directory. Set `ROSTER_DIR` to an absolute path for a separate group.
Use one profile only with agents you trust to see each other's work. Peer
messages are data and never grant permission to run a command.

The examples use a checkout at `/path/to/roster`. Replace it with your actual
path. If you installed only the skill, use the absolute path to its
`roster/scripts` directory instead. The scripts use Node 22 or later.
Merge examples into existing settings. Keep other hooks intact.

## Claude Code and Codex

Print the configuration for your host. If the CLI is not on your PATH,
replace `roster` below and in the generated commands with
`node "/absolute/path/to/roster/scripts/roster.mjs"`. Escape quotes when
editing JSON.

```sh
roster config --harness claude
roster config --harness codex
```

Review the JSON and merge the relevant event groups under `hooks` in
`~/.claude/settings.json` or `~/.codex/hooks.json`, respectively. If the
host does not inherit your shell's path, replace `roster` in the generated
commands with the absolute path to the executable. The generator writes
only to stdout. No settings change until you apply them.

Hook support and trust prompts vary by host version. Enable only events your
host supports. Start a fresh conversation and check `roster board` for a
new session. In a disposable project, claim a test file from a second
session and verify that the host refuses a conflicting edit before relying
on the integration. Remove the added hook groups to disconnect.

Both adapters handle session start and end, prompt submission and tool
checks. They retain automatic edit claims until expiry, explicit release or
session end. Both report when a command ends, which releases what a
[rule](guide.md#rules-for-commands) held for it. Claude Code also checks mail after tools and can continue once
at stop for pending work. Codex hosts with a turn notification command can
run `roster hook --harness codex-notify` with the notification JSON as a
final argument to report an idle turn.

When upgrading from 1.2.0, restart the daemon with the updated CLI and
regenerate the hook configuration. Older daemons ignore command checks
and rules. New hooks warn in that case, or deny recognized writes in
strict mode. Old hooks still check edits but send no command checks.

Set `ROSTER_CONTEXT_FILE` to an absolute path to include a short local
instruction file on start and when it changes. Files over 16 KiB are
ignored. This text enters the agent's context. Keep credentials out of it.

## Antigravity CLI

Register `integrations/antigravity.mjs` for camelCase hook payloads in
`~/.gemini/config/hooks.json`. This example uses a named hook group.

```json
{
  "roster": {
    "SessionStart": [
      { "type": "command", "command": "node \"/path/to/roster/integrations/antigravity.mjs\"", "timeout": 15 }
    ],
    "PreInvocation": [
      { "type": "command", "command": "node \"/path/to/roster/integrations/antigravity.mjs\"", "timeout": 15 }
    ],
    "PreToolUse": [{
      "matcher": "write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch|run_command",
      "hooks": [{ "type": "command", "command": "node \"/path/to/roster/integrations/antigravity.mjs\"", "timeout": 15 }]
    }],
    "Stop": [
      { "type": "command", "command": "node \"/path/to/roster/integrations/antigravity.mjs\"", "timeout": 15 }
    ]
  }
}
```

Keep the matcher in sync with the tools your host exposes. After starting a
conversation, run `roster board` in a terminal. Its session should appear
under `agy`.

The adapter uses the conversation ID to resume the same session. It skips
child conversations. On older hosts it checks the presence lock or the first
512 bytes of the local transcript for a child marker. It does not send the
transcript to the daemon. It injects briefs and mail before an invocation and
acknowledges delivery after writing the hook response. An idle turn can
continue once for pending mail or dispatches.

File edits are claimed together before a tool runs. Parallel calls may edit
the same file, so the adapter holds automatic claims until `Stop` at the end
of the turn. Explicit claims survive that event. A host that emits
`SessionEnd` can use the same command there to leave immediately.

## omp

Load this extension for one session from the checkout.

```sh
omp --extension "$PWD/integrations/omp.mjs"
```

For automatic loading, create `~/.omp/agent/extensions/roster.ts` with this
one line. Use the absolute path to the module in your checkout.

```ts
export { default } from "/path/to/roster/integrations/omp.mjs";
```

If you installed the package where the extension can resolve it, use
`export { default } from "@hanqiuli/roster/omp";` instead.

A top-level session registers its process, title and current todo. Use
`/roster` in omp to read the board. Child shells inherit `ROSTER_SESSION`.
In interactive terminals, the adapter waits for mail and dispatches and hands
them to omp as asides. Delivery can repeat if the host exits before the
acknowledgment reaches the daemon. Piped sessions get a shorter, hidden
brief and pending work. They acknowledge delivery at turn end or on the
next agent start. If a session exits before either event, pending work can
be delivered again.

The `hub list` result includes live roster peers. A direct `hub send` falls
back to roster only when the host reports an unknown agent and the target
matches a live peer. The adapter leaves awaited sends and replies with the
host. It releases the session on shutdown.

## Status lines

The status line reads the username recorded by a matching hook. It can show
the model and context usage without a running daemon.

For Antigravity or Claude Code, configure a command that receives the host's
status JSON on standard input. Use the corresponding command.

```sh
node "/path/to/roster/integrations/statusline.mjs" agy
node "/path/to/roster/integrations/statusline.mjs" claude
```

For Codex builds that support a status line provider over MCP, merge these
keys into your Codex configuration. Forward `ROSTER_DIR` if you set it.

```toml
[mcp_servers.roster-statusline]
command = "node"
args = ["/path/to/roster/integrations/statusline.mjs", "codex"]
env_vars = ["ROSTER_DIR", "XDG_STATE_HOME"]

[tui]
status_line_provider = { server = "roster-statusline", tool = "statusline" }
```

## Writing another adapter

Call `toolResources` with the tool name, input, and an absolute working
directory. It returns `files` for exclusive edit claims, `keys` for
advisory shell activity, and `check` and `trees` for what a shell command
would change. Pass the whole result to `/guard`. You can also construct
these arrays directly if your host uses different payloads.

```js
import { createClient } from "@hanqiuli/roster";
import { toolResources } from "@hanqiuli/roster/resources";

const client = createClient();
const { session } = await client.post("/hello", {
  harness: "editor", hsid: "example-window", cwd: process.cwd(), pid: process.pid,
});
try {
  const edit = toolResources("Write", { file_path: "notes.md" }, process.cwd());
  const guard = await client.post("/guard", { session, ...edit });
  if (!guard.granted) throw new Error("Edit denied");
  for (const warning of guard.warn) console.warn(warning);
  // Perform the edit here. A conflict throws before this point.
} finally {
  await client.post("/leave", { session });
}
```

Use a distinct, stable `hsid` for each real conversation. The daemon checks
all files in a single request and rejects conflicting edits with HTTP 409.
Handle failures before invoking the tool. The built-in hooks deny conflicts
and let work continue with a warning if the daemon is unreachable. Set
`ROSTER_STRICT=1` to deny recognized writes, in tools and commands, during
an outage or when the adapter cannot determine every file in an edit. Custom adapters can
pass `{ strict: true }` as the fourth argument to `toolResources` and
handle the resulting `TypeError` before running a tool.
`ROSTER_DISABLE=1` disables participation in the adapters.

The extractor reads file arguments and patch headers, including both paths
of a move. Shell hints recognize common SSH targets, named tmux or screen
jobs and cloud storage URLs.

## What is checked in a shell command

The hook checks literal targets against existing claims before the tool
runs. These checks alone take no claim. Use a [rule](guide.md#rules-for-commands)
to claim a resource when the command starts.

| Command | Checked |
| --- | --- |
| `> f`, `>> f`, `&> f`, `tee f`, `truncate -s 0 f` | The file |
| `sed -i`, `perl -pi` | Each named file |
| `cp a f`, `mv a f`, `rm f` | The file, and for `mv` the source too |
| `rm -rf dir` | The folder and every claim inside it |
| `git checkout -- f`, `git restore f`, `git rm f`, `git mv a f` | Named paths, including the source of a move |
| `git stash`, `git reset --hard`, `git clean` | A warning if a peer holds a file in that checkout |
| `--port N`, `PORT=N cmd`, `docker run -p N:M`, `python -m http.server N`, and `-p N` for known dev servers | `port:N` |
| `aws s3 cp/mv/sync/rm`, `aws s3api put/copy/delete-object`, `gsutil`, `gcloud storage`, `s5cmd`, `rclone` | The object or prefix written or deleted |
| `CUDA_VISIBLE_DEVICES=N cmd`, `docker run --gpus device=N`, also inside `ssh HOST '...'` | `gpu:HOST:N` |

The parser handles common forms of quoting, `cd`, subshells, `bash -c` and
wrappers such as `sudo` and `timeout`. It treats heredoc bodies as data and
can miss writes in substitutions inside them. For a command sent over
`ssh` it skips file and port checks on the other machine.

Ports, buckets and GPUs are refused only for an exclusive claim. Connecting
with a known client such as `curl` and reading a bucket normally stay free.
An unfamiliar client's `--port` flag can look like a listener. A plain
`ssh HOST` without a rule only warns. For a local GPU use `gpu:localhost:N` or this machine's
name. Both mean the same. An `rclone` remote is matched when its name starts
with `s3`, `gs`, `gcs` or `r2`.

The parser can miss ports in config files, `docker compose` or a separate
`export PORT=N`. Put publish and GPU flags before the container image.
Options before `run` such as `docker --context default run` can hide targets.
Do not rely on checks for `--gpus all`, Slurm requests, variables, globs,
names piped into `xargs`, `find -exec`, aliases, scripts, `make`, formatters,
`patch` or code passed to Python or Node. Spell paths consistently across
symlinks and mounts. The [extractor](../skills/roster/scripts/src/resources.mjs)
keeps the first 256 distinct targets in each shell check list and drops
the rest. Use explicit claims for larger or indirect operations.
