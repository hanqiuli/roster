import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normKey, relation } from "../skills/roster/scripts/src/claims.mjs";
import { peerSummary } from "../skills/roster/scripts/src/peers.mjs";
import { repoRoot } from "../skills/roster/scripts/src/presence.mjs";
import { commandChecks, pathsInToolInput, resourcesInCommand, toolResources } from "../skills/roster/scripts/src/resources.mjs";
import { hosted } from "./hosted.mjs";

const windows = process.platform === "win32";
const bashPath = (path) => windows ? path.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1") : path;

test("drive, home and share aliases use file identities only on Windows", () => {
  for (const [path, alias] of [
    ["C:\\Users\\X\\ReadMe", "/c/Users/x/readme"],
    ["c:/Users/X/ReadMe", "file:///C:/USERS/X/readme"],
    ["C:\\", "/c"],
    ["C:\\", "file:///c:"],
    ["\\\\Server\\Share\\Folder\\file", "file://server/SHARE/folder/file"],
    ["~\\Source\\file", "dir:~/source/File"],
  ]) {
    const parsed = normKey(path);
    if (windows) {
      assert.equal(parsed.scheme, "file");
      assert.equal(relation(parsed, normKey(alias)), "eq", path);
      assert.equal(normKey(parsed.key).key, parsed.key);
    } else assert.notEqual(parsed?.scheme, "file", path);
  }
  assert.notEqual(normKey("file:/c/one").key, normKey("file:/d/one").key);
  assert.notEqual(normKey("task:ReadMe").key, normKey("task:readme").key);
  assert.notEqual(normKey("s3://bucket/Name").key, normKey("s3://bucket/name").key);
});

test("Git Bash paths agree across edits, working directories and redirects", () => {
  const cwd = windows ? "D:\\Other" : "/other";
  const target = windows ? "C:\\Users\\X\\a b" : "/c/Users/X/a b";
  const file = "/c/Users/X/a b";
  for (const tool of ["write", "mcp__filesystem__edit_file"])
    assert.deepEqual(pathsInToolInput(tool, { path: file }, cwd), [target]);
  assert.deepEqual(pathsInToolInput("edit", { path: "a b:4-9" }, "/c/Users/X"), [target]);
  assert.deepEqual(toolResources("shell", { cmd: "rm 'a b'", workdir: "/c/Users/X" }, cwd).check, ["file:" + target]);
  for (const command of ["cd /c/Users/X && rm 'a b'", "git -C /c/Users/X restore 'a b'", "echo > '/c/Users/X/a b'"])
    assert.deepEqual(commandChecks(command, cwd).check, ["file:" + target]);
  const tmp = join(windows ? tmpdir() : "/tmp", "out");
  assert.deepEqual(commandChecks("make > /tmp/out 2>/dev/null", cwd).check, ["file:" + tmp]);
  assert.equal(normKey("file:/tmp/out").key, normKey("file:" + tmp).key);
  assert.deepEqual(commandChecks("tee dev/null /dev/stdout", cwd).check, ["file:" + join(cwd, "dev/null")]);
});

test("command paths and local copy operands follow the host filesystem", () => {
  const cwd = windows ? "D:\\Work" : "/work";
  const rm = windows ? "C:\\Git\\bin\\RM.EXE" : "/bin/rm";
  const file = windows ? "C:\\dev\\File" : "/project/dev/File";
  assert.deepEqual(commandChecks([rm, file], cwd).check, ["file:" + file]);
  const folder = windows ? "out\\" : "out/";
  assert.deepEqual(commandChecks(["cp", file, folder], cwd).check, ["file:" + join(cwd, "out/File")]);
  assert.deepEqual(commandChecks(["aws", "s3", "cp", file, "s3://bucket/in/"], cwd).check, ["s3://bucket/in/File"]);
  for (const cmd of ["scp", "rsync"])
    assert.deepEqual(resourcesInCommand([cmd, file, "worker:/dst"]), ["pod:worker"]);
  assert.deepEqual(commandChecks([windows ? "Vite.CMD" : "vite", "-p", "3100"], cwd).check, ["port:3100"]);
});

test("hook claims keep the edited name after restart and block shell aliases", async (t) => {
  const { box, cwd, hook, denial, hold } = await hosted(t);
  const spelling = bashPath(cwd);
  const edited = join(cwd, "My File.txt");
  const other = windows ? spelling.toUpperCase() : spelling;
  const repo = repoRoot(other);
  assert.ok(repo);
  const peer = { id: "peer", repo, status: "active" };
  assert.equal(peerSummary({ peer }, { repo: cwd }).repo, "peer");
  await hold(join(cwd, "Held.txt"));
  await hook("SessionStart");
  assert.match(await denial("rm '" + other + "/" + (windows ? "HELD.TXT" : "Held.txt") + "'"), /claimed by peer/);
  await hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: "My File.txt" }, cwd: spelling });
  await box.stop();
  await box.start();
  assert.ok((await box.request("/board")).claims.some((claim) => claim.display === edited));
  await box.request("/guard", { session: "peer", files: [bashPath(edited)] }, 409);
});
