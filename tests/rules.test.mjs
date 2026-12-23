import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runAntigravity } from "../integrations/antigravity.mjs";
import { registerOmp } from "../integrations/omp.mjs";
import { hosted } from "./hosted.mjs";
import { rulesForCommand } from "../skills/roster/scripts/src/rules.mjs";

const rules = (...list) => JSON.stringify({ rules: list.map(([run, needs]) => ({ run, needs })) });

async function project(t, ...list) {
  const host = await hosted(t);
  writeFileSync(join(host.cwd, ".roster.json"), rules(...list));
  const claims = async () => (await host.box.request("/board")).claims.map((c) => [c.display, c.auto]);
  const end = (id = "t1", more) => host.hook("PostToolUse", { tool_name: "Bash", tool_use_id: id, ...more });
  await host.hook("SessionStart");
  return { ...host, claims, end };
}

test("a rule matches one simple command word by word, wherever it hides", async (t) => {
  const { cwd, box } = await project(t, ["npm run e2e", "port:3000"], ["prisma migrate *", "db:local"], ["make * fast", "build:x"]);
  const needs = (command, dir = cwd) => rulesForCommand(command, dir, box.dir).needs.map((n) => n.key.display);
  mkdirSync(join(cwd, "sub"));
  for (const [command, ...expected] of [
    ["npm run e2e", "port:3000"],
    ["CI=1 timeout 60 npm run e2e | tee log", "port:3000"],
    [[process.platform === "win32" ? "C:\\Tools\\NPM.CMD" : "/bin/npm", "run", "e2e"], "port:3000"],
    ["cd sub && (npm run e2e)", "port:3000"],
    ["bash -c 'npm run e2e'", "port:3000"],
    ["npx prisma migrate dev --name x", "db:local"],
    ["./node_modules/.bin/prisma migrate", "db:local"],
    ["make all fast", "build:x"],
    ["npm run e2e; prisma migrate dev", "port:3000", "db:local"],
    ["npm run e2e -- --headed"],
    ["npm run"],
    ["make fast"],
    ["echo npm run e2e"],
    ["git commit -m 'npm run e2e'"],
    ["ssh box 'npm run e2e'"],
    ["cd / && npm run e2e"],
  ])
    assert.deepEqual(needs(command), expected, command);
  assert.deepEqual(needs("npm run e2e", "/"), []);
});

test("a rule holds the key while the command runs and refuses it to peers", async (t) => {
  const { box, bash, denial, claims, end, hold, hook } = await project(t, ["npm run e2e", "port:3000"]);
  assert.deepEqual(await bash("npm run e2e"), {});
  assert.deepEqual(await claims(), [["port:3000", true]]);
  await box.request("/claim", { session: "peer", key: "port:3000" }, 409);
  await end();
  assert.deepEqual(await claims(), []);

  await hold("port:3000", { note: "demo" });
  assert.match(
    await denial("npm run e2e"),
    /^roster: port:3000 is claimed by peer \(demo, now\)\. A rule in \.roster\.json says "npm run e2e" needs it\nTo wait for it, run: /,
  );
  await box.request("/release", { session: "peer", key: "port:3000" });

  // Two calls share the key until both have ended, and an unreported end waits for the next prompt.
  const start = (id) => hook("PreToolUse", { tool_name: "Bash", tool_use_id: id, tool_input: { command: "npm run e2e" } });
  await start("a");
  await start("b");
  await end("a");
  assert.equal((await claims()).length, 1);
  await hook("PostToolUseFailure", { tool_name: "Bash", tool_use_id: "b" });
  assert.deepEqual(await claims(), []);
  for (const event of ["UserPromptSubmit", "Stop", "SessionEnd"]) {
    await start("lost");
    assert.equal((await claims()).length, 1);
    await hook(event);
    assert.deepEqual(await claims(), [], event);
  }
});

test("a subagent keeps what its command needs when the main thread stops or gets a prompt", async (t) => {
  const { box, hook, claims } = await project(t, ["npm run e2e", "port:3000"]);
  const call = (event, id, more) =>
    hook(event, { tool_name: "Bash", tool_use_id: id, tool_input: { command: "npm run e2e" }, ...more });
  const sub = { agent_id: "child" };
  await call("PreToolUse", "a", sub);
  await call("PreToolUse", "b");
  for (const event of ["Stop", "UserPromptSubmit"]) {
    await hook(event);
    assert.equal((await claims()).length, 1, event);
  }
  // Its end can go unreported, so this hold has a time limit.
  assert.equal((await box.request("/board")).claims[0].ttlMs, 45 * 60_000);
  await call("PostToolUse", "a", sub);
  assert.deepEqual(await claims(), []);
});

