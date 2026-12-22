import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cpus, platform, arch } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { root, sandbox } from "../tests/sandbox.mjs";
import { linearReference } from "./reference.mjs";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string", default: root },
    rounds: { type: "string", default: "7" },
    profile: { type: "string" },
    workload: { type: "string", default: "all" },
    reference: { type: "boolean" },
    "touch-reference": { type: "boolean" },
  },
});
const rounds = Number(values.rounds);
assert(Number.isSafeInteger(rounds) && rounds > 0);
function runtime(dir) {
  const scripts = resolve(dir, "skills", "roster", "scripts");
  return existsSync(join(scripts, "rosterd.mjs")) ? scripts : resolve(dir);
}
const sides = { candidate: runtime(values.candidate) };
const touchOnly = values["touch-reference"];
assert([values.baseline, values.reference, touchOnly].filter(Boolean).length <= 1, "Choose one comparison");
if (values.reference || touchOnly) sides.baseline = linearReference(sides.candidate, touchOnly);
if (values.baseline) sides.baseline = runtime(values.baseline);
const names = Object.keys(sides);
function fingerprint(dir) {
  const files = ["roster.mjs", "rosterd.mjs"];
  const source = join(dir, "src");
  if (existsSync(source)) {
    for (const file of readdirSync(source).sort()) if (file.endsWith(".mjs")) files.push("src/" + file);
  }
  const hash = createHash("sha256");
  for (const file of files)
    hash
      .update(file + "\0")
      .update(readFileSync(join(dir, file)))
      .update("\0");
  return hash.digest("hex");
}
const report = {
  comparison: touchOnly
    ? "same server with the original touch lookup"
    : values.reference
      ? "same server with a linear claim scan"
      : values.baseline
        ? "external baseline"
        : "single server",
  system: [platform(), arch(), cpus()[0]?.model, process.version],
  sourceSha256: Object.fromEntries(names.map((name) => [name, fingerprint(sides[name])])),
  sha256: Object.fromEntries(
    names.map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(sides[name], "rosterd.mjs")))
        .digest("hex"),
    ]),
  ),
  rounds,
  unit: "ms per request",
  results: {},
};

function seed(dir, count, posts) {
  const now = Date.now();
  const sessions = {};
  for (const id of ["writer", "reader"]) {
    sessions[id] = { id, harness: "bench", status: "active", joined: now, lastBeat: now, cwd: "", repo: "" };
  }
  const claims = {};
  for (let i = 0; i < count; i++) {
    const segs = ["project", "src", "file-" + i];
    const display = "/" + segs.join("/");
    const key = "file://" + display;
    claims[key] = {
      holder: "writer",
      raw: "file:" + display,
      display,
      mode: "x",
      epoch: i + 1,
      since: now,
      parsed: { scheme: "file", authority: "", segs, key, display },
    };
  }
  writeFileSync(join(dir, "state.json"), JSON.stringify({ epoch: count, sessions, claims }));
  if (!posts) return;
  mkdirSync(join(dir, "forums"));
  const rows = Array.from({ length: posts }, (_, i) =>
    JSON.stringify({
      id: "p" + String(i + 1).padStart(5, "0"),
      channel: "team:bench",
      ts: now + i,
      author: "writer",
      title: "Result " + i,
      body: String(i).padEnd(2048, "x"),
      tags: ["NOTE"],
      score: i,
      mentions: [],
      ref: "",
      uuid: String(i),
      bodyChars: 2048,
    }),
  );
  writeFileSync(join(dir, "forums", "team__bench.jsonl"), rows.join("\n") + "\n");
}

