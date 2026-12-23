import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { registerOmp } from "../integrations/omp.mjs";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { sandbox } from "./sandbox.mjs";

// omp 19.8.2 loads the extension again for each subagent, inside the parent's process.
test("an omp subagent checks its edits under the parent and never registers", async (t) => {
  const box = sandbox();
  const prior = { ...process.env };
  delete process.env.ROSTER_SESSION;
  delete process.env.ROSTER_DISABLE;
  const open = [];
  const load = async (id, file) => {
    const handlers = {};
    const pi = { on: (name, handler) => (handlers[name] = handler) };
    registerOmp(pi, createClient({ dir: box.dir, autoStart: false }), { interactive: false });
    open.push(handlers);
    const sessionManager = { getSessionId: () => id, getSessionFile: () => file };
    await handlers.session_start({}, { cwd: box.dir, hasUI: false, sessionManager, setInterval() {} });
    return handlers;
  };
  t.after(async () => {
    for (const handlers of open.reverse()) await handlers.session_shutdown();
    for (const name of ["ROSTER_SESSION", "ROSTER_DISABLE"])
      if (prior[name] !== undefined) process.env[name] = prior[name];
    await box.close();
  });
  await box.start();
  await box.request("/hello", { session: "peer" });
  await box.request("/claim", { session: "peer", key: "file:" + join(box.dir, "held.txt") });
  const id = "2026-12-23T00-42-01-724Z_01a2a059-127c-7795-bb0d-547840066f69";
  await load("parent", join(box.dir, "sessions", id + ".jsonl"));
  const parent = process.env.ROSTER_SESSION;
  const child = await load("child", join(box.dir, "sessions", id, "kid.jsonl"));
  const write = (path) => child.tool_call({ toolName: "write", toolCallId: "1", input: { path } });
  assert.match((await write("held.txt"))?.reason ?? "allowed", /claimed by peer/);
  assert.equal(await write("free.txt"), undefined);
  const { claims, sessions } = await box.request("/board");
  assert.equal(claims.find((c) => c.display === join(box.dir, "free.txt"))?.holder, parent);
  assert.deepEqual(sessions.map((s) => s.id).sort(), ["peer", parent].sort());
  await child.session_shutdown();
  assert.equal(process.env.ROSTER_SESSION, parent);
  assert.equal((await box.request("/peers")).sessions.length, 2);
});
