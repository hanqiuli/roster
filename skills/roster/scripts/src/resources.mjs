import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  if (MCP_FILE_TOOL.test(tool)) {
    // The server may act on another machine or repository, so a relative path names nothing here.
    return [input?.path, input?.file_path, input?.source, input?.destination]
      .filter((file) => typeof file === "string" && isAbsolute(file) && !file.includes("\0"))
      .map((file) => resolve(file));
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

// Splits shell text into simple commands. Quoted text and heredoc bodies stay data.
function simpleCommands(text) {
  const found = [];
  const heredocs = [];
  let i = 0;
  function run(close) {
    let command = { words: [], stdin: "" };
    let word, redirect;
    const add = (part) => {
      word = (word ?? "") + part;
    };
    const flush = () => {
      if (word === undefined) return;
      if (redirect?.startsWith("<<") && redirect !== "<<<")
        heredocs.push({ command, end: word, tabs: redirect === "<<-" });
      else if (!redirect) command.words.push(word);
      word = redirect = undefined;
    };
    const finish = () => {
      flush();
      if (command.words.length) found.push(command);
      command = { words: [], stdin: "" };
    };
    const substitute = (length, end) => {
      i += length;
      run(end);
      add("$");
    };
    while (i < text.length) {
      const plain = /[^\s\\'"\x60$()<>;&|#]+/y;
      plain.lastIndex = i;
      const part = plain.exec(text)?.[0];
      if (part) {
        add(part);
        i += part.length;
        continue;
      }
      const c = text[i];
      if (c === close) {
        i++;
        break;
      }
      const operator = /(?:&>>?|<<[-<]?|[<>][>&|]?)(?!\()/y;
      operator.lastIndex = i;
      const op = operator.exec(text)?.[0];
      if (op) {
        if (/^\d+$/.test(word)) word = undefined;
        flush();
        redirect = op;
        i += op.length;
      } else if (c === "\\") {
        if (text[i + 1] !== "\n") add(text[i + 1] ?? "");
        i += 2;
      } else if (c === "'") {
        const end = text.indexOf("'", i + 1);
        add(text.slice(i + 1, end < 0 ? undefined : end));
        i = end < 0 ? text.length : end + 1;
      } else if (c === '"') {
        add("");
        for (i++; i < text.length && text[i] !== '"'; ) {
          if (text.startsWith("$(", i)) substitute(2, ")");
          else if (text[i] === "\x60") substitute(1, "\x60");
          else {
            if (text[i] === "\\" && /["\\$\x60]/.test(text[i + 1])) i++;
            add(text[i++]);
          }
        }
        i++;
      } else if (/^[$<>]\(/.test(text.slice(i, i + 2))) substitute(2, ")");
      else if (c === "\x60") substitute(1, "\x60");
      else if (c === "#" && word === undefined) {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (c === "$" || c === "#") {
        add(c);
        i++;
      } else {
        i++;
        if (/[;&|()\n]/.test(c)) finish();
        else flush();
        if (c === "(") run(")");
        if (c !== "\n") continue;
        for (const { command, end, tabs } of heredocs.splice(0)) {
          while (i < text.length) {
            const stop = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
            const line = text.slice(i, stop);
            i = stop + 1;
            if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
            command.stdin += line + "\n";
          }
        }
      }
    }
    finish();
  }
  while (i < text.length) run();
  return found;
}

// Commands that run another command, with their short options that take a value.
const WRAPPERS = new Map([
  ...["!", "{", "if", "then", "elif", "else", "while", "until", "do", "time", "nohup", "setsid", "command"].map(
    (name) => [name, ""],
  ),
  ["sudo", "CDRTUghprtu"],
  ["env", "CSu"],
  ["exec", "a"],
  ["nice", "n"],
  ["timeout", "ks"],
  ["xargs", "EIJLPRadns"],
  ["sshpass", "Pdfp"],
  ["caffeinate", "tw"],
]);
const HOST = "(?:[^\\s@:/]+@)?([a-zA-Z0-9_][a-zA-Z0-9._-]*)";
const LOGIN = new RegExp("^(?:ssh://)?" + HOST + "(?::\\d+)?/?$");
const REMOTE_PATH = new RegExp("^(?:(?:scp|sftp|rsync)://" + HOST + "|" + HOST + ":)");
// Each pattern matches an option whose value is the next word.
const SSH_VALUE = /^-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]$/;
const AUTOSSH_VALUE = /^-[46AaCfGgKkNnqsTtVvXxYy]*[BbcDEeFIiJLlMmOoPpQRSWw]$/;
const SCP_VALUE = /^-[346ABCNOTafpqrv]*[BDFJPRSXbcilos]$/;
const RSYNC_VALUE =
  /^(?:-\w*[BMTef]|--(?:rsh|rsync-path|port|filter|bwlimit|suffix|ch(?:mod|own)|timeout|(?:max|min)-size|out-format|(?:log|password)-file|(?:files|(?:ex|in)clude)(?:-from)?|(?:partial|temp|backup)-dir|(?:link|copy|compare)-dest))$/;
const GCLOUD_VALUE = /^--(?!(?:tunnel-through-iap|internal-ip|dry-run|quiet|plain|recurse|compress|no-)|.*=)./;

function operands(args, value, limit = Infinity) {
  const found = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("-")) i += value.test(args[i]) ? 1 : 0;
    else if (found.push(args[i]) > limit) return [...found, ...args.slice(i + 1)];
  }
  return found;
}

function visitHosts(commands, visit, depth = 0) {
  const nested = (text) => depth < 8 && visitHosts(simpleCommands(text), visit, depth + 1);
  for (const { words, stdin } of commands) {
    let at = 0;
    let name;
    for (; at < words.length; at++) {
      if (/^\w+=/.test(words[at])) continue;
      name = words[at].split("/").at(-1);
      const valued = WRAPPERS.get(name);
      if (valued === undefined) break;
      for (; words[at + 1]?.startsWith("-"); at++)
        if (words[at + 1].length === 2 && valued.includes(words[at + 1][1])) at++;
      if (name === "timeout") at++;
    }
    let args = words.slice(at + 1);
    let value = { ssh: SSH_VALUE, autossh: AUTOSSH_VALUE, mosh: /^-p$/, scp: SCP_VALUE, sftp: SCP_VALUE }[name];
    if (name === "rsync") value = RSYNC_VALUE;
    if (name === "tailscale" && args[0] === "ssh") {
      name = args.shift();
      value = SSH_VALUE;
    } else if (name === "gcloud") {
      const verb = args.findIndex((arg) => !/^(?:-.*|alpha|beta|compute|tpus|tpu-vm)$/.test(arg));
      name = args[verb];
      if (name === "ssh" || name === "scp") value = GCLOUD_VALUE;
      args = args.slice(verb + 1);
    }
    if (/^(?:ba|da|k|z)?sh$/.test(name)) {
      const script = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
      if (script >= 0) nested(args[script + 1] ?? "");
      else if (args.every((arg) => arg.startsWith("-"))) nested(stdin);
    } else if (name === "eval") nested(args.join(" "));
    else if (value && /^(?:scp|sftp|rsync)$/.test(name)) {
      for (const arg of operands(args, value)) {
        const match = REMOTE_PATH.exec(arg) ?? (name === "sftp" ? LOGIN.exec(arg) : null);
        if (match) visit(match[1] ?? match[2], "");
      }
    } else if (value) {
      const [target = "", ...rest] = operands(args, value, 1);
      const host = LOGIN.exec(target)?.[1];
      const remote = rest.join(" ") + "\n" + stdin;
      if (host) visit(host, remote);
      nested(remote);
    }
  }
}

// These hints do not authorize work. Dynamic shell expressions need explicit claims.
export function resourcesInCommand(command) {
  const list = Array.isArray(command) && command.every((word) => typeof word === "string");
  const text = typeof command === "string" ? command : list ? command.join(" ") : "";
  const keys = new Set();
  for (const [url] of text.matchAll(STORAGE)) keys.add(url.replace(/[.,]+$/, ""));
  visitHosts(list ? [{ words: command, stdin: "" }] : simpleCommands(text), (host, remote) => {
    keys.add("pod:" + host);
    for (const [, name] of remote.matchAll(JOB)) keys.add("job:" + host + ":" + name);
  });
  return [...keys];
}

export function toolResources(tool, input, cwd, options) {
  const files = pathsInToolInput(tool, input, cwd, options).map((file) => "file:" + file);
  const keys = SHELL_TOOL.test(String(tool).replace(/^functions\./, ""))
    ? resourcesInCommand(input?.command ?? input?.cmd ?? input?.CommandLine ?? input)
    : [];
  return { files, keys };
}
