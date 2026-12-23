import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { runHook } from "../skills/roster/scripts/src/hooks.mjs";
import { sandbox } from "./sandbox.mjs";

// A daemon, a peer that can hold things, and an agent whose hooks run in a repository.
export async function hosted(t, extra) {
  const box = sandbox(undefined, extra);
  t.after(box.close);
  await box.start();
  await box.request("/hello", { session: "peer" });
  const client = createClient({ dir: box.dir, autoStart: false });
  const cwd = join(box.dir, "work");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const hook = async (event, details = {}, harness = "claude") => {
    const replies = [];
    const payload = { hook_event_name: event, session_id: harness + "-thread", cwd, ...details };
    await runHook(harness, payload, client, (reply) => replies.push(reply));
    return replies[0]?.hookSpecificOutput ?? {};
  };
  const bash = (command, harness, more) =>
    hook("PreToolUse", { tool_name: "Bash", tool_use_id: "t1", tool_input: { command, ...more } }, harness);
  const denial = async (...args) => (await bash(...args)).permissionDecisionReason;
  const hold = (key, more) => box.request("/claim", { session: "peer", key, ...more });
  return { box, client, cwd, hook, bash, denial, hold };
}
