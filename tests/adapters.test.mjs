import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "../src/client.mjs";
import { participant } from "../integrations/session.mjs";
import { registerOmp } from "../integrations/omp.mjs";
import { root, sandbox } from "./sandbox.mjs";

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
  event("PostToolUse", edit);
  assert.equal((await box.request("/board")).claims.length, 0);
  await box.request("/claim", { session: name, key });
  event("PreToolUse", edit);
  event("PostToolUse", edit);
  assert.equal((await box.request("/board")).claims[0].holder, name);
  await box.request("/post", { session, to: name, body: "mail at stop" });
  const stop = event("Stop");
  assert.equal(stop.decision, "continue");
  assert.match(stop.reason, /mail at stop/);
  assert.equal((await box.request("/mail?session=" + name)).messages.length, 0);
  event("SessionEnd");
  assert.equal((await box.request("/board")).claims.length, 0);
});

test("status lines read local hook state, clamp context usage and answer newline-delimited MCP", async (t) => {
  const box = profile(t);
  const { saveHookState } = await import("../src/hooks.mjs");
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
