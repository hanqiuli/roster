import { isAbsolute, posix, resolve, win32 } from "node:path";
import { localPath } from "./paths.mjs";

// Splits shell text into simple commands. Quoted text and heredoc bodies stay data.
// Commands of one shell share a scope, which a subshell inherits and cannot change.
export function simpleCommands(text, outer = {}) {
  const found = [];
  const heredocs = [];
  let i = 0;
  function run(scope, close, depth = 0) {
    const blank = () => ({ words: [], stdin: "", out: [], scope });
    let command = blank();
    let list = found.length;
    let word, redirect;
    let condition = false;
    const add = (part) => {
      word = (word ?? "") + part;
    };
    const flush = () => {
      if (word === undefined) return;
      if (redirect?.startsWith("<<") && redirect !== "<<<")
        heredocs.push({ command, end: word, tabs: redirect === "<<-" });
      else if (!redirect) {
        if (word === "[[" && command.words.every((w) => /^(?:if|elif|while|until|!)$/.test(w))) condition = true;
        if (word === "]]") condition = false;
        command.words.push(word);
      }
      else if (redirect.includes(">") && !(redirect === ">&" && /^(?:\d+-?|-)$/.test(word))) command.out.push(word);
      word = redirect = undefined;
    };
    const finish = () => {
      flush();
      if (command.words.length || command.out.length) found.push(command);
      command = blank();
    };
    const nested = (end) => {
      if (depth < 64) run(Object.create(scope), end, depth + 1);
    };
    const substitute = (length, end) => {
      i += length;
      if (!arithmetic()) nested(end);
      add("$");
    };
    // Called after one opening parenthesis. A second one starts arithmetic, where > compares numbers.
    const arithmetic = () => {
      const body = /\((?:[^()'"]|\([^()'"]*\))*\)\)/y;
      body.lastIndex = i;
      const skipped = body.exec(text)?.[0];
      if (skipped) i += skipped.length;
      return !!skipped;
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
      // A comparison or logical operator inside [[ ]] is not a redirect or a command boundary.
      if (condition && /[<>|&()\n]/.test(c)) {
        flush();
        if (condition) {
          i++;
          continue;
        }
      }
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
      } else if (/^\$'/.test(text.slice(i, i + 2))) {
        // Here a backslash can escape a quote. Any other escape leaves the word unknown.
        const quoted = /\$'((?:[^'\\]+|\\[^])*)'?/y;
        quoted.lastIndex = i;
        const [all, inner] = quoted.exec(text);
        add(inner.replace(/\\([^])/g, (_, escaped) => (/['"\\]/.test(escaped) ? escaped : "$")));
        i += all.length;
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
        const pipe = c === "|" && text[i] !== "|";
        if (c === "|" || (c === "&" && text[i] === "&")) command.compound = true;
        if (pipe) command.piped = true;
        if (/[;&|()\n]/.test(c)) finish();
        else flush();
        if (pipe) command.piped = true;
        if ((/[&|]/.test(c) && text[i] === "&") || (c === "|" && text[i] === "|")) i++;
        else if (/[;&\n]/.test(c)) {
          if (c === "&") {
            const child = Object.create(scope);
            for (const one of found.slice(list)) {
              one.background = true;
              if (one.scope === scope) one.scope = child;
            }
          }
          list = found.length;
        }
        if (c === "(" && !arithmetic()) nested(")");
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
  while (i < text.length) run(outer);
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
  ["npx", "p"],
  ["bunx", ""],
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

export function operands(args, value, limit = Infinity) {
  const found = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("-") && args[i] !== "-") i += value.test(args[i]) ? 1 : 0;
    else if (found.push(args[i]) > limit) return [...found, ...args.slice(i + 1)];
  }
  return found;
}


export function executable(word, remote = false) {
  if (process.platform !== "win32" || remote) return word.split("/").at(-1);
  return win32.basename(word).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
}

function unwrap({ words, scope }, remote) {
  const env = {};
  let dir = scope.dir;
  let at = 0;
  let name;
  for (; at < words.length; at++) {
    const [, variable, value] = /^(\w+)=(.*)$/s.exec(words[at]) ?? [];
    if (variable) {
      env[variable] = value;
      continue;
    }
    name = executable(words[at], remote);
    const valued = WRAPPERS.get(name);
    if (valued === undefined) break;
    if (name === "command" && /^-[pvV]*[vV]/.test(words[at + 1])) break;
    for (; words[at + 1]?.startsWith("-"); at++) {
      const option = words[at + 1];
      const chdir = name === "env" ? "-C" : name === "sudo" ? "-D" : null;
      if (chdir && (option === chdir || option === "--chdir")) {
        dir = literalPath(words[at + 2], dir);
        at++;
      } else if (chdir && option.startsWith("--chdir=")) dir = literalPath(option.slice(8), dir);
      else if (option.length === 2 && valued.includes(option[1])) at++;
    }
    if (name === "timeout") at++;
    name = undefined;
  }
  return { name, words: words.slice(at), args: words.slice(at + 1), env, dir };
}

// Only literal names can be resolved. Variables, globs and lists depend on the running shell.
export function literalPath(word, dir) {
  if (!word || /[$*?[\]{}\x00-\x1f\x7f]/.test(word)) return null;
  word = localPath(word);
  if (word.startsWith("~") || (!dir && !isAbsolute(word))) return null;
  // Keep device names for copies such as "cp /dev/null out/", without attaching a drive.
  if (process.platform === "win32" && !word.startsWith("//")) {
    const shell = word.startsWith("/") ? word : !isAbsolute(word) && dir?.startsWith("/") ? dir + "/" + word : "";
    if (shell && /^\/dev(?:\/|$)/.test(posix.resolve(shell))) return posix.resolve(shell);
  }
  return resolve(dir ?? "/", word);
}

// Calls visit for each simple command, also inside nested shells and ssh. A command
// on another machine has a host. Its hosts are the machines it connects to itself.
export function visitCommands(command, visit, dir) {
  const scope = { dir: dir && localPath(dir) };
  const list = Array.isArray(command) ? [{ words: command, stdin: "", out: [], scope }] : simpleCommands(command, scope);
  walk(list, visit, undefined, 0);
}

function walk(commands, visit, on, depth, detached = false) {
  for (const command of commands) {
    const { stdin, out, scope } = command;
    const background = detached || command.background;
    const { name: called, words, args: given, env, dir } = unwrap(command, !!on);
    let name = called;
    let args = given;
    const nested = (text, host = on) => {
      const inner = host === on ? { dir } : {};
      if (depth < 8) walk(simpleCommands(text, inner), visit, host, depth + 1, background);
    };
    const hosts = [];
    let remote = "";
    let value = { ssh: SSH_VALUE, autossh: AUTOSSH_VALUE, mosh: /^-p$/, scp: SCP_VALUE, sftp: SCP_VALUE }[name];
    if (name === "rsync") value = RSYNC_VALUE;
    if (name === "tailscale" && args[0] === "ssh") {
      name = "ssh";
      args = args.slice(1);
      value = SSH_VALUE;
    } else if (name === "gcloud") {
      const verb = args.findIndex((arg) => !/^(?:-.*|alpha|beta|compute|tpus|tpu-vm)$/.test(arg));
      if (/^(?:ssh|scp)$/.test(args[verb])) {
        name = args[verb];
        args = args.slice(verb + 1);
        value = GCLOUD_VALUE;
      }
    }
    if (value && /^(?:scp|sftp|rsync)$/.test(name)) {
      for (const arg of operands(args, value)) {
        if (!on && process.platform === "win32" && /^[a-z]:[\\/]/i.test(arg)) continue;
        const match = REMOTE_PATH.exec(arg) ?? (name === "sftp" ? LOGIN.exec(arg) : null);
        if (match) hosts.push(match[1] ?? match[2]);
      }
    } else if (value) {
      const [target = "", ...rest] = operands(args, value, 1);
      const host = LOGIN.exec(target)?.[1];
      if (host) hosts.push(host);
      remote = rest.join(" ") + "\n" + stdin;
    }
    visit({ name: called, words, args: given, raw: command.words, env, out, background, dir, redirectDir: scope.dir, host: on, hosts, remote });
    if (!command.piped && /^(?:cd|pushd|popd)$/.test(name)) {
      const target = args.find((arg) => !/^-[LPe@]+$|^--$/.test(arg)) ?? (name === "cd" ? "~" : "$");
      scope.dir = target === "-" ? null : literalPath(target, scope.dir);
    } else if (/^(?:ba|da|k|z)?sh$/.test(name)) {
      const script = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
      if (script >= 0) nested(args[script + 1] ?? "");
      else if (args.every((arg) => arg.startsWith("-"))) nested(stdin);
    } else if (name === "eval") nested(args.join(" "));
    else if (remote) nested(remote, hosts[0] ?? "unknown");
  }
}
