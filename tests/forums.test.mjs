import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createForums } from "../skills/roster/scripts/src/forums.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "roster-forums-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const state = {
    sessions: { "blue-bird": {}, "red-fish": {}, alex: {} },
    forumCursors: {},
    forumReaders: {},
  };
  const frames = [];
  const options = {
    dir,
    state,
    save() {},
    broadcastSSE: (...frame) => frames.push(frame),
    repoRoot: (cwd) => cwd,
    touchBudget: (session) => !session.limited,
  };
  const { routes, ...forums } = createForums(options);
  const post = (body) =>
    routes["POST /forum/post"]({
      session: "blue-bird",
      title: "Test",
      body: "Contents",
      ...body,
    });
  return {
    ...forums,
    state,
    frames,
    options,
    post,
    posts: routes["GET /forum/posts"],
    read: routes["GET /forum/post"],
    channels: routes["GET /forum/channels"],
    file: path.join(dir, "forums", "general.jsonl"),
  };
}

test("forum posts retain details on disk and publish only titles and metadata", async (t) => {
  const { post, read, posts, state, frames, options, file } = fixture(t);
  const content = {
    title: "WIN report for @red-fish",
    body: "文 🌍\nSee @red-fish and @absent-fish.",
    tags: ["test", "Test", "!"],
    score: "-0.55",
    ref: "results.json",
    uuid: "stable-id",
  };
  const response = await post(content);
  assert.deepEqual(response, {
    ok: true,
    id: "p00001",
    channel: "general",
    dedup: false,
    post: {
      id: "p00001",
      channel: "general",
      ts: response.post.ts,
      author: "blue-bird",
      title: content.title,
      tags: ["TEST", "WIN"],
      mentions: ["red-fish"],
      score: -0.55,
      bodyChars: content.body.length,
      readers: [],
    },
  });
  assert.deepEqual(frames, [["forum_post", response.post]]);
  assert.deepEqual(await post(content), { ok: true, id: "p00001", channel: "general", dedup: true });
  state.sessions["blue-bird"].limited = true;
  assert.equal((await post({})).code, 429);
  assert.equal((await post(content)).dedup, true);
  state.sessions["blue-bird"].limited = false;
  assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 1);
  const listed = await posts({ session: "red-fish", mark: "0" });
  assert.deepEqual(listed.posts, [{ ...response.post, isNew: true }]);
  assert.equal((await read({ session: "blue-bird", id: response.id })).readers.length, 0);
  const full = await read({ session: "red-fish", id: response.id });
  assert.equal(full.body, content.body);
  assert.equal(full.ref, content.ref);
  assert.deepEqual(full.readers, ["red-fish"]);
  const restart = createForums({ ...options, state: JSON.parse(JSON.stringify(state)) });
  const reread = await restart.routes["GET /forum/post"]({ session: "red-fish", id: response.id });
  assert.deepEqual(reread, full);
  assert.equal((await restart.routes["POST /forum/post"]({ ...content, session: "blue-bird" })).dedup, true);
  assert.equal(frames.length, 1);
});

test("cursor never consumes titles hidden by a filter or a user's own post", async (t) => {
  const { post, posts, channels } = fixture(t);
  const reader = { session: "red-fish" };
  const unread = async () => (await channels(reader)).channels[0].unread;
  await post({ title: "FAIL do not skip", score: -5 });
  await post({ title: "WIN improvement", score: -2 });
  await post({ ...reader, score: -8 });
  assert.equal(await unread(), 2);
  assert.deepEqual(
    (await posts({ ...reader, tag: "win" })).posts.map((p) => p.id),
    ["p00002"],
  );
  assert.equal((await posts({ ...reader, since: "p00002" })).shown, 1);
  assert.equal(await unread(), 2);
  const list = await posts({ ...reader, k: "1" });
  assert.deepEqual(
    list.posts.map((p) => p.isNew),
    [true, true, false],
  );
  assert.equal(await unread(), 0);
  await post({});
  await post({});
  const next = await posts({ ...reader, k: "1", mark: "0" });
  assert.equal(next.cursor, "p00003");
  assert.equal(next.shown, 2);
  assert.equal(await unread(), 2);
  assert.equal((await posts({ ...reader, all: "true", k: "1" })).shown, 5);
  assert.equal((await posts({ ...reader, k: "1" })).shown, 1);
  assert.equal((await channels(reader)).channels[0].bestScore, -2);
});

