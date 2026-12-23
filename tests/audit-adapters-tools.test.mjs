import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathsInToolInput } from "../skills/roster/scripts/src/resources.mjs";

const cwd = join(tmpdir(), "roster demo");
const at = (...files) => files.map((file) => join(cwd, file));
const extract = (tool, input) => pathsInToolInput(tool, input, cwd, { strict: true });

// Shapes taken from the tool schemas of omp 19.8.2. "sloppy" is its default edit mode.
test("every omp edit mode names the files it changes", () => {
  const sloppy = '@@:open a.txt\n@@:find\nold\n@@:rep\n\\@@:open literal\n@@:open "b c.txt"\n@@:find\nx\n@@:rep\ny\n';
  const patch = "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b c.txt\n@@\n-x\n+y\n*** End Patch";
  const hashline = '[a.txt#AA01]\nPUT 1.=1:\n+MV fake\nMV "b c.txt"\n';
  const magic = "# a.txt\n- change `x`\n```sh\n# not a file\n```\n# b c.txt\n- del `y`\n";
  for (const input of [sloppy, patch, hashline, magic])
    assert.deepEqual(extract("edit", { input }), at("a.txt", "b c.txt"), input);
  const rename = { path: "a.txt", edits: [{ op: "update", rename: "b c.txt", diff: "@@\n-x\n+y" }] };
  assert.deepEqual(extract("edit", rename), at("a.txt", "b c.txt"));
});

// Names as Claude Code and Codex (mcp__server__tool) and Antigravity (mcp_server_tool) report them.
test("file tools of an MCP server are guarded by absolute path", () => {
  const file = join(cwd, "a.txt");
  for (const prefix of ["mcp__filesystem__", "mcp__my_fs__", "mcp_filesystem_"]) {
    assert.deepEqual(extract(prefix + "write_file", { path: file, content: "" }), [file]);
    assert.deepEqual(extract(prefix + "edit_file", { path: file, edits: [{ oldText: "a", newText: "b" }] }), [file]);
    const move = { source: file, destination: join(cwd, "b.txt") };
    assert.deepEqual(extract(prefix + "move_file", move), at("a.txt", "b.txt"));
    assert.deepEqual(extract(prefix + "read_file", { path: file }), []);
  }
  // A server can address another machine or repository. Its relative paths say nothing about this one.
  assert.deepEqual(extract("mcp__github__delete_file", { owner: "o", repo: "r", path: "src/a.txt" }), []);
});
