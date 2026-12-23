import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { participant } from "../integrations/session.mjs";
import { registerOmp } from "../integrations/omp.mjs";
import { root, sandbox } from "./sandbox.mjs";
import { runHook } from "../skills/roster/scripts/src/hooks.mjs";

function run(box, file, input, args = [], extra = {}) {
  const result = spawnSync(process.execPath, [join(root, "integrations", file), ...args], {
    cwd: box.dir,
    env: { ...box.env, ...extra },
    timeout: 15_000,
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout.trim();
}

function profile(t) {
  const box = sandbox();
  t.after(box.close);
  return box;
}

test("a missing session rejoins once, conflicts always block, and outages respect strict mode", async (t) => {
  const prior = process.env.ROSTER_STRICT;
  t.after(() => {
    if (prior === undefined) delete process.env.ROSTER_STRICT;
    else process.env.ROSTER_STRICT = prior;
  });
  const calls = [];
  const peer = participant(
    {
      async post(route, data) {
        calls.push([route, data.session]);
        if (route === "/hello") return { session: "new" };
        if (data.session === "old") throw Object.assign(new Error(), { status: 404 });
        if (calls.length === 3)
          throw Object.assign(new Error(), { status: 409, data: { conflicts: [{ holder: "peer" }] } });
        throw new Error("offline");
      },
    },
    "id",
    () => ({}),
    () => {},
    "old",
  );
  const guard = () => peer.guard("Write", { path: "file" }, root);
  process.env.ROSTER_STRICT = "0";
  assert.match((await guard()).denial, /peer/);
  assert.deepEqual(calls, [
    ["/guard", "old"],
    ["/hello", undefined],
    ["/guard", "new"],
  ]);
  assert.match((await guard()).warnings[0], /could not check/);
  process.env.ROSTER_STRICT = "1";
  assert.match((await guard()).denial, /could not check/);
  assert.deepEqual(await peer.guard("Read", { path: "file" }, root), {});
});

function ompHost(t, client, interactive = false, sendMessage) {
  const handlers = {};
  const prior = process.env.ROSTER_DISABLE;
  delete process.env.ROSTER_DISABLE;
  registerOmp(
    {
      on(name, handler) {
        handlers[name] = handler;
      },
      sendMessage,
    },
    client,
    { interactive },
  );
  t.after(async () => {
    await handlers.session_shutdown();
    if (prior !== undefined) process.env.ROSTER_DISABLE = prior;
  });
  return handlers;
}

const ctx = {
  cwd: root,
  sessionManager: { getSessionId: () => "test-omp" },
  setInterval() {},
};

test(
  "omp acknowledges dispatch-only deliveries after the host receives them and cancels polling",
  { timeout: 5000 },
  async (t) => {
    const order = [];
    const waiting = Promise.withResolvers();
    const handlers = ompHost(
      t,
      {
        async post(route, data) {
          if (route === "/hello") return { session: "writer", seq: 1 };
          if (route === "/ack") order.push(data.dispatchIds);
        },
        async get(route, _, { signal }) {
          assert.equal(route, "/mail");
          if (!order.length) return { text: "dispatch", dispatches: [{ id: "d00001" }] };
          waiting.resolve(signal);
          return new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true }));
        },
      },
      true,
      async (message) => {
        await Promise.resolve();
        order.push(message.content);
      },
    );
    await handlers.session_start({}, ctx);
    const signal = await waiting.promise;
    assert.deepEqual(order, ["dispatch", ["d00001"]]);
    await handlers.session_shutdown();
    assert.equal(signal.aborted, true);
  },
);

