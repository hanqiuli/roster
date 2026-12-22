import assert from "node:assert/strict";
import { spawnSync, execFile } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { sandbox, root } from "./sandbox.mjs";
import { createClient, RosterError } from "@hanqiuli/roster";

test("CLI coordinates two agents, exposes conflicts and leaves no claims", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  const run = async (...args) => JSON.parse(await s.cli(...args));
  await run("hello", "--session", "one", "--task", "edit", "--manual");
  await run("join", "--session", "two", "--task", "review");
  await run("beat", "--session", "one", "--focus", "read a file");
  assert.equal((await run("whoami", "--session", "one", "--json")).focus, "read a file");
  const key = "file:" + join(s.dir, "two words.txt");
  const { epoch } = await run("claim", "--session", "one", "--key", key);
  await assert.rejects(s.cli("claim", "--session", "two", "--key", key), (error) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).conflicts[0].holder, "one");
    return true;
  });
  await assert.rejects(s.cli("claim", "--session", "two"), { code: 2 });
  await run("release", "--session", "one", "--key", key, "--epoch", String(epoch));
  const two = ["--session", "two"];
  const event = await run("post", ...two, "--to", "one", "--body", "ready");
  const inbox = await run("mail", "--session", "one");
  assert.equal(inbox.messages[0].seq, event.seq);
  await run("ack", "--session", "one", "--seq", String(event.seq));
  const file = join(s.dir, "sample.txt");
  writeFileSync(file, "An example with a newline.\nA second line.");
  const forum = ["--channel", "team:examples", "--json"];
  const { id } = await run(
    "forum",
    "post",
    ...two,
    ...forum,
    "--title",
    "Result",
    "--body-file",
    file,
    "--tag",
    "check",
  );
  const { posts } = await run("forum", "list", "--session", "one", ...forum, "--tag", "CHECK");
  assert.equal(posts[0].id, id);
  assert.match((await run("forum", "read", id, "--session", "one", ...forum)).body, /second line/);
  assert.match(await s.cli("board"), /team:examples/);
  await run("leave", "--session", "one");
  await run("leave", ...two);
  const board = await run("board", "--json");
  assert.deepEqual([board.sessions, board.claims], [[], []]);
});

test("CLI rejects ambiguous recipients and invalid flags before changing state", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  for (const session of ["alice", "bob", "carol"]) await s.request("/hello", { session });
  const after = (await s.request("/healthz")).seq;
  const message = ["--session", "alice", "--body", "For Bob only"];
  for (const args of [
    ["post", "--to", ""],
    ["post", "--to", "bob", "--to", "carol"],
    ["post", "bob"],
    ["post", "--to", "bob", "--content", "second body"],
    ["decide", "--to", "bob"],
  ])
    await assert.rejects(s.cli(...args, ...message), { code: 2 });
  assert.equal((await s.request("/healthz")).seq, after);
  const job = await s.request("/dispatch", { session: "alice", to: "bob", title: "Test", body: "Check" });
  const done = ["done", job.id, "--session", "bob"];
  await assert.rejects(s.cli(...done, "--status", "fialed"), { code: 2 });
  await assert.rejects(s.cli(...done, "--id", "d00002"), { code: 2 });
  const result = await s.cli(...done, "--status", "failed");
  assert.equal(JSON.parse(result).dispatch.status, "failed");
});

test("strict hooks return a usage error for malformed JSON without echoing the input", async (t) => {
  const s = sandbox(undefined, { ROSTER_STRICT: "1" });
  t.after(() => s.close());
  await assert.rejects(s.cli("hook", "--harness", "codex", "invalid-private-payload"), (error) => {
    assert.equal(error.code, 2);
    assert.doesNotMatch(error.stderr, /private-payload/);
    return true;
  });
  assert(!existsSync(join(s.dir, "daemon.json")));
});

test("cancelling the first call during startup leaves other SDK requests intact", async (t) => {
  const s = sandbox();
  t.after(async () => {
    await s.cli("daemon", "stop");
    await s.close();
  });
  const client = createClient({ dir: s.dir });
  const controller = new AbortController();
  const first = client.post("/hello", { session: "cancelled" }, { signal: controller.signal });
  const second = client.post("/hello", { session: "kept" });
  controller.abort();
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.status, "rejected");
  assert.equal(a.reason.name, "AbortError");
  assert.equal(b.status, "fulfilled", b.reason?.message);
  const { sessions } = await client.get("/peers");
  assert.deepEqual(
    sessions.map((s) => s.id),
    ["kept"],
  );
});

test("concurrent CLI starts agree on a single daemon and restarts preserve state", async (t) => {
  const s = sandbox();
  t.after(async () => {
    await s.cli("daemon", "stop");
    await s.close();
  });
  const status = async (action) => JSON.parse(await s.cli("daemon", action));
  assert.equal((await status("status")).running, false);
  const starts = await Promise.all(Array.from({ length: 6 }, () => status("start")));
  assert.equal(new Set(starts.map((d) => d.pid)).size, 1);
  assert.equal(s.pointer().pid, starts[0].pid);
  await s.cli("hello", "--session", "user", "--manual");
  const client = createClient({ dir: s.dir, autoStart: false });
  for (let n = 0; n < 3; n++) {
    const before = s.pointer().token;
    const current = await status("restart");
    assert.notEqual(s.pointer().token, before);
    assert.equal((await client.get("/healthz")).pid, current.pid);
    assert.equal((await client.get("/peers")).sessions[0].id, "user");
  }
  await status("stop");
  assert(!existsSync(join(s.dir, "daemon.json")));
  await assert.rejects(client.get("/board"), RosterError);
});

