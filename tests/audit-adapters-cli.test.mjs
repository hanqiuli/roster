import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { saveHookState } from "../skills/roster/scripts/src/hooks.mjs";
import { root, sandbox } from "./sandbox.mjs";

function run(box, args, { input = "", env = {} } = {}) {
  const result = spawnSync(process.execPath, [join(root, "roster.mjs"), ...args], {
    cwd: box.dir,
    env: { ...box.env, ...env },
    encoding: "utf8",
    timeout: 20_000,
    input,
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test("strict mode never blocks a prompt or a stop when roster is unavailable", (t) => {
  const box = sandbox();
  t.after(box.close);
  writeFileSync(join(box.dir, "daemon.json"), "{}");
  const env = { ROSTER_STRICT: "1" };
  const hook = (harness, event, extra) =>
    run(box, ["hook", "--harness", harness], {
      env,
      input: JSON.stringify({ hook_event_name: event, session_id: "s", cwd: box.dir, ...extra }),
    });
  for (const harness of ["claude", "codex"]) {
    // Hosts read exit code 2 as a refusal. Codex then repeats its turn without end.
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"]) {
      // SessionEnd only contacts the daemon if there is a session to leave.
      if (event === "SessionEnd") saveHookState(box.dir, harness, "s", { session: "worker" });
      const { code, out, err } = hook(harness, event);
      assert.deepEqual([code, out], [0, ""], harness + " " + event);
      assert.match(err, /Roster hook: Unrecognized daemon/, harness + " " + event);
    }
    const write = hook(harness, "PreToolUse", { tool_name: "Write", tool_input: { file_path: "a" } });
    assert.equal(JSON.parse(write.out).hookSpecificOutput.permissionDecision, "deny");
  }
});

test("an unknown dispatch status is an error, not an empty list", async (t) => {
  const box = sandbox();
  t.after(() => box.close());
  await box.start();
  await box.request("/hello", { session: "worker" });
  const list = (status) => run(box, ["dispatches", "--session", "worker", "--status", status]);
  const bad = await list("pending");
  assert.equal(bad.code, 2);
  assert.match(bad.err, /queued, delivered, accepted, done or failed/);
  assert.equal((await list("queued")).code, 0);
});

test("a request that an older daemon refuses says how to update that daemon", async (t) => {
  const box = sandbox();
  let running = "1.2.0";
  const server = createServer((req, res) => {
    const known = req.url === "/healthz";
    res.writeHead(known ? 200 : 400, { "content-type": "application/json" });
    res.end(JSON.stringify(known ? { ok: true, version: running } : { code: 400, error: "Invalid key" }));
  }).listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    return box.close();
  });
  await once(server, "listening");
  const pointer = { port: server.address().port, token: "a".repeat(64) };
  writeFileSync(join(box.dir, "daemon.json"), JSON.stringify(pointer));
  const stderr = () =>
    box.cli("claim", "--session", "worker", "--key", "port:3000", "--wait", "1", "--dir", box.dir).then(assert.fail, (e) => e.stderr);
  assert.match(await stderr(), /still runs version 1\.2\.0\. .+ run: roster daemon restart --dir '.+'/);
  running = "99.0.0";
  assert.equal(await stderr(), "");
});
