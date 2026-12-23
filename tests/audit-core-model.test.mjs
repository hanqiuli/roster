import assert from "node:assert/strict";
import { test } from "node:test";
import { homedir } from "node:os";
import { createLeases } from "../skills/roster/scripts/src/leases.mjs";

const people = ["ann", "ben", "cal", "dee"];
const roots = ["file", "host", "s3", "task"];
const parts = ["a", "b", "a b", "\u00e9"];

function random(seed) {
  return (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}

// Each resource is a list of segments, so the oracle never depends on the key parser.
function spell(pick, [root, ...segs]) {
  if (root === "file") {
    let path = segs.map((s) => "/" + s + (pick(6) ? "" : pick(2) ? "/" : "/zz/..")).join("");
    if (process.platform === "darwin" && pick(2)) path = path.normalize("NFD");
    const full = homedir() + "/m" + path;
    return ["file:" + full, "dir:~/m" + path, "path://" + full, "FILE:" + full + "//", full][pick(5)];
  }
  if (root === "host") {
    const [kind, ...rest] = segs;
    const host = pick(2) ? "NODE" : "node";
    if (!kind) return ["pod:", "host:", "host://"][pick(3)] + host;
    if (kind === "gpu") return pick(2) ? "gpu:" + host + ":" + rest[0] : "host://" + host + "/gpu/" + rest[0];
    return ["job:", "tmux:", "screen:"][pick(3)] + host + ":" + rest[0];
  }
  if (root === "s3") return "s3://" + (pick(2) ? "Data" : "data") + segs.map((s) => "/" + s).join("") + (pick(3) ? "" : "/");
  return (pick(2) ? "" : "task:") + "t" + segs.map((s) => "/" + s).join("");
}

function resource(pick) {
  const root = roots[pick(roots.length)];
  if (root === "host") return [[root], [root, "gpu", "0"], [root, "gpu", "1"], [root, "job", "0"]][pick(4)];
  return [root, ...Array.from({ length: pick(4) }, () => parts[pick(parts.length)])];
}

const prefix = (a, b) => a.length <= b.length && a.every((s, i) => s === b[i]);
const live = (c, now) => c.ttl == null || now - c.since < c.ttl;

function run(t, seed, steps) {
  const pick = random(seed);
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const state = { claims: {}, shares: {}, touches: {}, events: [], sessions: {}, epoch: 0 };
  const { routes } = createLeases({ state, isLive: (id) => people.includes(id), emit() {}, save() {}, markClaim() {} });
  let held = [];
  let shares = [];
  const shared = (a, b, x, y) =>
    shares.some((s) => s.who.includes(a) && s.who.includes(b) && prefix(s.at, x) && prefix(s.at, y));
  const clash = (a, b) =>
    a.who !== b.who &&
    (prefix(a.at, b.at) || prefix(b.at, a.at)) &&
    (a.at.length === b.at.length
      ? a.mode === "x" || b.mode === "x"
      : (a.at.length < b.at.length ? a : b).mode === "x") &&
    !shared(a.who, b.who, a.at, b.at);
  const mine = (who, at, mode) =>
    held.find((c) => c.who === who && c.mode === mode && c.at.length === at.length && prefix(c.at, at));
  function grant(who, at, mode, auto, ttl, epoch) {
    let c = mine(who, at, mode);
    if (!c) held.push((c = { who, at, mode, auto, ttl: ttl ?? (auto ? 2_700_000 : null), epoch }));
    else if (!auto || c.auto) {
      c.ttl = ttl ?? (c.auto === auto ? c.ttl : auto ? 2_700_000 : null);
      c.auto = auto;
    }
    c.since = now;
    assert.equal(epoch, c.epoch);
  }

  for (let i = 0; i < steps; i++) {
    now += [0, 0, 1, 40, 3000][pick(5)];
    if (!pick(400)) now += 2_700_000;
    held = held.filter((c) => live(c, now));
    const who = people[pick(people.length)];
    const at = resource(pick);
    const key = spell(pick, at);
    const where = "seed " + seed + " step " + i + " " + who + " " + key;
    const op = pick(20);
    if (op < 9) {
      const mode = pick(3) ? "x" : "s";
      const ttlMs = [undefined, undefined, 1, 40, 3000][pick(5)];
      const blockers = held.filter((c) => clash(c, { who, at, mode })).map((c) => c.who);
      const r = routes["POST /claim"]({ session: who, key, mode, ttlMs });
      assert.equal(r.granted, !blockers.length, where);
      if (r.granted) grant(who, at, mode, false, ttlMs, r.epoch);
      else assert.deepEqual([...new Set(r.conflicts.map((c) => c.holder))].sort(), [...new Set(blockers)].sort(), where);
    } else if (op < 12) {
      const list = Array.from({ length: 1 + pick(3) }, () => ["file", ...resource(pick).slice(1)]);
      const free = list.every((f) => !held.some((c) => clash(c, { who, at: f, mode: "x" })));
      const r = routes["POST /guard"]({ session: who, files: list.map((f) => spell(pick, f)) });
      assert.equal(r.granted, free, where);
      const unique = list.filter((f, n) => list.findIndex((g) => g.length === f.length && prefix(g, f)) === n);
      if (free) {
        assert.equal(r.claims.length, unique.length, where);
        unique.forEach((f, n) => grant(who, f, "x", true, null, r.claims[n].epoch));
      }
    } else if (op < 16) {
      const own = held.filter((c) => c.who === who && c.at.length === at.length && prefix(c.at, at));
      const epoch = pick(3) ? undefined : (own[pick(own.length)]?.epoch ?? 1);
      const drop = own.filter((c) => epoch === undefined || c.epoch === epoch);
      const r = routes["POST /release"]({ session: who, key, epoch });
      if (own.length) assert.equal(r.ok, drop.length > 0, where);
      held = held.filter((c) => !drop.includes(c));
    } else if (op === 16) {
      routes["POST /release"]({ session: who, allAuto: true });
      held = held.filter((c) => c.who !== who || !c.auto);
    } else if (op < 19) {
      const file = ["file", ...at.slice(1)];
      const peer = people[(people.indexOf(who) + 1 + pick(3)) % 4];
      routes["POST /share"]({ session: who, key: spell(pick, file), with: peer, user: "Edit together" });
      shares.push({ at: file, who: [who, peer] });
    } else {
      const scope = shares.length ? shares[pick(shares.length)].at : ["file"];
      const left = shares.filter((s) => s.who.includes(who) && s.at.length === scope.length && prefix(s.at, scope));
      routes["POST /unshare"]({ session: who, key: spell(pick, scope) });
      shares = shares.filter((s) => !left.includes(s));
      if (left.length) held = held.filter((c) => c.who !== who || !prefix(scope, c.at));
    }
    const actual = Object.values(state.claims).filter((c) => c.ttlMs == null || !(c.auto || c.ttlExplicit) || now - c.since < c.ttlMs);
    const line = (c) => [c.holder ?? c.who, c.mode, c.epoch, c.auto].join(" ");
    assert.deepEqual(actual.map(line).sort(), held.map(line).sort(), where);
    for (const [n, a] of held.entries())
      for (const b of held.slice(n + 1)) assert(!clash(a, b), where + " left two owners of one resource");
  }
}

for (const seed of [11, 204, 3307]) {
  test("random claims, guards, releases and shares never give one resource two owners, seed " + seed, (t) =>
    run(t, seed, 3000));
}
