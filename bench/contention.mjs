import assert from "node:assert/strict";
import { sandbox } from "../tests/sandbox.mjs";
import { createClient } from "../skills/roster/scripts/src/client.mjs";

// Real clients compete for overlapping two-file edits. Kill the daemon only
// after an acknowledged write, then verify state from the existing clients.
const s = sandbox(undefined, {
  ROSTER_SAVE_MS: "20000",
  ROSTER_SWEEP_MS: "15000",
  ROSTER_POST_BUDGET: "1000",
});
const workers = Array.from({ length: 16 }, (_, i) => ({
  session: "worker-" + i,
  client: createClient({ dir: s.dir, autoStart: false }),
}));
let denied = 0;
let acquired = 0;
let previous = 0;
let restarts = 0;

async function restart() {
  await s.crash();
  await s.start();
  restarts++;
}

try {
  await s.start();
  await Promise.all(
    workers.map(({ client, session }) => client.post("/hello", { session, team: "qa", manual: true })),
  );
  const epochs = new Set();
  for (let i = 0; i < 64; i++) {
    const shared = "file:/root/target-" + (i % 5);
    const outcomes = await Promise.all(
      workers.map(async ({ session, client }) => {
        try {
          const files = ["file:/root/" + session, shared];
          const result = await client.post("/guard", { session, files });
          return { session, result, client };
        } catch (error) {
          assert.equal(error.status, 409);
          assert.equal(error.data.conflicts.length, 1);
          denied++;
          return { blockedBy: error.data.conflicts[0].holder };
        }
      }),
    );
    const winners = outcomes.filter((value) => value.result);
    assert.equal(winners.length, 1);
    const { session, client, result } = winners[0];
    for (const outcome of outcomes) if (!outcome.result) assert.equal(outcome.blockedBy, session);
    assert.equal(result.claims.length, 2);
    for (const c of result.claims) {
      assert(!epochs.has(c.epoch));
      epochs.add(c.epoch);
      assert(c.epoch > previous);
      previous = c.epoch;
    }
    acquired++;
    if (i % 7 === 0) await restart();
    const board = await client.get("/board");
    assert.equal(board.claims.length, 2);
    assert(board.claims.every((c) => c.holder === session));
    await Promise.all(result.claims.map(({ key, epoch }) => client.post("/release", { session, key, epoch })));
    assert.equal((await client.get("/board")).claims.length, 0);
  }
  const peer = workers.at(-1);
  const sent = new Set();
  await Promise.all(
    workers.slice(0, -1).map(async ({ session, client }) => {
      for (let j = 0; j < 12; j++) {
        const body = session + " note " + j;
        await client.post("/post", { session, to: peer.session, body });
        sent.add(body);
      }
    }),
  );
  await restart();
  const received = new Set();
  let seen = 0;
  for (;;) {
    const batch = await peer.client.get("/mail", { session: peer.session });
    if (!batch.messages.length) break;
    for (const { seq, body } of batch.messages) {
      assert(seq > seen);
      seen = seq;
      assert(!received.has(body));
      received.add(body);
    }
    await peer.client.post("/ack", { session: peer.session, seq: seen });
  }
  assert.equal(received.size, 180);
  assert.deepEqual(received, sent);
  console.log({
    clients: workers.length,
    acquired,
    denied,
    epochs: epochs.size,
    restarts,
    messages: received.size,
  });
} finally {
  await s.close();
}
