import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { limitError, setting } from "./config.mjs";
import { validId } from "./validate.mjs";

const knownTags = new Set([
  "WIN",
  "FAIL",
  "CLAIM",
  "CLAIMED",
  "BANK",
  "BANKED",
  "DEAD",
  "FALSIFIED",
  "DECISION",
  "WORK",
  "QUESTION",
  "HANDOFF",
  "NOTE",
  "ACK",
  "NEW",
  "BEST",
]);
const controls = /[\x00-\x1f\x7f\u2028\u2029]/;
const postId = /^p\d{5}$/;
const bad = (error) => ({ code: 400, error });
const reserved = (name) => name === "prototype" || Object.hasOwn(Object.prototype, name);
const validSession = (id) => typeof id === "string" && id.length <= 128 && !controls.test(id) && !reserved(id);
const filename = (channel) => channel.replaceAll(":", "__") + ".jsonl";
const channelOf = (file) => file.slice(0, -6).replaceAll("__", ":");
const noFollow = fs.constants.O_NOFOLLOW || 0;
const proofLimit = 8;
const MAX_FORUMS = setting("MAX_FORUMS", 256);
const MAX_FORUM_READERS = 256;
const MAX_FORUM_READER_KEYS = 50_000;
class ForumStorageError extends Error {}

function validChannel(name) {
  return (
    /^[A-Za-z0-9_.:-]{1,80}$/.test(name) &&
    !reserved(name) &&
    name !== "." &&
    name !== ".." &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) &&
    channelOf(filename(name)) === name
  );
}

function repoChannel(repo) {
  if (!repo) return "general";
  const name = path.basename(repo).normalize("NFC");
  if (validChannel("repo:" + name)) return "repo:" + name;
  const suffix = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return "repo:" + name.replace(/[^A-Za-z0-9.-]+/g, "-").slice(0, 60) + "-" + suffix;
}

function tagsFor(title, explicit) {
  const tags = new Set();
  for (const tag of [].concat(explicit || [])) {
    if (typeof tag !== "string") continue;
    const upper = tag.trim().toUpperCase();
    if (/^[A-Z0-9_-]{2,16}$/.test(upper)) tags.add(upper);
    if (tags.size >= 5) break;
  }
  for (const [tag] of title.matchAll(/\b[A-Z]{3,12}\b/g)) {
    if (knownTags.has(tag)) tags.add(tag);
  }
  return [...tags].slice(0, 5);
}

function after(rows, id) {
  if (!id) return 0;
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].id <= id) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function group(map, key, row) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(row);
}

class Channel {
  rows = [];
  offsets = new Map();
  uuids = new Map();
  authors = new Map();
  tags = new Map();
  bestScore = null;
  needsNewline = false;
  history = createHash("sha256");
  verified = [];

  constructor(name, file, stamp, proofs) {
    this.name = name;
    this.file = file;
    this.stamp = stamp;
    this.proofs = new Map(proofs);
  }

  digest() {
    return this.history.copy().digest("base64url");
  }

  add(row, start, bytes) {
    const { id, ts, author, title, body, uuid } = row;
    if (
      typeof id !== "string" ||
      !postId.test(id) ||
      id <= this.rows.at(-1)?.id ||
      !validSession(author) ||
      !author ||
      typeof title !== "string" ||
      title.length > 120 ||
      controls.test(title) ||
      typeof body !== "string" ||
      !Number.isSafeInteger(ts) ||
      Math.abs(ts) > 8.64e15
    )
      return;
    if (row.channel && row.channel !== this.name) throw new ForumStorageError("Channel mismatch");
    const score = Number.isFinite(row.score) ? row.score : null;
    if (score !== null && (this.bestScore === null || score > this.bestScore)) this.bestScore = score;
    const tags = tagsFor("", row.tags);
    const mentions = Array.isArray(row.mentions) ? row.mentions.filter(validSession) : [];
    const entry = { id, channel: this.name, ts, author, title, tags, score, mentions, bodyChars: body.length };
    this.rows.push(entry);
    this.offsets.set(id, { start, length: bytes.length });
    this.history.update(bytes).update("\n");
    const proof = this.proofs.get(id);
    if (proof && proof === this.digest()) this.verified.push([id, proof]);
    if (typeof uuid === "string" && uuid && uuid.length <= 256 && !this.uuids.has(uuid)) this.uuids.set(uuid, id);
    group(this.authors, author, entry);
    for (const tag of tags) group(this.tags, tag, entry);
    return entry;
  }

