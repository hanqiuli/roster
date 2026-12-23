import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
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
