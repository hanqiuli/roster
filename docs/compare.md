# Choosing how agents share a machine

**Snapshot for 22 December 2026.** This date applies to every comparison
below. The Roster examples use the unreleased checkout. We ran Roster with
local hook inputs. For the other tools we read the linked documentation
and did not run the products. The recommendations are judgments about
which problem to solve.

## Can each agent have its own copy?

Use [Git worktrees](https://git-scm.com/docs/git-worktree) for separate
checkouts. Two agents can edit their own copies of the same file. If the
only shared state is the Git history, start there. Worktrees alone leave
both test servers trying to listen on the same address and port.

If you can change the port, let both servers run.
[isola](https://github.com/cyucelen/isola/blob/b25b69b4f3647ad75ee21163a0fa3e72eb7de7e9/README.md#L11-L16)
sets up services and ports per worktree and can clone a database for each.
Use Roster when both suites must take turns, for example when a callback
URL is fixed to port 3000.

## Do you just need to pass context?

- **A shared notes file** is easy to review and keep in
  [Git history](https://git-scm.com/docs/git-log). A line saying
  `mira needs port 3000 for checkout` explains a decision. With no code
  reading the file before commands run, it cannot refuse the second server.
- **[Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)**
  let a lead start teammates and coordinate by message. Teammates with
  task tools can claim work on a shared list. Use that for parallel reviews
  inside Claude Code. Claiming a review says nothing about which port a
  separate Codex session needs.
- **[Ribbon Field](https://github.com/3xC1ibR/agent-coord/blob/67cf9b22c0fb1402957a1d2ee8b88266c473384e/README.md#L5-L23)**
  puts questions, approvals and handoffs across projects in one workspace.
  **[Concord](https://github.com/Get-Concord-AI/concord-mcp/blob/272de58a3b30f0e49ca06468c1079a0296ee0d29/README.md#L299-L306)**
  can start an idle turn through a compatible adapter. Choose these when
  finding a pending decision or reaching an idle agent is the hard part.

## What should happen before a command runs?

- **[agent-coord](https://github.com/v2matosevic/agent-coord/blob/0784ef01d12dd273ff120875c730291c0448ff09/README.md#L92-L93)**
  also checks commands in Claude Code and Codex. It covers development
  ports, databases and deploys. Its [task board and file handoff](https://github.com/v2matosevic/agent-coord/blob/0784ef01d12dd273ff120875c730291c0448ff09/README.md#L117-L133)
  suit teams that want another agent to take over a file after edits go
  quiet. Roster lets you tie a claim to a running process even during a
  long stretch of silence.
- **[tcas](https://github.com/Jaciezyt/tcas/blob/8632b098af9ef149ff95330400a6dc7e4b526ae2/README.md#L22-L26)**
  checks edits, lets a session wait for a file and guards Git commands.
  Choose it if agents keep committing each other's staged changes. It
  can commit just one session's files. It also refuses workspace edits
  when its daemon is unreachable. [Roster defaults to a warning](adapters.md#writing-another-adapter).
- **[agentlanes](https://github.com/stazlabs/agentlanes/blob/89f5a7409462f5fe5d3163fbef9984b4852af721/README.md#L92-L105)**
  can divide a file by symbol or line range. Its
  [build slots](https://github.com/stazlabs/agentlanes/blob/89f5a7409462f5fe5d3163fbef9984b4852af721/README.md#L187-L191)
  let several builds run at once up to a limit. The command inherits the
  slot, so it too can keep its place while it runs.
- Choose **[Weft](https://github.com/celador/weft/blob/a2310d92d47873c7b84e3bcc78bb72be61177ef1/README.md#L1-L9)**
  if an edit needs review against changes accepted since the agent's
  starting point.

**Use Roster** when the same scarce resource turns up in different tools.
A Claude Code hook can refuse a command against a Codex session's claim.
A [project rule](guide.md#rules-for-commands) can give a test script the
same key as a literal port flag. A [waiting session](guide.md#waiting-in-line)
keeps its place across daemon restart. A [local job](guide.md#a-claim-that-follows-a-job)
can keep a GPU claim after its agent exits.

[Replay the port handoff](../examples/port.mjs) with `node examples/port.mjs`
from this checkout. It feeds events to the hooks and retries the command
check itself. It starts no editor or server for the example application.

Skip Roster for untrusted code, for jobs that must stay protected on another
machine, or if writers can bypass the [hooks](adapters.md#what-is-checked-in-a-shell-command)
and you need to enforce access. Read the [trust model](../SECURITY.md)
before sharing a profile.