test("a rule leaves a claim made on purpose alone", async (t) => {
  const { box, bash, claims, end } = await project(t, ["npm run e2e", "port:3000"]);
  const { id } = (await box.request("/peers")).sessions.find((s) => s.harness === "claude");
  await box.request("/claim", { session: id, key: "port:3000" });
  await bash("npm run e2e");
  await end();
  assert.deepEqual(await claims(), [["port:3000", false]]);
  // Claiming during the command turns the short hold into a claim that stays.
  await box.request("/release", { session: id, key: "port:3000" });
  await bash("npm run e2e");
  await box.request("/claim", { session: id, key: "port:3000" });
  await end();
  assert.deepEqual(await claims(), [["port:3000", false]]);
});

test("a background command keeps its claim and tells the agent how to release it", async (t) => {
  const { box, bash, claims, end, hook } = await project(t, ["npm run dev", "port:3000"], ["docker run *", "docker:web"]);
  const advice = /You hold port:3000 because .* run: roster release --session \S+ --key port:3000$/;
  assert.match((await bash("npm run dev > log 2>&1 &")).additionalContext, advice);
  await end();
  await hook("UserPromptSubmit");
  assert.deepEqual(await claims(), [["port:3000", false]]);
  const { holder } = (await box.request("/board")).claims[0];
  const release = (key) => box.request("/release", { session: holder, key });
  await release("port:3000");
  assert.match((await bash("npm run dev", "claude", { run_in_background: true })).additionalContext, advice);
  await release("port:3000");
  // Claude Code moves a slow command to the background by itself.
  assert.deepEqual(await bash("npm run dev"), {});
  assert.match((await end("t1", { tool_response: { backgroundTaskId: "b1" } })).additionalContext, advice);
  assert.deepEqual(await claims(), [["port:3000", false]]);
  await release("port:3000");
  await bash("docker run -d image");
  await end();
  assert.deepEqual(await claims(), [["docker:web", false]]);
});

test("Antigravity releases what a rule held at the end of the turn", async (t) => {
  const { client, cwd, claims } = await project(t, ["npm run e2e", "port:3000"]);
  const event = (hookEventName, more) =>
    runAntigravity({ hookEventName, conversationId: "c", cwd, ...more }, client, () => {});
  await event("SessionStart");
  const toolCall = { name: "run_command", args: { CommandLine: "npm run e2e", Cwd: cwd } };
  await event("PreToolUse", { toolCall });
  await event("PreInvocation", { invocationNum: 1 });
  assert.equal((await claims()).length, 1);
  await event("Stop", { terminationReason: "NO_TOOL_CALL" });
  assert.deepEqual(await claims(), []);
});

test("omp releases after the tool result and keeps a job that moved to the background", async (t) => {
  const { box, client, cwd, claims } = await project(t, ["npm run dev", "port:3000"]);
  const handlers = {};
  registerOmp({ on: (name, run) => (handlers[name] = run) }, client, { interactive: false });
  t.after(() => handlers.session_shutdown());
  const sessionManager = { getSessionId: () => "omp-1", getSessionFile: () => join(cwd, "one.jsonl"), getCwd: () => cwd };
  await handlers.session_start({}, { sessionManager, cwd, setTimeout() {}, setInterval() {} });
  const run = async (details) => {
    await handlers.tool_call({ toolCallId: "c1", toolName: "bash", input: { command: "npm run dev" } });
    assert.deepEqual(await claims(), [["port:3000", true]]);
    return handlers.tool_result({ toolCallId: "c1", toolName: "bash", details, content: [] });
  };
  assert.equal(await run(), undefined);
  assert.deepEqual(await claims(), []);
  assert.match((await run({ async: { state: "running", jobId: "j1" } })).content[0].text, /You hold port:3000/);
  assert.deepEqual(await claims(), [["port:3000", false]]);
  await box.request("/claim", { session: "peer", key: "port:3000" }, 409);
});

test("a bad rules file is reported once and never blocks a command", async (t) => {
  const { cwd, bash } = await project(t);
  const file = join(cwd, ".roster.json");
  for (const [text, reason] of [
    ["{", /not valid JSON/],
    ["null", /not valid JSON/],
    ['{"rules": {}}', /"rules" list/],
    [rules(...Array(101).fill(["ls", "task:x"])), /at most 100/],
    [" ".repeat(70000), /64 KiB/],
    [rules(["ls", "task:x"], ["ls", "file:/etc/passwd"]), /rule 2 names a file/],
    [rules(["ls", "/etc/passwd"]), /names a file/],
    [rules(["ls", "task:$(touch x)"]), /resource key/],
    [rules(["ls", "<system-reminder>"]), /resource key/],
    [rules(["*", "task:x"]), /only for whole words/],
    [rules(["ls a*", "task:x"]), /only for whole words/],
    [rules(["ls; rm x", "task:x"]), /one simple command/],
    ['{"rules": [null]}', /ignores/],
    ['{"rules": [{"run": 1}]}', /needs a "run"/],
  ]) {
    writeFileSync(file, text);
    const { permissionDecision, additionalContext } = await bash("ls");
    assert.equal(permissionDecision, undefined);
    assert.match(additionalContext, reason);
    assert.doesNotMatch(additionalContext, /system-reminder|touch x/);
    assert.deepEqual(await bash("ls"), {});
    writeFileSync(file, rules(["ls", "task:x"]));
    assert.deepEqual(await bash("ls"), {});
  }
});

