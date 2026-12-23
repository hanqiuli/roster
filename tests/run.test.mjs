import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { GATE } from "../skills/roster/scripts/src/run.mjs";
import { hosted } from "./hosted.mjs";
import { root } from "./sandbox.mjs";

const posix = { skip: process.platform === "win32" && "Signals and shells of Unix" };

async function setup(t) {
  const host = await hosted(t);
  const { box } = host;
  await box.request("/hello", { session: "ann" });
  const started = [];
  t.after(() => {
    for (const child of started) child.kill("SIGKILL");
  });
  // Runs a job for ann. The command writes its own process ID first.
  const run = (options, script, launcher = [process.execPath]) => {
    const words = [join(root, "roster.mjs"), "run", ...options, "--", "sh", "-c", "echo $$ > pid; " + script];
    const env = { ...box.env, ROSTER_SESSION: "ann" };
    const child = spawn(launcher[0], [...launcher.slice(1), ...words], { cwd: box.dir, env });
    started.push(child);
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (text += chunk));
    return { child, done: once(child, "close").then(([code, signal]) => ({ code, signal, text })) };
  };
  const claims = async () => (await box.request("/board")).claims;
  const until = async (check) => {
    for (let i = 0; i < 200; i++) {
      const value = await check();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail("Timed out waiting for " + check);
  };
  const pid = () => until(() => existsSync(join(box.dir, "pid")) && Number(readFileSync(join(box.dir, "pid"), "utf8")));
  const reasons = async () =>
    (await box.request("/events")).events.filter((e) => e.kind === "released").map((e) => e.body.replace(/-\d+,/, "-N,"));
  return { ...host, run, claims, until, pid, reasons };
}

test("a job holds its claims, passes output and exit code, and says how it ended", posix, async (t) => {
  const { box, run, claims, pid, reasons } = await setup(t);
  const job = run(["--key", "port:3000", "--key", "db:local", "--note", "demo"], 'read line; echo "$line"; echo err >&2; exit 7');
  const real = await pid();
  const [claim, other] = await claims();
  assert.equal(other.display, "db:local");
  assert.match(claim.holder, /^job-sh-\d+$/);
  assert.equal(claim.owner, "ann");
  const session = (await box.request("/peers")).sessions.find((s) => s.id === claim.holder);
  assert.equal(session.pid, real);
  const denied = await box.request("/claim", { session: "peer", key: "port:3000" }, 409);
  assert.match(denied.advice, /^port:3000 is claimed by job-sh-\d+, a job of ann \(demo, now\)$/);
  assert.match(await box.cli("board"), /`port:3000` \[x\] to \*\*job-sh-\d+\*\*, a job of \*\*ann\*\*,/);
  job.child.stdin.end("out\n");
  const { code, text } = await job.done;
  assert.equal(code, 7);
  assert.deepEqual(text.split("\n").sort(), ["", "err", "out"]);
  assert.deepEqual(await claims(), []);
  const releases = await reasons();
  assert.equal(releases.length, 2);
  assert.match(releases[0], /^Claim port:3000 released by job-sh-N, exit 7 after \d+s$/);
  assert.match(releases[1], /^Claim db:local released by job-sh-N, exit 7 after \d+s$/);
});

test("a job that cannot have its claims does not start, or waits its turn", posix, async (t) => {
  const { box, run, claims, until } = await setup(t);
  await box.request("/claim", { session: "peer", key: "port:3000", note: "demo" });
  const denied = await run(["--key", "port:3000"], "exit 0").done;
  assert.equal(denied.code, 75);
  assert.equal(denied.text, "roster: not started. port:3000 is claimed by peer (demo, now). Add --wait to stand in line\n");
  assert.equal((await run(["--key", "port:3000", "--wait", "0.2"], "exit 0").done).code, 75);
  assert.equal(existsSync(join(box.dir, "pid")), false);
  assert.deepEqual((await box.request("/board")).waits, []);
  const job = run(["--key", "port:3000", "--wait"], "exit 4");
  await until(async () => (await box.request("/board")).waits.length);
  await box.request("/release", { session: "peer", key: "port:3000" });
  const { code, text } = await job.done;
  assert.equal(code, 4);
  assert.match(text, /^roster: number 1 in line\. port:3000 is claimed by peer/);
  assert.deepEqual(await claims(), []);
  assert.equal((await run(["--key", "port:3000"], "exec no-such-command").done).code, 127);
});

test("the claim outlives a killed agent and a killed wrapper, and ends with the command", posix, async (t) => {
  const { box, run, claims, until, pid, reasons } = await setup(t);
  const agent = spawn("sleep", ["30"]);
  await box.request("/beat", { session: "ann", pid: agent.pid });
  const { child } = run(["--key", "gpu:localhost:0"], "exec sleep 30");
  const job = await pid();
  t.after(() => {
    try {
      process.kill(job, "SIGKILL");
    } catch {}
  });
  const [{ holder }] = await claims();

  agent.kill("SIGKILL");
  await once(agent, "exit");
  await box.request("/sweep", {});
  assert.deepEqual((await claims()).map((c) => c.holder), [holder]);
  child.kill("SIGKILL");
  await once(child, "exit");
  await box.request("/sweep", {});
  assert.deepEqual((await claims()).map((c) => c.holder), [holder]);
  await box.request("/claim", { session: "peer", key: "gpu:localhost:0" }, 409);

  process.kill(job, "SIGKILL");
  await until(async () => {
    await box.request("/sweep", {});
    return !(await claims()).length;
  });
  assert.match((await reasons())[0], /holder job-sh-\d+ exited/);
});