test("profiles are independent and callers can cancel a pending request", async (t) => {
  const a = sandbox();
  const b = sandbox();
  t.after(() => Promise.all([a.close(), b.close()]));
  await Promise.all([a.start(), b.start()]);
  await a.request("/hello", { session: "first" });
  assert.equal((await b.request("/board")).sessions.length, 0);
  await a.request("/peers", undefined, 401, b.auth);
  const client = createClient({ dir: a.dir });
  const controller = new AbortController();
  const result = client.get("/mail", { wait: 20, session: "first" }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal((await client.get("/healthz")).ok, true);
});

test("the panel reads a projection without private mail and cannot mutate state", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  await s.request("/hello", { session: "one", hsid: "private-id", sfile: "sensitive-path" });
  await s.request("/hello", { session: "two" });
  const payload = { session: "one", to: "two", body: "protected-body" };
  await s.request("/post", payload);
  await s.request("/dispatch", { ...payload, title: "Check records" });
  const link = new URL((await s.cli("panel", "--no-open")).trim());
  assert.equal(link.origin, s.url);
  const info = JSON.parse(await s.cli("panel", "--json", "--no-open"));
  assert.equal(info.url, link.href);
  assert(info.expires > Date.now());
  const auth = { authorization: "Bearer " + link.hash.slice(1) };
  const panel = await s.request("/board", undefined, 200, auth);
  assert.equal(panel.sessions.length, 2);
  assert.equal(panel.dispatches[0].title, "Check records");
  assert.doesNotMatch(JSON.stringify(panel), /private-id|sensitive-path|protected-body/);
  await s.request("/shutdown", {}, 401, auth);
  await s.request("/events", undefined, 401, auth);
  const page = await fetch(link);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Roster/);
});

test("Claude and Codex adapters use real stdin, block edits and deliver mail exactly once after ack", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  const context = join(s.dir, "context.txt");
  writeFileSync(context, "Project context");
  function hook(harness, event, details = {}) {
    const result = spawnSync(process.execPath, [join(root, "roster.mjs"), "hook", "--harness", harness], {
      encoding: "utf8",
      cwd: s.dir,
      env: { ...s.env, ROSTER_CONTEXT_FILE: context },
      timeout: 15000,
      input: JSON.stringify({ hook_event_name: event, session_id: harness + "-thread", cwd: s.dir, ...details }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout.trim() ? JSON.parse(result.stdout) : {};
  }
  const names = [];
  for (const harness of ["claude", "codex"]) {
    const config = JSON.parse(await s.cli("config", "--harness", harness));
    assert.equal(config.hooks.SessionStart[0].hooks[0].command, "roster hook --harness " + harness);
    const hello = hook(harness, "SessionStart");
    assert.match(hello.hookSpecificOutput.additionalContext, /Project context/);
    names.push(hello.systemMessage.split(" ").at(-1));
  }
  const [a, b] = names;
  assert.notEqual(a, b);
  const edit = { tool_name: "Write", tool_input: { file_path: "memo" } };
  assert.deepEqual(hook("claude", "PreToolUse", edit), {});
  const blocked = hook("codex", "PreToolUse", {
    tool_name: "apply_patch",
    tool_input: "*** Update File: memo\n+change",
  });
  assert.equal(blocked.hookSpecificOutput.permissionDecision, "deny");
  await s.request("/post", { session: b, to: a, body: "Message in a tool hook" });
  assert.match(hook("claude", "PostToolUse").hookSpecificOutput.additionalContext, /Message in a tool hook/);
  assert.deepEqual(hook("claude", "PostToolUse"), {});
  await s.request("/dispatch", { session: b, to: a, title: "Review", body: "Check the file" });
  assert.equal(hook("claude", "Stop").decision, "block");
  assert.deepEqual(hook("claude", "Stop", { stop_hook_active: true }), {});
  hook("claude", "SessionEnd");
  const allowed = hook("codex", "PreToolUse", edit);
  assert(!allowed.hookSpecificOutput?.permissionDecision);
  assert.equal((await s.request("/board")).claims[0].holder, b);
  hook("codex", "SessionEnd");
  assert.deepEqual((await s.request("/peers")).sessions, []);
});

test("commands work from a directory containing spaces", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const dir = join(s.dir, "isolated state");
  const run = (...args) =>
    promisify(execFile)(process.execPath, [join(root, "roster.mjs"), "--dir", dir, ...args], {
      cwd: s.dir,
      env: s.env,
      timeout: 15000,
    });
  try {
    await run("hello", "--session", "demo", "--manual");
    assert.equal(JSON.parse((await run("peers")).stdout).sessions[0].id, "demo");
    assert(!existsSync(join(s.dir, "daemon.json")));
  } finally {
    await run("daemon", "stop");
  }
});
