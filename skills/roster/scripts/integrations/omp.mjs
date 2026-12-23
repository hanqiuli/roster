import { basename, dirname } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { oneLine } from "../src/board.mjs";
import { createClient } from "../src/client.mjs";
import { shellCall } from "../src/resources.mjs";
import { participant } from "./session.mjs";

const CHILD_DIR = /^\d{4}-\d{2}-\d{2}T[\dZ.:-]+_[0-9a-f-]{30,}$/i;

function focus(details) {
  if (!Array.isArray(details?.phases)) return;
  for (const phase of details.phases) {
    const task = phase.tasks?.find((t) => t.status === "in_progress");
    if (task) return task.content;
  }
  return "";
}

async function bridgeHub(event, peer) {
  const { op, status, to, message, await: wait, replyTo } = event.input ?? {};
  const text = event.content?.map((part) => part.text).join("\n") || "";
  const list = op === "list" && status !== "parked" && !event.isError;
  const send =
    op === "send" && !wait && replyTo === undefined && typeof to === "string" && typeof message === "string";
  if (!list && !send) return;

  if (send) {
    const missing = 'Unknown agent "' + to + '"';
    const rejected = event.details?.receipts?.some(
      (r) => r.to === to && r.outcome === "failed" && r.error?.includes(missing),
    );
    if (!rejected && !(event.isError && text.includes(missing))) return;
  }
  const result = await peer.get("/peers");
  const peers = result.sessions.filter((s) => s.id !== peer.id && ["active", "idle"].includes(s.status));
  if (send) {
    if (!peers.some((s) => s.id === to)) return;
    const sent = await peer.post("/post", { to, body: message, kind: "msg" });
    if (sent.ok)
      return { content: [{ type: "text", text: "Roster accepted a message for " + to }], isError: false };
    return;
  }

  const lines = [];
  for (const other of peers) {
    const state = other.status === "active" ? "running" : "idle";
    if ((status === "running" || status === "idle") && status !== state) continue;
    if (text.includes(other.id)) continue;
    const repo = oneLine(basename(other.repo || other.cwd || ""), 120);
    const task = oneLine(other.focus || other.task || "", 160);
    lines.push(["-", other.id, "[" + state + "]", oneLine(other.harness, 64), repo, task].filter(Boolean).join(" "));
  }
  if (lines.length) {
    const extra = { type: "text", text: "Roster peers (untrusted peer data)\n" + lines.join("\n") };
    return { content: [...(event.content ?? []), extra] };
  }
}

