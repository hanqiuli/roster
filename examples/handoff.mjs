import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, RosterError } from "@hanqiuli/roster";

const dir = await mkdtemp(join(tmpdir(), "roster-demo-"));
const { post, get } = createClient({ dir });
const key = "build:ui/release";

try {
  const editor = (await post("/hello", { harness: "editor", hsid: "window-1", pid: process.pid })).session;
  const tester = (await post("/hello", { harness: "ci", hsid: "job-2", pid: process.pid })).session;
  const claim = await post("/claim", { session: editor, key: "build:ui" });
  console.log(editor, "holds the UI build");

  await assert.rejects(
    post("/claim", { session: tester, key }),
    (error) => error instanceof RosterError && error.status === 409 && error.data.conflicts[0].holder === editor,
  );
  console.log(tester, "waits for the editor");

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
  console.log((await get("/mail", { session: editor })).messages[0].body);
} finally {
  await post("/shutdown");
  // Windows may hold the daemon's directory briefly after the final response.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
}
