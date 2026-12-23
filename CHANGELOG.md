# Changelog

## 1.3.0 (2026-12-22)

### Upgrading from 1.2.0

Update the CLI and any separate copies of the skill first. Restart each
profile's daemon with the updated CLI. Run the configuration command again
for each host you use.

```sh
roster daemon restart
roster config --harness claude
roster config --harness codex
```

The last two commands print settings. Replace the old Roster entries in
[the host's hooks](docs/adapters.md#claude-code-and-codex), keep unrelated
hooks and start a new session. An old daemon ignores command checks. Old
hook settings can miss the end of a command and leave a claim in place.

### Sharing a machine

- Claude Code and Codex hooks can now refuse a
  [recognized shell command](docs/adapters.md#what-is-checked-in-a-shell-command)
  that would write a claimed file or bucket path, use a claimed GPU or
  take a claimed port. A refusal names the holder and shows their note
  if they left one.
- Add [rules](docs/guide.md#rules-for-commands) to `.roster.json` when a
  command hides what it needs. For example, two test scripts can share
  one database claim. Preview a rule with `roster rules check -- npm test`.
  An invalid file produces a warning and no rules from that file.
- Use [`roster claim --wait`](docs/guide.md#waiting-in-line) to keep
  your place through a daemon restart. A timed out wait can still get
  the claim. Release your place if you no longer need it.
- Use [`roster run`](docs/guide.md#a-claim-that-follows-a-job) to tie a
  claim to a local command. A surviving command keeps the claim even
  if the agent and wrapper die.

### Other fixes

- The hooks check more edits, including Codex patches sent as commands
  and tool calls that report a subagent under its parent's session ID.
- On macOS, two spellings of the same accented path now share one claim
  after an upgrade. A bare absolute path counts as a file.
- Open tasks stay on the board. A full inbox now tells the sender that
  their message could not be delivered.
- Parallel tool calls no longer show an agent the same message several times.
- A request that hits a limit names the limit and says what frees room.
  A request that an older daemon refuses points to the restart.
- If `ps` leaves out a live process, Roster checks again before dropping
  the daemon lock or releasing an agent's or job's claims.
- Roster strips terminal controls from peer text and keeps the profile
  token out of HTTP proxies. The daemon limits the number of open tasks,
  claims, sessions and event streams.

See the [1.2.0 release notes](https://github.com/hanqiuli/roster/releases/tag/v1.2.0)
for the earlier demo, names and batch registration.