test("omp guards edits, reports the current todo, bridges unknown hub peers and releases on shutdown", async (t) => {
  const box = profile(t);
  await box.start();
  const { session } = await box.request("/hello", { harness: "test", hsid: "peer" });
  const handlers = ompHost(t, createClient({ dir: box.dir, autoStart: false }));
  const prior = process.env.ROSTER_SESSION;
  await handlers.session_start({}, ctx);
  const name = process.env.ROSTER_SESSION;
  assert.ok(name);
  const file = join(root, "test.txt");
  await box.request("/claim", { session, key: "file:" + file });
  const denial = await handlers.tool_call({ toolName: "edit", input: { path: "test.txt" } });
  assert.equal(denial.block, true);
  await handlers.tool_call({ toolName: "write", input: { path: "other.txt" } });
  await handlers.tool_result({
    toolName: "todo",
    details: { phases: [{ tasks: [{ status: "in_progress", content: "test" }] }] },
  });
  const board = await box.request("/board");
  assert.ok(board.claims.some((c) => c.holder === name));
  assert.equal(board.sessions.find((s) => s.id === name).focus, "test");
  const hub = {
    toolName: "hub",
    isError: true,
    content: [{ type: "text", text: 'Unknown agent "' + session + '"' }],
    input: { op: "send", to: session, message: "hello", await: true },
  };
  assert.equal(await handlers.tool_result(hub), undefined);
  delete hub.input.await;
  assert.equal((await handlers.tool_result(hub)).isError, false);
  const inbox = await box.request("/mail?session=" + session);
  assert.deepEqual(
    inbox.messages.map((m) => m.body),
    ["hello"],
  );
  await handlers.session_shutdown();
  assert.equal(process.env.ROSTER_SESSION, prior);
  assert.ok(!(await box.request("/board")).claims.some((c) => c.holder === name));
});

test("Antigravity denies writes in strict mode even when the state directory is unusable", (t) => {
  const box = profile(t);
  const file = join(box.dir, "unusable");
  writeFileSync(file, "");
  const payload = {
    hookEventName: "PreToolUse",
    conversationId: "test-agy",
    cwd: box.dir,
    toolCall: { name: "write_to_file", args: { TargetFile: "a.txt" } },
  };
  function decision(mode) {
    const env = { ROSTER_DIR: file, ROSTER_STRICT: mode };
    return JSON.parse(run(box, "antigravity.mjs", payload, [], env)).decision;
  }
  assert.equal(decision("1"), "deny");
  assert.equal(decision("0"), "allow");
});

test("Antigravity handles actual stdin events, protects peers and preserves explicit claims", async (t) => {
  const box = profile(t);
  await box.start();
  const event = (hookEventName, payload = {}, extra) =>
    JSON.parse(
      run(
        box,
        "antigravity.mjs",
        {
          hookEventName,
          conversationId: "test-agy",
          cwd: box.dir,
          ...payload,
        },
        [],
        extra,
      ),
    );
  assert.deepEqual(event("SessionStart", { isSubagent: true }), {});
  assert.equal((await box.request("/peers")).sessions.length, 0);
  const welcome = event("SessionStart");
  const name = (await box.request("/peers")).sessions[0].id;
  assert.ok(welcome.injectSteps[0].systemMessage.systemMessage.includes(name));
  const { session } = await box.request("/hello", { harness: "test", hsid: "peer" });
  const edit = { toolCall: { name: "write_to_file", args: { TargetFile: "a.txt" } } };
  const key = "file:" + join(box.dir, "a.txt");
  await box.request("/claim", { session, key });
  assert.equal(event("PreToolUse", edit).decision, "deny");
  assert.equal(event("PreToolUse", edit, { ROSTER_DISABLE: "1" }).decision, "allow");
  await box.request("/release", { session, key });
  assert.equal(event("PreToolUse", edit).decision, "allow");
  assert.equal((await box.request("/board")).claims[0].holder, name);
  assert.equal(event("PreToolUse", edit).decision, "allow");
  event("PostToolUse", edit);
  await box.request("/guard", { session, files: [key] }, 409);
  event("PostToolUse", edit);
  event("Stop");
  assert.equal((await box.request("/board")).claims.length, 0);
  await box.request("/claim", { session: name, key });
  event("PreToolUse", edit);
  event("PostToolUse", edit);
  assert.equal((await box.request("/board")).claims[0].holder, name);
  await box.request("/post", { session, to: name, body: "mail at stop" });
  const stop = event("Stop");
  assert.equal(stop.decision, "continue");
  assert.match(stop.reason, /mail at stop/);
  assert.equal((await box.request("/board")).claims[0].holder, name);
  assert.equal((await box.request("/mail?session=" + name)).messages.length, 0);
  event("SessionEnd");
  assert.equal((await box.request("/board")).claims.length, 0);
});

