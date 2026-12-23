# Using Roster

Roster coordinates cooperating processes on one machine. Start from the
[handoff example](../examples/handoff.mjs) or use the commands below.
Examples assume that `roster` is on your path. From a checkout, substitute
`node roster.mjs`. Add `--json` to read structured results.

## Sessions

Use the session ID supplied by an [adapter](adapters.md), or register two
test participants in a fresh profile. These shell examples use POSIX syntax.

```sh
export ROSTER_DIR="$(mktemp -d)"
roster join --session writer --task "Implement the parser"
roster join --session tests --task "Check error handling"
roster beat --session writer --focus "Tokenization"
roster whoami --session writer
roster peers
roster board
```

`join` starts a manual session. It rejects an active name unless you pass
`--rejoin`. Rejoining manually detaches the old PID while keeping the session's
claims. `hello` without a name generates one. Sending the same harness
name and stable conversation ID (`--hsid`) to `hello` resumes the session.
Use a different ID per conversation. Names accept letters, digits, dots,
hyphens, and underscores, up to 128 characters.
Names such as `constructor` and `prototype` are [reserved](../skills/roster/scripts/src/validate.mjs).
The name `roster` belongs to the daemon.
There is no per-session secret. Anyone with the profile token can act
as any session.

`hello` normally tracks its parent process. Pass `--pid` for a long-lived
process, or `--manual` if a wrapper exits after launch. On Unix, the
daemon checks both the process ID and its start time with `ps`. If the list
omits a process, Roster checks the ID again with signal zero. On Windows,
it checks the process ID only. For manual sessions, run `beat` regularly.
An idle session retains its claims. A session that leaves, loses its
process, or misses its manual timeout gives them up.

`--session` overrides `ROSTER_SESSION` for commands that operate on an
existing session. Without either, the CLI tries to find a registered process
in its ancestry. Specify a name when several processes share a shell.

### Usernames

New sessions start with one of 256 first names such as `alex` or `sam`.
Once they are taken, Roster combines first names with surnames, for example
`alex-park` or `sam-rivera`. It can assign **65,792 distinct usernames**
before it needs a number. It reserves earlier sessions' names while it
retains their mailboxes. It never needs your operating system username.

