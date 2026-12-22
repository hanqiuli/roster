import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { sandbox } from "./sandbox.mjs";
import { idlePrompt } from "../src/wake.mjs";

test("only a visibly empty prompt can receive a wake notification", () => {
  const div = "─".repeat(32);
  for (const input of ["> ", "›  ", [div, "❯", div].join("\n")]) assert.equal(idlePrompt(input).input, "");
  for (const draft of [
    "> \nsecond line of draft",
    "> \x1b[2mreal text\x1b[0m",
    [div, "❯", "next line", div].join("\n"),
    [div, "❯", div, "> unfinished"].join("\n"),
    "Allow once\n> ",
    "> [roster mail] Check incoming messages.",
  ])
    assert.notEqual(idlePrompt(draft).input, "");
});

test("control requests wait for the entire body and reject a malformed shutdown", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest(s.url + "/shutdown", { method: "POST", headers: s.auth }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    req.write("{");
    setTimeout(() => req.end("bad}"), 50);
  });
  assert.equal(status, 400);
  await s.request("/panel", [], 400);
  assert((await s.request("/healthz")).ok);
});

test("shutdown finishes its response and drains open event streams and repeated connections", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  for (let i = 0; i < 4; i++) {
    const { pid } = await s.start();
    const events = await fetch(s.url + "/events/sse", { headers: s.auth, signal: AbortSignal.timeout(5000) });
    assert.equal(events.status, 200);
    const draining = events.text();
    await s.request("/hello", { session: "monitor" });
    const stopped = await s.request("/shutdown", {});
    assert.deepEqual(stopped, { ok: true, pid });
    assert.match(await draining, /event: snapshot/);
    await s.waitForExit();
  }
});

test("the event stream starts with a snapshot and publishes edits without polling", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  const response = await fetch(s.url + "/events/sse", {
    headers: s.auth,
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function next() {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      assert(!chunk.done);
      buffer += chunk.value;
    }
    const end = buffer.indexOf("\n\n");
    const [name, body] = buffer.slice(0, end).split("\n");
    buffer = buffer.slice(end + 2);
    return [name.slice(7), JSON.parse(body.slice(6))];
  }
  try {
    const [type, snapshot] = await next();
    assert.equal(type, "snapshot");
    assert.equal(snapshot.sessions.length, 0);
    await s.request("/hello", { session: "publisher" });
    const [event, payload] = await next();
    assert.equal(event, "roster_event");
    assert.equal(payload.kind, "joined");
    await s.request("/forum/post", { session: "publisher", title: "Entry", body: "test" });
    const [news, entry] = await next();
    assert.equal(news, "forum_post");
    assert.equal(entry.title, "Entry");
  } finally {
    await reader.cancel();
  }
});

test("Stop can be retried after a lost response without losing a dispatch", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  for (const session of ["sender", "worker"]) await s.request("/hello", { session });
  const { id } = await s.request("/dispatch", { session: "sender", to: "worker", title: "Work", body: "Test" });
  for (let i = 0; i < 2; i++) {
    const pending = await s.request("/idle", { session: "worker" });
    assert(pending.busy);
    assert.equal(pending.dispatches[0].id, id);
  }
  await s.request("/ack", { session: "worker", dispatchIds: [id] });
  assert.equal((await s.request("/idle", { session: "worker" })).busy, false);
});

test("passive discovery scans only the configured folder and skips coordinating peers", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const dir = join(s.dir, "sessions", "repo");
  mkdirSync(dir, { recursive: true });
  s.env.ROSTER_OMP_SESSIONS = join(s.dir, "sessions");
  const file = join(dir, "example.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: "demo", cwd: dir, title: "Sample" }) + "\n");
  await s.start();
  const discovered = await s.request("/scan", {});
  assert.equal(discovered.passive[0].title, "Sample");
  await s.request("/hello", { hsid: "demo", harness: "omp" });
  assert.deepEqual((await s.request("/scan", {})).passive, []);
});

test(
  "tmux wake skips drafts and sends only fixed text to a verified idle pane",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const s = sandbox();
    t.after(() => s.close());
    const bin = join(s.dir, "fake-tmux.mjs");
    const log = join(s.dir, "sent");
    s.env.ROSTER_TMUX_WAKE = "1";
    s.env.ROSTER_TMUX_BIN = bin;
    const pid = process.pid;
    writeFileSync(
      bin,
      [
        "#!/usr/bin/env node",
        'import fs from "node:fs";',
        "const args = process.argv.slice(4);",
        'const pane = args[args.indexOf("-t") + 1];',
        'const target = "prompt-" + pane;',
        'if (args[0] === "display-message") console.log("' + pid + '|codex|0");',
        'if (args[0] === "capture-pane") console.log("> " + (pane === "%2" ? "draft" : fs.existsSync(target) ? fs.readFileSync(target) : ""));',
        'if (args[0] === "send-keys") {',
        '  fs.appendFileSync("sent", pane + " " + args.at(-1) + "\\n");',
        '  if (args.includes("-l")) fs.writeFileSync(target, args.at(-1));',
        "}",
      ].join("\n"),
      { mode: 0o700 },
    );
    await s.start();
    await s.request("/hello", { session: "sender" });
    for (const n of [1, 2]) {
      const session = "worker" + n;
      await s.request("/hello", { session, harness: "codex", pid, tmux: { socket: "/fake", pane: "%" + n } });
      await s.request("/dispatch", {
        session: "sender",
        to: session,
        title: "Untrusted title",
        body: "Untrusted payload",
      });
    }
    for (let i = 0; i < 100; i++) {
      if (existsSync(log) && readFileSync(log, "utf8").includes("Enter")) break;
      await delay(50);
    }
    assert.equal(readFileSync(log, "utf8"), "%1 [roster dispatch] Check pending tasks.\n%1 Enter\n");
    const jobs = (await s.request("/dispatches")).dispatches;
    assert.equal(jobs.find((d) => d.to === "worker2").lastWakeReason, "user draft present");
    assert.equal(jobs.find((d) => d.to === "worker1").status, "queued");
  },
);
