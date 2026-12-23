import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { root, sandbox } from "./sandbox.mjs";

const unix = { skip: process.platform === "win32" };

// The shell turns into sleep, which never collects its child. The child stays a zombie after it exits.
async function orphanage(t, env, command) {
  const parent = spawn("sh", ["-c", command + " & echo $!; exec sleep 30"], {
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => parent.kill("SIGKILL"));
  const [line] = await once(parent.stdout, "data");
  return Number(String(line));
}

test("an exited agent that nobody has reaped gives up its claims", unix, async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  const pid = await orphanage(t, s.env, "sleep 0.05");
  await pause(300);
  await s.request("/hello", { session: "dead", pid });
  await s.request("/hello", { session: "next" });
  await s.request("/claim", { session: "dead", key: "task:build" });
  await s.request("/sweep", {});
  await s.request("/claim", { session: "next", key: "task:build" });
});

test("a killed daemon that nobody has reaped does not lock the profile", unix, async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const daemon = '"' + process.execPath + '" "' + join(root, "rosterd.mjs") + '" >/dev/null 2>&1';
  const pid = await orphanage(t, s.env, "exec " + daemon);
  for (let i = 0; i < 200; i++) {
    try {
      if (s.pointer().pid === pid) break;
    } catch {}
    await pause(20);
  }
  process.kill(pid, "SIGKILL");
  await pause(50);
  await s.start();
  assert.notEqual(s.pointer().pid, pid);
});

test("a daemon that may not run ps still notices an exited agent", unix, async (t) => {
  const s = sandbox(undefined, { PATH: "/nonexistent" });
  t.after(() => s.close());
  await s.start();
  const agents = [spawn("/bin/sleep", ["30"]), spawn("/bin/sleep", ["30"])];
  t.after(() => agents.forEach((agent) => agent.kill("SIGKILL")));
  for (const [i, { pid }] of agents.entries()) {
    await s.request("/hello", { session: "agent-" + i, pid });
    await s.request("/claim", { session: "agent-" + i, key: "task:" + i });
  }
  agents[0].kill("SIGKILL");
  await once(agents[0], "exit");
  await s.request("/sweep", {});
  assert.deepEqual((await s.request("/board")).claims.map((c) => c.holder), ["agent-1"]);
});
