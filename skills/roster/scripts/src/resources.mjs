import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localPath } from "./paths.mjs";
import { visitCommands } from "./shell.mjs";
import { writeTargets } from "./targets.mjs";
import { machineTargets, storageTargets } from "./uses.mjs";

const WRITE_TOOL =
  /^(write|edit|multi_?edit|ast_edit|notebook_?edit|apply_patch|str_replace_editor|create_file|write_file|edit_file|write_to_file|(?:multi_)?replace_file_content|delete_file|move_file|rename_file)$/i;
const MCP_FILE_TOOL = /^mcp_.+_(?:write|create|edit|delete|move|rename)_file$/i;
const SHELL_TOOL = /^(bash|shell|shell_command|local_shell|run_command|exec_command)$/i;
const SELECTOR = /^(?:\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*|raw|conflicts|img)$/;
const PATCH_HEADER = /^\*\*\* (?:Add File|Delete File|Update File|Move to):[ \t]*(.+)$/gm;
const EDIT_SECTION = /^(?:\[([^\]\n#]+)#[0-9A-Za-z]{4}\]|MV (.+)$)/gm;
const OPEN_SECTION = /^@@:open[ \t]+(.+)$/gm;
const PROSE_SECTION = /^# +(.+)$/gm;

function withoutSelectors(file) {
  let end = file.length;
  while (end) {
    const colon = file.lastIndexOf(":", end - 1);
    if (colon < 0 || !SELECTOR.test(file.slice(colon + 1, end))) break;
    end = colon;
  }
  return file.slice(0, end);
}

export function isWriteTool(tool, input) {
  return WRITE_TOOL.test(String(tool).replace(/^functions\./, "")) && !/^(?:view|read)$/i.test(input?.command);
}

export function pathsInToolInput(tool, input, cwd, { strict = false } = {}) {
  tool = String(tool).replace(/^functions\./, "");
  if (cwd) cwd = localPath(cwd);
  if (MCP_FILE_TOOL.test(tool)) {
    // The server may act on another machine or repository, so a relative path names nothing here.
    return [input?.path, input?.file_path, input?.source, input?.destination]
      .filter((file) => typeof file === "string" && isAbsolute(file) && !file.includes("\0"))
      .map((file) => resolve(cwd || "/", localPath(file)));
  }
  if (!isWriteTool(tool, input)) return [];
  input ??= {};
  const paths = new Set();
  const invalid = () => {
    if (strict) throw new TypeError("Unrecognized file path in edit");
  };
  function add(file, literal = false) {
    if (typeof file !== "string" || !file || file.includes("\0")) return invalid();
    if (!literal) file = withoutSelectors(file);
    if (file.startsWith("file://")) {
      try {
        file = fileURLToPath(file);
      } catch {
        return invalid();
      }
    } else if (file.includes("://")) return invalid();
    file = localPath(file);
    if (isAbsolute(file)) paths.add(resolve(cwd || "/", file));
    else if (file && cwd && isAbsolute(cwd)) paths.add(resolve(cwd, file));
    else invalid();
  }

  for (const key of [
    "file_path",
    "filePath",
    "notebook_path",
    "notebookPath",
    "target_file",
    "targetFile",
    "Path",
    "TargetFile",
  ]) {
    if (input[key] != null) add(input[key], true);
  }
  if (input.path != null) add(input.path, !/^(?:edit|ast_edit|multiedit)$/i.test(tool));
  if (/^(move|rename)_file$/i.test(tool)) {
    for (const key of ["source", "destination", "old_path", "new_path", "oldPath", "newPath"]) {
      if (input[key] != null) add(input[key], true);
    }
  }
  if (Array.isArray(input.paths)) for (const file of input.paths) add(file);
  else if (input.paths != null) invalid();
  const patchTool = /^apply_patch$/i.test(tool);
  const body =
    typeof input === "string"
      ? input
      : (input.input ??
        input.patch ??
        input.patchText ??
        input.patch_text ??
        (patchTool ? input.command : undefined));
  if (typeof body === "string" && (!paths.size || patchTool)) {
    const patch = (patchTool ? /^\*\*\* /m : /^\s*\*\*\* (?:Begin Patch|\w+ File:)/).test(body);
    const prose = /^\s*# /.test(body);
    const header = /^\s*@@:open /.test(body) ? OPEN_SECTION : prose ? PROSE_SECTION : EDIT_SECTION;
    const text = prose ? body.replace(/^\s*\x60{3}[^]*?^\s*\x60{3}.*$/gm, "") : body;
    for (const match of text.matchAll(patch ? PATCH_HEADER : header)) {
      const file = (match[1] ?? match[2]).trim();
      add(!patch && /^".+"$/.test(file) ? file.slice(1, -1) : file, patch);
    }
  }
  for (const edit of Array.isArray(input.edits) ? input.edits : []) {
    for (const key of ["path", "file_path", "filePath", "rename"]) {
      if (typeof edit?.[key] === "string") add(edit[key], true);
    }
  }
  if (!paths.size || (/^(move|rename)_file$/i.test(tool) && paths.size < 2)) invalid();
  return [...paths];
}

const STORAGE = /\b(?:s3|gs|r2):\/\/[a-z0-9][a-z0-9._-]*(?:\/[^\s'"\x60;|&)?#]*)?/gi;
const JOB = /\b(?:tmux\s+[^;\n|&]{0,200}?-(?:s|t)|screen\s+[^;\n|&]{0,200}?-[dm]*S)\s+["']?([a-zA-Z0-9._-]+)/g;

const isList = (command) => Array.isArray(command) && command.every((word) => typeof word === "string");
const literal = (command) => (typeof command === "string" || isList(command) ? command : "");

// These hints do not authorize work. Dynamic shell expressions need explicit claims.
export function resourcesInCommand(command) {
  command = literal(command);
  const text = isList(command) ? command.join(" ") : command;
  const keys = new Set();
  for (const [url] of text.matchAll(STORAGE)) keys.add(url.replace(/[.,]+$/, ""));
  visitCommands(command, ({ hosts, remote }) => {
    for (const host of hosts) {
      keys.add("pod:" + host);
      for (const [, name] of remote.matchAll(JOB)) keys.add("job:" + host + ":" + name);
    }
  });
  return [...keys];
}

// Resources a command would change or occupy. Someone else's claim on one of them
// should stop the command. Text that is not a plain name is left out.
export function commandChecks(command, cwd) {
  const check = new Set();
  const trees = new Set();
  visitCommands(
    literal(command),
    (one) => {
      for (const url of storageTargets(one)) check.add(url);
      const { ports, gpus } = machineTargets(one);
      for (const gpu of gpus) check.add("gpu:" + (one.host ?? "localhost") + ":" + gpu);
      if (one.host) return;
      for (const port of ports) check.add("port:" + port);
      const { files, tree } = writeTargets(one);
      for (const file of files) check.add("file:" + file);
      if (tree) trees.add("file:" + tree);
    },
    cwd,
  );
  return {
    ...(check.size && { check: [...check].slice(0, 256) }),
    ...(trees.size && { trees: [...trees].slice(0, 256) }),
  };
}

// The command a tool call would run, or null for any other tool.
export function shellCall(tool, input, cwd) {
  if (!SHELL_TOOL.test(String(tool).replace(/^functions\./, ""))) return null;
  const command = literal(input?.command ?? input?.cmd ?? input?.CommandLine ?? input);
  const base = [input?.Cwd, input?.cwd, input?.workdir].find((dir) => typeof dir === "string" && dir);
  const background = input?.run_in_background === true || input?.async === true;
  const dir = cwd && localPath(cwd);
  return { command, dir: base ? resolve(dir || "/", localPath(base)) : dir, background };
}

export function toolResources(tool, input, cwd, options) {
  const files = pathsInToolInput(tool, input, cwd, options).map((file) => "file:" + file);
  const call = shellCall(tool, input, cwd);
  if (!call) return { files, keys: [] };
  const keys = resourcesInCommand(call.command).filter((key) => key.length <= 8192).slice(0, 256);
  return { files, keys, ...commandChecks(call.command, call.dir) };
}
