import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WRITE_TOOL =
  /^(write|edit|multi_?edit|ast_edit|notebook_?edit|apply_patch|str_replace_editor|create_file|write_file|edit_file|write_to_file|(?:multi_)?replace_file_content|delete_file|move_file|rename_file)$/i;
const SHELL_TOOL = /^(bash|shell|shell_command|local_shell|run_command|exec_command)$/i;
const SELECTOR = /^(?:\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*|raw|conflicts|img)$/;
const PATCH_HEADER = /^\*\*\* (?:Add File|Delete File|Update File|Move to):[ \t]*(.+)$/gm;
const EDIT_SECTION = /^\[([^\]\n#]+)#[0-9A-Za-z]{4}\]/gm;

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
    if (file === "~" || file.startsWith("~/")) file = join(homedir(), file.slice(1));
    if (isAbsolute(file)) paths.add(resolve(file));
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
    const patch = patchTool && /^\*\*\* /m.test(body);
    for (const match of body.matchAll(patch ? PATCH_HEADER : EDIT_SECTION)) add(match[1].trim(), patch);
  }
  if (!paths.size || (/^(move|rename)_file$/i.test(tool) && paths.size < 2)) invalid();
  return [...paths];
}

const STORAGE = /\b(?:s3|gs|r2):\/\/[a-z0-9][a-z0-9._-]*(?:\/[^\s'"\x60;|&)?#]*)?/gi;
const SSH_ARG = /^-[BbcDEeFIiJLlmOopPRSWw]$/;
const JOB = /\b(?:tmux\s+[^;\n|&]{0,200}?-(?:s|t)|screen\s+[^;\n|&]{0,200}?-[dm]*S)\s+["']?([a-zA-Z0-9._-]+)/g;

function sshHost(command) {
  let skip = false;
  for (const [arg] of command.matchAll(/"[^"]*"|'[^']*'|[^\s;|&"']+|[;|&]/g)) {
    if (/^[;|&]$/.test(arg)) return;
    if (skip) {
      skip = false;
      continue;
    }
    if (arg.startsWith("-")) {
      skip = SSH_ARG.test(arg);
      continue;
    }
    const target = arg.replace(/^['"]|['"]$/g, "");
    return /^(?:ssh:\/\/)?(?:[^\s@]+@)?([a-zA-Z0-9_][a-zA-Z0-9._-]*)(?::\d+)?$/.exec(target)?.[1];
  }
}

// These hints do not authorize work. Dynamic shell expressions need explicit claims.
export function resourcesInCommand(command) {
  const text = typeof command === "string" ? command : Array.isArray(command) ? command.join(" ") : "";
  const keys = new Set();
  for (const [url] of text.matchAll(STORAGE)) keys.add(url.replace(/[.,]+$/, ""));
  const remote = text.split(/\bssh\s+/);
  for (let i = 1; i < remote.length; i++) {
    const host = sshHost(remote[i]);
    if (!host) continue;
    keys.add("pod:" + host);
    for (const [, name] of remote[i].matchAll(JOB)) keys.add("job:" + host + ":" + name);
  }
  return [...keys];
}

export function toolResources(tool, input, cwd, options) {
  const files = pathsInToolInput(tool, input, cwd, options).map((file) => "file:" + file);
  const keys = SHELL_TOOL.test(String(tool).replace(/^functions\./, ""))
    ? resourcesInCommand(input?.command ?? input?.cmd ?? input?.CommandLine ?? input)
    : [];
  return { files, keys };
}