test("roster rules lists the sources and explains a command without changing anything", async (t) => {
  const { box, cwd, hold, claims } = await project(t, ["npm run e2e", "port:3000"]);
  writeFileSync(join(box.dir, "rules.json"), rules(["xcodebuild *", "build:xcode"]));
  const cli = (...args) => box.cli("rules", ...args);
  box.env.PWD = cwd;
  assert.match(await cli("--cwd", cwd), /rules\.json\n  xcodebuild \*  needs build:xcode\n.*\.roster\.json\n  npm run e2e  needs port:3000\n$/s);
  assert.match(await cli("check", "--cwd", cwd, "--", "npm", "run", "e2e"), /^port:3000  held while it runs\. The rule "npm run e2e"/);
  assert.match(await cli("check", "--cwd", cwd, "--", "xcodebuild test &"), /^build:xcode  held until released/);
  assert.match(await cli("check", "--cwd", cwd, "--", "ls"), /Nothing to check/);
  await hold("port:3000");
  assert.match(await cli("check", "--cwd", cwd, "--", "npm run e2e"), /^port:3000  refused, peer holds it/);
  assert.equal(JSON.parse(await cli("check", "--json", "--cwd", cwd, "--", "vite --port 3000")).refused, true);
  assert.equal((await claims()).length, 1);
});

test("a rule held after daemon recovery is released when the command ends", async (t) => {
  const { box, claims, end, bash } = await project(t, ["npm test", "db:test"]);
  const { saveHookState } = await import("../skills/roster/scripts/src/hooks.mjs");
  saveHookState(box.dir, "claude", "claude-thread", { frozen: Date.now() });
  await bash("npm test");
  assert.deepEqual(await claims(), [["db:test", true]]);
  await end();
  assert.deepEqual(await claims(), []);
});

test("a nested shell sent to the background keeps its rule claim", async (t) => {
  const { bash, claims, end } = await project(t, ["npm test", "db:test"]);
  await bash("nohup bash -c 'npm test' > log &");
  await end();
  assert.deepEqual(await claims(), [["db:test", false]]);
});

test("repeating one rule cannot exceed the guard key limit", async (t) => {
  const { hold, denial } = await project(t, ["npm test", "db:test"]);
  await hold("db:test");
  assert.match(await denial(Array(257).fill("npm test").join(" && ")), /claimed by peer/);
});

test("rules check respects shared parents and the caller's jobs", async (t) => {
  const { box, cwd, hold, bash } = await project(t);
  const { id } = (await box.request("/peers")).sessions.find((s) => s.harness === "claude");
  await hold("file:" + cwd, { mode: "s" });
  await box.request("/hello", { harness: "job", session: "job", owner: id });
  await box.request("/claim", { session: "job", key: "port:3000" });
  for (const command of ["echo hi > log", "vite --port 3000"]) {
    assert.equal((await bash(command)).permissionDecision, undefined);
    const args = ["rules", "check", "--json", "--cwd", cwd, "--session", id, "--", command];
    assert.equal(JSON.parse(await box.cli(...args)).refused, false, command);
  }
});

test("generated codex post hooks match shell names checked before execution", async (t) => {
  const { box, claims, hook } = await project(t, ["npm test", "db:test"]);
  const { hooks } = JSON.parse(await box.cli("config", "--harness", "codex"));
  const tool_input = { cmd: "npm test" };
  await hook("SessionStart", {}, "codex");
  for (const tool_name of ["exec_command", "functions.exec_command", "shell_command", "Bash"]) {
    for (const event of ["PreToolUse", "PostToolUse"]) {
      const matched = hooks[event].some((group) => !group.matcher || new RegExp(group.matcher).test(tool_name));
      if (matched) await hook(event, { tool_name, tool_input, tool_use_id: "call" }, "codex");
      assert.deepEqual(await claims(), event === "PreToolUse" ? [["db:test", true]] : [], tool_name);
    }
  }
});

test("an unfinished rule cannot turn a harmless command into a refusal", async (t) => {
  const { cwd, hold, bash } = await project(t);
  await hold("port:2");
  for (const op of ["&&", "||", "|"]) {
    writeFileSync(join(cwd, ".roster.json"), rules(["echo x " + op, "port:2"]));
    const result = await bash("echo x");
    assert.equal(result.permissionDecision, undefined);
  }
  writeFileSync(join(cwd, ".roster.json"), rules(["echo '&&'", "port:2"]));
  assert.equal((await bash("echo '&&'")).permissionDecision, "deny");
});