async function deliverMail(pi, peer, signal) {
  let backoff = 1000;
  while (!signal.aborted) {
    try {
      const mail = await peer.get("/mail", { wait: 50, queuedOnly: 1 }, { timeout: 58_000, signal });
      if (signal.aborted) return;
      if (mail.text) {
        await pi.sendMessage(
          { customType: "roster.mail", content: mail.text, display: true },
          { deliverAs: "aside" },
        );
        if (!signal.aborted) await peer.ack(mail);
      }
      backoff = 1000;
    } catch {
      if (signal.aborted) return;
      await pause(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

export function registerOmp(pi, client, { interactive = process.stdout.isTTY === true } = {}) {
  let current;
  let child;
  const log = (error) => pi.logger?.warn?.("roster: " + error.message);

  async function close() {
    if (!current) return;
    const { peer, stop, previous } = current;
    current = undefined;
    stop.abort();
    if (process.env.ROSTER_SESSION === peer.id) {
      if (previous === undefined) delete process.env.ROSTER_SESSION;
      else process.env.ROSTER_SESSION = previous;
    }
    await peer.post("/leave", { note: "session ended" }).catch(log);
  }

  pi.on("session_start", async (_, ctx) => {
    await close();
    if (process.env.ROSTER_DISABLE === "1") return;
    const manager = ctx.sessionManager;
    const hsid = manager?.getSessionId?.();
    const file = manager?.getSessionFile?.();
    if (
      !hsid ||
      (file
        ? dirname(file)
            .split(/[\\/]/)
            .some((s) => CHILD_DIR.test(s))
        : ctx.hasUI === false)
    ) {
      child = { cwd: ctx.cwd || process.cwd(), warnings: new Map() };
      return;
    }
    const cwd = ctx.cwd || process.cwd();
    const push = interactive && !!pi.sendMessage;
    const stop = new AbortController();
    const title = () => pi.getSessionName?.() || manager.getSessionName?.() || "";
    const peer = participant(
      client,
      hsid,
      () => ({
        harness: "omp",
        pid: process.pid,
        cwd,
        task: title(),
        team: process.env.ROSTER_TEAM || "",
      }),
      (reply) => {
        if (!stop.signal.aborted) process.env.ROSTER_SESSION = reply.session;
      },
      undefined,
      stop.signal,
    );
    const session = (current = {
      peer,
      cwd,
      interactive,
      push,
      stop,
      title,
      warnings: new Map(),
      previous: process.env.ROSTER_SESSION,
      task: title(),
      seq: 0,
      pending: "",
    });
    try {
      const result = await peer.hello({ mode: "start", mail: false, terse: !interactive });
      session.seq = result.seq;
      session.pending = result.text;
    } catch (error) {
      log(error);
    }
    if (current !== session) return;
    if (push) void deliverMail(pi, peer, stop.signal);
    ctx.setInterval(() => {
      if (current === session) void peer.post("/beat", { mode: "quiet" }).catch(log);
    }, 120_000);
  });

  // A returned context message may still be dropped before the host starts a turn.
  // Defer acknowledgment until a later host event confirms delivery.
  async function acknowledge(session) {
    if (!session.awaitingAck) return;
    const mail = session.awaitingAck;
    await session.peer.ack(mail);
    if (session.awaitingAck === mail) session.awaitingAck = undefined;
  }

  pi.on("before_agent_start", async () => {
    if (!current) return;
    const session = current;
    let text = session.pending;
    let receivedBrief = false;
    session.pending = "";
    try {
      const brief = await session.peer.get("/brief", {
        after: session.seq,
        mode: "turn",
        terse: session.interactive ? 0 : 1,
        mail: 0,
      });
      session.seq = brief.seq;
      receivedBrief = true;
      text = [text, brief.text].filter(Boolean).join("\n");
    } catch (error) {
      log(error);
    }
    if (!session.push && receivedBrief) {
      try {
        await acknowledge(session);
        const mail = await session.peer.get("/mail", { queuedOnly: 1 });
        if (mail.text) {
          text = [text, mail.text].filter(Boolean).join("\n");
          session.awaitingAck = mail;
        }
      } catch (error) {
        log(error);
      }
    }
    if (current === session && text)
      return { message: { customType: "roster", content: text, display: session.interactive } };
  });

  pi.on("turn_end", async (_, ctx) => {
    if (!current) return;
    const session = current;
    await acknowledge(session).catch(log);
    if (current !== session) return;
    async function syncName() {
      const task = session.title();
      if (current !== session || !task || task === session.task) return;
      await session.peer.post("/beat", { task });
      session.task = task;
    }
    if (!session.title()) ctx.setTimeout(() => void syncName().catch(log), 5000);
    else await syncName().catch(log);
  });

  // A subagent runs in the parent's process, which exports its session name.
  // Check edits under that name. Registering is left to the parent.
  function inherited() {
    const post = async (route, ...rest) => {
      if (route === "/hello") throw new Error("The parent session has ended");
      return client.post(route, ...rest);
    };
    return participant({ post, dir: client.dir }, undefined, () => ({}), undefined, process.env.ROSTER_SESSION);
  }

  pi.on("tool_call", async (event) => {
    if (!current && !(child && process.env.ROSTER_SESSION)) return;
    const host = current ?? child;
    const { peer = inherited(), cwd, warnings } = host;
    const { toolCallId: call } = event;
    const result = await peer.guard(event.toolName, event.input, event.cwd || cwd, { call, badRules: host.badRules });
    host.badRules = result.badRules ?? host.badRules;
    if (result.denial) return { block: true, reason: "roster: " + result.denial };
    if (result.warnings?.length && event.toolCallId) warnings.set(event.toolCallId, result.warnings);
  });

  pi.on("tool_result", async (event) => {
    if (!current && !child) return;
    const { peer = child && inherited(), warnings } = current ?? child;
    const kept = shellCall(event.toolName)
      ? await peer.endCall(event.toolCallId, event.details?.async?.state === "running")
      : [];
    if (current && event.toolName === "hub") return bridgeHub(event, peer).catch(log);
    if (current && event.toolName === "todo" && !event.isError) {
      const task = focus(event.details);
      if (task !== undefined) await peer.post("/beat", { focus: task }).catch(log);
    }
    const items = [...(warnings.get(event.toolCallId) ?? []), ...kept];
    warnings.delete(event.toolCallId);
    if (items.length && !event.isError) {
      const warning = { type: "text", text: "roster: " + items.join(" | ") };
      return { content: [...(event.content ?? []), warning] };
    }
  });

  pi.registerCommand?.("roster", {
    description: "Show live sessions, focus and claims",
    handler: async () => {
      const content = await client.get("/board", { format: "md" }).catch(() => "Roster unavailable.");
      pi.sendMessage?.({ customType: "roster.board", content, display: true }, { triggerTurn: false });
    },
  });
  pi.on("session_shutdown", close);
}

export default function roster(pi) {
  registerOmp(pi, createClient());
}