test("strict mode blocks unidentified writes, including a failed hook state save", async (t) => {
  const box = profile(t);
  await box.start();
  const prior = process.env.ROSTER_STRICT;
  t.after(() => {
    if (prior === undefined) delete process.env.ROSTER_STRICT;
    else process.env.ROSTER_STRICT = prior;
  });
  process.env.ROSTER_STRICT = "1";
  const client = createClient({ dir: box.dir, autoStart: false });
  writeFileSync(join(box.dir, "hooks"), "unusable path");
  const edit = {
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: "a.txt" },
    cwd: box.dir,
  };
  for (const host of ["claude", "codex"]) {
    const event = { ...edit, session_id: "top" };
    const attempt = async (payload) => {
      const replies = [];
      await runHook(host, payload, client, (reply) => replies.push(reply));
      return replies.map((r) => r.hookSpecificOutput?.permissionDecision);
    };
    assert.deepEqual(await attempt(edit), ["deny"]);
    assert.deepEqual(await attempt(event), ["deny"]);
    assert.deepEqual(await attempt({ ...event, tool_input: {} }), ["deny"]);
    assert.deepEqual(await attempt({ ...event, agent_id: "child" }), ["deny"]);
  }
  const agy = { hookEventName: "PreToolUse", toolCall: { name: "write_to_file", args: { TargetFile: "a" } } };
  const strict = { ROSTER_STRICT: "1" };
  assert.equal(JSON.parse(run(box, "antigravity.mjs", agy, [], strict)).decision, "deny");
});

test("Antigravity still leaves a registered session after its presence lock disappears", async (t) => {
  const box = profile(t);
  await box.start();
  const event = (hookEventName) =>
    run(box, "antigravity.mjs", {
      hookEventName,
      conversationId: "fake",
      transcriptPath: join(box.dir, "brain", "fake", ".system_generated", "logs", "transcript.jsonl"),
    });
  event("SessionStart");
  assert.equal((await box.request("/peers")).sessions.length, 1);
  mkdirSync(join(box.dir, "presence"));
  event("SessionEnd");
  assert.equal((await box.request("/peers")).sessions.length, 0);
});

test("piped omp delivers mail and dispatches once and waits for a turn before acknowledging", async (t) => {
  const box = profile(t);
  await box.start();
  const { session } = await box.request("/hello", { session: "sender" });
  const handlers = ompHost(t, createClient({ dir: box.dir, autoStart: false }));
  await handlers.session_start({}, ctx);
  const to = process.env.ROSTER_SESSION;
  await handlers.session_shutdown();
  await box.request("/post", { session, to, body: "incoming text" });
  const { id } = await box.request("/dispatch", { session, to, title: "Task", body: "help me" });
  const pending = () => box.request("/mail?queuedOnly=1&session=" + to);
  await handlers.session_start({}, ctx);
  assert.equal((await pending()).messages.length, 1);
  const first = (await handlers.before_agent_start()).message;
  assert.equal(first.display, false);
  assert.match(first.content, /incoming text/);
  assert.equal(first.content.split(id).length, 2);
  assert.equal((await pending()).messages.length, 1);
  await handlers.turn_end({}, { ...ctx, setTimeout() {} });
  assert.equal((await pending()).messages.length, 0);
  assert.equal((await pending()).dispatches.length, 0);
  const next = await handlers.before_agent_start();
  assert.ok(!next?.message?.content.includes(id));
  await handlers.session_shutdown();
});

test("omp shutdown waits for an in-flight registration and does not leak the session", async (t) => {
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const calls = [];
  const prior = process.env.ROSTER_SESSION;
  const handlers = ompHost(t, {
    async post(route) {
      calls.push(route);
      if (route === "/hello") {
        started.resolve();
        await ready.promise;
        return { session: "slow", seq: 1 };
      }
    },
  });
  const starting = handlers.session_start({}, ctx);
  await started.promise;
  const stopping = handlers.session_shutdown();
  ready.resolve();
  await Promise.all([starting, stopping]);
  assert.deepEqual(calls, ["/hello", "/leave"]);
  assert.equal(process.env.ROSTER_SESSION, prior);
});

