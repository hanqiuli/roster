import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { normKey } from "../skills/roster/scripts/src/claims.mjs";
import { sandbox } from "./sandbox.mjs";

async function pair(t) {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  for (const session of ["first", "second"]) await s.request("/hello", { session });
  return s;
}

test("a bare absolute path names the file, so it blocks another session's edit", async (t) => {
  assert.deepEqual(normKey("/work/app.js"), normKey("file:/work/app.js"));
  assert.deepEqual(normKey("~/app.js"), normKey("file:" + homedir() + "/app.js"));
  assert.equal(normKey("work/app.js").display, "task:work/app.js");
  assert.equal(normKey("/"), null);
  const { request } = await pair(t);
  await request("/claim", { session: "first", key: "/work/app.js" });
  await request("/guard", { session: "second", files: ["file:/work/app.js"] }, 409);
});

test("one release gives up a key that was shared first and exclusive later", async (t) => {
  const { request } = await pair(t);
  const mine = { session: "first", key: "file:/work/app.js" };
  const other = { ...mine, session: "second" };
  await request("/claim", { ...mine, mode: "s" });
  await request("/claim", mine);
  await request("/release", mine);
  assert.deepEqual((await request("/board")).claims, []);
  await request("/claim", other);
  await request("/release", other);

  // Automatic cleanup drops the edit lease and keeps the explicit shared claim.
  await request("/claim", { ...mine, mode: "s" });
  await request("/guard", { session: "first", files: [mine.key] });
  await request("/release", { ...mine, autoOnly: true });
  assert.deepEqual(
    (await request("/board")).claims.map((c) => c.mode),
    ["s"],
  );
  assert.equal((await request("/release", { ...mine, autoOnly: true })).skipped, "explicit");
});

test("composed and decomposed accents are one file on macOS", { skip: process.platform !== "darwin" }, () => {
  assert.deepEqual(normKey("file:/work/caf\u00e9.txt"), normKey("file:/work/cafe\u0301.txt"));
});

test("a stored decomposed filename still protects the file after upgrade", { skip: process.platform !== "darwin" }, async (t) => {
  const { createLeases } = await import("../skills/roster/scripts/src/leases.mjs");
  const key = "file:/work/caf\u00e9";
  const parsed = JSON.parse(JSON.stringify(normKey(key)).normalize("NFD"));
  const state = {
    claims: { [parsed.key]: { parsed, holder: "first", display: parsed.display, mode: "x" } },
    shares: { old: { key: parsed.key, parsed, members: ["first", "partner"] } },
    sessions: {}, events: [], epoch: 1,
  };
  const noop = () => {};
  const { routes } = createLeases({ state, isLive: () => true, markClaim: noop, emit: noop, save: noop });
  const ask = { session: "second", key };
  assert.equal(routes["POST /claim"](ask).code, 409);
  assert.equal(routes["POST /claim"]({ ...ask, session: "partner" }).granted, true);
  assert.equal(routes["POST /unshare"]({ ...ask, session: "partner" }).ok, true);
  assert.equal(routes["POST /release"]({ session: "first", key }).ok, true);
  assert.equal(routes["POST /claim"](ask).granted, true);
});
