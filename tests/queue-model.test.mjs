import assert from "node:assert/strict";
import test from "node:test";
import { createLeases } from "../skills/roster/scripts/src/leases.mjs";

const people = ["ann", "ben", "cal", "dee", "eve"];

function random(seed) {
  return (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}

const prefix = (a, b) => a.length <= b.length && a.every((s, i) => s === b[i]);
const same = (a, b) => a.length === b.length && prefix(a, b);
const text = (at) => "task:" + at.join("/");

// The oracle keeps plain lists and answers every question by searching them again.
function oracle() {
  let held = [];
  let line = [];
  const clash = (a, b) =>
    a.who !== b.who &&
    a.keys.some((x) =>
      b.keys.some((y) => {
        if (same(x, y)) return a.mode === "x" || b.mode === "x";
        if (prefix(x, y)) return a.mode === "x";
        return prefix(y, x) && b.mode === "x";
      }),
    );
  const before = (ask, end) => line.slice(0, end).filter((w) => clash(w, ask));
  const owners = (ask) => held.filter((c) => clash(c, ask)).map((c) => c.who);
  // Does a wait for b, directly or through others?
  function waitsFor(a, b, seen = []) {
    if (seen.includes(a)) return false;
    return line.some(
      (w, i) => w.who === a && targets(w, i).some((name) => name === b || waitsFor(name, b, [...seen, a])),
    );
  }
  const targets = (w, i) => [...owners(w), ...before(w, i).map((o) => o.who)];
  const depends = (w, who) => w.who !== who && waitsFor(w.who, who);
  const blocked = (ask, end) => owners(ask).length > 0 || before(ask, end).some((w) => !depends(w, ask.who));
  function grant(ask, rule = false) {
    for (const at of ask.keys) {
      let mine = held.find((c) => c.who === ask.who && c.mode === ask.mode && same(c.keys[0], at));
      if (!mine) held.push((mine = { who: ask.who, mode: ask.mode, keys: [at] }));
      mine.rule = rule;
    }
  }
  const find = (ask) =>
    line.findIndex((w) => w.who === ask.who && w.mode === ask.mode && w.keys.map(text).sort().join() === ask.keys.map(text).sort().join());
  return {
    get held() {
      return held;
    },
    get line() {
      return line;
    },
    clash,
    owners,
    waitsFor,
    claim(ask, wait) {
      const at = find(ask);
      if (!blocked(ask, at < 0 ? line.length : at)) {
        if (at >= 0) line.splice(at, 1);
        grant(ask);
        return "granted";
      }
      if (!wait) return "denied";
      if (at >= 0) return "waiting";
      if (owners(ask).some((name) => waitsFor(name, ask.who))) return "circle";
      const later = line.filter((w) => depends(w, ask.who));
      line = [...line.filter((w) => !later.includes(w)), ask, ...later];
      return "waiting";
    },
    edit(ask) {
      if (blocked(ask, line.length)) return false;
      // A wider claim made on purpose already covers what a rule holds.
      if (!held.some((c) => c.who === ask.who && c.mode === "x" && !c.rule && prefix(c.keys[0], ask.keys[0]))) grant(ask, true);
      return true;
    },
    release(who, at) {
      const mine = held.filter((c) => c.who === who && same(c.keys[0], at));
      if (mine.length) held = held.filter((c) => !mine.includes(c));
      else line = line.filter((w) => w.who !== who || !w.keys.some((k) => same(k, at)));
    },
    exit(who) {
      held = held.filter((c) => c.who !== who);
      line = line.filter((w) => w.who !== who);
    },
    // Serves places from the front. Returns who got a turn.
    settle() {
      const served = [];
      for (const w of [...line])
        if (!owners(w).length && !before(w, line.indexOf(w)).length) {
          line.splice(line.indexOf(w), 1);
          grant(w);
          served.push(w.who);
        }
      return served;
    },
  };
}

async function run(seed, steps) {
  const pick = random(seed);
  const state = { claims: {}, shares: {}, touches: {}, events: [], sessions: {}, epoch: 0 };
  const mail = [];
  const emit = (event) => event.kind === "granted" && mail.push(event.to);
  const { routes, releaseAllOf, line } = createLeases({
    state,
    emit,
    isLive: (id) => people.includes(id),
    save() {},
    markClaim() {},
  });
  const model = oracle();
  const seen = { waiting: 0, circle: 0, served: 0 };
  const resource = () => ["r" + pick(3), ...(pick(3) ? [] : ["c" + pick(2)])];
  for (let i = 0; i < steps; i++) {
    const who = people[pick(people.length)];
    const at = resource();
    const where = "seed " + seed + " step " + i + " " + who;
    const op = pick(20);
    if (op < 12) {
      const keys = [at, ...(pick(3) ? [] : [resource()])].filter((k, n, all) => all.findIndex((o) => same(o, k)) === n);
      const ask = { who, mode: pick(4) ? "x" : "s", keys };
      const wait = pick(4) > 0;
      const expected = model.claim(ask, wait);
      const r = await routes["POST /claim"]({ session: who, keys: keys.map(text), mode: ask.mode, ...(wait && { wait: 0 }) });
      const actual = r.granted ? "granted" : r.circle ? "circle" : r.code === 202 ? "waiting" : "denied";
      assert.equal(actual, expected, where);
      if (actual === "circle") {
        assert.equal(r.circle[0], who, where);
        assert.equal(r.circle.at(-1), who, where);
        r.circle.slice(1, -1).forEach((name, n) => assert(model.waitsFor(name, r.circle[n + 2]), where));
      }
      if (actual in seen) seen[actual]++;
    } else if (op < 14) {
      const r = routes["POST /guard"]({ session: who, hold: [text(at)], call: "c" });
      assert.equal(r.granted, model.edit({ who, mode: "x", keys: [at] }), where);
    } else if (op < 19) {
      const key = pick(3) ? at : (model.held.find((c) => c.who === who)?.keys[0] ?? at);
      routes["POST /release"]({ session: who, key: text(key) });
      model.release(who, key);
    } else {
      releaseAllOf(who, "left");
      model.exit(who);
    }
    await new Promise(setImmediate);
    const served = model.settle();
    seen.served += served.length;
    assert.deepEqual(mail.splice(0), served, where);
    const claims = Object.values(state.claims).map((c) => c.holder + c.mode + c.parsed.display);
    assert.deepEqual(claims.sort(), model.held.map((c) => c.who + c.mode + text(c.keys[0])).sort(), where);
    assert.deepEqual(line().map((w) => w.who + w.mode + w.keys), model.line.map((w) => w.who + w.mode + w.keys.map(text)), where);
    for (const [n, a] of model.held.entries()) for (const b of model.held.slice(n + 1)) assert(!model.clash(a, b), where);
    for (const name of people) assert(!model.waitsFor(name, name), where + " left a circle");
    for (const w of line()) assert(w.behind.length, where + " left a free place waiting");
  }
  assert(seen.waiting > 50 && seen.circle > 5 && seen.served > 50, JSON.stringify(seen));
}

for (const seed of [5, 81, 1234, 90001])
  test("places in line are served in order, all or none, without circles, seed " + seed, () => run(seed, 1500));