function checks(count, posts) {
  const keys = Array.from({ length: 32 }, (_, i) => "file:/project/src/file-" + (i < 4 ? i : count + i));
  const payload = { session: "reader", keys };
  const touch = (data) => {
    assert.equal(data.ok, true);
    assert.equal(data.warn.length, 4);
    for (let i = 0; i < 4; i++) {
      assert(data.warn[i].includes("file-" + i + "`") && data.warn[i].includes("writer"));
    }
  };
  const board = (data) => {
    assert.equal(data.sessions.length, 2);
    assert.equal(data.claims.length, count);
    assert.equal(data.forums.length, +!!posts);
    if (posts) {
      assert.equal(data.forums[0].count, posts);
      assert.equal(data.forums[0].bestScore, posts - 1);
    }
  };
  if (posts)
    return [
      ["board", 12, async (s) => board(await s.request("/board?format=json"))],
      ["board-cli", 1, async (s) => board(JSON.parse(await s.cli("board", "--json")))],
      [
        "channels",
        12,
        async (s) => {
          const r = await s.request("/forum/channels?session=reader");
          assert.equal(r.channels[0].unread, posts);
          assert.equal(r.channels[0].latestTitle, "Result " + (posts - 1));
        },
      ],
      [
        "read",
        12,
        async (s) => {
          const r = await s.request("/forum/post?channel=team:bench&id=p00042");
          assert.equal(r.id, "p00042");
          assert.equal(r.body, "41".padEnd(2048, "x"));
        },
      ],
      [
        "read-random",
        100,
        async (s, i) => {
          const n = (i * 7919 + 47) % posts;
          const id = "p" + String(n + 1).padStart(5, "0");
          const row = await s.request("/forum/post?channel=team:bench&id=" + id);
          assert.equal(row.id, id);
          assert.equal(row.body, String(n).padEnd(2048, "x"));
        },
      ],
    ];
  return [
    ["touch", count > 100 ? 10 : 100, async (s) => touch(await s.request("/touch", payload))],
    [
      "touch-sustained",
      100,
      async (s, i) => {
        const offset = (i * 37) % (count - 4);
        const paths = keys.map((_, j) => "file:/project/src/file-" + (j < 4 ? j + offset : count + i * 32 + j));
        const data = await s.request("/touch", { session: "reader", keys: paths });
        assert.equal(data.ok, true);
        assert.equal(data.warn.length, 4);
        for (let j = 0; j < 4; j++) {
          assert(data.warn[j].includes("file-" + (offset + j) + "\x60") && data.warn[j].includes("writer"));
        }
      },
    ],
    [
      "touch-cli",
      1,
      async (s) =>
        touch(JSON.parse(await s.cli("touch", "--session", "reader", ...keys.flatMap((k) => ["--key", k])))),
    ],
    [
      "deny",
      50,
      async (s) => {
        const r = await s.request("/claim", { session: "reader", key: keys[1] }, 409);
        assert.equal(r.granted, false);
        assert.equal(r.conflicts.length, 1);
        assert.equal(r.conflicts[0].holder, "writer");
      },
    ],
    [
      "claim-release",
      20,
      async (s, i) => {
        const p = { session: "reader", key: keys[4 + (i % 28)], quiet: true };
        const c = await s.request("/claim", p);
        assert.equal(c.granted, true);
        assert(!c.renewed && c.epoch > count);
        assert.equal((await s.request("/release", p)).ok, true);
      },
    ],
  ];
}

const median = (a) => {
  const sorted = [...a].sort((x, y) => x - y);
  return (sorted[Math.floor((a.length - 1) / 2)] + sorted[Math.floor(a.length / 2)]) / 2;
};

async function run(label, count, posts) {
  const boxes = {};
  try {
    for (const name of names) {
      const s = (boxes[name] = sandbox(sides[name]));
      seed(s.dir, count, posts);
      await s.start(
        values.profile
          ? [
              "--cpu-prof",
              "--cpu-prof-dir=" + resolve(values.profile),
              "--cpu-prof-name=" + label + "-" + name + ".cpuprofile",
            ]
          : [],
      );
    }
    for (const [work, loops, fn] of checks(count, posts)) {
      if (touchOnly && !work.startsWith("touch")) continue;
      const result = { loops, errors: 0 };
      for (const name of names) {
        for (let i = 0; i < Math.min(5, loops); i++) await fn(boxes[name], i);
        result[name] = { samples: [] };
      }
      for (let round = 0; round < rounds; round++) {
        for (const name of round % 2 ? names.toReversed() : names) {
          const start = performance.now();
          for (let i = 0; i < loops; i++) await fn(boxes[name], i);
          result[name].samples.push((performance.now() - start) / loops);
        }
      }
      for (const name of names) {
        const side = result[name];
        side.median = median(side.samples);
        side.range = [Math.min(...side.samples), Math.max(...side.samples)];
      }
      if (result.baseline) result.speedup = result.baseline.median / result.candidate.median;
      report.results[label + "/" + work] = result;
      console.error(label, work, result.candidate.median.toFixed(3), result.speedup?.toFixed(1) ?? "");
    }
  } finally {
    await Promise.all(Object.values(boxes).map((s) => s.close()));
  }
}

for (const [label, claims, posts] of [
  ["small", 32, 0],
  ["large", 10000, 0],
  ["history", 32, 10000],
]) {
  if ((values.reference || touchOnly) && posts) continue;
  if (values.workload === "all" || values.workload === label) await run(label, claims, posts);
}
assert(Object.keys(report.results).length, "Unknown workload");
console.log(JSON.stringify(report, null, 2));
