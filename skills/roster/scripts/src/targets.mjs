import { existsSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { repoRoot } from "./presence.mjs";
import { literalPath, operands } from "./shell.mjs";

const NONE = /^$/;
const isDirectory = (path) => !!statSync(path, { throwIfNoEntry: false })?.isDirectory();

// cp and mv write below the destination when it is an existing folder.
function copied(args, dir) {
  const names = operands(args, /^-[tS]$/);
  const flag = args.findIndex((arg) => /^(?:-t$|--target-directory=)/.test(arg));
  const folder = flag < 0 ? undefined : (args[flag].split("=")[1] ?? args[flag + 1]);
  if (folder === undefined && names.length < 2) return { from: [], to: [] };
  const last = folder ?? names.pop();
  const target = literalPath(last, dir);
  const from = names.map((name) => literalPath(name, dir));
  const inside = target && (folder !== undefined || last.endsWith("/") || last.endsWith(sep) || names.length > 1 || isDirectory(target));
  // "src/." copies what is inside, under names we cannot tell.
  const landing = (path, i) => path && !/(?:^|\/)\.$/.test(names[i]) && join(target, basename(path));
  return { from, to: inside ? from.map(landing) : [target] };
}

// The script is the first operand of sed or perl unless an option supplies it.
function edited(args, script) {
  const names = operands(args, script).filter(Boolean);
  return args.some((arg) => script.test(arg) || /^--(?:expression|file)=/.test(arg)) ? names : names.slice(1);
}

function gitTargets(args, dir) {
  let at = 0;
  for (; args[at]?.startsWith("-"); at++) {
    if (args[at] === "-C") dir = literalPath(args[at + 1], dir);
    if (/^-[Cc]$/.test(args[at])) at++;
  }
  if (!dir) return {};
  const verb = args[at];
  const rest = args.slice(at + 1);
  const has = (pattern) => rest.some((arg) => pattern.test(arg));
  const cut = rest.indexOf("--");
  const named = cut < 0 ? operands(rest, /^-[bBs]$/) : rest.slice(cut + 1);
  const paths = named.map((name) => (name.startsWith(":") ? null : literalPath(name, dir)));
  if (verb === "rm" || verb === "mv") {
    const options = cut < 0 ? rest : rest.slice(0, cut);
    if (options.some((arg) => /^(?:--dry-run|--cached|-[a-zA-Z]*n[a-zA-Z]*)$/.test(arg))) return {};
    if (verb === "rm") return { files: paths };
    const { from, to } = copied(named, dir);
    return { files: [...from, ...to] };
  }
  if (verb === "checkout") return { files: cut < 0 ? paths.filter((path) => path && existsSync(path)) : paths };
  if (verb === "restore") return { files: has(/^(?:--staged|-S)$/) && !has(/^(?:--worktree|-W)$/) ? [] : paths };
  if (verb === "stash" && (rest[0] === "push" || (cut >= 0 && rest[0].startsWith("-")))) {
    const chosen = cut < 0 ? operands(rest.slice(1), /^(?:-m|--message)$/) : rest.slice(cut + 1);
    if (chosen.length) return { files: chosen.map((name) => (name.startsWith(":") ? null : literalPath(name, dir))) };
  }
  const whole =
    (verb === "stash" && (!rest.length || /^(?:push|save|-.*)$/.test(rest[0]))) ||
    (verb === "reset" && has(/^--hard$/)) ||
    (verb === "clean" && !has(/^(?:-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/));
  return { tree: whole ? repoRoot(dir) : undefined };
}

// Returns the files a simple command would write, and a repository it would rewrite as a whole.
export function writeTargets({ name, args, out, dir, redirectDir = dir }) {
  const at = (names) => names.map((word) => literalPath(word, dir));
  let files = [];
  let tree;
  if (name === "tee" || name === "rm" || name === "unlink") files = at(operands(args, NONE));
  else if (name === "truncate") files = at(operands(args, /^(?:-[sr]|--size|--reference)$/));
  else if (name === "sed" && args.some((arg) => /^(?:-[nErsuz]*i|--in-place)/.test(arg)))
    files = at(edited(args, /^(?:-[nErsuz]*[ef]|--expression|--file)$/));
  else if (name === "perl" && args.some((arg) => /^-[0-9aclnpsw]*i/.test(arg)))
    files = at(edited(args, /^-[0-9aclnpswi.]*[eE]$/));
  else if (name === "cp") files = copied(args, dir).to;
  else if (name === "mv") {
    const { from, to } = copied(args, dir);
    files = [...from, ...to];
  } else if (name === "git") ({ files = [], tree } = gitTargets(args, dir));
  const redirects = out.map((word) => literalPath(word, redirectDir));
  return { files: [...redirects, ...files].filter((path) => path && !/^\/dev(?:\/|$)/.test(path)), tree };
}
