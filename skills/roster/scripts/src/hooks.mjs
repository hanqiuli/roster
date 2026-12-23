import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { needsGuard, participant } from "../integrations/session.mjs";
import { createClient } from "./client.mjs";
import { privateDir } from "./config.mjs";
import { shellCall } from "./resources.mjs";

function hookPath(dir, harness, sid) {
  const name = createHash("sha256")
    .update(JSON.stringify([harness, sid]))
    .digest("hex");
  return join(dir, "hooks", name + ".json");
}

export function loadHookState(dir, harness, sid) {
  try {
    const state = JSON.parse(readFileSync(hookPath(dir, harness, sid), "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

export function saveHookState(dir, harness, sid, patch) {
  privateDir(dir);
  privateDir(join(dir, "hooks"));
  const file = hookPath(dir, harness, sid);
  const tmp = file + "." + randomUUID();
  const current = loadHookState(dir, harness, sid);
  writeFileSync(tmp, JSON.stringify({ ...current, ...patch }), { mode: 0o600 });
  renameSync(tmp, file);
}

// Parallel tool hooks share one session, so each appends a line instead of rewriting the state.
export function addWarnings(dir, harness, sid, warnings) {
  const file = hookPath(dir, harness, sid) + ".warn";
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size >= 32_768) return;
  const lines = warnings.map((warning) => JSON.stringify(warning) + "\n").join("");
  appendFileSync(file, lines, { mode: 0o600 });
}

export function loadWarnings(dir, harness, sid) {
  try {
    const lines = readFileSync(hookPath(dir, harness, sid) + ".warn", "utf8").trim().split("\n");
    return lines.slice(-8).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export function clearWarnings(dir, harness, sid) {
  rmSync(hookPath(dir, harness, sid) + ".warn", { force: true });
}

export function removeHookState(dir, harness, sid) {
  clearWarnings(dir, harness, sid);
  try {
    unlinkSync(hookPath(dir, harness, sid));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function ancestors() {
  if (process.platform === "win32") return [{ pid: process.ppid, name: "" }];
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 1500 });
  const parents = new Map();
  for (const line of (r.stdout || "").split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)/);
    if (m) parents.set(Number(m[1]), { parent: Number(m[2]), name: basename(m[3]) });
  }
  const result = [];
  let pid = process.ppid;
  while (pid > 1 && result.length < 16) {
    const p = parents.get(pid);
    result.push({ pid, name: p?.name || "" });
    pid = p?.parent;
  }
  return result;
}

export function harnessPid(re) {
  return ancestors().find((p) => re.test(p.name))?.pid || null;
}

export function tmuxInfo() {
  if (process.env.ROSTER_TMUX_WAKE !== "1") return;
  const socket = process.env.TMUX?.split(",")[0];
  const pane = process.env.TMUX_PANE;
  if (socket && pane) return { socket, pane };
}

function extraContext() {
  const file = process.env.ROSTER_CONTEXT_FILE;
  if (!file || !isAbsolute(file)) return "";
  try {
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= 16_384) return readFileSync(file, "utf8").trim();
  } catch {}
  return "";
}

function print(reply) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(reply) + "\n", (e) => (e ? reject(e) : resolve()));
  });
}

