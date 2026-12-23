import assert from "node:assert/strict";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadRules } from "../skills/roster/scripts/src/rules.mjs";
import { simpleCommands } from "../skills/roster/scripts/src/shell.mjs";
import { hosted } from "./hosted.mjs";

test("rules reject control characters, symlinks, deep shell nesting, and dedupe repeated holds", async (t) => {
  const { box, cwd, bash } = await hosted(t);
  const file = join(cwd, ".roster.json");
  const outside = join(box.dir, "outside.json");
  writeFileSync(outside, JSON.stringify({ rules: [{ run: "ls", needs: "task:leaked" }] }));

  symlinkSync(outside, file);
  const [sym] = loadRules(cwd);
  assert.deepEqual(sym.rules, []);
  assert.match(sym.error, /regular file/);
  rmSync(file);

  for (const bad of ["echo '\x1b[31mred'", "echo 'a\nb'", "echo 'a\rb'", "echo 'a\x9bb'"]) {
    writeFileSync(file, JSON.stringify({ rules: [{ run: bad, needs: "task:x" }] }));
    const [loaded] = loadRules(cwd);
    assert.deepEqual(loaded.rules, [], JSON.stringify(bad));
    assert.match(loaded.error, /run/);
  }

  assert.doesNotThrow(() => simpleCommands("$(".repeat(15000)));
  assert.doesNotThrow(() => simpleCommands("(".repeat(15000)));

  writeFileSync(file, JSON.stringify({ rules: [{ run: "ls", needs: "task:x" }] }));
  const prev = process.env.ROSTER_STRICT;
  process.env.ROSTER_STRICT = "1";
  try {
    const out = await bash(Array(260).fill("ls").join("; "));
    assert.equal(out.permissionDecision, undefined);
  } finally {
    if (prev === undefined) delete process.env.ROSTER_STRICT;
    else process.env.ROSTER_STRICT = prev;
  }
});