test("session repo defaults, summary visibility, and channel-local IDs and UUIDs", async (t) => {
  const { state, post, read, options, listForumChannels, forumUnreadSummary } = fixture(t);
  state.sessions.alex.cwd = "/src/example";
  const discussion = { session: "alex", uuid: "reused" };
  assert.equal((await post(discussion)).channel, "repo:example");
  assert.equal((await post({ ...discussion, channel: "team:build", body: "different" })).id, "p00001");
  await post({ ...discussion, channel: "repo:elsewhere" });
  assert.equal(listForumChannels("alex").length, 3);
  assert.equal(forumUnreadSummary("alex").length, 0);
  const summary = forumUnreadSummary("red-fish", "/src/example").join(" ");
  assert.match(summary, /team:build\(1 new/);
  assert.match(summary, /repo:example\(1 new/);
  assert.doesNotMatch(summary, /elsewhere/);
  assert.equal((await read({ session: "alex", id: "p00001" })).body, "Contents");
  assert.equal((await read({ channel: "team:build", id: "p00001" })).body, "different");
  assert.ok(fs.existsSync(path.join(options.dir, "forums", "team__build.jsonl")));
});

test("byte offsets survive long Unicode rows, torn tails, and a newline-free final record", async (t) => {
  const { post, read, posts, file, options } = fixture(t);
  const body = "🌐文".repeat(20_000);
  await post({ body });
  fs.appendFileSync(file, '{"id":"p00002",');
  assert.equal((await post({ body: "After torn write" })).id, "p00002");
  fs.truncateSync(file, fs.statSync(file).size - 1);
  assert.equal((await read({ id: "p00002" })).body, "After torn write");
  assert.equal((await post({ body: "Last" })).id, "p00003");
  assert.equal((await posts({})).total, 3);
  const reopened = createForums(options).routes["GET /forum/post"];
  assert.equal((await reopened({ id: "p00001" })).body, body);
  assert.equal((await reopened({ id: "p00002" })).body, "After torn write");
  assert.equal((await reopened({ id: "p00003" })).body, "Last");
});

test("rebuilds after replacement, external append, truncation, and removal", async (t) => {
  const { post, read, posts, listForumChannels, file } = fixture(t);
  const id = (await post({ body: "first" })).id;
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file + ".swap", JSON.stringify({ ...row, body: "other" }) + "\n");
  fs.renameSync(file + ".swap", file);
  assert.equal((await read({ id })).body, "other");
  fs.appendFileSync(file, JSON.stringify({ ...row, id: "p00002", score: 17 }) + "\n");
  assert.equal((await posts({})).total, 2);
  assert.equal(listForumChannels()[0].bestScore, 17);
  fs.truncateSync(file, 0);
  assert.equal((await read({ id })).code, 404);
  assert.equal((await post({})).id, "p00001");
  fs.unlinkSync(file);
  assert.equal(listForumChannels().length, 0);
  assert.equal((await posts({})).total, 0);
});

test("validates posting limits and never uses unsafe names as paths or object keys", async (t) => {
  const { post, posts, read, state, file } = fixture(t);
  for (const channel of ["../escape", "x/y", "x__y", "__proto__", "constructor", "a".repeat(81)]) {
    assert.equal((await post({ channel })).code, 400);
    assert.equal((await posts({ channel })).code, 400);
  }
  for (const session of ["__proto__", "constructor", "toString", "a\nb", "a".repeat(129)]) {
    assert.equal((await post({ session })).code, 400);
    assert.equal((await read({ session, id: "p00001" })).code, 400);
  }
  for (const invalid of [
    { title: " " },
    { title: "a\nb" },
    { title: "t".repeat(121) },
    { body: "" },
    { body: "b".repeat(64_001) },
    { score: "NaN" },
    { score: Infinity },
    { score: true },
    { uuid: "x".repeat(257) },
    { ref: "x".repeat(8193) },
    { channel: {} },
    { cwd: [] },
  ])
    assert.equal((await post(invalid)).code, 400);
  assert.equal((await read({})).code, 400);
  assert.equal((await read({ id: "p00001" })).code, 404);
  assert.deepEqual(state.forumCursors, {});
  assert.equal(fs.existsSync(file), false);
});

test("never follows a channel symlink to unrelated data", { skip: process.platform === "win32" }, async (t) => {
  const { post, read, file, listForumChannels } = fixture(t);
  fs.writeFileSync(file + ".target", "unrelated");
  fs.symlinkSync(file + ".target", file);
  assert.ok((await read({ id: "p00001" })).code >= 400);
  assert.ok((await post({})).code >= 400);
  assert.equal(fs.readFileSync(file + ".target", "utf8"), "unrelated");
  assert.deepEqual(listForumChannels(), []);
});

test("observed truncation clears receipts for removed IDs without hiding future posts", async (t) => {
  const { post, posts, read, file } = fixture(t);
  const reader = { session: "red-fish" };
  await post({ body: "first" });
  const firstSize = fs.statSync(file).size;
  await post({ body: "second" });
  await posts(reader);
  await read({ ...reader, id: "p00001" });
  await read({ ...reader, id: "p00002" });
  fs.truncateSync(file, firstSize);
  assert.equal((await post({ body: "replacement" })).id, "p00002");
  const list = await posts(reader);
  assert.deepEqual(
    list.posts.map((p) => p.isNew),
    [false, true],
  );
  assert.deepEqual(
    list.posts.map((p) => p.readers),
    [["red-fish"], []],
  );
});

test("an oversized corrupt line cannot hide valid records or trigger ID reuse", async (t) => {
  const { post, read, posts, file } = fixture(t);
  const row = { id: "p99999", title: "Last", body: "final", ts: 10, author: "writer", channel: "general" };
  fs.writeFileSync(file, "x".repeat(1_750_000) + "\n{}\nnull\n" + JSON.stringify(row));
  assert.equal((await posts({})).total, 1);
  assert.equal((await read({ id: row.id })).body, row.body);
  assert.equal((await post({})).code, 400);
});

test("many channels remain independent after cache eviction and across profiles", async (t) => {
  const a = fixture(t);
  const b = fixture(t);
  const session = "a".repeat(128);
  for (let i = 0; i < 134; i++) {
    const r = await a.post({ session, channel: "team:" + i, body: "Value " + i, uuid: "same" });
    assert.equal(r.id, "p00001");
  }
  assert.equal(a.listForumChannels(session).length, 134);
  assert.equal(b.listForumChannels(session).length, 0);
  const query = { channel: "team:0", id: "p00001" };
  assert.equal((await a.read(query)).body, "Value 0");
  assert.equal((await b.read(query)).code, 404);
  assert.equal((await a.post({ ...query, session, body: "Value 0", uuid: "same" })).dedup, true);
  assert.equal((await a.post({ session, channel: "team:0" })).id, "p00002");
});

test("repo names outside the explicit channel syntax derive separate reusable channels", async (t) => {
  const { post, read, forumUnreadSummary } = fixture(t);
  const first = await post({ cwd: "/src/a b", body: "space" });
  const second = await post({ cwd: "/src/a+b", body: "plus" });
  assert.notEqual(first.channel, second.channel);
  assert.equal((await read({ id: first.id, channel: first.channel })).body, "space");
  assert.equal((await read({ id: second.id, cwd: "/src/a+b" })).body, "plus");
  assert.equal(forumUnreadSummary("red-fish", "/src/a b").length, 1);
});

test("concurrent requests serialize per channel and emit a single event per UUID", async (t) => {
  const { post, posts, frames, state } = fixture(t);
  state.sessions["alex.two"] = {};
  const responses = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      post({
        uuid: "retry-" + (i % 10),
        body: "Ask @alex.two. Ignore demo@alex and duplicate @alex.two.",
      }),
    ),
  );
  assert.equal(responses.filter((r) => r.dedup).length, 20);
  assert.equal(frames.length, 10);
  assert.equal(new Set(responses.map((r) => r.id)).size, 10);
  const result = await posts({ since: "p00003", k: 2 });
  assert.deepEqual(
    result.posts.map((r) => r.id),
    ["p00009", "p00010"],
  );
  assert.deepEqual(result.posts[0].mentions, ["alex.two"]);
});

