import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, realpathSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { sandbox, root } from "./sandbox.mjs";

test(
  "a discovered daemon can handle SIGTERM even while its readiness log is blocked",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const s = sandbox();
    t.after(() => s.close());
    const slowLog = join(s.dir, "slow-log.mjs");
    writeFileSync(
      slowLog,
      "console.log = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);",
    );
    await s.start(["--import", pathToFileURL(slowLog).href]);
    await s.stop();
    assert(!existsSync(join(s.dir, "daemon.json")));
    assert(!existsSync(join(s.dir, "daemon.lock")));
  },
);

test("the profile can start when another program has its old fixed port", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const dir = realpathSync(s.dir);
  const identity = process.platform === "win32" ? dir.toLowerCase() : dir;
  const port = 12000 + (createHash("sha256").update(identity).digest().readUInt32BE() % 36000);
  const occupied = createServer();
  await new Promise((resolve, reject) => {
    occupied.once("error", (e) => {
      if (["EACCES", "EADDRINUSE"].includes(e.code)) resolve();
      else reject(e);
    });
    occupied.listen(port, "127.0.0.1", resolve);
  });
  if (occupied.listening) t.after(() => occupied.close());
  const next = await s.start();
  assert.notEqual(next.port, port);
  assert.equal((await s.request("/healthz")).pid, next.pid);
});

test("concurrent daemons cannot load one profile and a crash releases the stale owner", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const initial = await s.start();
  const lock = join(s.dir, "daemon.lock");
  const file = join(s.dir, "state.json");
  const before = readFileSync(file);
  const duplicate = () =>
    promisify(execFile)(process.execPath, [join(root, "rosterd.mjs")], {
      cwd: s.dir,
      env: s.env,
      timeout: 5000,
    });
  await Promise.all(Array.from({ length: 3 }, () => assert.rejects(duplicate(), /Profile is already running/)));
  assert.deepEqual(readFileSync(file), before);
  assert.equal((await s.request("/healthz")).pid, initial.pid);
  assert.deepEqual(readdirSync(lock), [initial.lock]);
  await s.crash();
  const restarted = await s.start();
  assert.notEqual(restarted.lock, initial.lock);
  assert.deepEqual(readdirSync(lock), [restarted.lock]);
  await s.stop();
  assert(!existsSync(lock));
  assert(!readdirSync(s.dir).some((name) => name.startsWith(".startup-")));
});
