#!/usr/bin/env node
import { existsSync, readFileSync, openSync, readSync, closeSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "../src/client.mjs";
import {
  addWarnings,
  clearWarnings,
  harnessPid,
  loadHookState,
  loadWarnings,
  removeHookState,
  saveHookState,
  tmuxInfo,
} from "../src/hooks.mjs";
import { isWriteTool } from "../src/resources.mjs";
import { participant } from "./session.mjs";

function fallback(event) {
  if (event === "PreToolUse") return { decision: "allow" };
  if (event === "Stop") return { decision: "" };
  return {};
}

function nestedConversation(payload) {
  if (payload.isSubagent || payload.parentConversationId) return true;
  const { conversationId: id, transcriptPath } = payload;
  if (!transcriptPath || !/^[\w-]+$/.test(id)) return false;
  const dir = dirname(transcriptPath);
  const root = resolve(dir, "../../../..");
  if (dir !== join(root, "brain", id, ".system_generated", "logs")) return false;
  const presence = join(root, "presence");
  if (existsSync(presence)) return !existsSync(join(presence, id + ".lock"));
  // Older hosts mark child transcripts with a SYSTEM_MESSAGE as the first step.
  let fd;
  try {
    fd = openSync(join(dir, "transcript.jsonl"), "r");
    const data = Buffer.alloc(512);
    const bytes = readSync(fd, data, 0, data.length, 0);
    const first = data.toString("utf8", 0, bytes).split("\n")[0];
    return /"source"\s*:\s*"SYSTEM"/.test(first) && /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(first);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function runAntigravity(payload, client, emit) {
  const { hookEventName: event, conversationId: id, cwd = process.cwd() } = payload;
  if (!event || process.env.ROSTER_DISABLE === "1") return emit(fallback(event));
  const { name, args } = payload.toolCall ?? {};
  if (!id) {
    if (event === "PreToolUse" && process.env.ROSTER_STRICT === "1" && isWriteTool(name, args))
      return emit({ decision: "deny", reason: "Roster cannot guard an edit without a conversation ID." });
    return emit(fallback(event));
  }

  const state = loadHookState(client.dir, "agy", id);
  // A presence lock can disappear before SessionEnd. Keep tracked conversations
  // active through cleanup, while always respecting explicit child markers.
  if (payload.isSubagent || payload.parentConversationId || (!state.session && nestedConversation(payload)))
    return emit(fallback(event));
  const save = (patch) => saveHookState(client.dir, "agy", id, patch);
  const tmux = tmuxInfo();
  const peer = participant(
    client,
    id,
    () => ({
      harness: "agy",
      pid: harnessPid(/\bagy\b|antigravity/i),
      cwd,
      tmux,
      team: process.env.ROSTER_TEAM || "",
      busy: true,
    }),
    ({ session, seq }) => save({ session, seq }),
    state.session,
  );

  if (event === "SessionStart" || event === "PreInvocation") {
    const start = event === "SessionStart";
    const brief = start
      ? await peer.hello({ mode: "start", busy: false, preserveBusy: payload.source === "compact" })
      : await peer.post("/beat", {
          after: state.seq || 0,
          mode: "turn",
          mail: false,
          busy: true,
          prompt: !payload.invocationNum,
          tmux,
        });
    const mail = await peer
      .get("/mail", { queuedOnly: !start && payload.invocationNum > 0 ? 1 : 0 })
      .catch(() => ({}));
    const pending = loadWarnings(client.dir, "agy", id);
    const warnings = pending.length ? "roster: " + pending.join(" | ") : "";
    const text = [brief.text, warnings, mail.text].filter(Boolean).join("\n");
    await emit(text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {});
    save({ seq: brief.seq });
    clearWarnings(client.dir, "agy", id);
    if (mail.text) await peer.ack(mail);
    return;
  }

  if (event === "PreToolUse") {
    const { denial, warnings, badRules } = await peer.guard(name, args, cwd, { badRules: state.badRules });
    if (badRules !== undefined) save({ badRules });
    if (denial) return emit({ decision: "deny", reason: "roster: " + denial });
    if (warnings?.length) addWarnings(client.dir, "agy", id, warnings);
    return emit({ decision: "allow" });
  }

  if (event === "Stop" && peer.id) {
    const { terminationReason, continuationActive } = payload;
    const checkMail = (!terminationReason || terminationReason === "NO_TOOL_CALL") && !continuationActive;
    // Parallel tool calls can edit the same file. Only the end of the turn
    // establishes that no sibling edit is still using an automatic claim.
    await peer.post("/release", { allAuto: true }).catch((error) => {
      if (error.status !== 404) throw error;
    });
    const idle = await peer.post("/idle", { tmux, checkMail });
    if (checkMail && idle.text) {
      await emit({ decision: "continue", reason: idle.text });
      await peer.ack(idle);
      return;
    }
  }
  if (event === "SessionEnd" && peer.id) {
    try {
      await peer.post("/leave", {});
    } finally {
      removeHookState(client.dir, "agy", id);
    }
  }
  return emit(fallback(event));
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runCommand();
}

export async function runCommand() {
  let sent = false;
  let payload;
  function emit(reply) {
    sent = true;
    return new Promise((resolve, reject) => {
      process.stdout.write(JSON.stringify(reply) + "\n", (error) => (error ? reject(error) : resolve()));
    });
  }
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
    await runAntigravity(payload, createClient(), emit);
  } catch {
    if (!sent) {
      const event = payload?.hookEventName;
      if (event === "PreToolUse" && process.env.ROSTER_STRICT === "1") {
        await emit({ decision: "deny", reason: "Roster could not check the tool input." });
      } else {
        if (event === "PreToolUse") console.error("Roster could not check the tool input.");
        await emit(fallback(event));
      }
    }
  }
}