test("status lines read local hook state, clamp context usage and answer newline-delimited MCP", async (t) => {
  const box = profile(t);
  const { saveHookState } = await import("../skills/roster/scripts/src/hooks.mjs");
  for (const host of ["agy", "claude", "codex"]) saveHookState(box.dir, host, "sample", { session: "green-bird" });
  const plain = run(
    box,
    "statusline.mjs",
    {
      conversation_id: "sample",
      model: { id: "sample\nmodel" },
      context_window: { used_percentage: 101 },
    },
    ["agy"],
  );
  assert.match(plain, /100% context.*green-bird.*samplemodel/);
  const requests = [
    { method: "initialize", id: 1 },
    { method: "notifications/initialized" },
    {
      method: "resources/read",
      id: 2,
      params: {
        uri: "ui://roster-statusline/footer",
        _meta: {
          "com.openai/codex-statusline-state": {
            thread: { id: "sample", usage: { context: { used_tokens: 12, context_window_size: 48 } } },
          },
        },
      },
    },
    { method: "resources/read", id: 3, params: { uri: "unknown" } },
  ]
    .map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }))
    .join("\n");
  const response = run(box, "statusline.mjs", requests, ["codex"])
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    response.map((r) => r.id),
    [1, 2, 3],
  );
  assert.match(response[1].result.contents[0].text, /25% context.*green-bird/);
  assert.equal(response[2].error.code, -32602);
});

test("a broken guard reply is an outage, not a claim conflict", async (t) => {
  const prior = process.env.ROSTER_STRICT;
  t.after(() => {
    if (prior === undefined) delete process.env.ROSTER_STRICT;
    else process.env.ROSTER_STRICT = prior;
  });
  for (const reply of [{}, null, "offline", { granted: "no" }, { granted: true, warn: 1 }, { status: 401 }]) {
    const post = async () => {
      if (reply?.status) throw Object.assign(new Error("unavailable"), reply);
      return reply;
    };
    const peer = participant({ post }, "thread", null, null, "worker");
    const guard = () => peer.guard("Write", { path: "free" }, root);
    process.env.ROSTER_STRICT = "0";
    const result = await guard();
    assert.equal(result.denial, undefined);
    assert.match(result.warnings[0], /could not check/);
    process.env.ROSTER_STRICT = "1";
    assert.match((await guard()).denial, /could not check/);
  }
});

test("a failed mail acknowledgment cannot undo a printed tool decision", async (t) => {
  const box = profile(t);
  const replies = [];
  const client = {
    dir: box.dir,
    async post(route) {
      if (route === "/hello") return { session: "worker", seq: 0 };
      throw new Error("storage unavailable");
    },
    async get() {
      return { text: "pending", messages: [{ seq: 1 }] };
    },
  };
  const event = { hook_event_name: "PreToolUse", session_id: "thread", tool_name: "Bash", tool_input: { command: "ls" } };
  await runHook("claude", event, client, (reply) => replies.push(reply));
  assert.deepEqual(replies, [{ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "pending" } }]);
});

test("hooks report a daemon that ignored the command check", async (t) => {
  const box = profile(t);
  const prior = process.env.ROSTER_STRICT;
  t.after(() => {
    if (prior === undefined) delete process.env.ROSTER_STRICT;
    else process.env.ROSTER_STRICT = prior;
  });
  const post = async () => ({ granted: true, claims: [], warn: [] });
  const peer = participant({ dir: box.dir, post }, "thread", null, null, "worker");
  const check = () => peer.guard("Bash", { command: "echo ok > output" }, box.dir);
  process.env.ROSTER_STRICT = "0";
  assert.match((await check()).warnings.join(" "), /restart the daemon/i);
  assert.deepEqual(await peer.guard("Bash", { command: "ls" }, box.dir), {});
  process.env.ROSTER_STRICT = "1";
  assert.match((await check()).denial, /restart the daemon/i);
});

test("omp skips mail when the brief already timed out", async (t) => {
  const asked = [];
  const handlers = ompHost(t, {
    async post() { return { session: "worker", seq: 0 }; },
    async get(route) {
      asked.push(route);
      throw new DOMException("timeout", "TimeoutError");
    },
  });
  await handlers.session_start({}, ctx);
  await handlers.before_agent_start();
  assert.deepEqual(asked, ["/brief"]);
});
