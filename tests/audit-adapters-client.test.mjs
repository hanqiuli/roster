import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "../skills/roster/scripts/src/client.mjs";
import { sandbox } from "./sandbox.mjs";

test("a daemon that cannot start is reported at once instead of stalling every tool call", async (t) => {
  const box = sandbox();
  t.after(box.close);
  chmodSync(box.dir, 0o700);
  writeFileSync(join(box.dir, "state.json"), "{broken");
  const client = createClient({ dir: box.dir });
  const started = performance.now();
  await assert.rejects(client.get("/peers"), /Daemon failed to start/);
  assert.ok(performance.now() - started < 2500, "took " + Math.round(performance.now() - started) + " ms");
});
