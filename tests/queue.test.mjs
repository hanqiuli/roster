import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { root } from "./sandbox.mjs";
import { hosted } from "./hosted.mjs";

async function setup(t, names = ["ann", "ben", "cal"], extra) {
  const host = await hosted(t, extra);
  const { box } = host;
  for (const session of names) await box.request("/hello", { session });
  const claim = (session, key, more, status) => {
    const keys = [].concat(key);
    return box.request("/claim", { session, ...(keys.length > 1 ? { keys } : { key }), ...more }, status);
  };
  const release = (session, key) => box.request("/release", { session, key });
  const holders = async () => Object.fromEntries((await box.request("/board")).claims.map((c) => [c.display, c.holder]));
  const line = async () => (await box.request("/board")).waits.map((w) => [w.who, w.keys.join(" "), w.place]);
  const mail = async (session) => (await box.request("/mail?session=" + session)).messages.map((m) => m.body);
  const command = (...args) => {
    const child = spawn(process.execPath, [join(root, "roster.mjs"), ...args], { cwd: box.dir, env: box.env });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    return { child, done: once(child, "close").then(([code]) => ({ code, text })) };
  };
  const until = async (check) => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail("Timed out waiting for " + check);
  };
  return { ...host, claim, release, holders, line, mail, command, until };
}

test("several keys are claimed all or none", async (t) => {
  const { claim, release, holders } = await setup(t);
  await claim("ben", "port:2");
  const denied = await claim("ann", ["port:1", "port:2"], {}, 409);
  assert.equal(denied.display, "port:2");
  assert.equal(denied.wait, "roster claim --session ann --key port:1 --key port:2 --wait");
  assert.deepEqual(await holders(), { "port:2": "ben" });
  await release("ben", "port:2");
  assert.equal((await claim("ann", ["port:1", "port:2"])).claims.length, 2);
  assert.deepEqual(await holders(), { "port:1": "ann", "port:2": "ann" });
});

test("a queued grant waits until all its keys fit in the profile", async (t) => {
  const { claim, release, holders, line, mail } = await setup(t, ["ann", "ben"], { ROSTER_MAX_CLAIMS: "2" });
  const both = ["port:1", "port:2"];
  await claim("ann", ["port:1", "port:3"]);
  await claim("ben", both, { wait: 0 }, 202);
  await release("ann", "port:1");
  assert.deepEqual(await holders(), { "port:3": "ann" });
  assert.match((await claim("ben", both, { wait: 0 }, 202)).reason, /claim limit/);
  assert.deepEqual(await line(), [["ben", "port:1 port:2", 1]]);
  assert.deepEqual(await mail("ben"), []);
  await release("ann", "port:3");
  assert.deepEqual(await holders(), { "port:1": "ben", "port:2": "ben" });
  assert.equal((await mail("ben")).length, 1);
  await claim("ann", [...both, "port:3"], { wait: 0 }, 429);
  assert.deepEqual(await line(), []);
});

test("a kept place is served in order and announced by mail", async (t) => {
  const { box, claim, release, holders, line, mail, denial, hook } = await setup(t);
  await claim("ann", "port:1");
  const first = await claim("ben", ["port:1", "port:2"], { wait: 0 }, 202);
  assert.match(first.advice, /^You are number 1 in line\. port:1 is claimed by ann \(now\)\. Your place is kept/);
  assert.equal((await claim("cal", "port:1", { wait: 0, note: "tests" }, 202)).place, 2);
  assert.deepEqual(await line(), [["ben", "port:1 port:2", 1], ["cal", "port:1", 2]]);
  assert.match(await box.cli("board"), /## Waiting in line \(2\)\n- \*\*ben\*\* is number 1 for `port:1`, `port:2` \[x\], behind ann/);

  // A free key is refused while someone waits for it, also to a command with a rule or an edit.
  const denied = await claim("cal", "port:2", {}, 409);
  assert.match(denied.advice, /^port:2 goes first to ben, who waits in line \(now\)$/);
  assert.deepEqual(denied.waiting, ["ben"]);
  await hook("SessionStart");
  assert.equal(await denial("vite --port 2"), undefined);

  await release("ann", "port:1");
  assert.deepEqual(await holders(), { "port:1": "ben", "port:2": "ben" });
  assert.match((await mail("ben"))[0], /^Your turn\. You now hold port:1, port:2\. .*roster release --session ben --key port:1 --key port:2$/);
  await box.cli("release", "--session", "ben", "--key", "port:1", "--key", "port:2");
  assert.deepEqual(await holders(), { "port:1": "cal" });
  assert.deepEqual(await line(), []);
});

test("a wait that would close a circle is refused with its names", async (t) => {
  const { claim, release, line, holders } = await setup(t);
  await claim("ann", "port:1");
  await claim("ben", "port:2");
  await claim("cal", "port:3");
  await claim("ann", "port:2", { wait: 0 }, 202);
  await claim("ben", "port:3", { wait: 0 }, 202);
  const r = await claim("cal", "port:1", { wait: 5 }, 409);
  assert.equal(r.advice, "Waiting would never end: cal waits for ann, ann waits for ben, ben waits for cal. Release a claim first");
  assert.deepEqual(r.circle, ["cal", "ann", "ben", "cal"]);
  assert.equal((await line()).length, 2);
  // Cal needs port:4 before it can let go of port:3, so ben's older place for both does not stop it.
  await claim("ben", ["port:3", "port:4"], { wait: 0 }, 202);
  await claim("cal", "port:4");
  await release("cal", "port:3");
  assert.equal((await holders())["port:3"], "ben");
});

test("places survive a crash of the daemon, and a session that is gone loses its place", async (t) => {
  const { box, claim, release, holders, line } = await setup(t);
  await claim("ann", "port:1");
  await claim("ben", "port:1", { wait: 0 }, 202);
  await claim("cal", "port:1", { wait: 0 }, 202);
  await box.crash();
  await box.start();
  assert.deepEqual(await line(), [["ben", "port:1", 1], ["cal", "port:1", 2]]);
  await box.request("/leave", { session: "ben" });
  assert.deepEqual(await line(), [["cal", "port:1", 1]]);
  await release("ann", "port:1");
  await box.crash();
  await box.start();
  assert.deepEqual(await holders(), { "port:1": "cal" });
  assert.deepEqual(await line(), []);
});

test("claim --wait waits through a restart, times out with code 75 and release gives up the place", async (t) => {
  const { box, claim, release, line, command, until } = await setup(t);
  await claim("ann", "port:1");
  const waiting = command("claim", "--session", "ben", "--key", "port:1", "--wait");
  await until(async () => (await line()).length);
  const late = await command("claim", "--session", "cal", "--key", "port:1", "--wait", "0.2").done;
  assert.equal(late.code, 75, late.text);
  assert.match(late.text, /You are number 2 in line/);
  await box.stop();
  await box.start();
  await release("ann", "port:1");
  const { code, text } = await waiting.done;
  assert.equal(code, 0, text);
  assert.equal(JSON.parse(text).granted, true);
  assert.match(await box.cli("release", "--session", "cal", "--key", "port:1"), /given up/);
  assert.deepEqual(await line(), []);
});

test("a killed waiter keeps its place and gets the claim by mail", async (t) => {
  const { claim, release, holders, line, mail, command, until } = await setup(t);
  await claim("ann", "port:1");
  const { child, done } = command("claim", "--session", "ben", "--key", "port:1", "--wait", "60");
  await until(async () => (await line()).length);
  child.kill("SIGKILL");
  await done;
  await release("ann", "port:1");
  assert.deepEqual(await holders(), { "port:1": "ben" });
  await until(async () => (await mail("ben")).length === 1);
});

test("an edit is refused with the command that waits for the file", async (t) => {
  const { box, cwd, hook, hold } = await setup(t);
  const file = join(cwd, "it's here.txt");
  await hold("file:" + file);
  await hook("SessionStart");
  const edit = () => hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: file } });
  const { permissionDecisionReason: reason } = await edit();
  assert.match(reason, /\nTo wait for it, run: roster claim --session \S+ --key 'file:.*it'\\''s here\.txt' --wait$/);
  const [, session] = /--session (\S+)/.exec(reason);
  await box.request("/claim", { session, key: "file:" + file, wait: 0 }, 202);
  await box.request("/release", { session: "peer", key: "file:" + file });
  assert.equal((await edit()).permissionDecision, undefined);
});