export async function runHook(harness, p, client = createClient(), emit = print) {
  if (process.env.ROSTER_DISABLE === "1" || !p) return;
  if (harness === "codex-notify") {
    const id = p["thread-id"] || p.thread_id || p.session_id;
    const session = id && loadHookState(client.dir, "codex", id).session;
    if (session) await client.post("/idle", { session, hsid: id, checkMail: false });
    return;
  }
  const event = p.hook_event_name;
  const sid = p.session_id || p.agent_id;
  // Hosts report a subagent under its parent's session ID. Check its tools for the
  // parent, and leave mail, briefs and turn state to the main thread.
  const child = !!(p.agent_id && p.session_id && p.agent_id !== p.session_id);
  const after = event === "PostToolUse" || event === "PostToolUseFailure";
  // A subagent can work on after the main thread stops. The mark keeps its holds apart.
  const callId = child && p.tool_use_id ? "sub:" + p.tool_use_id : p.tool_use_id;
  if (!event || (child && event !== "PreToolUse" && !after) || p.is_subagent || p.parent_session_id) return;
  const cwd = p.cwd || process.cwd();
  if (!sid) {
    if (event === "PreToolUse" && process.env.ROSTER_STRICT === "1" && needsGuard(p.tool_name, p.tool_input, cwd, client.dir)) {
      await emit({
        hookSpecificOutput: {
          hookEventName: event,
          permissionDecision: "deny",
          permissionDecisionReason: "roster: Cannot guard an edit without a session ID.",
        },
      });
    }
    return;
  }
  const state = loadHookState(client.dir, harness, sid);
  const save = (patch) => saveHookState(client.dir, harness, sid, patch);
  const tmux = tmuxInfo();
  const peer = participant(
    client,
    sid,
    () => ({
      harness,
      cwd,
      tmux,
      pid: harnessPid(harness === "codex" ? /codex/i : /claude/i),
      team: process.env.ROSTER_TEAM,
      task: p.session_title,
      busy: true,
    }),
    ({ session, seq }) => save({ session, seq }),
    state.session,
  );
  if (event === "SessionEnd") {
    try {
      if (peer.id) await peer.post("/leave", { note: p.reason });
    } finally {
      removeHookState(client.dir, harness, sid);
    }
    return;
  }
  if (event === "Stop") {
    const idle = await peer.post("/idle", { tmux, checkMail: !p.stop_hook_active });
    if (idle.text && !p.stop_hook_active) {
      await emit({ decision: "block", reason: idle.text });
      await peer.ack(idle);
    }
    return;
  }
  const sinceTimeout = Date.now() - (state.frozen ?? 0);
  const frozen = sinceTimeout >= 0 && sinceTimeout < 30_000;
  const result = { hookEventName: event };
  const context = [];
  const start = event === "SessionStart";
  if (start || event === "UserPromptSubmit") {
    const brief = start
      ? await peer.hello({ mode: "start", busy: false, preserveBusy: p.source === "compact" })
      : await peer.post("/beat", { after: state.seq || 0, mode: "turn", busy: true, prompt: true, tmux, mail: false });
    save({ seq: brief.seq });
    if (brief.text) context.push(brief.text);
    const extra = extraContext();
    if (extra) {
      const contextId = createHash("sha256").update(extra).digest("hex");
      if (start || contextId !== state.contextId) context.push(extra);
      save({ contextId });
    }
  } else if (event === "PreToolUse") {
    const { denial, warnings, badRules, guarded } = await peer.guard(p.tool_name, p.tool_input, cwd, {
      call: callId,
      badRules: state.badRules,
    });
    if (badRules !== undefined || (guarded && state.frozen))
      save({ ...(badRules !== undefined && { badRules }), ...(guarded && { frozen: 0 }) });
    if (denial) {
      result.permissionDecision = "deny";
      result.permissionDecisionReason = "roster: " + denial;
      return emit({ hookSpecificOutput: result });
    }
    if (warnings?.length) context.push(...warnings);
  } else if (after) {
    if (frozen) return;
    if (shellCall(p.tool_name)) context.push(...(await peer.endCall(callId, !!p.tool_response?.backgroundTaskId)));
    if (child) return;
  } else return;

  // A failed mail check must never block a tool.
  const ask = !child && !peer.frozen && !(frozen && event === "PreToolUse");
  const mail = ask ? await peer.get("/mail", { queuedOnly: start ? 0 : 1, once: 1 }).catch(peer.noteTimeout) : null;
  if (peer.frozen) save({ frozen: Date.now() });
  if (mail?.text) context.push(mail.text);
  if (!context.length) return;
  if (context.length) result.additionalContext = context.join("\n");
  await emit({ hookSpecificOutput: result, ...(start && { systemMessage: "Roster session " + peer.id }) });
  // The host already has its one reply. Unacknowledged mail can be delivered again.
  if (mail?.text) await peer.ack(mail).catch(() => {});
}
