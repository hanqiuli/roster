import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import vm from "node:vm";
import { root } from "./sandbox.mjs";

const source = readFileSync(join(root, "skills/roster/scripts/src/panel/app.js"), "utf8");

// Just enough of a page to run the panel script.
function open(hash, board) {
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  class Element {
    constructor(tag) {
      Object.assign(this, { tag, children: [], attributes: {}, className: "", textContent: "", value: "", parent: null });
      this.classList = { add: (name) => (this.className += " " + name) };
    }
    get html() {
      return [this.tag, this.className, this.textContent, ...this.children.map((c) => c.html ?? c)].join("|");
    }
    get lastChild() {
      return this.children.at(-1);
    }
    getContext = () => ctx;
    setAttribute = (name, value) => (this.attributes[name] = value);
    removeAttribute = (name) => delete this.attributes[name];
    append(...items) {
      for (const item of items) item.parent = this;
      this.children.push(...items);
    }
    replaceChildren(...items) {
      this.children = [];
      this.append(...items);
    }
    replaceWith(item) {
      item.parent = this.parent;
      this.parent.children[this.parent.children.indexOf(this)] = item;
    }
    remove() {
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
    }
    isEqualNode = (other) => this.html === other.html;
    contains = (other) => this === other || this.children.some((c) => c.contains?.(other));
    querySelector = () => null;
  }
  const found = {};
  const nav = ["Sessions", "Claims", "Dispatches", "Forums"].map((name) => {
    const button = new Element("button");
    button.textContent = name;
    return button;
  });
  const events = {};
  const page = {
    keys: [],
    rows: () => found["#rows"].children,
    count: () => String(found["#count"].textContent),
    open: (i) => nav[i].onclick(),
    location: { hash, pathname: "/panel" },
    fire: (name) => events[name]?.(),
  };
  const on = (name, handler) => (events[name] = handler);
  const sandbox = {
    document: {
      querySelector: (name) => (found[name] ??= new Element(name)),
      querySelectorAll: () => nav,
      createElement: (tag) => new Element(tag),
      addEventListener: on,
      hidden: false,
    },
    addEventListener: on,
    location: page.location,
    history: { replaceState: () => (page.location.hash = "") },
    sessionStorage: { getItem: () => null, setItem() {} },
    fetch: async (_, { headers }) => {
      page.keys.push(headers.authorization);
      return { ok: true, json: async () => structuredClone(board) };
    },
    setInterval: (refresh) => (page.refresh = refresh),
    AbortSignal,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox);
  return page;
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};
const session = (id, focus) => ({ id, harness: "codex", focus, status: "active", lastBeat: 0 });
const board = () => ({
  now: 1000,
  sessions: [session("one", "first"), session("two", "second")],
  claims: [],
  dispatches: [],
  forums: [],
  recent: [],
});

test("a fresh panel link works in a tab that is already open", async () => {
  const page = open("#old", board());
  await settle();
  page.location.hash = "#new";
  page.fire("hashchange");
  await settle();
  assert.deepEqual(page.keys, ["Bearer old", "Bearer new"]);
  assert.equal(page.location.hash, "", "the key must not stay in the address");
});

test("a board change replaces only the rows that changed", async () => {
  const data = board();
  const page = open("#key", data);
  await settle();
  const [one, two] = page.rows();
  data.sessions[1].focus = "something else";
  data.sessions.push(session("three", "third"));
  await page.refresh();
  assert.equal(page.rows()[0], one, "an unchanged row keeps its focus and selection");
  assert.notEqual(page.rows()[1], two);
  assert.equal(page.rows().length, 3);
  data.sessions.splice(1);
  await page.refresh();
  assert.deepEqual(page.rows(), [one]);
});

test("the panel says how many dispatches it leaves out", async () => {
  const job = (n) => ({ id: "d" + n, status: "done", from: "one", to: "two", title: "job " + n, ts: 0 });
  const page = open("#key", { ...board(), dispatches: [job(1), job(2)], dispatchTotal: 90 });
  await settle();
  page.open(2);
  assert.equal(page.count(), "2 of 90");
  page.open(0);
  assert.equal(page.count(), "2");
});
