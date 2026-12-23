#!/usr/bin/env node
import { version } from "./src/version.mjs";
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { localPath } from "./src/paths.mjs";
import { clean } from "./src/board.mjs";
import { createClient, RosterError } from "./src/client.mjs";

const usage = [
  "roster <command> [--session ID] [--dir DIR] [--json]",
  "",
  "  demo [--agents N]                Test a handoff with 2 to 10000 temporary sessions",
  "  hello [--session ID | --hint NAME] [--harness NAME] [--hsid ID] [--task TEXT] [--pid PID | --manual]",
  "  join --task TEXT                  Register a manual session",
  "  beat [--task TEXT] [--focus TEXT] Update your presence",
  "  whoami | brief | peers | board    Check status and changes",
  "  claim --key KEY [--key KEY ...] [--mode x|s] [--ttl MINUTES] [--note TEXT] [--wait [SECONDS]]",
  "                                    Claim all keys or none. --wait stands in line, 100 seconds by default",
  "  release --key KEY [--key KEY ...] [--epoch N]",
  "                                    Release claims, or give up a place in line",
  "  run --key KEY [--key KEY ...] [--mode x|s] [--wait [SECONDS]] [--note TEXT] -- COMMAND [ARGS]",
  "                                    Hold claims for as long as a command runs",
  "  touch --key KEY [--key KEY ...]   Record use and check for warnings",
  "  share --key file:/path --with ID[,ID] --user QUOTE",
  "  unshare --key file:/path          End co-ownership",
  "  post --to ID --body TEXT          Send mail, or omit --to for a broadcast",
  "  inbox | events [--after N] [--wait SECONDS]",
  "  mail [--queued-only] [--wait SECONDS]",
  "  ack [--seq N] [--id DISPATCH]     Acknowledge receipt",
  "  decide --body TEXT | handoff --key KEY --body TEXT",
  "  dispatch --to ID --title TEXT --body TEXT",
  "  dispatches [--status STATE] [--all] [--id ID] | accept ID | done ID [--failed | --status failed] [--note TEXT]",
  "  forum channels | list [--tag TAG] | read ID | post --title TEXT --body TEXT",
  "  panel [--no-open]                 Open the local read-only board",
  "  rules [check -- COMMAND]          List the rules in force here, or explain a command",
  "  config --harness claude|codex     Print a hook configuration without editing files",
  "  hook --harness NAME               Read an agent event from stdin",
  "  scan | sweep | leave              Discover sessions, check liveness, or exit",
  "  daemon start | status | stop | restart | run",
  "",
  "Set ROSTER_SESSION to reuse an ID and ROSTER_DIR for an isolated team.",
  "Use --body-file PATH instead of --body. Forum commands accept --channel NAME.",
  "Keys include file:/absolute/path, s3://bucket/path, gpu:host:0 and task:project/item.",
].join("\n");

const options = {};
for (const key of (
  "dir session harness hsid task focus pid cwd hint team sfile after mode ttl epoch note user with " +
  "to topic kind body body-file content content-file ref title channel post hop provenance id result status limit " +
  "since k score uuid wait seq agents"
).split(" "))
  options[key] = { type: "string" };
for (const key of ["key", "tag"]) options[key] = { type: "string", multiple: true };
for (const key of (
  "help version json terse quiet no-mail manual rejoin no-trigger trigger failed all no-mark " +
  "no-open queued-only"
).split(" "))
  options[key] = { type: "boolean" };
options.help.short = "h";
options.version.short = "v";

const messageOptions = "body body-file content content-file";
const registration = "harness hsid task pid manual cwd hint team sfile mode terse after no-mail";
const allowed = {
  demo: "agents",
  hello: registration,
  join: registration + " focus rejoin",
  beat: "task focus mode after no-mail",
  brief: "mode after no-mail terse",
  config: "harness",
  rules: "cwd",
  hook: "harness",
  panel: "no-open",
  events: "after wait topic",
  claim: "key note mode quiet ttl wait",
  release: "key note epoch",
  run: "key note mode wait cwd",
  touch: "key",
  share: "key with user",
  unshare: "key",
  post: messageOptions + " to topic kind ref trigger no-trigger",
  decide: messageOptions,
  handoff: messageOptions + " key",
  mail: "wait queued-only",
  inbox: "wait after",
  ack: "seq id",
  dispatch: messageOptions + " to title channel post hop provenance",
  accept: "id",
  done: "id status failed note result",
  dispatches: "id status limit all",
  "forum list": "cwd team channel since k all tag no-mark",
  "forum read": "cwd team channel id",
  "forum channels": "",
  "forum post": messageOptions + " cwd team channel title tag score ref uuid",
  leave: "note",
};

