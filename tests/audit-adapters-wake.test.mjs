import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { idlePrompt } from "../skills/roster/scripts/src/wake.mjs";
import { sandbox } from "./sandbox.mjs";

// Bottom of an idle Claude Code 2.1.356 pane.
const rule = "─".repeat(36);
const pane = (...input) => ["Sonnet 4.5", rule, ...input, rule, "  ⏸ manual mode on · ? for shortcuts"].join("\n");

test("an empty Claude Code prompt is idle with a footer below it, a draft is not", () => {
  assert.deepEqual(idlePrompt(pane("❯ ")), { input: "" });
  assert.deepEqual(idlePrompt(pane("❯ half a thought")), { input: "half a thought" });
  assert.equal(idlePrompt(pane("❯ first line", "  second line")).input, undefined);
  assert.equal(idlePrompt(pane("❯ ", "  second line")).input, undefined);
  assert.equal(idlePrompt(pane("❯ ") + "\n  esc to interrupt").input, undefined);
});

test("a wake reaches Claude Code and leaves a pane too narrow to verify alone", {
  skip: process.platform === "win32",
}, async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  const bin = join(s.dir, "fake-tmux");
  const sent = join(s.dir, "sent");
  s.env.ROSTER_TMUX_WAKE = "1";
  s.env.ROSTER_TMUX_BIN = bin;
  // %1 is wide. %2 is 36 columns, so the text wraps the way it does in a real pane.
  writeFileSync(
    bin,
    `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(4);
const pane = args[args.indexOf("-t") + 1];
const file = "typed-" + pane;
const width = pane === "%2" ? 36 : 100;
const rule = "─".repeat(width);
if (args[0] === "display-message") {
  const values = { pane_pid: ${process.pid}, pane_current_command: "2.1.356", pane_in_mode: 0, pane_width: width };
  console.log(args.at(-1).replace(/#{(\\w+)}/g, (_, name) => values[name]));
} else if (args[0] === "capture-pane") {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const rows = ("❯ " + text).match(new RegExp(".{1," + width + "}", "g"));
  console.log([rule, ...rows, rule, "  ? for shortcuts"].join("\\n"));
} else {
  if (args.includes("-l")) writeFileSync(file, args.at(-1));
  appendFileSync("sent", pane + " " + args.at(-1) + "\\n");
}
`,
    { mode: 0o700 },
  );
  await s.start();
  await s.request("/hello", { session: "sender" });
  for (const n of [2, 1]) {
    const session = "worker" + n;
    const tmux = { socket: "/fake", pane: "%" + n };
    await s.request("/hello", { session, harness: "claude", pid: process.pid, tmux });
    await s.request("/dispatch", { session: "sender", to: session, title: "Job", body: "Text" });
  }
  const read = () => (existsSync(sent) ? readFileSync(sent, "utf8") : "");
  for (let i = 0; i < 100 && !(read().includes("Enter") && s.log.includes("wake worker2")); i++) await delay(50);
  assert.equal(read(), "%1 [roster dispatch] Check pending tasks.\n%1 Enter\n", s.log);
});
