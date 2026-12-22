import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { sandbox } from "./sandbox.mjs";

async function agents(t, settings) {
  const s = sandbox(undefined, settings);
  t.after(() => s.close());
  await s.start();
  for (const session of ["alpha", "beta", "gamma"]) {
    const result = await s.request("/hello", { session, hsid: session + "-1", harness: "test", mode: "quiet" });
    assert.equal(result.session, session);
  }
  return s;
}

test("activity keeps a manual session live when a claim is renewed", async (t) => {
  const { request } = await agents(t);
  const session = "alpha";
  const key = "task:work";
  const first = await request("/claim", { session, key });
  const before = (await request("/peers")).sessions.find((s) => s.id === session).lastBeat;
  await pause(20);
  const renewed = await request("/claim", { session, key });
  assert.equal(renewed.epoch, first.epoch);
  assert((await request("/peers")).sessions.find((s) => s.id === session).lastBeat > before);
});

test("a grant and every board claim have a reusable key, including co-owners and shared claims", async (t) => {
  const { request } = await agents(t);
  const session = "alpha";
  const file = "file:/project/a";
  const grant = await request("/claim", { session, key: file });
  await request("/release", { session, key: grant.key, epoch: grant.epoch });
  await request("/share", { session, with: "beta", key: file, user: "Edit together" });
  const guarded = await request("/guard", { session, files: [file] });
  const peer = await request("/claim", { session: "beta", key: file });
  assert.equal(peer.key, guarded.claims[0].key);
  await request("/claim", { session, key: "job:worker:build", mode: "s" });
  const board = await request("/board");
  assert.equal(board.claims.length, 3);
  for (const { holder, key, epoch } of board.claims) await request("/release", { session: holder, key, epoch });
  assert.deepEqual((await request("/board")).claims, []);
});

test("missing or stale actors cannot act through a namesake or change a forum", async (t) => {
  const { request } = await agents(t);
  for (const session of ["null", "undefined"]) await request("/hello", { session });
  await request("/leave", {}, 404);
  await request("/claim", { key: "task:missing" }, 404);
  assert.equal((await request("/peers")).sessions.length, 5);
  const post = { session: "beta", title: "Title", body: "Body" };
  await request("/forum/post", { ...post, hsid: "other" }, 404);
  await request("/leave", { session: "beta" });
  await request("/forum/post", post, 404);
  await request("/forum/posts?session=beta", undefined, 404);
  assert.equal((await request("/forum/posts")).total, 0);
});

test("equivalent file spellings grant one lease, and shares return a reusable key", async (t) => {
  const { request } = await agents(t);
  const session = "alpha";
  const files = ["file:/project/x", "dir:/project/z/../x", "file:///project/x"];
  const guard = await request("/guard", { session, files });
  assert.equal(guard.claims.length, 1);
  await request("/release", { session, key: guard.claims[0].key, autoOnly: true });
  const share = await request("/share", { session, key: files[0], with: "beta", user: "Edit together" });
  await request("/unshare", { session, key: share.key });
  await request("/claim", { session, key: "x".repeat(8192) }, 400);
  assert.deepEqual((await request("/board")).claims, []);
});

test("a requested name cannot silently resume a different harness conversation", async (t) => {
  const { request } = await agents(t);
  for (const route of ["/hello", "/join"]) {
    await request(route, { session: "unexpected", harness: "test", hsid: "alpha-1", task: "wrong" }, 409);
  }
  await request("/join", { hsid: "alpha-1", harness: "test", task: "wrong" }, 409);
  await request("/hello", { session: "prototype" }, 400);
  assert.equal((await request("/whoami?session=alpha")).task, "");
});

test("an atomic guard grants only one racing patch and leaves no partial leases", async (t) => {
  const s = await agents(t);
  const overlapping = (session) =>
    fetch(s.url + "/guard", {
      method: "POST",
      headers: { ...s.auth, "content-type": "application/json" },
      body: JSON.stringify({ session, files: ["file:/repo/" + session, "file:/repo/common"] }),
    });
  const results = await Promise.all(["alpha", "beta", "gamma"].map(overlapping));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  const winner = ["alpha", "beta", "gamma"][results.findIndex((r) => r.ok)];
  for (const r of results) {
    const body = await r.json();
    assert.equal(body.granted, r.ok);
    if (!r.ok) assert.equal(body.conflicts[0].holder, winner);
  }
  const { claims } = await s.request("/board");
  assert.deepEqual(
    claims.map((c) => c.holder),
    [winner, winner],
  );
  await s.request("/claim", { session: winner, key: "file:/repo/common", note: "explicit" });
  await s.request("/release", { session: winner, allAuto: true });
  const rest = await s.request("/board");
  assert.equal(rest.claims.length, 1);
  assert.equal(rest.claims[0].note, "explicit");
  assert.equal(rest.claims[0].ttlMs, null);
  await s.request("/leave", { session: winner });
  assert.equal((await s.request("/board")).claims.length, 0);
});

