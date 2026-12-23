import test from "node:test";
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { pathsInToolInput, resourcesInCommand, toolResources } from "../skills/roster/scripts/src/resources.mjs";

const cwd = join(tmpdir(), "roster demo");
const at = (...files) => files.map((file) => join(cwd, file));

test("a patch requests both sides of a move, added and deleted files, once", () => {
  const body = [
    "*** Begin Patch",
    "*** Update File: src/old name",
    "*** Move to: src/new name",
    "+*** Add File: fake",
    "*** Add File: ./lib/../file:10",
    "*** Delete File: src/obsolete",
    "*** Update File: src/new name",
    "*** End Patch",
  ].join("\r\n");
  const expected = at("src/old name", "src/new name", "file:10", "src/obsolete");
  for (const input of [body, { input: body }, { patch: body }, { patchText: body }, { patch_text: body }]) {
    assert.deepEqual(pathsInToolInput("apply_patch", input, cwd), expected);
  }
  assert.deepEqual(pathsInToolInput("functions.apply_patch", body, cwd), expected);
});

test("registered file tools cover different hosts and ignore reads", () => {
  for (const [tool, input] of [
    ["Write", { file_path: "demo" }],
    ["NotebookEdit", { notebook_path: "demo" }],
    ["write_to_file", { TargetFile: "demo" }],
    ["multi_replace_file_content", { TargetFile: "demo" }],
    ["edit_file", { Path: "demo" }],
    ["Edit", { path: "demo:4-9:raw" }],
    ["ast_edit", { paths: ["./demo", "demo", "https://test.invalid", 2] }],
    ["write_file", { path: pathToFileURL(join(cwd, "demo")).href }],
    ["edit", { input: "[demo#AA01]\n+updated" }],
  ]) {
    assert.deepEqual(toolResources(tool, input, cwd), { files: ["file:" + join(cwd, "demo")], keys: [] });
  }
  assert.deepEqual(pathsInToolInput("move_file", { source: "a", destination: "b" }, cwd), at("a", "b"));
  assert.deepEqual(pathsInToolInput("write_file", { filePath: "literal:12" }, cwd), at("literal:12"));
  assert.deepEqual(pathsInToolInput("write", { path: "~/demo" }), [join(homedir(), "demo")]);
  assert.deepEqual(pathsInToolInput("read", { path: "a" }, cwd), []);
  assert.deepEqual(pathsInToolInput("str_replace_editor", { command: "view", path: "a" }, cwd), []);
  assert.deepEqual(pathsInToolInput("edit", { path: "a" }), []);
  assert.deepEqual(pathsInToolInput("write", { source: "file contents" }, cwd), []);
});

test("strict extraction detects missing paths and incomplete multi-file edits", () => {
  const extract = (tool, input) => toolResources(tool, input, cwd, { strict: true });
  for (const [tool, input] of [
    ["Write", {}],
    ["Edit", null],
    ["move_file", { source: "a" }],
    ["apply_patch", { input: "??? " }],
    ["ast_edit", { paths: ["a", null] }],
    ["ast_edit", { paths: ["a", "https://example.invalid/file"] }],
    ["apply_patch", "*** Add File: a\n*** Update File: /tmp/host-adapters-review.NdMoVo/invalid\0name"],
  ])
    assert.throws(() => extract(tool, input), /Unrecognized file path/);
  assert.deepEqual(
    extract("move_file", { oldPath: "a", newPath: "b" }).files,
    at("a", "b").map((s) => "file:" + s),
  );
  assert.deepEqual(extract("str_replace_editor", { command: "view" }).files, []);
  assert.deepEqual(extract("Read", {}).files, []);
  assert.deepEqual(extract("unknown", {}).files, []);
});

test("shell hints link jobs to their own SSH host and omit URL query strings", () => {
  const command = [
    'ssh -p 22 -i "key file" root@host-a "tmux new-session -d -s build"',
    "ssh -J proxy test@host-b 'screen -dmS review'",
    "aws s3 cp s3://bucket/a?token=private gs://output/b",
    "echo r2://assets/logo.png s3://bucket/a",
  ].join(" && ");
  const keys = [
    "s3://bucket/a",
    "gs://output/b",
    "r2://assets/logo.png",
    "pod:host-a",
    "job:host-a:build",
    "pod:host-b",
    "job:host-b:review",
  ];
  for (const [tool, input] of [
    ["Bash", { command }],
    ["exec_command", { cmd: command }],
    ["run_command", { CommandLine: command }],
    ["shell", { command: ["sh", "-c", command] }],
  ]) {
    const found = toolResources(tool, input, cwd);
    assert.deepEqual({ files: found.files, keys: found.keys }, { files: [], keys });
  }
  assert.deepEqual(toolResources("read", { command }, cwd), { files: [], keys: [] });
  assert.deepEqual(resourcesInCommand("ssh -l user -p 2222 node 'tmux attach -t main:3'"), [
    "pod:node",
    "job:node:main",
  ]);
  assert.deepEqual(resourcesInCommand("ssh -p 22 && ssh $TARGET && ssh-keygen"), []);
  assert.deepEqual(resourcesInCommand(null), []);
});