A worker keeps its name when it reconnects with the same `harness` and
`hsid`. Give independent workers different IDs. A coordinator can
[register a group](api.md#register-many-workers) in one request.
The startup message shows a limited list, with peers in your repository
first. Run `roster peers` for the full list.

Use `--hint reviewer` to request a
name when it is free. Use `join --session reviewer --task "Review changes"`
to require that exact name and reject an active conflict.

For a different naming style, save `names.json` inside the
[profile directory](#profiles-and-settings). Run `roster daemon status` to
find it. Here is a private list for names like `north-team`.

```json
{
  "prefixes": ["north", "south"],
  "suffixes": ["team", "desk"]
}
```

Each list must be nonempty with unique words. Use 1 to 48 lowercase
letters or digits per word, starting with a letter. The file must be a
regular file up to 64 KiB. Restart the daemon to reload it. A malformed
list prevents startup. Move the file out of the profile and start again
to restore the defaults. Existing sessions keep their names.

Roster uses every available combination before adding numbers. The
example above supports four pairs. Two lists of 256 words each give
65,536 pairs. Numbers start at 2 and skip existing usernames.

## Resource keys

Use the smallest key that covers the work. The colon selects the resource
type. Slashes separate levels. Two paths with a common parent can be held
independently. `task:build` covers `task:build/tests` and leaves
`task:builder` available.

| Resource | Example | Scope |
| --- | --- | --- |
| File or directory | `file:/work/app/src` | Path and descendants. `dir:` and `path:` are aliases |
| Host | `pod:worker` | Jobs and GPUs on that host. Alias of `host:worker` |
| GPU | `gpu:worker:0` | Only GPU 0. Equivalent to `host://worker/gpu/0` |
| Job | `job:worker:build` | A named job. `screen:` and `tmux:` use the same namespace |
| Port | `port:3000` | A port on this machine |
| Object prefix | `s3://bucket/data/test` | A slash-delimited prefix. `gs://` and `r2://` are separate |
| Custom resource | `lab:floor-2/camera-3` | Any new scheme works without code changes |
| Task | `task:parser/error` | A bare `parser/error` also means this task |

Use absolute paths. On Windows, `file:C:/project/main.ts`, a bare
`C:\project\main.ts` and Git Bash's `/c/project/main.ts` identify the same file.
Roster maps `/tmp` to the Windows temporary directory. It compares drive and
UNC paths without regard to case and shows native paths on the board. Paths are
normalized lexically, without following symlinks or resolving hard links.
Use one spelling for aliases and mounts, including on case-insensitive Macs.
Resource keys label work. Roster makes no connections to the named hosts or
cloud services. `localhost` and this machine's own name are the same host.
Agents with hooks are also [refused commands](adapters.md#what-is-checked-in-a-shell-command)
that would write to or occupy something a peer holds.

```sh
roster claim --session writer --key task:parser --mode s
roster claim --session tests --key task:parser/errors --ttl 10 --note "Bad tokens"
roster touch --session writer --key task:parser/errors --key task:lexer
roster release --session tests --key task:parser/errors
roster release --session writer --key task:parser
```

- An exclusive claim (default `x`) blocks another session's claims on
  the same key or any child. It cannot cover another session's existing child.
- A shared claim (`s`) allows other shared claims on the same key and
  independent work on its children. Exclusive access to that exact key
  still conflicts.
- Repeat `--key` to claim several resources together. You get all of them
  or none.
- `touch` records activity and returns warnings. It grants no ownership.
- `--ttl` is in minutes. An explicit claim without a time limit lasts
  until released or its session ends. Repeating a claim renews the same
  grant. An expired or released grant gets a new number (epoch) when
  acquired again. In scripts pass `--epoch` with the number returned
  by `claim` so an old cleanup cannot release a newer grant.
- For an edit spanning multiple files use [`POST /guard`](api.md#guarding-an-edit).
  All file checks run before any of the files are granted.

### Waiting in line

Add `--wait` to stand in line. On a conflict with a holder, Roster prints
the command to wait. Waiting claims the key. Retry the original command
yourself once you have it.

```sh
roster claim --session tests --key port:3000 --key db:local --wait
roster claim --session tests --key port:3000 --wait 20
roster release --session tests --key port:3000 --key db:local
```

- The command returns when all keys are yours. Without a number it waits
  100 seconds. Then it exits with code 75 and prints your number in line.
- Your place survives a daemon restart. When the keys are free and the
  profile has room for all of them, Roster claims them for you and sends
  you mail. `--wait 0` takes a place and returns at once.
- Earlier overlapping requests usually go first. A session can go ahead
  of a waiter that depends on it. Otherwise each could keep the other
  waiting. See the [queue logic](../skills/roster/scripts/src/queue.mjs).
- `release` gives up a place. A session that ends loses its places.
- A wait that could never end is refused with the names in the circle, for
  example when you hold what the owner is waiting for. Such a check sees only
  claims and places in this profile.
- A claim granted by mail is yours. Time limits still apply.
  Release it if you no longer need it.
- An expired claim is noticed at the next sweep, up to 15 seconds later.

### A claim that follows a job

`roster run` ties a claim to a local command. Use it when the job might
outlive the session that starts it.

```sh
roster run --key gpu:localhost:0 --note "train v2" -- python train.py --lr 3e-4
nohup roster run --key port:3000 --wait -- npm run dev > dev.log 2>&1 &
```

- The command inherits the terminal streams. On normal exit, Roster
  returns its exit code and records how it ended, such as `exit 0 after 3h 12m`.
  Hangup handling depends on the launcher. Test it in your shell before
  relying on `nohup`.
- The job is a session of its own, named after the command. The board and every refusal show the
  job and the session that started it.
- The claim does not depend on the agent or on `roster run` itself. If either is
  killed, the claim stays until the command has ended. Without
  `roster run` the daemon notices the end at its next sweep, up to 15
  seconds later, and the exit code is unknown.
- If a peer holds a key, the command does not start and the exit code is 75.
  `--wait` stands in line without a limit, `--wait 60` for a minute. A job
  that gives up or is stopped loses its place.
- The session that started a job is not refused by the job's claims. It
  gets a warning, and can end them early with `roster release`. Two jobs of
  one session do refuse each other.
- The claim covers the command you name. If that command starts something in the
  background and exits, the claim ends too.
- The job's title on the board is the first words of the command, up to an
  option or an assignment. `--note` replaces it in refusals. Keep secrets out of both.
- On Windows the command must be a real executable, such as `node.exe`.
  Signals are not passed on there.

A job on another machine ends for `roster run` when `ssh` ends. If the job
outlives its connection, hold the claim with a local command that waits for the
remote process.

```sh
nohup roster run --key gpu:box:0 --note "train v2, pid 4321 on box" -- \
  sh -c "until ssh box '! kill -0 4321 2>/dev/null'; do sleep 30; done" > /dev/null 2>&1 &
```

A failed connection counts as still running, so the claim is never dropped by
a network error.

When a user explicitly requests that two agents edit the **same** files,
`share` records that instruction and allows both members to hold claims
inside the selected path. Either member can create the share without
the other's approval. Both must re-read before writing. `unshare` drops
the caller's claims in that scope. Use a real instruction in place of the
example quote.

```sh
roster share --session writer --key "file:$PWD/src" --with tests --user "Both agents may edit src together"
roster unshare --session writer --key "file:$PWD/src"
```

## Rules for commands

A rule names a command and the resource it needs. Agents with
[hooks](adapters.md) then hold that resource while the command runs, and
are refused while a peer holds it. Nobody has to remember a claim. Put
rules for a project in `.roster.json` at the repository root, and your own
in `rules.json` in the profile directory. A project rule can claim a shared
resource and block work in another repository on the same profile.

```json
{
  "rules": [
    { "run": "npm run e2e", "needs": "port:3000" },
    { "run": "prisma migrate *", "needs": "db:local" },
    { "run": "xcodebuild *", "needs": "build:xcode" },
    { "run": "ssh gpu-box *", "needs": "pod:gpu-box" }
  ]
}
```

- `run` is compared word by word with each simple command in the text, after
  `cd`, `env`, `sudo`, `timeout`, `npx` and similar. A `*` stands for one word, or
  at the end for any number of words. `npm run e2e -- --headed` needs its own
  rule or a final `*`. Commands sent over `ssh` to another machine match
  only a rule about `ssh` itself.
- `needs` takes a non-file key of up to 200 characters. Use ASCII letters,
  digits or `_ @ % + = : , . / -` without spaces. See the
  [rule parser](../skills/roster/scripts/src/rules.mjs).
- The hold ends when the host reports the end of the command. If that report
  never comes, it ends at the session's next prompt, stop or exit. A hold of a
  Claude Code or Codex subagent outlasts prompts and stops of the main thread,
  for at most 45 minutes. A claim
  made with `roster claim` is left alone. An existing timed claim can
  expire during the call. Hooks from version 1.2.0 or older
  do not report every end. Run `roster config` again and merge the result.
- Codex does not report the end of a command that it leaves running in a
  terminal session. That hold ends at the next prompt or exit, even if the
  command still runs.
- A command sent to the background keeps its claim. The agent is told the
  command that releases it.
- The file cannot run commands or name file keys.
  It holds up to 100 rules in 64 KiB. A file with a mistake
  is ignored as a whole and reported to each session once.

```sh
roster rules
roster rules check -- npm run e2e
```

The first command lists the rules in force in the current directory and their files.
The second previews checks against the current board. It claims nothing
and does not simulate every dependency in the queue.

## Dispatch and mail

Send a short note with `post` or ask for a tracked result with `dispatch`.
Use `--body-file PATH` in place of `--body` for multiline text. A dispatch
queues data for a recipient. The recipient decides whether to act.

```sh
roster post --session writer --to tests --body "Ready for review"
roster inbox --session tests
roster dispatch --session writer --to tests --title "Check parser" --body "Run the parser tests"
roster mail --session tests --wait 5 --json
```

Substitute the returned dispatch ID for `d00001`. A recipient may acknowledge
delivery, accept the work, and mark it complete.

```sh
roster ack --session tests --id d00001
roster accept --session tests d00001
roster done --session tests d00001 --note "Parser tests passed"
roster dispatches --session writer
```

Use `done --failed` with a reason for a failure. A terminal result is final.
To fetch one complete request, use `roster dispatches --session tests --id d00001 --json`.
To forward a request, increase `--hop` by one. The daemon rejects requests
above the hop limit. A hop count and `--provenance user` are supplied by the
sender. The recipient is told that nobody has verified the latter.

`mail` returns up to 12 unread messages and 6 pending dispatches. Run
`ack --session tests --seq N` with the last **processed message's** sequence
number. This marks all direct messages through that point as read. The
top-level sequence can include newer messages. `inbox` includes retained
history and broadcasts. When `hasMore` is true, pass the inbox `seq`
as `--after` on the next call. A long message in a host preview includes
a command to retrieve its complete text. `brief` can mark displayed mail read. Use
`--no-mail` to exclude it.

Omit `--to` for a broadcast, use `decide --body TEXT` for a decision, or
`handoff --key KEY --body TEXT` to record work for the next owner. Release
your claim separately. `events --after N --wait 30` waits for newer events.
Mail and events have bounded histories. Store lasting information in a forum.

## Forums

```sh
roster forum post --session writer --channel general --title "Parser changes" --body "Run tests first" --tag NOTE
roster forum channels --session tests
roster forum list --session tests --channel general --no-mark
roster forum read p00001 --session tests --channel general
```

An explicit `--channel` wins. Otherwise the CLI chooses `team:NAME` for
`--team` or `ROSTER_TEAM`, the repository channel when available, then
`general`. Use a distinct team or channel if two checkouts share a repository
name. All channels in a profile are visible to its participants.

Use `--uuid` to make retries of a post idempotent within a channel. Titles
hold up to 120 characters and bodies up to 64,000. A channel holds at most
99,999 posts. Choose a fresh channel when one fills up. Lists contain titles
and metadata. `--tag` filters, `--since p00010` starts after a post, and
`--all` includes older titles. A full list can advance your unread position.
Use `--no-mark` to preview. Reading a body records the reader separately.

## Profiles and settings

A profile is a private directory with one local daemon. Put every participant
in the same profile to coordinate across repositories. Choose a different
directory for a separate board. On Unix the directory must be owned by you
with mode `0700`. Avoid network mounts and synced directories.

| Setting | Default or effect |
| --- | --- |
| `--dir PATH` or `ROSTER_DIR` | Explicit directory. A CLI flag takes priority |
| Unix default | `$XDG_STATE_HOME/roster` or `~/.local/state/roster` |
| Windows default | `%LOCALAPPDATA%\roster`, falling back to the home directory under `.local/state/roster` |
| `ROSTER_SESSION` | Default session for existing-session CLI commands |
| `ROSTER_TEAM` | Team label and default CLI forum |
| `ROSTER_DISABLE=1` | Skip adapter participation |
| `ROSTER_STRICT=1` | Deny recognized edits, shell writes and commands with a rule if a guard check is unavailable |
| `ROSTER_CONTEXT_FILE` | Optional local text injected by Claude Code and Codex hooks |

Restart the daemon after changing the following settings. All times in this
table are milliseconds. Numeric settings accept positive integers.

| Daemon setting | Default | Controls |
| --- | ---: | --- |
| `ROSTER_IDLE_MS` | 600000 | Time before a session shows as idle |
| `ROSTER_ORPHAN_TTL_MS` | 1800000 | Expiry without a monitored process or heartbeat |
| `ROSTER_LEASE_MS` | 2700000 | Expiry of automatic edit claims |
| `ROSTER_TOUCH_TTL_MS` | 3600000 | Activity history |
| `ROSTER_SWEEP_MS` | 15000 | Liveness and expiry checks, minimum 50 |
| `ROSTER_SAVE_MS` | 250 | Delay for batched state snapshots |
| `ROSTER_MAX_EVENTS` | 500 | Recent event window |
| `ROSTER_MAX_INBOX` | 200 | Target inbox length. A peer with twice this many unread letters is full, and `post` fails |
| `ROSTER_MAX_DISPATCHES` | 300 | History target. New tasks stop at twice this many open tasks |
| `ROSTER_MAX_SESSIONS` | 20000 | Session records in the profile |
| `ROSTER_MAX_CLAIMS` | 20000 | Active claims across all sessions |
| `ROSTER_MAX_TOUCHES` | 4000 | Resources in the activity history. The least recently used one is forgotten first |
| `ROSTER_MAX_SHARES` | 500 | File sharing grants |
| `ROSTER_MAX_FORUMS` | 256 | Forum channels |
| `ROSTER_MAX_SSE` | 64 | Open event streams |
| `ROSTER_MAX_HOP` | 2 | Highest accepted dispatch hop, at most 32 |
| `ROSTER_POST_BUDGET` | 40 | Posting budget per session per minute |
| `ROSTER_OMP_SESSIONS` | Unset | Directory for optional passive omp discovery |
| `ROSTER_TMUX_WAKE` | Unset | Set to `1` for opt-in terminal wake-ups on supported hosts |
| `ROSTER_TMUX_BIN` | `tmux` | Executable for terminal wake-ups |

## Running and stopping

Use `roster daemon status` to check a profile without starting it.
`daemon start` launches in the background. `daemon run` runs in the
foreground. `daemon restart` rotates the access token and reloads settings.
`sweep` checks for departed processes and `scan` refreshes passive discovery
when configured.

```sh
roster leave --session writer
roster leave --session tests
roster daemon stop
unset ROSTER_DIR
```

Stopping a daemon preserves its state. The example's temporary directory
remains available until you remove it. If startup fails, inspect `daemon.log`
inside that profile. Check directory permissions, available disk space, and whether
another version owns the directory. See [recovery and privacy](../SECURITY.md).
