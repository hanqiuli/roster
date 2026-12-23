import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { hosted } from "./hosted.mjs";
import { runHook } from "../skills/roster/scripts/src/hooks.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./sandbox.mjs";

async function pair(t) {
  const s = sandbox(undefined, { ROSTER_SAVE_MS: "60000", ROSTER_SWEEP_MS: "60000" });
  t.after(() => s.close());
  await s.start();
  for (const session of ["first", "second"]) await s.request("/hello", { session });
  return s;
}

const a = { session: "first", key: "file:/demo" };

test("acknowledged claim events and focus updates cannot reuse a sequence after a crash", async (t) => {
  const s = await pair(t);
  for (const action of ["/claim", "/release", "/beat"]) {
    await s.request(action, { ...a, focus: "Review" });
    const { seq } = await s.request("/events");
    await s.crash();
    await s.start();
    const post = await s.request("/post", { session: "first", to: "second", body: action });
    assert(post.seq > seq);
    const inbox = await s.request("/inbox?session=second&after=" + seq);
    assert.equal(inbox.messages[0].body, action);
    const history = await s.request("/events");
    assert(history.events.some((e) => e.seq === seq));
  }
});

test("recovery uses the most recent grant time as a manual heartbeat", async (t) => {
  const s = await pair(t);
  await s.request("/claim", a);
  await s.request("/guard", { session: "second", files: ["file:/other"] });
  await s.crash();
  const file = join(s.dir, "state.json");
  const snapshot = JSON.parse(readFileSync(file));
  for (const session of Object.values(snapshot.sessions)) session.lastBeat -= 3_600_000;
  writeFileSync(file, JSON.stringify(snapshot));
  await s.start();
  const board = await s.request("/board");
  assert.equal(board.sessions.length, 2);
  assert.equal(board.claims.length, 2);
});

test("a handoff stays hidden under co-ownership and remains consumed after a crash", async (t) => {
  const s = await pair(t);
  const b = { ...a, session: "second" };
  await s.request("/share", { ...a, with: b.session, user: "Edit together" });
  await s.request("/claim", a);
  await s.request("/claim", b);
  await s.request("/post", { ...a, kind: "handoff", body: "Ready" });
  await s.request("/release", a);
  assert.equal((await s.request("/board")).handoffs.length, 0);
  await s.request("/release", b);
  assert.equal((await s.request("/board")).handoffs.length, 1);
  await s.request("/claim", b);
  await s.request("/release", b);
  await s.crash();
  await s.start();
  assert.equal((await s.request("/board")).handoffs.length, 0);
});

test("a missing snapshot never sweeps the surviving claims out of the journal", async (t) => {
  const s = await pair(t);
  await s.request("/claim", a);
  await s.stop();
  const journal = join(s.dir, "claims.jsonl");
  const snapshot = join(s.dir, "state.json");
  const bytes = readFileSync(journal);
  renameSync(snapshot, snapshot + ".backup");
  await assert.rejects(s.start(), /Daemon did not start/);
  assert.deepEqual(readFileSync(journal), bytes);
  renameSync(snapshot + ".backup", snapshot);
  await s.start();
  assert.equal((await s.request("/board")).claims.length, 1);
});

test("a stale journal cannot resurrect a release persisted in a newer snapshot", async (t) => {
  const s = await pair(t);
  await s.request("/claim", a);
  const journal = join(s.dir, "claims.jsonl");
  const stale = readFileSync(journal);
  await s.request("/release", a);
  await s.stop();
  writeFileSync(journal, stale);
  await assert.rejects(s.start(), /Daemon did not start/);
  assert.deepEqual(readFileSync(journal), stale);
});

test("a missing live journal stops writes without silently creating an incomplete replacement", async (t) => {
  const s = await pair(t);
  await s.request("/claim", a);
  const journal = join(s.dir, "claims.jsonl");
  renameSync(journal, journal + ".backup");
  await s.request("/release", a, 503);
  await s.request("/claim", { ...a, session: "second" }, 503);
  await s.request("/board", undefined, 503);
  await s.stop();
  renameSync(journal + ".backup", journal);
  await s.start();
  assert.equal((await s.request("/board")).claims[0].holder, a.session);
});

test("an invalid snapshot blocks delivery of unconfirmed dispatches", async (t) => {
  const s = await pair(t);
  const file = join(s.dir, "state.json");
  renameSync(file, file + ".backup");
  writeFileSync(file, "{}");
  await s.request("/dispatch", { session: "first", to: "second", title: "Try", body: "Dispatch" }, 503);
  await s.request("/mail?session=second", undefined, 503);
  await s.stop();
  renameSync(file + ".backup", file);
  await s.start();
  assert.deepEqual((await s.request("/dispatches")).dispatches, []);
});

test("a frozen daemon costs a hook one timeout, and the next hooks only their check", { skip: process.platform === "win32" }, async (t) => {
  const { box, cwd, hook } = await hosted(t);
  await hook("SessionStart");
  const client = createClient({ dir: box.dir, autoStart: false, timeout: 150 });
  const asked = [];
  const counted = Object.fromEntries(
    ["get", "post"].map((m) => [m, (route, ...rest) => (asked.push(route), client[m](route, ...rest))]),
  );
  const run = async (event, tool_name, tool_input) => {
    asked.length = 0;
    const payload = { hook_event_name: event, session_id: "claude-thread", cwd, tool_name, tool_input, tool_use_id: "t" };
    await runHook("claude", payload, { ...client, ...counted }, () => {});
    return [...asked];
  };
  const { pid } = box.pointer();
  process.kill(pid, "SIGSTOP");
  try {
    assert.deepEqual(await run("PreToolUse", "Write", { file_path: "a" }), ["/guard"]);
    assert.deepEqual(await run("PostToolUse", "Bash", { command: "ls" }), []);
    assert.deepEqual(await run("PreToolUse", "Bash", { command: "ls" }), []);
    assert.deepEqual(await run("PreToolUse", "Write", { file_path: "a" }), ["/guard"]);
  } finally {
    process.kill(pid, "SIGCONT");
  }
});