test("shared ancestors, fenced releases and lease expiry survive renewals", async (t) => {
  const { request } = await agents(t);
  const key = "pod:build";
  const a = { session: "alpha", key };
  const b = { session: "beta", key: "gpu:build:1" };
  const shared = await request("/claim", { ...a, mode: "s" });
  await request("/claim", b);
  await request("/claim", a, 409);
  await request("/release", b);
  const exclusive = await request("/claim", a);
  await request("/release", { ...a, epoch: shared.epoch });
  await request("/claim", b, 409);
  await request("/release", { ...a, epoch: exclusive.epoch });
  const lease = await request("/claim", { ...a, ttlMs: 100 });
  assert((await request("/claim", a)).renewed);
  await request("/release", { ...a, epoch: exclusive.epoch }, 409);
  await pause(120);
  assert((await request("/claim", b)).epoch > lease.epoch);
});

test("co-ownership is limited to the quoted scope", async (t) => {
  const { request } = await agents(t);
  const key = "file:/project/folder/item";
  const a = { session: "alpha", key };
  const b = { session: "beta", key };
  await request("/claim", a);
  await request("/share", { ...a, with: "beta" }, 400);
  await request("/claim", b, 409);
  await request("/share", { ...a, with: "beta", user: "Edit item together" });
  await request("/claim", b);
  await request("/claim", { ...b, key: "file:/project" }, 409);
  await request("/claim", { session: "gamma", key }, 409);
  await request("/unshare", b);
  await request("/claim", b, 409);
  assert.deepEqual(
    (await request("/board")).claims.map((c) => c.holder),
    ["alpha"],
  );
});

test("acknowledged claims, mail, dispatches and fencing survive sudden death with a torn journal tail", async (t) => {
  const s = await agents(t, { ROSTER_SAVE_MS: "60000" });
  const a = { session: "alpha", key: "task:work" };
  const b = { ...a, session: "beta" };
  await s.request("/post", { session: "alpha", to: "beta", body: "message" });
  await s.request("/dispatch", { session: "alpha", to: "beta", title: "test", body: "run checks" });
  const held = await s.request("/claim", a);
  await s.crash();
  appendFileSync(join(s.dir, "claims.jsonl"), '{"epoch":');
  await s.start();
  await s.request("/claim", b, 409);
  assert.equal((await s.request("/claim", a)).epoch, held.epoch);
  const mail = await s.request("/mail?session=beta");
  assert.equal(mail.messages[0].body, "message");
  assert.equal(mail.dispatches[0].body, "run checks");
  await s.request("/release", a);
  await s.crash();
  await s.start();
  const next = await s.request("/claim", b);
  assert(next.epoch > held.epoch);
  await s.request("/release", { ...b, epoch: held.epoch }, 409);
  await s.stop();
  await s.start();
  assert.equal((await s.request("/board")).claims[0].epoch, next.epoch);
});

test("a manual rejoin detaches a still-running old process without surrendering the session", async (t) => {
  const s = await agents(t);
  const old = spawn(process.execPath, ["-e", "setInterval(()=>{},5000)"], { stdio: "ignore" });
  const exited = once(old, "exit");
  t.after(() => {
    if (old.exitCode === null && !old.signalCode) old.kill();
  });
  const args = ["--session", "resumed"];
  await s.cli("hello", ...args, "--pid", String(old.pid), "--task", "Old work");
  await s.cli("join", ...args, "--manual", "--rejoin", "--task", "Continue manually");
  const held = await s.request("/claim", { session: "resumed", key: "task:demo" });
  old.kill();
  await exited;
  await s.request("/sweep", {});
  const board = await s.request("/board");
  const me = board.sessions.find((session) => session.id === "resumed");
  assert(me);
  assert.equal(me.pid, null);
  assert.equal(me.task, "Continue manually");
  assert.equal(board.claims[0].epoch, held.epoch);
  await s.request("/claim", { session: "beta", key: "task:demo" }, 409);
  await s.request("/hello", { session: "beta", manual: true, pid: process.pid }, 400);
});

