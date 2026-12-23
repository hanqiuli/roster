import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, RosterError } from "./src/client.mjs";

async function register(post, agents) {
  if (agents === 2) {
    const editor = await post("/hello", { harness: "editor", hsid: "window-1", pid: process.pid });
    const tester = await post("/hello", { harness: "ci", hsid: "job-2", pid: process.pid });
    return [editor.session, tester.session];
  }
  const hsids = Array.from({ length: agents }, (_, i) => "worker-" + i);
  // Allow startup plus time to register and persist each worker in this single request.
  const timeout = 6500 + 2 * agents;
  const { workers } = await post("/hello/batch", { harness: "demo", team: "build", hsids }, { timeout });
  return workers.map((w) => w.session);
}

export async function handoff(agents = 2) {
  const dir = await mkdtemp(join(tmpdir(), "roster-demo-"));
  const { post, get } = createClient({ dir });
  const key = "build:ui/release";

  try {
    const names = await register(post, agents);
    const unique = new Set(names).size;
    assert.equal(unique, agents);
    const editor = names[0];
    const tester = names.at(-1);
    const claim = await post("/claim", { session: editor, key: "build:ui" });
    await assert.rejects(
      post("/claim", { session: tester, key }),
      (error) => error instanceof RosterError && error.status === 409 && error.data.conflicts[0].holder === editor,
    );

    await post("/release", { session: editor, key: "build:ui", epoch: claim.epoch });
    const { id } = await post("/dispatch", {
      session: editor,
      to: tester,
      title: "Check UI",
      body: "Verify the release build.",
    });
    const inbox = await get("/mail", { session: tester });
    assert.equal(inbox.dispatches[0].id, id);
    await post("/ack", { session: tester, dispatchIds: [id] });
    await post("/dispatch/accept", { session: tester, id });

    const next = await post("/claim", { session: tester, key });
    assert(next.epoch > claim.epoch);
    await post("/release", { session: tester, key, epoch: next.epoch });
    await post("/dispatch/done", { session: tester, id, note: "Verified the handoff" });
    const { messages } = await get("/mail", { session: editor });
    assert.equal(messages[0].dispatchId, id);
    assert.match(messages[0].body, /Verified the handoff/);
    return { ok: true, agents, unique, editor, tester, key, dispatch: id, result: messages[0].body };
  } finally {
    try {
      await createClient({ dir, autoStart: false }).post("/shutdown");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
    }
  }
}

export function summary({ agents, unique, editor, tester, result }) {
  const lines = [editor + " holds the UI build", tester + " waits for the editor", result];
  if (agents > 2) lines.unshift(unique + " distinct usernames for " + agents + " simulated agents");
  return lines.join("\n");
}
