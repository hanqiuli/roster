import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { hosted } from "./hosted.mjs";
import { sandbox } from "./sandbox.mjs";

const sender = { session: "author", hsid: "sender-id" };
const receiver = { session: "reader", hsid: "worker-id" };
const note = { ...sender, to: receiver.session, body: "Check this" };
const job = { ...note, title: "Read the results" };

async function setup(t, settings = {}) {
  const s = sandbox(undefined, settings);
  t.after(() => s.close());
  await s.start();
  for (const peer of [sender, receiver]) await s.request("/hello", { ...peer, team: "local" });
  return s;
}

test("blank recipients never turn direct messages into broadcasts", async (t) => {
  const { request } = await setup(t);
  for (const to of ["", null, false, 0, "  "]) await request("/post", { ...note, to }, 400);
  const sent = await request("/post", { ...sender, body: "deliberate broadcast" });
  assert.equal(sent.delivery, "broadcast");
  assert.deepEqual(
    (await request("/events")).events.map((e) => e.body),
    ["deliberate broadcast"],
  );
});

test("deduplication distinguishes references and triggers and returns the matching sequence", async (t) => {
  const { request } = await setup(t);
  const one = await request("/post", { ...note, ref: "first", trigger: false });
  const two = await request("/post", { ...note, ref: "second", trigger: false });
  const three = await request("/post", { ...note, ref: "second", trigger: true });
  const duplicate = await request("/post", { ...note, ref: "first", trigger: false });
  assert.deepEqual([one.seq, two.seq, three.seq, duplicate.seq], [1, 2, 3, 1]);
  assert(duplicate.deduped);
  assert.equal((await request("/mail?session=reader")).messages.length, 3);
});

test("a long poll cannot follow a departed session across a rejoin", async (t) => {
  const s = await setup(t);
  const pending = Promise.all(
    ["mail", "inbox"].map((route) =>
      fetch(s.url + "/" + route + "?session=reader&hsid=worker-id&wait=2", { headers: s.auth }),
    ),
  );
  await pause(60);
  await s.request("/leave", receiver);
  const responses = await pending;
  for (const r of responses) {
    assert.equal(r.status, 404);
    await r.json();
  }
  await s.request("/post", note);
  await s.request("/hello", { ...receiver, mail: false });
  assert.equal((await s.request("/mail?session=reader")).messages.length, 1);
});

test("forward inbox pagination delivers every retained item without skipping unread ones", async (t) => {
  const { request } = await setup(t, { ROSTER_MAX_INBOX: "2" });
  for (const body of ["a", "b", "c", "d"]) await request("/post", { ...note, body });
  const first = await request("/inbox?session=reader&after=0");
  const second = await request("/inbox?session=reader&after=" + first.seq);
  assert.deepEqual(
    [...first.messages, ...second.messages].map((m) => m.body),
    ["a", "b", "c", "d"],
  );
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal(second.seq, 4);
  assert.equal((await request("/mail?session=reader")).messages.length, 4);
});

test("queued work outranks old deliveries, invalid statuses never close a dispatch", async (t) => {
  const { request } = await setup(t);
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await request("/dispatch", job)).id);
  await request("/ack", { ...receiver, dispatchIds: ids.slice(0, 6) });
  const id = ids[6];
  const batch = await request("/mail?session=reader");
  assert.equal(batch.dispatches[0].id, id);
  await request("/dispatch/done", { ...receiver, id, status: "fialed" }, 400);
  const first = await request("/dispatch/accept", { ...receiver, id });
  await pause(10);
  const second = await request("/dispatch/accept", { ...receiver, id });
  assert.equal(first.dispatch.acceptedAt, second.dispatch.acceptedAt);
  const result = await request("/dispatch/done", { ...receiver, id, status: "failed" });
  assert.equal(result.dispatch.status, "failed");
});

test("a shortened host preview tells the user how to retrieve the exact body", async (t) => {
  const { request, cli } = await setup(t);
  const body = "x".repeat(6000) + " keep the final instruction";
  const { seq } = await request("/post", { ...note, body });
  const { id } = await request("/dispatch", { ...job, body });
  const mail = await request("/mail?session=reader");
  assert(mail.text.includes("roster inbox --session reader --after " + (seq - 1)));
  assert(mail.text.includes("roster dispatches --session reader --id " + id + " --json"));
  assert.equal(mail.messages[0].body, body);
  assert.equal(mail.dispatches[0].body, body);
  await request("/ack", { ...receiver, seq, dispatchIds: [id] });
  await request("/dispatch", job);
  const data = JSON.parse(await cli("dispatches", "--session", "reader", "--id", id, "--json"));
  assert.deepEqual(
    data.dispatches.map((d) => d.body),
    [body],
  );
  const result = await request("/inbox?session=reader&after=" + (seq - 1));
  assert.equal(result.messages[0].body, body);
});

test("a letter to one peer is not listed as a decision or handoff for everyone", async (t) => {
  const { request } = await setup(t);
  await request("/post", { ...note, kind: "decision" });
  await request("/post", { ...note, kind: "handoff", key: "task:build" });
  await request("/post", { ...sender, kind: "decision", body: "Use tabs" });
  const { decisions, handoffs } = await request("/board");
  assert.deepEqual(decisions.map((e) => e.body), ["Use tabs"]);
  assert.deepEqual(handoffs, []);
});

test("a dispatch labeled as the user's is shown as the sender's claim", async (t) => {
  const { request } = await setup(t);
  await request("/dispatch", { ...job, provenance: "user" });
  const { text } = await request("/mail?session=reader");
  assert.match(text, /from `author` \(the sender says the user asked for this, unverified, hop=1/);
  assert.doesNotMatch(text, /provenance=user/);
});

test("a full mailbox refuses a letter instead of dropping the oldest one", async (t) => {
  const { request } = await setup(t, { ROSTER_MAX_INBOX: "2" });
  for (let i = 0; i < 4; i++) await request("/post", { ...note, body: "letter " + i });
  const { error } = await request("/post", { ...note, body: "one too many" }, 429);
  assert.match(error, /^reader has 4 unread letters/);
  const { messages } = await request("/mail?session=reader");
  assert.equal(messages[0].body, "letter 0");
  await request("/ack", { ...receiver, seq: messages[0].seq });
  await request("/post", { ...note, body: "fits again" });
});

test("hooks of parallel tool calls deliver a message once, and an unconfirmed one again", async (t) => {
  const { box, client, hook } = await hosted(t);
  await hook("SessionStart");
  const { id: session } = (await box.request("/peers")).sessions.find((s) => s.harness === "claude");
  const send = (body) => box.request("/post", { session: "peer", to: session, body });
  await send("The build is green");
  const calls = [1, 2, 3, 4, 5, 6].map((id) =>
    hook("PostToolUse", { tool_name: "Bash", tool_use_id: "t" + id, tool_input: { command: "ls" } }),
  );
  const seen = (await Promise.all(calls)).filter((reply) => reply.additionalContext?.includes("The build is green"));
  assert.equal(seen.length, 1);

  await send("Ship it");
  assert.match((await client.get("/mail", { session, once: 1 })).text, /Ship it/);
  assert.equal((await client.get("/mail", { session, once: 1 })).text, "");
  assert.match((await client.get("/mail", { session })).text, /Ship it/);
  assert.match((await client.post("/idle", { session })).text, /Ship it/);
});