function validateArgs(f, args, tokens) {
  const [command, sub, arg] = args;
  const action = command === "forum" ? "forum " + (sub || "list") : command;
  const limit =
    action === "forum read" ? 3 : ["daemon", "hook", "accept", "done", "forum"].includes(command) ? 2 : 1;
  const words = command === "run" || (command === "rules" && sub === "check");
  if (args.length > limit && !words) throw new TypeError("Unexpected argument for " + action);
  const flags = new Set(("dir json session " + (allowed[action] || "")).split(" "));
  for (const { kind, name } of tokens) {
    if (kind !== "option") continue;
    if (!flags.has(name)) throw new TypeError("Unexpected --" + name + " for " + action);
    if (!options[name].multiple) flags.delete(name);
  }
  for (const name of ["session", "to", "dir", "id", "hsid", "channel"]) {
    if (f[name] !== undefined && !f[name].trim()) throw new TypeError("Empty --" + name);
  }
  if (f.id && (action === "forum read" ? arg : command !== "ack" && sub)) {
    throw new TypeError("Pass an ID only once");
  }
  if (messageOptions.split(" ").filter((name) => f[name] !== undefined).length > 1)
    throw new TypeError("Choose one message body or body file");
  if (f.trigger && f["no-trigger"]) throw new TypeError("Choose --trigger or --no-trigger");
  if (command === "done" && f.status !== undefined) {
    if (!["done", "failed"].includes(f.status) || f.failed)
      throw new TypeError("Choose --failed or --status done|failed");
  }
}

// The number after --wait is optional. A claim ends before common tool time limits, and
// a job waits as long as it takes.
function withDefaultWait(args) {
  const seconds = { claim: 100, run: 1e9 }[args[0]];
  const end = args.indexOf("--");
  const at = args.indexOf("--wait");
  if (!seconds || at < 0 || (end >= 0 && at > end) || /^\d/.test(args[at + 1] ?? "")) return args;
  return args.with(at, "--wait=" + seconds);
}

function print(value) {
  if (value === undefined) return;
  if (typeof value === "string") {
    console.log(clean(value).trimEnd());
  } else {
    console.log(
      JSON.stringify(value, null, 2).replace(
        /[\x7f-\x9f]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      ),
    );
  }
}

function need(name, value) {
  if (value == null || value === "") throw new TypeError("Missing --" + name);
  return value;
}

function number(name, value, min = 0) {
  if (value === undefined) return;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) throw new TypeError("Invalid --" + name);
  return n;
}

async function daemon(action, dir) {
  if (action === "run") {
    if (dir) process.env.ROSTER_DIR = dir;
    await import("./rosterd.mjs");
    return;
  }
  if (!["status", "start", "stop", "restart"].includes(action)) throw new TypeError("Unknown daemon command");
  const client = createClient({ dir, autoStart: false });
  const status = async () => {
    try {
      return await client.get("/healthz");
    } catch (error) {
      if (error instanceof RosterError && error.message === "Daemon is not running") return null;
      throw error;
    }
  };
  const current = await status();
  if (action === "status") return { running: !!current, dir: client.dir, ...current };
  if (current && action !== "start") {
    await client.post("/shutdown");
  }
  if (action === "stop") return { stopped: current?.pid ?? null };
  return createClient({ dir }).get("/healthz");
}

