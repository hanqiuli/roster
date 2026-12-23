# Roster

**Your coding agents share one machine. Roster makes them take turns.**

Git worktrees keep your agents' files apart. The agents still share
**port 3000**, the GPU, the database and the build folder. The second dev
server fails to start or, worse, the tests pass against the other branch.

With Roster, an agent claims what it needs. When another agent runs a
command that would take it, the command is refused before it starts. The
refusal says who has it, why, and how to wait.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/port-dark.svg">
  <img src="docs/port-light.svg" width="700"
    alt="mira claims port 3000 for checkout tests in Codex. The Claude Code hook refuses finn’s Vite command and shows how to wait. After mira releases the port, finn gets the claim and the retry passes.">
</picture>

- **It checks commands as well as edits.** The hooks for Claude Code and
  Codex read the shell command and look for files, ports, GPUs and bucket
  paths that somebody holds. [What they recognize](#what-gets-checked)
- **A claim can last exactly as long as its job.** `roster run` keeps it
  while the command runs, even if the agent and the wrapper are killed.
- **Agents wait in line.** A refused agent can take a place in the queue,
  and the place survives a crash of the daemon.
- **They can also talk.** Every session has a name, a mailbox and a way to
  [hand over work](docs/guide.md#dispatch-and-mail).

It runs on your machine, needs no account and has zero dependencies.

## See it in a minute

From this checkout, all you need is Node.js 22 or newer.

```sh
node examples/port.mjs
```

The [script](examples/port.mjs) sends sample events to the real hooks in
a temporary profile. It runs the wait command from the refusal and retries
the check after the handoff. No Vite or agent install needed. A
[place in line](docs/guide.md#waiting-in-line) survives a daemon crash
while the session lives.

If each worktree can use its own port, let both servers run.
[Compare ways to share a machine](docs/compare.md).

## Install

Use this checkout for the Roster 1.3.0 hooks. Roster has
[zero package dependencies](package.json). The 1.2.0 release predates
these checks. [Upgrading from 1.2.0](CHANGELOG.md#upgrading-from-120)
also requires a daemon restart.

```sh
npm install --global .
roster config --harness claude
roster config --harness codex
```

Merge the printed settings for each host you use into its
[hook configuration](docs/adapters.md#claude-code-and-codex). Start fresh
sessions with the same [profile](docs/guide.md#profiles-and-settings).
The [skill](docs/install.md) works on demand. Installing it alone leaves
automatic checks off.

## Check commands that hide the port

A port flag triggers a check against existing claims. It takes no claim
itself. When the port lives inside a test script, a rule in `.roster.json`
can claim it for the tool call. A project rule can claim a shared resource
and block work in other repositories on the same profile.

Try a preview in an empty Git repository using a POSIX shell.

```sh
demo=$(mktemp -d)
git init -q "$demo"
echo '{"rules":[{"run":"npm run e2e","needs":"port:3000"}]}' > "$demo/.roster.json"
roster rules check --dir "$demo/profile" --cwd "$demo" -- npm run e2e
roster daemon stop --dir "$demo/profile"
```

The preview names the port without running tests. The
[rules file](docs/guide.md#rules-for-commands) cannot execute commands.
Roster reports a broken file and ignores all its rules. A missing end
event can leave a claim until the next prompt or session exit, or up to
45 minutes for a subagent.

## Keep the claim with the job

If the agent quits while a local job keeps running, the job still needs
its GPU. `roster run` tracks the command even if the wrapper dies too.
Compare the claims on the board during and after this harmless job.
The GPU name is just a label.

```sh
(
  export ROSTER_DIR="$(mktemp -d)"
  roster run --key gpu:localhost:0 -- roster board
  roster board
  roster daemon stop
)
```

The claim follows the named process. A detached child or remote job can
outlive it. If the wrapper dies, cleanup can take until the next sweep.
See [job lifetimes](docs/guide.md#a-claim-that-follows-a-job) and the
[test that kills the agent and wrapper](tests/run.test.mjs).

## What gets checked

The hooks check these common forms against a peer's exclusive claim.

- **File writes** through redirects, `tee`, `sed -i`, `cp`, `mv`, `rm` or
  Git operations such as `restore`. A symlink can hide the same file.
- **Ports** named by `--port`, `PORT=` or Docker publish flags. An
  unfamiliar client can look like a server.
- **Bucket paths** in AWS S3 copies, syncs and deletes. A path built
  from a variable can escape the check.
- **GPUs** in numeric `CUDA_VISIBLE_DEVICES` assignments or Docker
  device lists. Requesting all GPUs can escape the check.

See [recognized forms and gaps](docs/adapters.md#what-is-checked-in-a-shell-command).
The parser can miss scripts, expansions and targets beyond the first 256.
Use [explicit claims](docs/guide.md#resource-keys) for a shared build
folder, host or database. Roster never contacts those services.

Use one profile per trusted group. There is no separate session secret,
so anyone with the profile token can act as any session. Either side can
use `share` to allow both sessions to edit a file without the other's approval.

Other terminals and editors can bypass the hooks. An unavailable daemon
normally means a warning. Set
`ROSTER_STRICT=1` to refuse recognized writes during an outage.
[Local storage and trust](SECURITY.md) covers plaintext mail and access.

[Tests and stress run](docs/quickstart.md#check-the-results) · [Board and CLI](docs/quickstart.md) ·
[Mail and tasks](docs/guide.md#dispatch-and-mail) · [Node and HTTP API](docs/api.md) ·
[Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
