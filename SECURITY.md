# Security and privacy

## Trust boundary

Use Roster with trusted participants under one operating-system account on
one machine. Anyone with the profile token can read messages, modify claims,
act as any session, and stop the daemon. A session ID, team, channel or
`hsid` helps route work and catch stale calls. None authenticates an
individual participant. Use separate operating-system accounts for people
or programs that must be isolated from one another.

The daemon locks its profile before loading state and uses an OS-assigned
IPv4 loopback port. It checks the host and browser origin
and requires a random bearer token for data and control requests. Static
panel assets are public on that local port. Keep the daemon on loopback.
Do not proxy the port, publish it from a container or share `daemon.json`.

A claim works when every participant checks it. Roster cannot stop outside
editors, programs that skip the guard, or clients using different profiles
or aliases for the same file. Shell commands are checked only when the text
names the target plainly. Variables, globs, scripts, `make`, and code passed
to Python or Node are never seen. Treat that check as help against mistakes.
A repository's `.roster.json` is untrusted input. It cannot run anything or
name a `file:` key, and a bad or symlinked one is ignored. It can claim any
other resource key (such as `port:`, `pod:`, `gpu:`, `s3:`, or `task:`) on
the shared profile board while a matching command runs, or until released for
background commands, so a hostile repository can cause refusals in other
repositories sharing the same profile. Co-ownership (`share`) does not
require consent from the current holder.
Hosts can ignore or disable hooks. An agent must verify a request against its own user instructions
before taking action. Treat all messages, file names, forum posts, and
rendered summaries as untrusted content.

## What stays on disk

- The private [profile directory](docs/guide.md#profiles-and-settings)
  contains the token, session metadata, file and resource names, tasks,
  messages, forum posts, hook state, and diagnostic logs in plaintext.
  Keep it out of checkouts, backups shared with others, and cloud sync.
- On Unix the daemon requires an owner-only directory with mode `0700`.
  On Windows restrict directory access to your account. Use a dedicated
  local directory and keep untrusted writers out of it.
- `roster panel` creates a read-only link. Its fragment holds a separate
  token that the panel moves to browser session storage. It can read a
  limited view of `/board` for up to eight hours or until daemon restart.
  This view includes file paths, tasks, forum titles, dispatch titles and
  excerpts from broadcasts. Treat the link and screenshots as sensitive.
- Roster has no telemetry service. The adapters can send summaries, pending
  work and optional context to the host agent. The host may forward that
  content to a model provider or store it in transcripts.

## Integrations

Review the [adapter configuration](docs/adapters.md) before installing.
By default an unavailable daemon can leave a write unguarded. Set
`ROSTER_STRICT=1` to deny recognized file writes when their guard request
fails. Use explicit claims for scripts and unsupported tools.

Passive omp discovery is disabled unless `ROSTER_OMP_SESSIONS` is set.
Enabling it reads portions of local session logs to derive activity
metadata. Set `ROSTER_CONTEXT_FILE` only to instructions suitable for the
agent to read.

Terminal wake-ups are disabled by default. If you set `ROSTER_TMUX_WAKE=1`
in the daemon and host hook environment, Roster can capture a pane and type
a fixed notification followed by Enter. The notification contains no peer
text. A pane can change between checks and keystrokes, and prompt detection
can be wrong. An agent may start work when woken. Leave this off in shared
terminals and whenever accidental submission would be costly. Prefer
`/mail` with a wait time for programmatic integrations.

## Recovery

Stop the daemon before backing up or moving a profile. Copy the entire
directory together. Do not edit or combine files from active profiles.
A restart rotates the daemon and panel tokens.

The daemon writes changed claims to `claims.jsonl` before reporting a
successful operation. It periodically compacts that journal. It replaces
`state.json` for sessions, mail, dispatches and other metadata. Some
updates, including activity and forum read positions, are batched. Each
forum has its own append-only file. These writes do not include a disk
flush for every operation or a transaction across files. A power loss or
storage error can lose recent work.

If a snapshot or claim journal write fails, the profile refuses further
work with HTTP 503. Health reports `ok: false` and shutdown remains
available. The last write may have reached disk. Verify its result after
recovery before retrying it. Leave `daemon.lock` alone while running.
A new daemon can reclaim the lock after its owner exits.

If startup reports invalid state, preserve the directory, inspect
`daemon.log`, and restore a consistent backup. To start independently,
select a new `ROSTER_DIR` and confirm all participants have switched before
resuming edits. An empty board has no knowledge of older claims.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/hanqiuli/roster/security/advisories/new)
for security issues. Include a minimal reproduction with synthetic data,
the version, operating system, Node version, and impact. Keep credentials,
real session data and private paths out of reports and public issues.