async function inferSession(client) {
  // A job is a session too. Whoever asks from inside one is the session that started it.
  const sessions = (await client.get("/peers")).sessions.filter((s) => s.harness !== "job");
  const hsid = process.env.ANTIGRAVITY_CONVERSATION_ID;
  const specific = hsid && sessions.find((s) => s.harness === "agy" && s.hsid === hsid);
  if (specific) return specific.id;
  if (!sessions.some((s) => s.pid)) return;
  const { ancestors } = await import("./src/hooks.mjs");
  for (const { pid } of ancestors()) {
    const matches = sessions.filter((s) => s.pid === pid);
    if (matches.length > 1) throw new Error("Several sessions share this process. Pass --session ID.");
    if (matches.length) return matches[0].id;
  }
}

// Answers from the board, so it changes nothing and needs no session.
async function explain(words, cwd, client, f) {
  if (!words.length) throw new TypeError("Pass a command after --");
  const command = words.length > 1 ? words : words[0];
  const [{ commandChecks }, { rulesForCommand }, { normKey, relation, clashes }] = await Promise.all([
    import("./src/resources.mjs"),
    import("./src/rules.mjs"),
    import("./src/claims.mjs"),
  ]);
  const { needs, problems } = rulesForCommand(command, cwd, client.dir);
  const { check = [] } = commandChecks(command, cwd);
  const { claims, waits = [], shares = [], sessions } = await client.get("/board");
  const session = f.session || process.env.ROSTER_SESSION || (await inferSession(client));
  const owners = new Map(sessions.map((s) => [s.id, s.owner]));
  const myOwner = owners.get(session);
  const blocks = (key, who, raw, mode) => {
    if (session && (who === session || who === myOwner || owners.get(who) === session)) return false;
    const other = normKey(raw);
    if (!other || !clashes(key, "x", other, mode)) return false;
    return !shares.some((s) => s.members.includes(session) && s.members.includes(who) &&
      [key, other].every((k) => ["eq", "a-anc"].includes(relation(normKey(s.key), k))));
  };
  const wanted = [
    ...check.map((key) => ({ key: normKey(key), why: "the command names it", then: "checked, not claimed" })),
    ...needs.map(({ key, run, file, background }) => ({
      key,
      why: 'the rule "' + run + '" in ' + file + " needs it",
      then: background ? "held until released, because it runs in the background" : "held while it runs",
    })),
  ].filter(({ key }) => key);
  const results = wanted.map(({ key, why, then }, i) => {
    const alone = i >= check.length || key.scheme === "file";
    const holder = claims.find((c) => (alone || c.mode === "x") && blocks(key, c.holder, c.key, c.mode))?.holder;
    const first = i >= check.length && waits.find((w) => w.keys.some((k) => blocks(key, w.who, k, w.mode)))?.who;
    const refused = holder ? holder + " holds it" : first && first + " waits in line for it";
    return { key: key.display, why, result: refused ? "refused, " + refused : then };
  });
  if (f.json) return { refused: results.some((r) => r.result.startsWith("refused")), results, problems };
  const lines = results.map((r) => r.key + "  " + r.result + ". " + r.why[0].toUpperCase() + r.why.slice(1) + ".");
  return [...(lines.length ? lines : ["Nothing to check. The command would run."]), ...problems].join("\n");
}

function forumText(data) {
  if (data.channels)
    return (
      data.channels
        .map((c) => [c.channel, c.count + " posts", c.unread + " unread", c.latestId, c.latestTitle].join("  "))
        .join("\n") || "No forums yet"
    );
  if (data.posts)
    return (
      data.posts
        .map((p) =>
          [
            p.id,
            p.author,
            p.isNew ? "NEW" : "",
            p.tags?.join(","),
            p.score == null ? "" : "score=" + p.score,
            p.title,
            p.readers?.length ? "(" + p.readers.length + " readers)" : "",
          ]
            .filter(Boolean)
            .join("  "),
        )
        .join("\n") || "No posts in " + data.channel
    );
  if (data.body) return [data.id + "  " + data.channel + "  " + data.author, data.title, "", data.body].join("\n");
  return data.channel + "  " + data.id + (data.dedup ? " (duplicate)" : "");
}

