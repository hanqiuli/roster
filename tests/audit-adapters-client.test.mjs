import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { root, sandbox } from "./sandbox.mjs";

test("a daemon that cannot start is reported at once instead of stalling every tool call", async (t) => {
  const box = sandbox();
  t.after(box.close);
  chmodSync(box.dir, 0o700);
  writeFileSync(join(box.dir, "state.json"), "{broken");
  const client = createClient({ dir: box.dir });
  const started = performance.now();
  await assert.rejects(client.get("/peers"), /Daemon failed to start/);
  assert.ok(performance.now() - started < 2500, "took " + Math.round(performance.now() - started) + " ms");
});

test("requests and the access token never go through a proxy", async (t) => {
  const box = sandbox();
  const seen = [];
  const proxy = createServer((req, res) => {
    seen.push(req.url);
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  t.after(async () => {
    proxy.close();
    await box.close();
  });
  await box.start();
  const url = "http://127.0.0.1:" + proxy.address().port;
  // Node 24 and later read these when a process starts.
  const env = { ...box.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: url, http_proxy: url, NO_PROXY: "", no_proxy: "" };
  const child = spawn(process.execPath, [join(root, "roster.mjs"), "peers", "--json"], { env });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  await once(child, "close");
  assert.deepEqual(seen, []);
  assert.deepEqual(JSON.parse(out).sessions, []);
});

test("a malformed claim reply cannot start a job or spin a waiting client", async (t) => {
  const box = sandbox();
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(reply);
  });
  t.after(async () => {
    server.close();
    await box.close();
  });
  let reply;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const pointer = { port: server.address().port, token: "a".repeat(64) };
  writeFileSync(join(box.dir, "daemon.json"), JSON.stringify(pointer));
  const client = createClient({ dir: box.dir, autoStart: false });
  for (reply of ["{}", "null", '{"granted":"false"}', '{"granted":true}', "{"]) {
    const claim = client.post("/claim", { session: "worker", key: "task:run" });
    await assert.rejects(claim, /Invalid claim reply/);
  }
});
