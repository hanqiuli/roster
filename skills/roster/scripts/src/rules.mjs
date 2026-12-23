import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { inert } from "./board.mjs";
import { normKey } from "./claims.mjs";
import { repoRoot } from "./presence.mjs";
import { executable, simpleCommands, visitCommands } from "./shell.mjs";

const MAX_BYTES = 65_536;
const MAX_RULES = 100;
const CTRL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
// A key ends up in text and commands that agents read, so it holds no spaces, quotes or markup.
const KEY = /^[\w@%+=:,./-]{1,200}$/;

function parseRule({ run, needs } = {}, i) {
  const fail = (why) => {
    throw new Error("rule " + (i + 1) + " " + why);
  };
  if (typeof run !== "string" || run.length > 500 || CTRL.test(run)) fail('needs a "run" command');
  const [command, ...more] = simpleCommands(run);
  if (!command || more.length || command.out.length || command.compound) fail('must have one simple command in "run"');
  if (command.words.some((word, at) => word.includes("*") && (word !== "*" || !at)))
    fail("can use * only for whole words after the command name");
  const key = typeof needs === "string" && KEY.test(needs) ? normKey(needs) : null;
  if (!key) fail('needs a resource key such as "port:3000" in "needs"');
  if (key.scheme === "file") fail("names a file. Edits are already checked");
  // Shown to agents, so it holds only words that also stand in the command itself.
  return { run: command.words.join(" "), words: command.words, key };
}

// A repository is untrusted: a bad file turns into one message and no rules.
function readRules(file) {
  let fd;
  try {
    const pre = lstatSync(file, { throwIfNoEntry: false });
    if (!pre) return null;
    if (!pre.isFile() || pre.size > MAX_BYTES) throw new Error("it is not a regular file up to 64 KiB");
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    fd = openSync(file, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("it is not a regular file up to 64 KiB");
    const buf = Buffer.allocUnsafe(MAX_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (!n) break;
      total += n;
      if (total > MAX_BYTES) throw new Error("it is not a regular file up to 64 KiB");
    }
    let rules;
    try {
      ({ rules } = JSON.parse(buf.subarray(0, total).toString("utf8")));
    } catch {
      throw new Error("it is not valid JSON");
    }
    if (!Array.isArray(rules) || rules.length > MAX_RULES)
      throw new Error('it needs a "rules" list with at most ' + MAX_RULES + " entries");
    return { file, rules: rules.map(parseRule) };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    const message = error.code === "ELOOP" ? "it is not a regular file up to 64 KiB" : error.message;
    return { file, rules: [], error: message };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function loadRules(dir, profile) {
  const root = dir && repoRoot(dir);
  return [profile && readRules(join(profile, "rules.json")), root && readRules(join(root, ".roster.json"))].filter(
    Boolean,
  );
}

function matches(pattern, words) {
  if (!words.length) return false;
  const name = (word) => process.platform === "win32" ? word.toLowerCase().replaceAll("\\", "/") : word;
  if (name(pattern[0]) !== name(words[0]) && name(pattern[0]) !== executable(words[0])) return false;
  const rest = pattern.at(-1) === "*";
  if (rest ? words.length < pattern.length - 1 : words.length !== pattern.length) return false;
  return pattern.every((word, i) => !i || word === "*" || word === words[i]);
}

// Finds the claims that rules ask for before a command runs on this machine.
export function rulesForCommand(command, dir, profile, background = false) {
  const sources = new Map();
  const needs = [];
  visitCommands(
    command,
    (one) => {
      if (one.host) return;
      const at = one.dir ?? "";
      if (!sources.has(at)) sources.set(at, loadRules(at, profile));
      for (const { file, rules } of sources.get(at))
        for (const { run, words, key } of rules) {
          if (!matches(words, one.words) && !matches(words, one.raw)) continue;
          const detached = /^(?:docker|podman)$/.test(one.name) && one.args.some((arg) => /^(?:-d|--detach)$/.test(arg));
          needs.push({ run, file, key, background: background || !!one.background || detached });
        }
    },
    dir,
  );
  const files = [...sources.values()].flat();
  const problems = [...new Set(files.filter((f) => f.error).map((f) => "Roster ignores " + inert(f.file) + ": " + f.error))];
  return { needs, problems };
}
