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

test("a full username pool disambiguates with numbers and respects existing numbered sessions", (t) => {
  const s = profile(t);
  const sessions = Object.create(null);
  const allocate = createNameAllocator(s.dir, sessions);
  const base = allocate("same project");
  sessions[base + "2"] = {};
  for (let i = 0; i < 1000; i++) {
    const id = allocate("same project");
    assert.match(id, /^[a-z]+[0-9]*$/);
    assert(!Object.hasOwn(sessions, id));
    sessions[id] = {};
  }
  assert(Object.hasOwn(sessions, base + "3"));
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
