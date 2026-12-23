# Try the CLI and board

Run the example in a fresh checkout. It creates a temporary profile, registers
two simulated sessions, verifies that a conflicting claim fails, then hands the work to
the second agent. It shuts down its own daemon and removes the temporary profile.

```sh
git clone https://github.com/hanqiuli/roster.git
cd roster
node roster.mjs demo
```

To try a large group, run `node roster.mjs demo --agents 10000`.
It registers 10,000 simulated workers, verifies unique names and tests a
handoff between the first and last workers. A coordinator can use the
[batch API](api.md#register-many-workers) to register real workers.

## Run a manual handoff

For a `roster` command in your terminal, install from this checkout.
The earlier [v1.2.0 CLI](https://github.com/hanqiuli/roster/releases/download/v1.2.0/hanqiuli-roster-1.2.0.tgz)
can also run this manual example. It lacks the new shell checks, rules,
queue and job wrapper.

```sh
npm install --global .
roster demo
```

You can also run `node roster.mjs` in place of `roster`. The first
registration starts the local daemon on demand. Use a POSIX shell below.

```sh
export ROSTER_DIR="$(mktemp -d)"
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

![The Roster board with five sample sessions, active claims and recent activity](board.png)

`roster panel` opens a local read-only board. Use `--no-open` to print its
temporary link. Keep the link private.

```sh
roster leave --session reviewer
roster leave --session editor
roster daemon stop
unset ROSTER_DIR
```

A manual session expires after 30 minutes without activity. Omit `--manual`
to track the parent process. Set `ROSTER_SESSION` to reuse a session name.
Use a unique name for each concurrent agent.


## Next steps

- Pick [usernames](guide.md#usernames) or give a team its own
  [profile](guide.md#profiles-and-settings).
- [Claim a folder or a host](guide.md#resource-keys), [send a task](guide.md#dispatch-and-mail)
  or keep a [forum](guide.md#forums) for decisions and results.
- [Install the skill](install.md) for on-demand use. The
  [skill](../skills/roster/SKILL.md) includes its own CLI and daemon.
  [Connect an agent](adapters.md) for automatic checks.
- Reuse a connection in a long-running program with the
  [Node client](api.md#node). See the [HTTP API](api.md#http-from-another-language)
  for other languages.
- For earlier measurements, see the [workloads and raw samples](performance.md).
  The reference is an earlier Roster installation. The benchmarks do
  not compare different products or measure agent speed.

```sh
npm run bench
npm run bench:touch
npm run bench:compare
```

## Check the results

Run these from the checkout. The tests create private profiles.

```sh
npm test
npm run stress
npm run check:pack
```

On 22 December 2026, all 218 tests passed on macOS with Node.js 26.7.0.
None were skipped. The [stress run](../bench/contention.mjs) put 16
clients in contention for overlapping pairs of files. In 64 rounds,
64 requests got both files and 960 got neither. Each of the 128 file
claims had a distinct grant number. The script restarted its daemon
11 times and checked 180 messages.

To inspect a single behavior, see the [command checks](../tests/commands.test.mjs),
[rules](../tests/rules.test.mjs), [queue recovery](../tests/queue.test.mjs)
or [job lifetime tests](../tests/run.test.mjs).

Rebuild both README pictures with `node examples/port.mjs --svg`.
The generator takes the holder, note, refusal, wait command and queue
position from the run. It omits the age of the claim so the pictures
stay the same on a slower machine.
