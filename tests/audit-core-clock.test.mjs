import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { sandbox } from "./sandbox.mjs";

// The daemon reads its clock through a file, so a test can move it without waiting.
async function clocked(t, settings) {
  const s = sandbox(undefined, settings);
  t.after(() => s.close());
  const offset = join(s.dir, "offset");
  const file = join(s.dir, "clock.mjs");
  const set = (ms) => writeFileSync(offset, String(ms));
  set(0);
  writeFileSync(
    file,
    'import { readFileSync } from "node:fs";\nconst real = Date.now;\n' +
      "Date.now = () => real() + Number(readFileSync(" + JSON.stringify(offset) + ', "utf8"));\n',
  );
  await s.start(["--import", pathToFileURL(file).href]);
  for (const session of ["boss", "worker"]) await s.request("/hello", { session });
  return { request: s.request, set };
}

test("a night asleep does not end a manual session, silence while awake does", async (t) => {
  const { request, set } = await clocked(t, { ROSTER_ORPHAN_TTL_MS: "60000", ROSTER_SWEEP_MS: "60000" });
  const draft = { session: "worker", key: "task:draft" };
  await request("/claim", draft);
  set(8 * 3_600_000);
  await request("/sweep", {});
  await request("/claim", { ...draft, session: "boss" }, 409);
  set(8 * 3_600_000 + 61_000);
  await request("/beat", { session: "boss" });
  await request("/sweep", {});
  await request("/claim", { ...draft, session: "boss" });
});

test("a clock set back an hour neither drops repeated mail nor blocks posting", async (t) => {
  const { request, set } = await clocked(t, { ROSTER_POST_BUDGET: "5" });
  const note = { session: "boss", to: "worker", body: "Status?" };
  await request("/post", note);
  set(-3_600_000);
  assert.equal((await request("/post", note)).deduped, undefined);
  for (let i = 0; i < 4; i++) await request("/post", { ...note, body: "Note " + i });
  await request("/post", { ...note, body: "Over budget" }, 429);
  set(-3_600_000 + 61_000);
  await request("/post", { ...note, body: "Next minute" });
});
