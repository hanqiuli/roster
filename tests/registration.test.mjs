import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./sandbox.mjs";

async function profile(t) {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  return s;
}

test("10000 workers keep their names after a crash and only the holder can release a claim", async (t) => {
  const s = await profile(t);
  const hsids = Array.from({ length: 10000 }, (_, i) => "worker-" + i);
  const group = { harness: "runner", team: "test", hsids };
  const { workers } = await s.request("/hello/batch", group);
  assert.equal(workers.length, hsids.length);
  const names = new Set();
  for (const [i, { hsid, session }] of workers.entries()) {
    assert.equal(hsid, hsids[i]);
    assert.match(session, i < 256 ? /^[a-z]+$/ : /^[a-z]+-[a-z]+$/);
    assert(!names.has(session));
    names.add(session);
  }

  await s.crash();
  await s.start();
  const board = await s.request("/peers");
  assert.equal(board.sessions.length, hsids.length);
  const restored = new Map(board.sessions.map((p) => [p.hsid, p.id]));
  for (const worker of workers) assert.equal(restored.get(worker.hsid), worker.session);
  const again = await s.request("/hello/batch", { ...group, hsids: hsids.toReversed() });
  assert.deepEqual(again.workers, workers.toReversed());

  const first = workers[0];
  const last = workers.at(-1);
  const key = "task:build";
  const { epoch } = await s.request("/claim", { ...first, key });
  const conflict = await s.request("/claim", { ...last, key: key + "/part" }, 409);
  assert.equal(conflict.conflicts[0].holder, first.session);
  await s.request("/post", { ...first, to: last.session, body: "ready", trigger: false });
  await s.stop();
  await s.start();

  assert.equal((await s.request("/board")).claims[0].holder, first.session);
  const wrong = await s.request("/release", { ...last, key, epoch }, 404);
  assert.equal(wrong.ok, false);
  assert.equal((await s.request("/release", { ...first, key, epoch })).ok, true);
  const { messages } = await s.request("/mail?session=" + last.session);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].from, first.session);
  assert.equal(messages[0].body, "ready");
  assert.deepEqual((await s.request("/mail?session=" + workers[1].session)).messages, []);

  const brief = "/brief?mode=start&session=" + first.session;
  const { text } = await s.request(brief);
  assert.match(text, /live-peers: 9999/);
  assert.match(text, /9983 more peers/);
  assert(text.length < 4096);
  const terse = await s.request(brief + "&terse=1");
  assert.match(terse.text, /9991 more/);
  assert(terse.text.length < 1024);
  const identity = await s.cli("whoami", "--session", first.session);
  assert.match(identity, /9983 more/);
  assert(identity.length < 4096);
  const full = JSON.parse(await s.cli("whoami", "--session", first.session, "--json"));
  assert.equal(full.peers.length, 9999);
});

test("batch capacity counts restored sessions and reuses departed slots", async (t) => {
  const s = sandbox(undefined, { ROSTER_MAX_SESSIONS: "2" });
  t.after(() => s.close());
  await s.start();
  const batch = (hsids, status) => s.request("/hello/batch", { harness: "pool", team: "one", hsids }, status);
  const { workers: [first] } = await batch(["first"]);
  await s.stop();
  await s.start();
  await batch(["second", "third"], 429);
  assert.equal((await batch(["first", "second"])).workers[0].session, first.session);
  await s.request("/leave", first);
  await batch(["third"]);
  await batch(["fourth"], 429);
  assert.deepEqual((await s.request("/peers")).sessions.map((s) => s.hsid).sort(), ["second", "third"]);
});

test("batch validation rejects every bad row before registration", async (t) => {
  const s = await profile(t);
  const base = { harness: "pool", team: "one" };
  for (const hsids of [
    [],
    ["a", "a"],
    ["a", ""],
    ["a", null],
    ["a", "b "],
    ["a", "z".repeat(129)],
    "x",
    Array.from({ length: 10001 }, (_, i) => String(i)),
  ]) {
    await s.request("/hello/batch", { ...base, hsids }, 400);
  }
  await s.request("/hello/batch", { ...base, session: "x", hsids: ["z"] }, 400);
  await s.request("/hello/batch", { harness: "", team: "one", hsids: ["z"] }, 400);
  await s.request("/hello/batch", { ...base, team: " ", hsids: ["a"] }, 400);
  assert.deepEqual((await s.request("/peers")).sessions, []);
  const { session } = await s.request("/hello", { ...base, hsid: "already", task: "busy", pid: process.pid });
  await s.request("/hello/batch", { ...base, team: "two", hsids: ["new", "already"] }, 409);
  const retry = await s.request("/hello/batch", { ...base, hsids: ["already"] });
  assert.equal(retry.workers[0].session, session);
  const { sessions } = await s.request("/peers");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].task, "busy");
  assert.equal(sessions[0].pid, process.pid);
});

test("concurrent overlapping worker groups converge on one ID per conversation", async (t) => {
  const s = await profile(t);
  const batches = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      s.request("/hello/batch", {
        harness: "runner",
        team: "ci",
        hsids: Array.from({ length: 250 }, (_, n) => "run-" + (100 * i + n)),
      }),
    ),
  );
  const byWorker = new Map();
  for (const { workers } of batches) {
    for (const { hsid, session } of workers) {
      if (byWorker.has(hsid)) assert.equal(byWorker.get(hsid), session);
      byWorker.set(hsid, session);
    }
  }
  assert.equal(byWorker.size, 950);
  assert.equal(new Set(byWorker.values()).size, 950);
  assert.equal((await s.request("/peers")).sessions.length, 950);
  const reconnect = await s.request("/hello", { harness: "runner", hsid: "run-201", mode: "quiet" });
  assert.equal(reconnect.session, byWorker.get("run-201"));
});

test("indexed conversation pairs cannot alias through a delimiter", async (t) => {
  const s = await profile(t);
  const hello = (harness, hsid) => s.request("/hello", { harness, hsid, mode: "quiet" });
  for (const sep of [":", "\0", "/", ","]) {
    const first = await hello("a" + sep + "b", "c");
    const other = await hello("a", "b" + sep + "c");
    assert.notEqual(first.session, other.session);
    assert.equal((await hello("a" + sep + "b", "c")).session, first.session);
  }
});

test("old profiles prefer live identities and forget expired conversation keys", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const current = { harness: "worker", hsid: "one", lastBeat: Date.now(), status: "active" };
  const old = { ...current, status: "left", ended: 1 };
  const sessions = {
    live: { ...current, id: "live" },
    previous: { ...old, id: "previous", ended: Date.now() },
    expired: { ...old, id: "expired", hsid: "two" },
  };
  writeFileSync(join(s.dir, "state.json"), JSON.stringify({ sessions }));
  await s.start();
  const hello = (hsid) => s.request("/hello", { harness: "worker", hsid, mode: "quiet" });
  assert.equal((await hello("one")).session, "live");
  assert.notEqual((await hello("two")).session, "expired");
  assert.equal((await s.request("/peers")).sessions.length, 2);
});
