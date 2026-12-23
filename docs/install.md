# Install Roster

Install one [Agent Skill](https://agentskills.io/specification) per host. You need **Node.js 22 or newer**
and permission to run local commands. Every participant needs access to
the same machine and [profile](guide.md#profiles-and-settings).
The skill includes the CLI, daemon, local board and optional adapters.

## Pick an installer

### npm and Git

Use [Skills](https://github.com/vercel-labs/skills/blob/main/docs/commands.md) to select your agents interactively.

```sh
npx skills add hanqiuli/roster -g
```

Once the 1.3.0 tag is available, you can pin it on Codex and Claude Code.
Remove the host you do not need. Review any existing Roster installation
first. The `-y` option accepts the install without prompting.

```sh
npx -y skills add hanqiuli/roster@v1.3.0 -g -a codex claude-code -y
```

Omit `-g` for a project install. Add `--copy` if your environment cannot
create symlinks. Check [target names](https://github.com/vercel-labs/skills/blob/main/docs/agents.md) when using another agent.
The installer can share a single copy across compatible hosts.

### GitHub CLI

Use [gh skill install](https://cli.github.com/manual/gh_skill_install) to select a specific host.
Replace `claude-code` with the GitHub CLI target in the table.

```sh
gh skill install hanqiuli/roster roster --agent claude-code --scope user
```

Add `--pin v1.3.0` once the tag is available. For a project, use `--scope project`.
Several targets share a project folder. To choose the exact parent folder,
replace the agent and scope options with `--dir`. For example, install into omp
using the following command in a POSIX shell or PowerShell.

```sh
gh skill install hanqiuli/roster roster --dir "$HOME/.omp/agent/skills"
```

### Download or copy

For 1.3.0, copy [skills/roster](../skills/roster) from this checkout.
The downloads below contain 1.2.0 and lack the new command checks.

Download [roster.skill](https://github.com/hanqiuli/roster/releases/download/v1.2.0/roster.skill)
for an importer that accepts skill archives, or extract
[roster.zip](https://github.com/hanqiuli/roster/releases/download/v1.2.0/roster.zip).
Both files contain the same folder.

Place the entire `roster` folder inside one directory below. For example,
a personal Codex install contains both `~/.agents/skills/roster/SKILL.md`
and `~/.agents/skills/roster/scripts/roster.mjs`. A Markdown-only import
leaves out the executable files. No global package install is needed.

## Choose a host

The host names link to their discovery rules. The GitHub CLI target is
for `--scope user`. The last two path columns are **parent directories**
for a manual install. On Windows, `~` means your user profile. The shared
locations are `~/.agents/skills` and `.agents/skills`.

| Host | GitHub CLI target | Personal | Project | Notes |
| --- | --- | --- | --- | --- |
| [Codex](https://learn.chatgpt.com/docs/build-skills) | `universal` | `~/.agents/skills` | `.agents/skills` | Use `$roster` or open `/skills`. |
| [Claude Code](https://code.claude.com/docs/en/skills) | `claude-code` | `~/.claude/skills` | `.claude/skills` | Run `/roster`. |
| [Gemini CLI](https://geminicli.com/docs/cli/skills/) | `gemini-cli` | `~/.gemini/skills` | `.gemini/skills` | Run `/skills reload`. |
| [Antigravity](https://antigravity.google/docs/skills/) | `antigravity2.0` | `~/.gemini/config/skills` | `.agents/skills` | The native user folder takes priority. |
| [Cursor](https://cursor.com/docs/context/skills) | `cursor` | `~/.cursor/skills` | `.cursor/skills` | Also reads shared skills. |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills) | `github-copilot` | `~/.copilot/skills` | `.github/skills` | Run `/skills reload`. |
| [VS Code Copilot](https://code.visualstudio.com/docs/agents/reference/agent-skills-reference) | `github-copilot` | `~/.copilot/skills` | `.github/skills` | Choose the Copilot agent. |
| [OpenCode](https://opencode.ai/docs/skills/) | `opencode` | `~/.config/opencode/skills` | `.opencode/skills` | Also reads shared and Claude skills. |
| [omp](https://github.com/can1357/oh-my-pi/blob/main/docs/config-usage.md) | Use `--dir` | `~/.omp/agent/skills` | `.omp/skills` | Use the native directory. |
| [Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) | `pi` | `~/.pi/agent/skills` | `.pi/skills` | Run `/skill:roster`. |
| [Windsurf](https://docs.devin.ai/cli/extensibility/skills/overview) | Use `--dir` | `~/.codeium/windsurf/skills` | `.windsurf/skills` | Legacy stable channel. Check your channel name. |
| [Cline](https://docs.cline.bot/customization/skills) | Use `--dir` | `~/.cline/skills` | `.cline/skills` | Use the native path. |
| [Roo Code](https://roocodeinc.github.io/Roo-Code/features/skills/) | `roo` | `~/.roo/skills` | `.roo/skills` | Also reads shared skills. |
| [Kiro](https://kiro.dev/docs/skills/) | `kiro-cli` | `~/.kiro/skills` | `.kiro/skills` | Custom agents may need a skill resource. |
| [Factory Droid](https://docs.factory.ai/cli/configuration/skills) | `droid` | `~/.factory/skills` | `.factory/skills` | Also reads shared skills. |
| [Qwen Code](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/skills.md) | `qwen-code` | `~/.qwen/skills` | `.qwen/skills` | Native skills take priority. |
| [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/skills) | `mistral-vibe` | `~/.vibe/skills` | `.vibe/skills` | Project skills need a trusted workspace. |
| [OpenClaw](https://docs.openclaw.ai/tools/skills) | `openclaw` | `~/.openclaw/skills` | `.agents/skills` | Assumes the default state directory. |
| [Amp](https://ampcode.com/docs/customize/skills) | `universal` | `~/.agents/skills` | `.agents/skills` |  |
| [Devin Local](https://docs.devin.ai/desktop/devin-local/customizations) | `universal` | `~/.agents/skills` | `.agents/skills` |  |
| [Goose](https://goose-docs.ai/docs/guides/context-engineering/using-skills/) | `universal` | `~/.agents/skills` | `.agents/skills` |  |
| [Warp CLI](https://docs.warp.dev/agents/cli/configuration/) | `universal` | `~/.agents/skills` | `.agents/skills` |  |
| [Zed](https://zed.dev/docs/ai/skills) | `universal` | `~/.agents/skills` | `.agents/skills` | Install on the remote machine for remote projects. |

For Codex, `--agent universal` selects the shared user folder. Some
GitHub CLI versions write `--agent codex` to `~/.codex/skills` instead.
For Antigravity, `antigravity2.0` targets the current shared app and CLI
folder. Older targets can point at legacy directories. Use `--dir` if
your installer chooses a location your host does not scan.

## Check the install

1. Start a new conversation or reload the host's skills.
2. Ask **"Use Roster to run its demo. Who had to wait?"** Expect two
   usernames and a confirmed handoff. The demo removes its temporary board.
3. Ask **"Use Roster to show the board."** An empty board is fine.
   The skill starts a local daemon as needed. It registers a session when
   the agent participates, not when you install it.

For a terminal check, open the installed `roster` directory and run

```sh
node scripts/roster.mjs --version
node scripts/roster.mjs demo
```

For a larger check, run `node scripts/roster.mjs demo --agents 10000`.
It tests 10,000 names and a handoff without launching worker processes.

The skill gives agents instructions and tools. To register sessions or
check edits automatically, follow the [adapter guide](adapters.md).
It covers Claude Code, Codex, Antigravity and omp. Other hosts can use
the skill on demand. No installer here enables hooks or terminal wake-ups.

## Other setups

- **A shell without skill discovery** can run
  `node "/path/to/roster/scripts/roster.mjs" board` from the project.
  Give the agent the path to `SKILL.md` and the bundled script.
- **A program or editor** can use the [Node client or HTTP API](api.md).
- **A remote agent** needs the skill and Node in the remote environment.
  A hosted chat without access to the local shell cannot join your local
  board by importing the instructions. Keep the daemon on loopback.

## Update or remove

Use the original manager to update or remove a skill. For a manual install,
back up local edits before replacing the entire skill folder. Keep
[personal name lists](guide.md#usernames) in the private profile. Avoid two
copies with the same name in a host's search path.

An existing daemon keeps its current code until restarted. When your group
is ready, run `node scripts/roster.mjs daemon restart` from the updated
skill folder. Keep the profile separate from the skill directory. Removing
the skill leaves messages and claims on disk. If you configured hooks,
remove the corresponding entries before removing the skill.

Review [trust, storage and recovery](../SECURITY.md) before sharing a profile.