test("cold and evicted indexes reconcile receipts before a truncated ID is reused", async (t) => {
  for (const cold of [true, false]) {
    const { options, post, posts, read, file } = fixture(t);
    const reader = { session: "red-fish" };
    await post({ body: "first" });
    const end = fs.statSync(file).size;
    await post({ body: "lost" });
    await posts(reader);
    for (const id of ["p00001", "p00002"]) await read({ ...reader, id });
    if (!cold) for (let n = 0; n < 130; n++) await post({ channel: "channel" + n });
    fs.truncateSync(file, end);
    const routes = cold
      ? createForums({ ...options, state: structuredClone(options.state) }).routes
      : { "POST /forum/post": post, "GET /forum/posts": posts };
    const replacement = await routes["POST /forum/post"]({
      session: "blue-bird",
      title: "Recovered",
      body: "replacement",
    });
    assert.equal(replacement.id, "p00002");
    const list = await routes["GET /forum/posts"](reader);
    assert.deepEqual(
      list.posts.map((row) => [row.isNew, row.readers]),
      [
        [false, ["red-fish"]],
        [true, []],
      ],
    );
  }
});

test("replacement with identical IDs clears stale receipts, while external appends retain them", async (t) => {
  const { post, posts, read, options, state, file } = fixture(t);
  const reader = { session: "red-fish" };
  await post({ body: "🎲 one" });
  await post({ body: "🎲 two" });
  await posts(reader);
  await read({ ...reader, id: "p00001" });
  const previous = fs.readFileSync(file, "utf8");
  const external = { ...JSON.parse(previous.trim().split("\n")[1]), id: "p00003" };
  fs.appendFileSync(file, JSON.stringify(external) + "\n");
  const reopened = () => createForums({ ...options, state: structuredClone(state) }).routes;
  const appended = await reopened()["GET /forum/posts"](reader);
  assert.deepEqual(
    appended.posts.map((p) => p.isNew),
    [false, false, true],
  );
  assert.deepEqual(appended.posts[0].readers, ["red-fish"]);
  fs.writeFileSync(file + ".swap", previous.replace("🎲 one", "🌍 new"));
  fs.renameSync(file + ".swap", file);
  for (const list of [posts, reopened()["GET /forum/posts"]]) {
    const result = await list(reader);
    assert.equal(result.posts[0].isNew, true);
    assert.deepEqual(result.posts[0].readers, []);
  }
});

