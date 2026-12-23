import { basename, posix } from "node:path";
import { executable, operands } from "./shell.mjs";

// These can name a port or a GPU without occupying it: readers, clients, and tools for other machines.
const BYSTANDER =
  /^(?:echo|printf|cat|ls|e?grep|rg|sed|awk|jq|find|git|gh|test|\[|\[\[|ps|p?kill|pgrep|lsof|nmap|curl|wget|https?|nc|ncat|telnet|ssh|autossh|mosh|scp|sftp|rsync|psql|pg_\w+|pgbench|pgcli|(?:create|drop)(?:db|user)|(?:vacuum|reindex|cluster)db|mysql\w*|mongo\w*|.+-cli|.*client|nvidia-smi|nvtop|aws|gcloud|az|kubectl|helm|oc|fly|flyctl|heroku|modal|tmux|screen)$/;
const DEV_SERVER =
  /^(?:next|nuxt|vite|serve|http-server|live-server|flask|rails|gatsby|storybook|start-storybook|astro|webpack|wrangler)$/;
const DEV_SCRIPT = /^(?:dev|start|serve|preview|storybook)$/;
const ROSTER = /^roster(?:\.mjs)?$/;

const RUN_VALUES = new Set([
  "name", "env", "env-file", "network", "net", "volume", "mount", "user", "workdir", "entrypoint",
  "platform", "restart", "memory", "cpus", "label", "device", "hostname", "add-host", "shm-size",
  "ipc", "pid", "cap-add", "cap-drop", "security-opt", "ulimit", "runtime", "cpuset-cpus", "cpuset-mems",
  "memory-swap", "log-driver", "log-opt", "userns", "group-add", "dns", "pull", "tmpfs", "network-alias",
]);

function dockerRun(args) {
  const ports = [];
  const gpus = [];
  const run = args[0] === "container" ? 1 : 0;
  if (args[run] !== "run") return { ports, gpus };
  // Options after the image belong to the program in the container.
  for (let i = run + 1; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-") || arg === "--") break;
    const [, option, attached] = /^(-p|--publish|--gpus)=?(.*)$/s.exec(arg) ?? [];
    if (!option) {
      if (/^-[acehlmuvw]$/.test(arg) || (arg.startsWith("--") && RUN_VALUES.has(arg.slice(2)))) i++;
      continue;
    }
    const value = attached || args[++i];
    if (option === "--gpus") gpus.push(...(/device=([\d,]+)/.exec(value)?.[1].split(",") ?? []));
    else ports.push(/^(?:[\d.]+:|\[[^\]]*\]:)?(\d+):\d+(?:\/\w+)?$/.exec(value)?.[1]);
  }
  return { ports, gpus };
}

function listenPorts({ name, words, args, env, host }) {
  const ports = [env.PORT];
  args.forEach((arg, i) => {
    if (arg === "--port") ports.push(args[i + 1]);
    else if (arg.startsWith("--port=")) ports.push(arg.slice(7));
  });
  const server = args.indexOf("http.server");
  if (server > 0 && args[server - 1] === "-m")
    ports.push(operands(args.slice(server + 1), /^(?:-[bdp]|--(?:bind|directory|protocol))$/)[0] ?? "8000");
  // Elsewhere -p can mean a process, a path or a password.
  const flag = args.indexOf("-p");
  const manager = /^(?:npm|pnpm|yarn|bun)$/.test(name);
  if (
    flag >= 0 &&
    words.slice(0, flag + 1).some((word) => DEV_SERVER.test(executable(word, !!host)) || (manager && DEV_SCRIPT.test(word)))
  )
    ports.push(args[flag + 1]);
  return ports;
}

// Returns the ports a command would listen on and the GPUs it would run on.
export function machineTargets(command) {
  const { name, words, args, env } = command;
  let found = { ports: [], gpus: [] };
  if (name === "docker" || name === "podman") found = dockerRun(args);
  else if (name && !BYSTANDER.test(name) && !/^(?:printenv|true|false|:)$/.test(name) &&
    !words.slice(0, 3).some((word) => ROSTER.test(executable(word, !!command.host))))
    found = { ports: listenPorts(command), gpus: env.CUDA_VISIBLE_DEVICES?.split(",") ?? [] };
  return {
    ports: found.ports.filter((port) => /^\d{1,5}$/.test(port) && port > 0).map((port) => String(Number(port))),
    gpus: found.gpus.filter((gpu) => /^\d+$/.test(gpu)),
  };
}

// Long options without a value. Any other one is taken to have a value, so an
// unknown option can hide a target but can never turn a source into one.
const SWITCH =
  /^--(?:.*=.*|no-.*|delete.*|ignore-.*|skip-.*|preserve-.*|if-.*|recursive|quiet|force|debug|update|checksum|progress|fast-list|immutable|size-only|exact-timestamps|follow-symlinks|human-readable|summarize|only-show-errors|continue-on-error|all-versions|flatten|json|raw|stat)$/;
const SHORT = { gsutil: /^-[ohiuaLsjxz]$/, s5cmd: /^-[cp]$/ };
const URL = /^(?:s3|gs|r2):\/\/[a-z0-9][a-z0-9._-]*(?:\/[^$*?[\]{}\x00-\x1f\x7f]*)?$/i;
const isUrl = (url) => URL.test(url);
const REMOVE = /^(?:rm|rb|delete|deletefile|purge)$/;
const COPY = /^(?:cp|mv|sync|rsync|copy|move|copyto|moveto)$/;

// Returns the objects and prefixes a command would write or delete.
export function storageTargets({ name, args, host }) {
  if (!/^(?:aws|gsutil|gcloud|s5cmd|rclone)$/.test(name)) return [];
  const value = { test: (arg) => (arg.startsWith("--") ? !SWITCH.test(arg) : !!SHORT[name]?.test(arg)) };
  const names = operands(args, value);
  if (name === "aws" || name === "gcloud") {
    const service = names.shift();
    if (service === "s3api") return apiTargets(names[0], args);
    if (service !== (name === "aws" ? "s3" : "storage")) return [];
  }
  const verb = names.shift();
  const has = (pattern) => args.some((arg) => pattern.test(arg));
  if (has(/^--dry-?run$/) || ((name === "rclone" || verb === "rsync") && has(/^-n$/))) return [];
  const remote = (_, kind) => kind.replace(/^gcs$/i, "gs") + "://";
  const urls = name === "rclone" ? names.map((word) => word.replace(/^:?(s3|gc?s|r2)[\w-]*:\/*/i, remote)) : names;
  if (REMOVE.test(verb)) return urls.map((url) => url.replace(/\/\*{1,2}$/, "")).filter(isUrl);
  if (!COPY.test(verb) || urls.length < 2) return [];
  const target = urls.pop();
  const changed = /^m/.test(verb) ? urls.filter(isUrl) : [];
  if (isUrl(target)) changed.push(...urls.map((source) => landing(target, source, urls.length > 1)));
  return changed;

  // Where a source lands: the whole prefix, one name inside it, or exactly the target.
  function landing(url, source, several) {
    const contents = name === "rclone" && /^(?:copy|move)$/.test(verb);
    if (/sync/.test(verb) || (name === "aws" && has(/^--recursive$/)) || (contents && !/\.\w{1,8}$/.test(source)))
      return url;
    const unknown = /[$*?[\]{}]/.test(source);
    const folder = contents || several || unknown || has(/^-[rR]$/) || /\/$|^\w+:\/\/[^/]+$/.test(url);
    if (!folder) return url;
    // A claim on the prefix covers a name we cannot tell. A claim on a sibling does not.
    const leaf = host || isUrl(source) ? posix.basename(source) : basename(source);
    return url.replace(/\/?$/, "/") + (unknown || source === "-" ? "*" : leaf);
  }
}

function apiTargets(verb, args) {
  const option = (key) => {
    const at = args.findIndex((arg) => arg === key || arg.startsWith(key + "="));
    return args[at] === key ? args[at + 1] : args[at]?.slice(key.length + 1);
  };
  const bucket = option("--bucket");
  const key = option("--key");
  if (verb === "delete-bucket" && isUrl("s3://" + bucket)) return ["s3://" + bucket];
  const url = "s3://" + bucket + "/" + key;
  return bucket && key && /^(?:put|copy|delete)-object$/.test(verb) && isUrl(url) ? [url] : [];
}
