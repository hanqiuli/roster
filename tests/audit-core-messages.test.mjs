import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "./sandbox.mjs";

async function pair(t, settings) {
  const s = sandbox(undefined, settings);
  t.after(() => s.close());
  await s.start();
  for (const session of ["boss", "worker"]) await s.request("/hello", { session });
  return s;
}

const job = { session: "boss", to: "worker", title: "Check", body: "Run it" };

test("an open dispatch stays on the board behind many finished ones", async (t) => {
  const { request, url, auth } = await pair(t, { ROSTER_POST_BUDGET: "1000" });
  const open = await request("/dispatch", job);
  for (let i = 0; i < 41; i++) {
    const { id } = await request("/dispatch", job);
    await request("/dispatch/done", { session: "worker", id });
  }
  const { dispatches } = await request("/board");
  assert.equal(dispatches.length, 40);
  assert(dispatches.some((d) => d.id === open.id));
  const text = await (await fetch(url + "/board?format=md", { headers: auth })).text();
  assert.match(text, /Active dispatches \(1\)/);
});

test("closing a dispatch tells a worker who already received it", async (t) => {
  const { request } = await pair(t);
  const mail = async (session) => (await request("/mail?session=" + session)).messages.map((m) => m.body);
  const { id } = await request("/dispatch", job);
  await request("/dispatch/accept", { session: "worker", id });
  await request("/dispatch/done", { session: "boss", id, status: "failed", note: "No longer needed" });
  assert.deepEqual(await mail("worker"), ["Dispatch " + id + " (Check) failed: No longer needed"]);
  assert.deepEqual(await mail("boss"), []);
  const unseen = await request("/dispatch", job);
  await request("/dispatch/done", { session: "boss", id: unseen.id, status: "failed" });
  assert.equal((await mail("worker")).length, 1);
});
