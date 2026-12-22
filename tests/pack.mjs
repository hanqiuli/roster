import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { root } from "./sandbox.mjs";

const temp = mkdtempSync(join(tmpdir(), "roster-pack-"));
const read = (file) => readFileSync(file, "utf8");
const pkg = JSON.parse(read(join(root, "package.json")));
const npm = process.env.npm_execpath;
const flags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 60000 });

try {
  assert(npm, "Run with npm run check:pack");
  const [pack] = JSON.parse(run(root, npm, "pack", "--pack-destination", temp, "--json", ...flags));
  run(temp, npm, "install", "--prefix", temp, join(temp, pack.filename), ...flags);
  const installed = join(temp, "node_modules", pkg.name);
  for (const { path } of pack.files) {
    const file = join(installed, path);
    assert(existsSync(file), path);
    if (!path.endsWith(".md")) continue;
    for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (target.startsWith("https://")) continue;
      const [link] = target.split("#");
      if (link) assert(existsSync(resolve(dirname(file), link)), path + " missing " + target);
    }
  }
  for (const name of ["app.js", "icon.svg", "index.html", "style.css"]) {
    assert(existsSync(join(installed, "skills", "roster", "scripts", "src", "panel", name)), name);
  }
  const imports = Object.keys(pkg.exports).map((key) => "import " + JSON.stringify(pkg.name + key.slice(1)));
  run(temp, "--input-type=module", "--eval", imports.join(";\n"));
  assert.equal(run(temp, join(installed, pkg.bin.roster), "--version").trim(), pkg.version);
  const skill = join(installed, "skills", "roster");
  for (const name of ["SKILL.md", "LICENSE", "agents/openai.yaml"]) {
    assert(existsSync(join(skill, name)), name);
  }
  assert.equal(run(temp, join(skill, "scripts", "roster.mjs"), "--version").trim(), pkg.version);
  console.log(run(temp, join(installed, "examples", "handoff.mjs")).trim());
  console.log("Verified", pack.filename, "with", pack.files.length, "files");
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
}