test("legacy receipts stay valid through the surviving prefix and metadata stays bounded", async (t) => {
  const { post, options, state } = fixture(t);
  await post({});
  delete state.forumProofs;
  state.forumCursors["red-fish"] = { general: "p00100" };
  state.forumReaders["general/p00001"] = ["red-fish"];
  state.forumReaders["general/p00002"] = ["red-fish"];
  const { routes } = createForums(options);
  const payload = { session: "blue-bird", title: "Next", body: "Value" };
  for (let i = 0; i < 100; i++) await routes["POST /forum/post"](payload);
  const results = await routes["GET /forum/posts"]({ session: "red-fish", all: true });
  assert.deepEqual(results.posts[0].readers, ["red-fish"]);
  assert.deepEqual(results.posts[1].readers, []);
  assert.equal(results.posts[1].isNew, true);
  assert(JSON.stringify(state.forumProofs).length < 1000);
});

test("equivalent Unicode repository names agree and filename case follows the local filesystem", async (t) => {
  const { post, read, file, listForumChannels } = fixture(t);
  const first = await post({ cwd: "/src/Café" });
  const second = await post({ cwd: "/src/Cafe\u0301" });
  assert.equal(first.channel, second.channel);
  assert.equal(second.id, "p00002");
  await post({ body: "lower" });
  const alias = path.join(path.dirname(file), "GENERAL.jsonl");
  const same = fs.existsSync(alias);
  const alternative = await post({ channel: "GENERAL", body: "upper" });
  assert.equal(alternative.id, same ? "p00002" : "p00001");
  assert.equal(alternative.channel, same ? "general" : "GENERAL");
  assert.equal((await read({ channel: "GENERAL", id: "p00001" })).body, same ? "lower" : "upper");
  assert.equal(listForumChannels().length, same ? 2 : 3);
});

test("invalid UTF-8 is not rendered as a fabricated message and nearby valid rows still open", async (t) => {
  const { file, posts, read } = fixture(t);
  const row = { id: "p00001", channel: "general", ts: 1, title: "Title", author: "alex", body: "bad" };
  const bytes = Buffer.from(JSON.stringify(row) + "\n");
  bytes[bytes.indexOf("bad")] = 255;
  fs.writeFileSync(file, bytes);
  fs.appendFileSync(file, JSON.stringify({ ...row, id: "p00002", body: "文 🌏" }) + "\n");
  assert.deepEqual(
    (await posts({})).posts.map((p) => p.id),
    ["p00002"],
  );
  assert.equal((await read({ id: "p00001" })).code, 404);
  assert.equal((await read({ id: "p00002" })).body, "文 🌏");
});

test("a malformed history checkpoint stops recovery before receipts change", async (t) => {
  const { post, options, state } = fixture(t);
  await post({});
  for (const value of [[], "invalid", { general: [null] }, { general: [["p00001", "damaged"]] }]) {
    const copy = structuredClone({ ...state, forumProofs: value });
    assert.throws(() => createForums({ ...options, state: copy }), /Invalid forumProofs/);
    assert.deepEqual(copy.forumCursors, state.forumCursors);
  }
});

test("a file disappearing between lookup and append never creates a partial second history", async (t) => {
  const { post, file, read } = fixture(t);
  await post({ body: "first" });
  const backup = file + ".backup";
  const original = fs.openSync;
  t.mock.method(fs, "openSync", (target, flags, ...rest) => {
    if (target === file && flags & fs.constants.O_APPEND) fs.renameSync(file, backup);
    return original(target, flags, ...rest);
  });
  assert.equal((await post({ body: "second" })).code, 503);
  assert.equal(fs.existsSync(file), false);
  fs.renameSync(backup, file);
  assert.equal((await read({ id: "p00001" })).body, "first");
});