test("a wait ending after the last blocker expired returns a grant before the next sweep", async (t) => {
  const { claim, holders } = await setup(t, ["first", "second"], { ROSTER_SWEEP_MS: "60000" });
  await claim("first", "port:1", { ttlMs: 200 });
  const grant = await claim("second", "port:1", { wait: 0.4 });
  assert.equal(grant.granted, true);
  assert.deepEqual(await holders(), { "port:1": "second" });
});

test("sharing a file serves an eligible waiter without an unrelated release", async (t) => {
  const { box, claim, line, mail } = await setup(t);
  const key = "file:/work/report";
  await claim("ann", key);
  await claim("ben", key, { wait: 0 }, 202);
  await box.request("/share", { session: "ann", key, with: "ben", user: "edit together" });
  assert.deepEqual(await line(), []);
  assert.match((await mail("ben")).at(-1), /Your turn/);
});

test("cleanup for an old epoch cannot cancel a later place in line", async (t) => {
  const { box, claim, release, line } = await setup(t);
  const key = "port:2";
  const { epoch } = await claim("ben", key);
  await release("ben", key);
  await claim("ann", key);
  await claim("ben", key, { wait: 0 }, 202);
  await box.request("/release", { session: "ben", key, epoch }, 409);
  assert.deepEqual(await line(), [["ben", key, 1]]);
});

test("giving up a place wakes the waiting request immediately", async (t) => {
  const { box, claim, release } = await setup(t);
  await claim("ann", "port:1");
  await claim("ben", "port:1", { wait: 0 }, 202);
  const waiting = claim("ben", "port:1", { wait: 2 }, 409);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await release("ben", "port:1");
  const answer = await Promise.race([waiting, new Promise((resolve) => setTimeout(resolve, 900, null).unref())]);
  assert.match(answer?.error ?? "still waiting", /given up/);
  assert.deepEqual((await box.request("/board")).waits, []);
});

test("a quiet claim stays automatic after waiting through a restart", async (t) => {
  const { box, claim, release } = await setup(t);
  await claim("ann", "port:1");
  await claim("ben", "port:1", { wait: 0, quiet: true }, 202);
  await box.crash();
  await box.start();
  await release("ann", "port:1");
  const [held] = (await box.request("/board")).claims;
  assert.equal(held.holder, "ben");
  assert.equal(held.auto, true);
});

test("a claim that was waited for comes with the command that ends it", async (t) => {
  const { box, client, denial, hold } = await hosted(t);
  await hold("port:3000");
  const [, session] = /--session (\S+) --key port:3000 --wait$/.exec(await denial("vite --port 3000"));
  const waiting = client.post("/claim", { session, key: "port:3000", wait: 20 });
  await box.request("/release", { session: "peer", key: "port:3000" });
  const advice = "When you are done, run: roster release --session " + session + " --key port:3000";
  assert.equal((await waiting).advice, advice);
  assert.equal((await client.post("/claim", { session, key: "port:3000", wait: 0 })).advice, advice);
});
