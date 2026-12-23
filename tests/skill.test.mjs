import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { root, sandbox } from "./sandbox.mjs";

function install(t) {
  const work = mkdtempSync(join(tmpdir(), "roster install "));
  const skill = join(work, ".agents", "skills", "roster");
  cpSync(join(root, "skills", "roster"), skill, { recursive: true });
  const s = sandbox(join(skill, "scripts"));
  t.after(async () => {
    await s.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  });
  return { s, skill };
}

test("the skill runs on its own from a path with spaces and the demo leaves the user's profile alone", async (t) => {
  const { s, skill } = install(t);
  const metadata = JSON.parse(readFileSync(join(root, "package.json")));
  assert.equal((await s.cli("--version")).trim(), metadata.version);
  const report = JSON.parse(await s.cli("demo", "--json"));
  assert.equal(report.ok, true);
  assert.match(report.editor, /^[a-z]+[0-9]*$/);
  assert.match(report.tester, /^[a-z]+[0-9]*$/);
  assert.notEqual(report.editor, report.tester);
  const many = JSON.parse(await s.cli("demo", "--agents", "10000", "--json"));
  assert.equal(many.agents, 10000);
  assert.equal(many.unique, 10000);
  assert.match(many.tester, /^[a-z]+-[a-z]+$/);
  assert.match(many.result, /Verified the handoff/);
  for (const count of ["0", "1", "2.5", "10001", "lots"]) {
    await assert.rejects(s.cli("demo", "--agents", count), { code: 2 });
  }
  assert(!existsSync(join(s.dir, "daemon.json")));
  assert(!existsSync(join(s.dir, "state.json")));
  assert(!existsSync(join(skill, "node_modules")));
});

test("standalone agents in different skill folders can safely hand over the same file", async (t) => {
  const { s: first } = install(t);
  const { s: second } = install(t);
  const other = (...args) => second.cli(...args, "--dir", first.dir);
  await first.start();
  const { session: editor } = JSON.parse(await first.cli("hello", "--manual", "--harness", "editor"));
  const { session: reviewer } = JSON.parse(await other("hello", "--manual", "--harness", "reviewer"));
  assert.notEqual(reviewer, editor);
  const key = "file:" + join(first.dir, "work", "source file.js");
  const claim = ["claim", "--key", key, "--session", reviewer];
  const { epoch } = JSON.parse(await first.cli("claim", "--session", editor, "--key", key));
  await assert.rejects(other(...claim), (error) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).conflicts[0].holder, editor);
    return true;
  });
  await first.cli("handoff", "--session", editor, "--key", key, "--body", "Ready for review");
  const { messages } = JSON.parse(await other("inbox", "--session", reviewer));
  assert(messages.some((item) => item.kind === "handoff" && item.body === "Ready for review"));
  assert.deepEqual(JSON.parse(await other("mail", "--session", reviewer)).messages, []);
  await assert.rejects(other(...claim), { code: 1 });
  await first.cli("release", "--session", editor, "--key", key, "--epoch", String(epoch));
  assert(JSON.parse(await other(...claim)).epoch > epoch);
  await other("leave", "--session", reviewer);
  assert.deepEqual(JSON.parse(await first.cli("board", "--json")).claims, []);
  await first.cli("leave", "--session", editor);
});