async function main() {
  const { values: f, positionals, tokens } = parseArgs({
    options,
    args: withDefaultWait(process.argv.slice(2)),
    allowPositionals: true,
    tokens: true,
  });
  const [command, sub, arg] = positionals;
  if (f.version) return version;
  if (!command || command === "help" || f.help) return usage;
  validateArgs(f, positionals, tokens);
  if (command === "demo") {
    const { handoff, summary } = await import("./demo.mjs");
    const agents = number("agents", f.agents, 2) ?? 2;
    if (!Number.isInteger(agents) || agents > 10000) throw new TypeError("Expected 2 to 10000 agents");
    const result = await handoff(agents);
    return f.json ? result : summary(result);
  }
  if (command === "daemon") return daemon(sub || "status", f.dir);
  const client = createClient({ dir: f.dir });
  const { get, post } = client;
  const cwd = resolve(localPath(f.cwd || process.cwd()));
  const team = f.team || process.env.ROSTER_TEAM;
  switch (command) {
    case "config": {
      const harness = need("harness", f.harness);
      if (!["claude", "codex"].includes(harness)) throw new TypeError("Choose claude or codex");
      const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "SessionEnd"];
      events.push("PostToolUse");
      if (harness === "claude") events.push("PostToolUseFailure", "Stop");
      const hooks = {};
      for (const event of events) {
        const command = "roster hook --harness " + harness;
        const group = { hooks: [{ type: "command", command }] };
        if (harness === "claude" && event.endsWith("ToolUse"))
          group.matcher =
            "^(?:Write|Edit|MultiEdit|NotebookEdit|Bash|mcp__.+_(?:write|create|edit|delete|move|rename)_file)$";
        // Tells roster that a command ended, which releases what a rule held for it.
        if (event === "PostToolUseFailure") group.matcher = "^Bash$";
        if (harness === "codex" && event === "PostToolUse")
          group.matcher = "^(?:functions\\.)?(?:[Bb]ash|shell|shell_command|local_shell|run_command|exec_command)$";
        hooks[event] = [group];
      }
      return { hooks };
    }
    case "hook": {
      const { runHook } = await import("./src/hooks.mjs");
      const harness = need("harness", f.harness);
      if (!["claude", "codex", "codex-notify"].includes(harness)) throw new TypeError("Unsupported hook harness");
      if (process.env.ROSTER_DISABLE === "1") return;
      let event;
      try {
        event = JSON.parse(sub || readFileSync(0, "utf8"));
        await runHook(harness, event, client);
      } catch (error) {
        if (process.env.ROSTER_STRICT === "1") {
          if (event?.hook_event_name === "PreToolUse") {
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: "Roster failed to check this tool.",
              },
            };
          }
          // The exit code for a usage error would make hosts refuse a prompt or a stop.
          if (!event) throw new TypeError("Roster hook could not process the event", { cause: error });
        }
        console.error("Roster hook:", event ? error.message : "Invalid JSON");
      }
      return;
    }
    case "hello":
    case "join": {
      const pid = number("pid", f.pid, 2);
      if (pid && f.manual) throw new TypeError("Choose --pid or --manual");
      return post("/" + command, {
        session: f.session,
        hsid: f.hsid || f.session,
        harness: f.harness || "agent",
        manual: f.manual || (command === "join" && pid === undefined),
        pid: pid ?? (f.manual || command === "join" ? undefined : process.ppid),
        cwd,
        task: command === "join" ? need("task", f.task) : f.task,
        hint: f.hint,
        focus: f.focus,
        team,
        sfile: f.sfile,
        rejoin: f.rejoin,
        mode: f.mode,
        terse: f.terse,
        after: f.after,
        mail: !f["no-mail"],
      });
    }
    case "rules": {
      const rules = await import("./src/rules.mjs");
      const files = rules.loadRules(cwd, client.dir);
      if (sub === "check") return explain(positionals.slice(2), cwd, client, f);
      if (sub) throw new TypeError("Use roster rules or roster rules check -- COMMAND");
      if (f.json) return files.map(({ file, error, rules }) => ({ file, error, rules: rules.map(({ run, key }) => ({ run, needs: key.display })) }));
      const lines = files.flatMap(({ file, error, rules }) => [
        file + (error ? "  ignored: " + error : ""),
        ...rules.map(({ run, key }) => "  " + run + "  needs " + key.display),
      ]);
      return lines.join("\n") || "No rules here. Add .roster.json at the repository root or rules.json in " + client.dir;
    }
    case "run": {
      const end = tokens.find((token) => token.kind === "option-terminator");
      const first = tokens.filter((token) => token.kind === "positional")[1];
      if (!first || !end || first.index < end.index) throw new TypeError("Use roster run --key KEY -- COMMAND");
      if (f.mode !== undefined && !["x", "s"].includes(f.mode)) throw new TypeError("Choose --mode x or s");
      const { runJob } = await import("./src/run.mjs");
      process.exitCode = await runJob(client, {
        words: positionals.slice(1),
        owner: f.session || process.env.ROSTER_SESSION || (await inferSession(client)),
        keys: need("key", f.key),
        mode: f.mode,
        note: f.note,
        wait: number("wait", f.wait),
        cwd,
      });
      return;
    }
    case "board":
      return get("/board", { format: f.json ? "json" : "md" });
    case "peers":
      return get("/peers");
    case "events":
      return get("/events", { after: f.after, wait: number("wait", f.wait), topic: f.topic });
    case "sweep":
    case "scan":
      return post("/" + command);
    case "panel": {
      const link = await post("/panel");
      if (f.json) return link;
      const { url } = link;
      if (!f["no-open"]) {
        const open =
          process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
        const r = spawnSync(open, [url], { timeout: 5000, stdio: "ignore" });
        if (r.status === 0) return "Opened the read-only board";
      }
      return url;
    }
  }
  const commands = [
    "beat",
    "brief",
    "whoami",
    "claim",
    "release",
    "touch",
    "share",
    "unshare",
    "post",
    "decide",
    "handoff",
    "inbox",
    "mail",
    "ack",
    "forum",
    "dispatch",
    "accept",
    "done",
    "dispatches",
    "leave",
  ];
  if (!commands.includes(command)) throw new TypeError("Unknown command " + command + ". Run roster --help.");
  const session =
    f.session ||
    process.env.ROSTER_SESSION ||
    (f.all && command === "dispatches" ? undefined : await inferSession(client));
  if (command !== "dispatches" && (command !== "forum" || sub === "post")) need("session", session);
  const key = () => {
    if (f.key?.length > 1) throw new TypeError("Only claim, release and touch accept multiple keys");
    return need("key", f.key?.[0]);
  };
  const body = () => {
    const file = f["body-file"] || f["content-file"];
    return need("body", file ? readFileSync(file === "-" ? 0 : file, "utf8") : (f.body ?? f.content));
  };
  switch (command) {
    case "whoami": {
      const r = await get("/whoami", { session });
      if (f.json) return r;
      const peers = r.peers.slice(0, 16);
      if (r.peers.length > peers.length) peers.push("+" + (r.peers.length - peers.length) + " more");
      return [
        r.id + "  " + r.harness + "  " + r.status,
        r.focus || r.task,
        "Claims  " + (r.claims.join(", ") || "none"),
        "Peers   " + (peers.join(", ") || "none"),
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "brief":
      return get("/brief", {
        session,
        after: f.after,
        mode: f.mode,
        terse: f.terse,
        mail: f["no-mail"] ? 0 : undefined,
      });
    case "beat":
      return post("/beat", {
        session,
        task: f.task,
        focus: f.focus,
        mode: f.mode,
        after: f.after,
        mail: !f["no-mail"],
      });
    case "claim": {
      const keys = need("key", f.key);
      const ask = {
        session,
        ...(keys.length > 1 ? { keys } : { key: keys[0] }),
        note: f.note,
        mode: f.mode,
        quiet: f.quiet,
        ttlMs: f.ttl === undefined ? undefined : number("ttl", f.ttl, Number.MIN_VALUE) * 60000,
      };
      if (f.wait === undefined) return post("/claim", ask);
      const { claimInLine } = await import("./src/run.mjs");
      const result = await claimInLine(client, ask, number("wait", f.wait));
      if (!result.granted) process.exitCode = 75;
      return result;
    }
    case "release":
      return post("/release", { session, ...(f.key?.length > 1 ? { keys: f.key } : { key: key() }), note: f.note, epoch: number("epoch", f.epoch, 1) });
    case "touch":
      return post("/touch", { session, keys: need("key", f.key) });
    case "share":
      return post("/share", { session, key: key(), with: need("with", f.with), user: need("user", f.user) });
    case "unshare":
      return post("/unshare", { session, key: key() });
    case "post":
      return post("/post", {
        session,
        to: f.to,
        topic: f.topic,
        kind: f.kind,
        body: body(),
        ref: f.ref,
        trigger: f["no-trigger"] ? false : f.trigger,
      });
    case "decide":
      return post("/post", { session, to: "*", topic: "decisions", kind: "decision", body: body() });
    case "handoff":
      return post("/post", { session, to: "*", topic: "handoffs", kind: "handoff", key: key(), body: body() });
    case "mail":
    case "inbox":
      return get("/" + command, {
        session,
        after: f.after,
        wait: number("wait", f.wait),
        queuedOnly: f["queued-only"],
      });
    case "ack":
      return post("/ack", { session, seq: f.seq, dispatchIds: f.id ? [f.id] : [] });
    case "dispatch":
      return post("/dispatch", {
        session,
        to: need("to", f.to),
        title: need("title", f.title),
        body: body(),
        channel: f.channel,
        postId: f.post,
        hop: number("hop", f.hop, 1),
        provenance: f.provenance,
      });
    case "accept":
      return post("/dispatch/accept", { session, id: need("id", sub || f.id) });
    case "done":
      return post("/dispatch/done", {
        session,
        id: need("id", sub || f.id),
        status: f.failed ? "failed" : (f.status ?? "done"),
        note: f.note || f.result,
      });
    case "dispatches": {
      if (f.status && !["queued", "delivered", "accepted", "done", "failed"].includes(f.status))
        throw new TypeError("Choose --status queued, delivered, accepted, done or failed");
      const r = await get("/dispatches", {
        id: f.id,
        session: f.all ? undefined : session,
        status: f.status,
        limit: f.limit,
      });
      if (f.json) return r;
      return (
        r.dispatches
          .map((d) => [d.id, d.status, d.from + " to " + d.to, d.title, d.result].join("  "))
          .join("\n") || "No dispatches"
      );
    }
    case "forum": {
      const common = { session, cwd, channel: f.channel || (team ? "team:" + team : undefined) };
      let result;
      switch (sub || "list") {
        case "list":
          result = await get("/forum/posts", {
            ...common,
            since: f.since,
            k: f.k,
            all: f.all,
            tag: f.tag?.[0],
            mark: f["no-mark"] ? 0 : 1,
          });
          break;
        case "read":
          result = await get("/forum/post", { ...common, id: need("id", arg || f.id) });
          break;
        case "channels":
          result = await get("/forum/channels", { session });
          break;
        case "post":
          result = await post("/forum/post", {
            ...common,
            title: need("title", f.title),
            body: body(),
            tags: f.tag,
            score: f.score,
            ref: f.ref,
            uuid: f.uuid,
          });
          break;
        default:
          throw new TypeError("Unknown forum command");
      }
      return f.json ? result : forumText(result);
    }
    case "leave":
      return post("/leave", { session, note: f.note });
  }
}

// An older daemon does not know newer requests, and its errors can point the wrong way.
async function versionHint() {
  const args = process.argv.slice(2);
  const own = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
  const { dir } = parseArgs({ options, args: own, allowPositionals: true, strict: false }).values;
  const daemon = await createClient({ dir, autoStart: false, timeout: 1000 }).get("/healthz").catch(() => null);
  if (!daemon?.version || daemon.version.localeCompare(version, "en", { numeric: true }) >= 0) return;
  const command = "roster daemon restart" + (dir ? " --dir '" + dir.replaceAll("'", "'\\''") + "'" : "");
  console.error(clean("roster: The daemon still runs version " + daemon.version + ". To update it to " + version + ", run: " + command));
}

try {
  print(await main());
} catch (error) {
  if (error.data) print(error.data);
  else console.error("roster:", clean(error.message));
  if (error.status) await versionHint();
  process.exitCode = error instanceof TypeError || error.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
}
