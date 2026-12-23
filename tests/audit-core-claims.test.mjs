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
