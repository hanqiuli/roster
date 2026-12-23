import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { ClaimIndex, normKey, relation } from "../skills/roster/scripts/src/claims.mjs";

test("key aliases identify the same resource", () => {
  for (const group of [
    ["file:/a/b", "dir:/a/x/../b", "path:/a//b/", "file:///a/b"],
    ["file:~/work", "file:" + homedir() + "/work"],
    ["pod:node", "host://NODE", "HOST:node"],
    ["gpu:NODE:3", "gpu://node/3", "host://node/gpu/3"],
    ["job:node:run", "screen:node:run", "tmux://node/run"],
    ["S3://Bucket/train//set/", "s3://bucket/train/set"],
    ["build", "task:build"],
  ]) {
    const expected = normKey(group[0]);
    assert.ok(expected);
    for (const key of group) assert.deepEqual(normKey(key), expected);
    // A Windows file key only retains the folded spelling, unlike the original edit.
    const display = process.platform === "win32" && expected.scheme === "file"
      ? expected.display.toLowerCase()
      : expected.display;
    assert.deepEqual(normKey(expected.key), { ...expected, display });
  }
  assert.equal(normKey("file:/").key, "file://");
  assert.equal(normKey("file:/").display, "/");
  assert.deepEqual(normKey("file://"), normKey("file:/"));
  assert.equal(normKey("file:/a/b").key, process.platform === "win32" ? "file:///a:/b" : "file:///a/b");
  assert.equal(normKey("gpu:NODE:3").display, "gpu:node:3");
  assert.equal(normKey("gs://bucket/images").key, "gs://bucket/images");
  assert.equal(normKey("pipeline:v1/job").display, "pipeline:v1/job");
});

test("invalid or ambiguous keys are rejected", () => {
  for (const raw of [
    undefined,
    "",
    "  ",
    null,
    {},
    10,
    "file:rel",
    "dir:",
    "path:~you",
    "gpu:",
    "s3://",
    "task:/",
    "a\0b",
    "a\nb",
  ]) {
    assert.equal(normKey(raw), null);
  }
});

test("drive and UNC paths only resolve as native paths on Windows", () => {
  for (const [a, b] of [
    ["file:C:\\Source\\file", "file:///c:/source/file"],
    ["file:\\\\Host\\share\\File", "file://host/share/file"],
  ]) {
    const parsed = normKey(a);
    if (process.platform !== "win32") {
      assert.equal(parsed, null);
      continue;
    }
    assert.ok(parsed);
    assert.equal(parsed.display, a.slice(5));
    assert.equal(parsed.key, b);
    assert.equal(relation(parsed, normKey(b)), "eq");
    assert.equal(normKey(parsed.key).key, parsed.key);
  }
});

test("malformed claims cannot replace valid locks", () => {
  const state = {};
  const index = new ClaimIndex(state);
  const slot = add(index, "file:/a", "kim");
  for (const claim of [
    { raw: "file:/a" },
    { holder: "sam", raw: "file:relative" },
    { holder: "sam", raw: "file:/a", mode: "invalid" },
    { holder: "sam", parsed: { key: "file:///a", segs: [] } },
  ]) {
    assert.throws(() => index.set(slot, claim), TypeError);
    assert.throws(() => new ClaimIndex({ [slot]: claim }), TypeError);
    assert.equal(state[slot].holder, "kim");
    assert.deepEqual(sortedKeys(index.owned("kim")), [slot]);
  }
});

test("deep descendants can be queried and released without recursion", () => {
  const index = new ClaimIndex({});
  const deep = "file:/root/" + "a/".repeat(12000) + "file";
  const slot = add(index, deep, "alex");
  assert.deepEqual(sortedKeys(index.related(normKey("file:/root"))), [slot]);
  assert.equal(index.delete(slot), true);
  assert.deepEqual([...index.related(normKey("file:/root"))], []);
});

test("hierarchy respects segment boundaries, schemes and authorities", () => {
  for (const [a, b] of [
    ["file:/", "file:/a"],
    ["file:/root", "file:/root/a/b"],
    ["pod:a", "gpu:a:1"],
    ["host://a", "job:a:build"],
    ["r2://a/path/", "r2://a/path/x"],
    ["custom:folder", "custom:folder/sub"],
  ]) {
    assert.equal(relation(normKey(a), normKey(b)), "a-anc");
    assert.equal(relation(normKey(b), normKey(a)), "b-anc");
    assert.equal(relation(normKey(a), normKey(a)), "eq");
  }
  for (const [a, b] of [
    ["file:/lib", "file:/lib2"],
    ["pod:a", "gpu:b:1"],
    ["gpu:a:1", "job:a:1"],
    ["s3://a/files", "gs://a/files"],
    ["s3://a/files", "s3://a/Files"],
    ["exp:build", "task:build"],
  ]) {
    assert.equal(relation(normKey(a), normKey(b)), null);
  }
});