test("a dead process loses its claims and manual rejoin forgets the old PID", async (t) => {
  const { request } = await agents(t);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},5000)"], { stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill();
  });
  const identity = { session: "alpha", hsid: "alpha-1", harness: "test" };
  await request("/hello", { ...identity, pid: child.pid });
  await request("/claim", { session: "alpha", key: "task:test" });
  await request("/sweep", {});
  assert.equal((await request("/board")).claims.length, 1);
  child.kill();
  await exited;
  await request("/sweep", {});
  assert.equal((await request("/board")).claims.length, 0);
  await request("/hello", identity);
  await request("/claim", { session: "alpha", key: "task:test" });
  await request("/sweep", {});
  assert.equal((await request("/board")).claims.length, 1);
});

test("mail long polling, redelivery, acknowledgement and terminal dispatch results", async (t) => {
  const { request } = await agents(t);
  const waiting = request("/mail?session=beta&wait=3");
  const send = { session: "alpha", to: "beta", body: "hello" };
  const { seq } = await request("/post", send);
  assert((await request("/post", send)).deduped);
  assert.equal((await waiting).messages[0].seq, seq);
  const job = { ...send, title: "Task" };
  await request("/dispatch", { ...job, hop: 3 }, 400);
  const { id } = await request("/dispatch", job);
  const mail = await request("/mail?session=beta&queuedOnly=1");
  assert.equal(mail.messages.length, 1);
  assert.equal(mail.dispatches[0].id, id);
  const ack = await request("/ack", { session: "beta", seq, dispatchIds: [id] });
  assert.equal(ack.acked, 1);
  assert.equal(ack.delivered, 1);
  assert.equal((await request("/mail?session=beta&queuedOnly=1")).text, "");
  await request("/dispatch/accept", { session: "gamma", id }, 403);
  const beta = { session: "beta", id };
  await request("/dispatch/accept", beta);
  await request("/dispatch/done", { ...beta, note: "passed" });
  const repeat = await request("/dispatch/done", { ...beta, status: "failed" });
  assert.equal(repeat.dispatch.status, "done");
  assert.equal(repeat.dispatch.result, "passed");
  const receipt = await request("/mail?session=alpha");
  assert.equal(receipt.messages.length, 1);
  assert.equal(receipt.messages[0].trigger, false);
});

test("different handoffs have independent lifetimes and stay closed after release", async (t) => {
  const { request } = await agents(t);
  const handoff = { session: "alpha", body: "test", kind: "handoff" };
  await request("/post", { ...handoff, key: "task:item" });
  await request("/post", { ...handoff, key: "task:other" });
  await request("/post", { ...handoff, kind: "decision" });
  const claim = { session: "beta", key: "task:item" };
  await request("/claim", claim);
  await request("/release", claim);
  const board = await request("/board");
  assert.equal(board.handoffs.length, 1);
  assert.equal(board.handoffs[0].key, "task:///other");
  assert.equal(board.decisions.length, 1);
});

test("credentials are private, profiles reject browser origins and bad input without crashing", async (t) => {
  const s = await agents(t);
  if (process.platform !== "win32") {
    assert.equal(statSync(s.dir).mode & 0o077, 0);
    assert.equal(statSync(join(s.dir, "daemon.json")).mode & 0o077, 0);
  }
  await s.request("/board", undefined, 401, {});
  await s.request("/shutdown", {}, 403, { ...s.auth, origin: "https://example.org" });
  await s.request("/hello", { session: "__proto__" }, 400);
  await s.request("/hello", { session: "alpha", hsid: "stranger" }, 409);
  await s.request("/guard", { session: "beta", keys: null }, 400);
  await s.request("/guard", { from: "beta", files: ["file:/x"] }, 404);
  await s.request("/claim", { session: "beta", key: "task:a", quiet: "false" }, 400);
  const a = { session: "alpha", hsid: "stale" };
  for (const route of ["/leave", "/beat", "/ack", "/post", "/dispatch", "/claim"]) await s.request(route, a, 404);
  await s.request("/leave", { session: "alpha" });
  await s.request("/beat", { session: "alpha" }, 404);
  assert.equal((await s.request("/peers")).sessions.length, 2);
});

test("profile refuses corrupt state rather than replacing it at startup", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const file = join(s.dir, "state.json");
  writeFileSync(file, "incomplete");
  await assert.rejects(s.start(), /Daemon did not start/);
  assert.equal(readFileSync(file, "utf8"), "incomplete");
});
