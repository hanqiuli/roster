import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { clean } from "./board.mjs";

// The command waits for one line before it starts, so it can never run without its
// claims. If this process dies first, the pipe closes and the command does not start.
// Some shells treat "--" as the executable. Reject option-like names before exec.
export const GATE = 'read _ <&3 || exit 125; exec 3<&-; case "$1" in -*) echo "Use a path for this command" >&2; exit 127;; esac; exec "$@"';
const NOT_STARTED = 75;

// Asks again until the claim is granted or the time is up. The daemon keeps the place
// between requests, also while it restarts.
export async function claimInLine(client, ask, seconds, waiting) {
  const end = performance.now() + seconds * 1000;
  let first = !!waiting;
  for (;;) {
    const left = Math.max(0, (end - performance.now()) / 1000);
    try {
      const result = await client.post("/claim", { ...ask, wait: first ? 0 : Math.min(50, left) });
      if (result.granted || (!first && left <= 50)) return result;
      if (first) waiting(result);
      first = false;
    } catch (error) {
      const restarting = error.status === 503 && error.message === "Daemon is restarting";
      if (left < 1 || (error.status && !restarting)) throw error;
      await delay(500);
    }
  }
}

function duration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
  return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
}

// Names the job on the board. Options and settings stay out, since they can hold secrets.
function title(words) {
  const end = words.findIndex((word) => /^-|[=@\s]|:\/\//.test(word));
  return words
    .slice(0, end < 0 ? 3 : Math.min(3, end))
    .map((word) => basename(word))
    .join(" ");
}

function start(words, cwd) {
  if (process.platform === "win32") return { child: spawn(words[0], words.slice(1), { cwd, stdio: "inherit" }), open() {} };
  // Node resets ignored signals, so nohup before this command would not reach the job.
  const gate = basename(process.env._ ?? "") === "nohup" ? "trap '' HUP; " + GATE : GATE;
  const child = spawn("/bin/sh", ["-c", gate, "sh", ...words], { cwd, stdio: ["inherit", "inherit", "inherit", "pipe"] });
  child.stdio[3]?.on("error", () => {});
  return { child, open: () => child.stdio[3].end("\n") };
}

// Runs a command that holds claims as a session of its own, which ends with the command.
export async function runJob(client, { words, owner, keys, mode, note, wait, cwd }) {
  const say = (text) => console.error("roster: " + clean(text));
  const name = title(words) || "command";
  const { session } = await client.post("/hello", {
    harness: "job",
    hsid: randomUUID(),
    hint: "job-" + name.split(" ")[0] + "-" + process.pid,
    task: name,
    owner,
    pid: process.pid,
    cwd,
    mode: "quiet",
    busy: true,
  });
  const leave = (text) => client.post("/leave", { session, note: text });
  const ask = { session, keys, mode, note: note || name };
  try {
    const queued = (r) => say("number " + r.place + " in line. " + r.reason);
    const claim = wait === undefined ? await client.post("/claim", ask) : await claimInLine(client, ask, wait, queued);
    if (!claim.granted) {
      say("not started, the time is up. " + claim.reason);
      await leave("gave up waiting");
      return NOT_STARTED;
    }
  } catch (error) {
    await leave("not started").catch(() => {});
    if (error.status !== 409) throw error;
    say("not started. " + error.data.advice + (error.data.circle ? "" : ". Add --wait to stand in line"));
    return NOT_STARTED;
  }

  const { child, open } = start(words, cwd);
  const ended = once(child, "exit").then(
    ([code, signal]) => ({ code, signal }),
    (error) => ({ code: error.code === "ENOENT" ? 127 : 126, error }),
  );
  const hup = basename(process.env._ ?? "") === "nohup" ? () => {} : () => child.kill("SIGHUP");
  // A terminal sends Ctrl-C to the command itself.
  const interrupt = (signal) => () => process.stdin.isTTY || child.kill(signal);
  process.on("SIGHUP", hup);
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  for (const signal of ["SIGINT", "SIGQUIT"]) process.on(signal, interrupt(signal));
  const began = Date.now();
  if (child.pid) {
    try {
      await client.post("/beat", { session, pid: child.pid });
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    }
    open();
  }
  const { code, signal, error } = await ended;
  if (error) say(error.message);
  const status = code ?? 128 + constants.signals[signal];
  const how = signal ? "stopped by " + signal : "exit " + status;
  await leave(how + " after " + duration(Date.now() - began)).catch(() =>
    say("could not report the end. The claims end when the daemon notices, within a minute"),
  );
  return status;
}
