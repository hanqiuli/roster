import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { runAntigravity } from "../integrations/antigravity.mjs";
import { runHook } from "../skills/roster/scripts/src/hooks.mjs";
import { sandbox } from "./sandbox.mjs";

async function hosted(t) {
  const box = sandbox();
  t.after(box.close);
  await box.start();
  await box.request("/hello", { session: "peer" });
  const client = createClient({ dir: box.dir, autoStart: false });
  const hook = async (harness, event, details = {}) => {
    const replies = [];
    const payload = { hook_event_name: event, session_id: harness + "-thread", cwd: box.dir, ...details };
    await runHook(harness, payload, client, (reply) => replies.push(reply));
    return replies;
  };
  const decision = async (...args) => (await hook(...args))[0]?.hookSpecificOutput.permissionDecision;
  const claims = async () => (await box.request("/board")).claims.map((c) => [c.display, c.holder]);
  return { box, client, hook, decision, claims };
}

// Payload shape recorded from Codex 0.177.4.
test("a Codex patch is guarded when the host sends it as a command", async (t) => {
  const { box, hook, decision, claims } = await hosted(t);
  await box.request("/claim", { session: "peer", key: "file:" + join(box.dir, "held.txt") });
  const patch = (file) => ({
    tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: " + file + "\n@@\n-a\n+b\n*** End Patch" },
  });
  await hook("codex", "SessionStart");
  assert.equal(await decision("codex", "PreToolUse", patch("held.txt")), "deny");
  assert.equal(await decision("codex", "PreToolUse", patch("free.txt")), undefined);
  assert.ok((await claims()).some(([file, holder]) => file === join(box.dir, "free.txt") && holder !== "peer"));
});

// Claude Code 2.1.356 and Codex 0.177.4 send the parent's session_id plus the child's agent_id.
test("a subagent edit is checked and claimed under its parent session", async (t) => {
  const { box, hook, decision, claims } = await hosted(t);
  await box.request("/claim", { session: "peer", key: "file:" + join(box.dir, "held.txt") });
  const child = (file) => ({ agent_id: "child", tool_name: "Write", tool_input: { file_path: file } });
  for (const harness of ["claude", "codex"]) {
    await hook(harness, "SessionStart");
    const { sessions } = await box.request("/peers");
    const parent = sessions.find((s) => s.harness === harness).id;
    assert.equal(await decision(harness, "PreToolUse", child("held.txt")), "deny");
    assert.equal(await decision(harness, "PreToolUse", child(harness + ".txt")), undefined);
    assert.ok((await claims()).some(([f, who]) => f === join(box.dir, harness + ".txt") && who === parent));
    // Mail belongs to the main thread. A child must not consume it or end the parent's turn.
    await box.request("/post", { session: "peer", to: parent, body: "for the main thread" });
    for (const event of ["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SessionEnd"])
      assert.deepEqual(await hook(harness, event, child(harness + ".txt")), [], event);
    assert.equal((await box.request("/mail?session=" + parent)).messages.length, 1);
    assert.equal((await box.request("/peers")).sessions.length, sessions.length);
  }
});

// Antigravity numbers the model calls of a turn from 0 and leaves a zero out of its JSON.
test("Antigravity repeats an unaccepted dispatch once per turn, not on the next model call", async (t) => {
  const { box, client } = await hosted(t);
  const event = async (hookEventName, details) => {
    const replies = [];
    await runAntigravity({ hookEventName, conversationId: "c", cwd: box.dir, ...details }, client, (r) =>
      replies.push(r),
    );
    return JSON.stringify(replies);
  };
  await event("SessionStart");
  const to = (await box.request("/peers")).sessions.find((s) => s.harness === "agy").id;
  await box.request("/dispatch", { session: "peer", to, title: "Review", body: "BODY-OF-TASK" });
  const shown = [];
  for (let turn = 0; turn < 2; turn++) {
    for (const invocationNum of [undefined, 1, 2])
      shown.push((await event("PreInvocation", { invocationNum })).includes("BODY-OF-TASK"));
    await event("Stop", { terminationReason: "NO_TOOL_CALL" });
  }
  assert.deepEqual(shown, [true, false, false, true, false, false]);
});

test("warnings from parallel Antigravity tool calls all reach the next model call", async (t) => {
  const { box, client } = await hosted(t);
  const event = async (hookEventName, details) => {
    const replies = [];
    const payload = { hookEventName, conversationId: "c", cwd: box.dir, ...details };
    await runAntigravity(payload, client, (reply) => replies.push(reply));
    return JSON.stringify(replies);
  };
  await event("SessionStart");
  const hosts = ["one", "two", "three", "four"];
  for (const host of hosts) await box.request("/touch", { session: "peer", keys: ["pod:" + host] });
  const call = (host) => ({ toolCall: { name: "run_command", args: { CommandLine: "ssh " + host + " ls" } } });
  await Promise.all(hosts.map((host) => event("PreToolUse", call(host))));
  const next = await event("PreInvocation", { invocationNum: 1 });
  assert.deepEqual(hosts.filter((host) => next.includes(host)), hosts);
  assert.equal((await event("PreInvocation", { invocationNum: 2 })).includes("one"), false);
});