  unread(session, cursor) {
    if (!session) return 0;
    const own = this.authors.get(session) || [];
    return this.rows.length - after(this.rows, cursor) - (own.length - after(own, cursor));
  }
}

function fingerprint(stat) {
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw new ForumStorageError("Unsafe forum file");
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function verify(fd, index) {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (fingerprint(stat) !== index.stamp && !(index.stamp === null && stat.size === 0n)) {
    throw new ForumStorageError("Forum changed");
  }
  return Number(stat.size);
}

function verifyPath(index) {
  if (fingerprint(fs.lstatSync(index.file, { bigint: true })) !== index.stamp) {
    throw new ForumStorageError("Forum was replaced");
  }
}

function decode(bytes) {
  if (!isUtf8(bytes)) return null;
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

// Byte offsets address UTF-8 JSONL records directly. Only the selected body is read on a warm lookup.
function scan(index) {
  const fd = fs.openSync(index.file, fs.constants.O_RDONLY | noFollow);
  try {
    const size = verify(fd, index);
    const chunk = Buffer.allocUnsafe(Math.min(size, 128 * 1024));
    let carry = Buffer.alloc(0);
    let skip = false;
    let pos = 0;
    while (pos < size) {
      const n = fs.readSync(fd, chunk, 0, Math.min(size - pos, chunk.length), pos);
      if (!n) throw new ForumStorageError("Truncated forum");
      const offset = pos - carry.length;
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      pos += n;
      let start = 0;
      while (start < data.length) {
        const lf = data.indexOf(10, start);
        if (lf === -1 && pos < size) break;
        const end = lf === -1 ? data.length : lf;
        if (!skip && end > start) {
          const bytes = data.subarray(start, end);
          const row = decode(bytes);
          if (row) index.add(row, offset + start, bytes);
        }
        skip = false;
        start = end + 1;
      }
      index.needsNewline = data.at(-1) !== 10;
      skip ||= data.length - start > 1_000_000;
      carry = skip ? Buffer.alloc(0) : Buffer.from(data.subarray(start));
    }
    verify(fd, index);
    verifyPath(index);
  } finally {
    fs.closeSync(fd);
  }
}

function append(index, row) {
  const create = index.stamp === null ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0;
  const fd = fs.openSync(index.file, fs.constants.O_WRONLY | create | fs.constants.O_APPEND | noFollow, 0o600);
  try {
    const size = verify(fd, index);
    const prefix = index.needsNewline ? "\n" : "";
    const bytes = Buffer.from(prefix + JSON.stringify(row) + "\n");
    fs.writeFileSync(fd, bytes);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (Number(stat.size) !== size + bytes.length) throw new ForumStorageError("Concurrent forum write");
    index.stamp = fingerprint(stat);
    verifyPath(index);
    index.needsNewline = false;
    return index.add(row, size + prefix.length, bytes.subarray(prefix.length, -1));
  } finally {
    fs.closeSync(fd);
  }
}

function read(index, id, { start, length }) {
  const fd = fs.openSync(index.file, fs.constants.O_RDONLY | noFollow);
  try {
    verify(fd, index);
    const data = Buffer.allocUnsafe(length);
    for (let pos = 0; pos < length;) {
      const n = fs.readSync(fd, data, pos, length - pos, start + pos);
      if (!n) throw new ForumStorageError("Truncated forum");
      pos += n;
    }
    verify(fd, index);
    verifyPath(index);
    const row = decode(data);
    if (row?.id !== id || (row.channel && row.channel !== index.name))
      throw new ForumStorageError("Forum changed");
    return row;
  } finally {
    fs.closeSync(fd);
  }
}

export function createForums({ dir, state, save, broadcastSSE, repoRoot, touchBudget }) {
  const folder = path.join(dir, "forums");
  fs.mkdirSync(folder, { mode: 0o700, recursive: true });
  state.forumCursors ??= {};
  state.forumReaders ??= {};
  state.forumProofs ??= Object.create(null);
  if (typeof state.forumProofs !== "object" || Array.isArray(state.forumProofs))
    throw new Error("Invalid forumProofs in state.json");
  for (const proofs of Object.values(state.forumProofs)) {
    if (
      !Array.isArray(proofs) ||
      !proofs.length ||
      proofs.length > proofLimit ||
      proofs.some(
        (pair, i) =>
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== "string" ||
          !postId.test(pair[0]) ||
          (i && pair[0] <= proofs[i - 1][0]) ||
          typeof pair[1] !== "string" ||
          !/^[a-zA-Z0-9_-]{43}$/.test(pair[1]),
      )
    )
      throw new Error("Invalid forumProofs in state.json");
  }
  const legacy = new Set();
  for (const cursors of Object.values(state.forumCursors)) {
    for (const name of Object.keys(cursors)) if (!state.forumProofs[name]) legacy.add(name);
  }
  for (const key of Object.keys(state.forumReaders)) {
    const name = key.slice(0, -7);
    if (!state.forumProofs[name]) legacy.add(name);
  }
  const cache = new Map();
  let cachedRows = 0;

  // Eight hashes of entire prefixes protect receipts without copying every row into the snapshot.
  function checkpoint(index) {
    const id = index.rows.at(-1)?.id;
    if (!id) delete state.forumProofs[index.name];
    else {
      if (index.verified.at(-1)?.[0] !== id) index.verified.push([id, index.digest()]);
      if (index.verified.length > proofLimit) index.verified.shift();
      state.forumProofs[index.name] = index.verified;
    }
  }

  function reconcile(index, proofs) {
    const channel = index.name;
    const latest = index.rows.at(-1)?.id || "";
    const verified = index.verified.at(-1)?.[0] || "";
    const prior = proofs?.at(-1)?.[0];
    const migrating = legacy.delete(channel);
    if (!migrating && (!prior || prior === verified)) return;
    const through = migrating ? latest : verified;
    for (const cursors of Object.values(state.forumCursors)) {
      if (cursors[channel] > through) cursors[channel] = through;
    }
    for (const key of Object.keys(state.forumReaders)) {
      if (!key.startsWith(channel + "/")) continue;
      const id = key.slice(-6);
      if (id > through || !index.offsets.has(id)) delete state.forumReaders[key];
    }
    checkpoint(index);
    save();
  }

  function evict() {
    while (cache.size > 128 || cachedRows > 100_000) {
      const [key, oldest] = cache.entries().next().value;
      cachedRows -= oldest.rows.length;
      cache.delete(key);
    }
  }

  function open(channel) {
    const root = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!root) fs.mkdirSync(folder, { mode: 0o700 });
    else if (!root.isDirectory()) throw new ForumStorageError("Unsafe forum directory");
    let file = path.join(folder, filename(channel));
    const stamp = fingerprint(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }));
    let index = cache.get(channel);
    if (stamp && index?.stamp !== stamp) {
      const actual = path.basename(fs.realpathSync.native(file));
      const name = channelOf(actual);
      if (!validChannel(name) || filename(name) !== actual || name.toLowerCase() !== channel.toLowerCase())
        throw new ForumStorageError("Invalid forum filename");
      channel = name;
      file = path.join(folder, actual);
      index = cache.get(channel);
    }
    if (index) {
      cache.delete(channel);
      cachedRows -= index.rows.length;
    }
    if (!index || index.stamp !== stamp) {
      const proofs = state.forumProofs[channel];
      index = new Channel(channel, file, stamp, proofs);
      if (stamp !== null) scan(index);
      reconcile(index, proofs);
    }
    cache.set(channel, index);
    cachedRows += index.rows.length;
    evict();
    return index;
  }

  const cursorOf = (id, channel) => state.forumCursors[id]?.[channel] || "";
  const readersOf = (channel, id) => state.forumReaders[`${channel}/${id}`] || [];

  function advance(session, channel, id) {
    if (session && id && id > cursorOf(session, channel)) {
      (state.forumCursors[session] ||= {})[channel] = id;
      return true;
    }
  }

  function listForumChannels(session = "") {
    const channels = [];
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
    const names = fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith(".jsonl") && !f.name.includes(":"))
      .map((f) => channelOf(f.name))
      .filter(validChannel);
    // Read hits first so a directory larger than the cache cannot evict every entry before use.
    names.sort((a, b) => Number(cache.has(b)) - Number(cache.has(a)));
    for (const channel of names) {
      let index;
      try {
        index = open(channel);
      } catch {
        continue;
      }
      const latest = index.rows.at(-1);
      if (!latest) continue;
      channels.push({
        channel,
        count: index.rows.length,
        unread: index.unread(session, cursorOf(session, channel)),
        latestId: latest.id,
        latestTitle: latest.title,
        latestAuthor: latest.author,
        latestTs: latest.ts,
        bestScore: index.bestScore,
      });
    }
    return channels.sort(
      (a, b) => b.latestTs - a.latestTs || (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0),
    );
  }

  function forumUnreadSummary(session, repo) {
    const channel = repoChannel(repo);
    return listForumChannels(session)
      .filter(
        (c) =>
          c.unread && (!repo || c.channel === channel || c.channel.startsWith("team:") || c.channel === "general"),
      )
      .slice(0, 4)
      .map((c) => `${c.channel}(${c.unread} new, latest ${c.latestId}: "${c.latestTitle.slice(0, 60)}")`);
  }

  function post(q, author, index) {
    if (!author) return bad("missing session or author");
    const title = typeof q.title === "string" ? q.title.trim() : "";
    const body = typeof q.body === "string" ? q.body.trim() : "";
    if (!title || controls.test(title) || title.length > 120)
      return bad("title must be a single line of 1..120 characters");
    if (!body || body.length > 64_000) return bad("body must contain 1..64000 characters");
    if (q.score != null && !["number", "string"].includes(typeof q.score)) return bad("invalid score");
    if (q.ref != null && (typeof q.ref !== "string" || q.ref.length > 8192)) return bad("invalid reference");
    const score = q.score == null || q.score === "" ? null : Number(q.score);
    if (score !== null && !Number.isFinite(score)) return bad("score must be a finite number");
    const uuid = q.uuid || "";
    if (typeof uuid !== "string" || uuid.length > 256 || controls.test(uuid)) return bad("invalid uuid");
    const channel = index.name;
    if (uuid && index.uuids.has(uuid)) return { ok: true, id: index.uuids.get(uuid), channel, dedup: true };
    const number = Number(index.rows.at(-1)?.id.slice(1) || 0) + 1;
    if (number > 99_999) return bad("forum id space exhausted (p99999)");
    if (
      index.stamp === null &&
      fs.readdirSync(folder).filter((f) => f.endsWith(".jsonl")).length >= MAX_FORUMS
    )
      return limitError("forum channels", "MAX_FORUMS", MAX_FORUMS, "Post in an existing channel");
    const session = state.sessions[author];
    if (session) {
      session.lastBeat = Date.now();
      if (!touchBudget(session)) return { error: "posting rate limit reached. Try again in a minute", code: 429 };
    }

    const id = "p" + String(number).padStart(5, "0");
    const mentions = new Set();
    for (const [, match] of `${title} ${body}`.matchAll(/(?<![\w.])@([\w.-]{1,128})(?![\w.-])/g)) {
      const name = Object.hasOwn(state.sessions, match) ? match : match.replace(/\.+$/, "");
      if (Object.hasOwn(state.sessions, name)) mentions.add(name);
    }
    const row = {
      id,
      channel,
      ts: Date.now(),
      author,
      title,
      body,
      tags: tagsFor(title, q.tags),
      score,
      mentions: [...mentions],
      ref: String(q.ref || ""),
      uuid,
      bodyChars: body.length,
    };
    const entry = append(index, row);
    cachedRows++;
    evict();
    checkpoint(index);
    if (!index.unread(author, cursorOf(author, channel))) advance(author, channel, id);
    save();
    const post = { ...entry, readers: [] };
    broadcastSSE("forum_post", post);
    return { ok: true, id, channel, dedup: false, post };
  }

  function posts(q, session, index) {
    const channel = index.name;
    const cursor = cursorOf(session, channel);
    const since = q.since || "";
    if (since && !postId.test(since)) return bad("since must be a post id");
    const tag = String(q.tag || "").toUpperCase();
    const rows = tag ? index.tags.get(tag) || [] : index.rows;
    const k = Math.max(1, Math.min(500, Number(q.k || 60)));
    if (!Number.isInteger(k)) return bad("invalid list size");
    const all = ["1", "true"].includes(String(q.all));
    const unread = cursor ? after(rows, cursor) : since ? rows.length : 0;
    const start = Math.max(after(rows, since), all ? 0 : Math.min(rows.length - k, unread));
    const posts = rows.slice(start).map((entry) => ({
      ...entry,
      readers: readersOf(channel, entry.id),
      isNew: !!session && entry.id > cursor && entry.author !== session,
    }));

    // A single cursor cannot represent holes left by a tag or a partial page.
    if (!tag && start <= after(rows, cursor) && !["0", "false"].includes(String(q.mark))) {
      if (advance(session, channel, rows.at(-1)?.id)) {
        checkpoint(index);
        save();
      }
    }
    return { channel, total: index.rows.length, shown: posts.length, cursor, posts };
  }

  function getPost(q, session, index) {
    const id = String(q.id || "").trim();
    if (!postId.test(id)) return bad("expected a post id like p00001");
    const channel = index.name;
    const offset = index.offsets.get(id);
    if (!offset) return { error: `post '${id}' not found in channel '${channel}'`, code: 404 };
    const row = read(index, id, offset);
    const readers = readersOf(channel, id);
    const readerKey = `${channel}/${id}`;
    if (
      session &&
      session !== row.author &&
      !readers.includes(session) &&
      readers.length < MAX_FORUM_READERS &&
      (Object.hasOwn(state.forumReaders, readerKey) || Object.keys(state.forumReaders).length < MAX_FORUM_READER_KEYS)
    ) {
      readers.push(session);
      state.forumReaders[readerKey] = readers;
      checkpoint(index);
      save();
    }
    const { ts, author, title, body, tags, score, mentions, ref, uuid } = row;
    return {
      id,
      channel,
      ts,
      author,
      title,
      body,
      tags,
      score,
      mentions,
      ref,
      uuid,
      bodyChars: body.length,
      readers,
    };
  }

  function route(handler) {
    return async (q) => {
      const session = q.session ?? (handler === post ? q.author : "") ?? "";
      if (session !== "" && (!validId(session) || reserved(session))) return bad("invalid session");
      if (handler === listForumChannels) return { channels: listForumChannels(session) };
      if (q.cwd != null && typeof q.cwd !== "string") return bad("invalid working directory");
      if (q.channel != null && typeof q.channel !== "string") return bad("invalid channel name");
      const channel = q.channel || repoChannel(repoRoot(state.sessions[session]?.cwd || q.cwd || ""));
      if (!validChannel(channel)) return bad("invalid channel name");
      try {
        return handler(q, session, open(channel));
      } catch (error) {
        if (!(error instanceof ForumStorageError) && !error.syscall) throw error;
        return { code: 503, error: "forum storage unavailable or changed during request" };
      }
    };
  }

  const routes = {
    "POST /forum/post": route(post),
    "GET /forum/posts": route(posts),
    "GET /forum/post": route(getPost),
    "GET /forum/channels": route(listForumChannels),
  };
  return { routes, listForumChannels, forumUnreadSummary };
}