function add(index, raw, holder, mode = "x") {
  const parsed = normKey(raw);
  const slot = index.slots(parsed, holder)[mode][0];
  index.set(slot, { raw, holder, mode, parsed });
  return slot;
}

function sortedKeys(entries) {
  return Array.from(entries, ([slot]) => slot).sort();
}

test("reload retains legacy slots, including filenames that look like slot suffixes", () => {
  const file = normKey("file:/example");
  const old = file.key + "|s|sam";
  const oldCoOwner = file.key + "|x|sam";
  const state = {
    [file.key]: { raw: "file:/example", holder: "alex" },
    [old]: { raw: "file:/example", mode: "s", holder: "sam" },
    [oldCoOwner]: { parsed: file, mode: "x", holder: "sam" },
  };
  const index = new ClaimIndex(state);
  const literal = add(index, "file:/example|s|sam", "sam");
  assert.notEqual(literal, old);
  const shared = add(index, "file:/example", "kim", "s");
  const coOwner = add(index, "file:/example", "kim", "x");
  assert.equal(Object.keys(state).length, 6);
  for (const active of [index, new ClaimIndex(JSON.parse(JSON.stringify(state)))]) {
    assert.deepEqual(active.slots(file, "sam"), { x: [oldCoOwner], s: [old] });
    assert.deepEqual(active.slots(file, "kim"), { x: [coOwner], s: [shared] });
    assert.equal(active.slots(file, "alex").x[0], file.key);
    assert.deepEqual(sortedKeys(active.related(file)), [old, oldCoOwner, file.key, shared, coOwner].sort());
    assert.deepEqual(sortedKeys(active.related(normKey("file:/example|s|sam"))), [literal]);
    assert.deepEqual(sortedKeys(active.owned("sam")), [old, oldCoOwner, literal].sort());
  }
});

test("changing owners and deleting during iteration update all views", () => {
  const state = {};
  const index = new ClaimIndex(state);
  const slot = add(index, "task:package", "alex");
  index.set(slot, { holder: "kim", raw: "task:verify", mode: "x" });
  assert.deepEqual([...index.related(normKey("task:package"))], []);
  assert.deepEqual([...index.owned("alex")], []);
  assert.deepEqual(sortedKeys(index.owned("kim")), [slot]);
  assert.equal(index.slots(normKey("task:verify"), "kim").x[0], slot);
  add(index, "file:/a/b", "kim");
  add(index, "file:/a", "kim");
  add(index, "file:/c", "alex");
  for (const [key] of index.owned("kim")) assert.equal(index.delete(key), true);
  assert.equal(index.delete(slot), false);
  assert.equal(Object.keys(state).length, 1);
  add(index, "file:/a/b", "alex");
  add(index, "file:/a", "alex");
  add(index, "file:/", "sam");
  for (const [key] of index.related(normKey("file:/a"))) index.delete(key);
  const remaining = process.platform === "win32" ? "file:///c:" : "file:///c";
  assert.deepEqual(sortedKeys(index.related(normKey("file:/"))), [remaining]);
  assert.deepEqual(sortedKeys(index.owned("alex")), [remaining]);
  assert.deepEqual([...index.owned("sam")], []);
});

test("indexed results match a full scan across writes, releases and restarts", () => {
  const roots = ["file:/repo", "s3://data", "gs://data", "custom:queue", "host://node/job"];
  const holders = ["a", "b", "c", "constructor", "__proto__"];
  let state = {};
  let index = new ClaimIndex(state);
  let seed = 601;
  function pick(list) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return list[seed % list.length];
  }
  function resource() {
    return pick(roots) + pick(["", "/root", "/root2", "/root/one", "/root/one/two", "/root/three", "/other"]);
  }
  for (let i = 0; i < 500; i++) {
    const holder = pick(holders);
    if (i % 4 === 3) {
      const slot = pick(Object.keys(state));
      if (slot) index.delete(slot);
    } else {
      add(index, resource(), holder, pick(["s", "x", "x"]));
    }
    if (i % 47 === 46) {
      state = structuredClone(state);
      index = new ClaimIndex(state);
    }
    const all = Object.entries(state);
    const want = normKey(resource());
    const matches = all.filter(([, c]) => relation(want, c.parsed));
    assert.deepEqual(sortedKeys(index.related(want)), sortedKeys(matches));
    assert.deepEqual(sortedKeys(index.owned(holder)), sortedKeys(all.filter(([, c]) => c.holder === holder)));
    for (const mode of ["s", "x"]) {
      const slots = index.slots(want, holder)[mode];
      const expected = matches.filter(
        ([, c]) => c.holder === holder && c.mode === mode && c.parsed.key === want.key,
      );
      assert.ok(slots.length);
      assert.deepEqual(slots.filter((slot) => Object.hasOwn(state, slot)).sort(), sortedKeys(expected));
    }
  }
});
