import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createNameAllocator } from "../skills/roster/scripts/src/names.mjs";
import { sandbox } from "./sandbox.mjs";

function profile(t) {
  const s = sandbox();
  t.after(() => s.close());
  return s;
}

function configure(s, table) {
  writeFileSync(join(s.dir, "names.json"), JSON.stringify(table));
}

test("default usernames are plain first names and collisions never reuse retained IDs", async (t) => {
  const s = profile(t);
  await s.start();
  const hello = () => s.request("/hello", { harness: "test", manual: true });
  const { session } = await hello();
  assert.match(session, /^[a-z]+$/);
  await s.request("/leave", { session });
  const second = (await hello()).session;
  assert.match(second, /^[a-z]+$/);
  assert.notEqual(second, session);
  await s.stop();
  await s.start();
  const third = (await hello()).session;
  assert.match(third, /^[a-z]+$/);
  assert(![session, second].includes(third));
});

test("one seed can exhaust every short name and surname pair before numbers appear", (t) => {
  const s = profile(t);
  const sessions = Object.create(null);
  const allocate = createNameAllocator(s.dir, sessions);
  const seed = "same project";
  for (let i = 0; i < 256 + 65536; i++) {
    const id = allocate(seed);
    assert.match(id, i < 256 ? /^[a-z]+$/ : /^[a-z]+-[a-z]+$/);
    assert(!Object.hasOwn(sessions, id));
    sessions[id] = {};
  }
  const numbered = allocate(seed);
  assert.match(numbered, /^[a-z]+-[a-z]+2$/);
  assert(Object.hasOwn(sessions, numbered.slice(0, -1)));
  sessions[numbered] = {};
  sessions[numbered.slice(0, -1) + "3"] = {};
  assert.equal(allocate(seed), numbered.slice(0, -1) + "4");
  delete sessions.alex;
  allocate.reset();
  assert.equal(allocate(seed), "alex");
});

test("a rectangular custom pool uses every combination even across restarts", (t) => {
  const s = profile(t);
  const prefixes = ["east", "north", "south", "west"];
  const suffixes = ["field", "hill", "brook"];
  configure(s, { prefixes, suffixes });
  const sessions = { "east-field": {}, "west-hill": {} };
  const expected = new Set(prefixes.flatMap((p) => suffixes.map((q) => p + "-" + q)));
  const allocate = createNameAllocator(s.dir, sessions);
  for (let i = 0; i < 10; i++) {
    const id = allocate("same");
    assert(!Object.hasOwn(sessions, id));
    sessions[id] = {};
  }
  assert.deepEqual(new Set(Object.keys(sessions)), expected);
  assert.match(createNameAllocator(s.dir, sessions)("same"), /2$/);
});

test("manual usernames take precedence over hints and generated names", async (t) => {
  const s = profile(t);
  await s.start();
  const register = async (...opts) => JSON.parse(await s.cli("hello", "--manual", "--json", ...opts)).session;
  assert.equal(await register("--session", "editor", "--hint", "Other"), "editor");
  assert.equal(await register("--hint", "Build User"), "build-user");
  assert.notEqual(await register("--hint", "Build User"), "build-user");
  assert.match(await register("--hint", "__proto__"), /^[a-z]+[0-9]*$/);
});

test("private word lists apply to new conversations on restart and retain the two-word sequence", async (t) => {
  const s = profile(t);
  const hello = async (hsid) => (await s.request("/hello", { harness: "host", hsid })).session;
  configure(s, { prefixes: ["red", "blue"], suffixes: ["apple", "pear", "lime"] });
  await s.start();
  assert.equal(await hello("three"), "blue-apple");
  assert.equal(await hello("five"), "blue-pear");
  configure(s, { prefixes: ["local"], suffixes: ["user"] });
  assert.equal(await hello("seven"), "red-apple");
  await s.stop();
  await s.start();
  assert.equal(await hello("three"), "blue-apple");
  assert.equal(await hello("eight"), "local-user");
  assert.equal(await hello("nine"), "local-user2");
  assert.equal(await hello("ten"), "local-user3");
  assert.equal(await hello("nine"), "local-user2");
});

test("a malformed name policy rejects startup with the filename and leaves the profile recoverable", async (t) => {
  const s = profile(t);
  const file = join(s.dir, "names.json");
  for (const prefixes of [[], ["bad word"], ["a", "a"], [null], ["x".repeat(49)], "name"]) {
    configure(s, { prefixes, suffixes: ["user"] });
    assert.throws(() => createNameAllocator(s.dir, {}), /names\.json/);
  }
  writeFileSync(file, "{");
  await assert.rejects(s.start(), /names\.json/);
  configure(s, { prefixes: ["local"], suffixes: ["user"] });
  await s.start();
  assert.equal((await s.request("/hello", { harness: "host" })).session, "local-user");
});