test("a job stopped by a signal reports it, and signals to the wrapper reach the job", posix, async (t) => {
  const { run, pid, reasons } = await setup(t);
  const killed = run(["--key", "port:1"], "exec sleep 30");
  process.kill(await pid(), "SIGKILL");
  assert.equal((await killed.done).code, 137);
  assert.match((await reasons())[0], /released by job-sh-N, stopped by SIGKILL after \d+s$/);
  const asked = run(["--key", "port:1"], "trap 'echo bye; exit 9' TERM; echo ready; while :; do sleep 0.05; done");
  await once(asked.child.stdout, "data");
  asked.child.kill("SIGTERM");
  const { code, text } = await asked.done;
  assert.equal(code, 9);
  assert.match(text, /bye/);
});

test("nohup before roster run also protects the command", posix, async (t) => {
  const { run } = await setup(t);
  const env = ["env", "_=/usr/bin/nohup", "nohup", process.execPath];
  const job = run(["--key", "port:1"], "echo ready; sleep 0.5; exit 3", env);
  await once(job.child.stdout, "data");
  job.child.kill("SIGHUP");
  assert.equal((await job.done).code, 3);
});

test("the command never starts when the wrapper dies before it holds the claim", posix, () => {
  const { status, stdout } = spawnSync("/bin/sh", ["-c", "exec 3</dev/null; " + GATE, "sh", "echo", "ran"], {
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(status, 125);
  assert.equal(stdout, "");
});

test("a session and its job do not block each other, two of its jobs do", posix, async (t) => {
  const { box, run, claims, pid, client, cwd } = await setup(t);
  const job = run(["--key", "port:3000", "--key", "file:" + join(cwd, "log")], "exec sleep 30");
  await pid();
  const guard = await client.post("/guard", {
    session: "ann",
    files: ["file:" + join(cwd, "log")],
    check: ["port:3000"],
  });
  assert.match(guard.warn.join("\n"), /log` is claimed by job-sh-\d+\nport:3000 is in use by job-sh-\d+, a job you started/);
  const second = await run(["--key", "port:3000"], "exit 0").done;
  assert.equal(second.code, 75);
  assert.match(second.text, /claimed by job-sh-\d+, a job of ann/);
  // The session that started it can release its claim on purpose.
  await box.request("/release", { session: "ann", key: "port:3000" });
  assert.equal((await claims()).some((c) => c.display === "port:3000"), false);
  job.child.kill("SIGTERM");
  assert.equal((await job.done).code, 143);
});

test("a circle through a waiting job is refused, and a running job is no reason to skip the line", posix, async (t) => {
  const { box, run, until } = await setup(t);
  const claim = (session, key, wait, status) => box.request("/claim", { session, key, wait }, status);
  await claim("ann", "port:1");
  await claim("peer", "port:2");
  const job = run(["--key", "port:2", "--wait"], "exit 0");
  await until(async () => (await box.request("/board")).waits.length);
  const refused = await claim("peer", "port:1", 0, 409);
  assert.deepEqual(refused.circle, ["peer", "ann", "peer"]);
  await box.request("/release", { session: "peer", key: "port:2" });
  assert.equal((await job.done).code, 0);

  const running = run(["--key", "port:5"], "exec sleep 30");
  await until(async () => (await box.request("/board")).claims.some((c) => c.display === "port:5"));
  await claim("peer", "port:5", 0, 202);
  const next = run(["--key", "port:5", "--wait"], "exit 0");
  await until(async () => (await box.request("/board")).waits.length === 2);
  assert.deepEqual((await box.request("/board")).waits.map((w) => w.place), [1, 2]);
  running.child.kill("SIGTERM");
  next.child.kill("SIGKILL");
  await running.done;
});

test("run needs a key and a command after --", async (t) => {
  const { box } = await setup(t);
  for (const args of [["--key", "port:1"], ["--key", "port:1", "ls"], ["--", "ls"], ["--key", "port:1", "--mode", "z", "--", "ls"]])
    await assert.rejects(box.cli("run", ...args), (error) => error.code === 2, args.join(" "));
});

test("run starts the command in the requested working directory", async (t) => {
  const { box, cwd } = await setup(t);
  const command = [process.execPath, "-e", "console.log(process.cwd())"];
  const out = await box.cli("run", "--key", "task:work", "--cwd", cwd, "--", ...command);
  assert.equal(out.trim(), realpathSync(cwd));
});

test("a backward clock change cannot extend a short job wait", async () => {
  const { claimInLine } = await import("../skills/roster/scripts/src/run.mjs");
  const clock = Date.now;
  const waits = [];
  async function post(route, body) {
    waits.push(body.wait);
    Date.now = () => clock() - 3600000;
    return { granted: waits.length > 1 };
  }
  try {
    await claimInLine({ post }, { key: "task:test" }, 3, () => {});
    assert(waits[1] <= 3, "requested " + waits[1] + " seconds");
  } finally {
    Date.now = clock;
  }
});

test("a waiting job reports a storage error instead of retrying it", async () => {
  const { claimInLine } = await import("../skills/roster/scripts/src/run.mjs");
  let tries = 0;
  async function post() {
    if (++tries === 1) throw Object.assign(new Error("Storage error. Stop the daemon."), { status: 503 });
    return { granted: true };
  }
  await assert.rejects(claimInLine({ post }, { key: "task:test" }, 10, () => {}), /Storage error/);
  assert.equal(tries, 1);
});
