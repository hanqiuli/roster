import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
const WAKE_MIN_COOLDOWN_MS = 6_000;
const WAKE_MAX_COOLDOWN_MS = 30_000;
const SHELL_CMDS = new Set(["zsh", "bash", "fish", "sh", "dash", "tcsh", "csh", "login"]);
const WAKE_HARNESSES = new Set(process.env.ROSTER_TMUX_WAKE === "1" ? ["agy", "claude", "codex"] : []);
const TMUX_BIN = process.env.ROSTER_TMUX_BIN || "tmux";
const waking = new Set();

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s) =>
  String(s || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

async function tmuxCmd(socket, args, timeout = 2000) {
  try {
    const { stdout } = await execFileAsync(TMUX_BIN, ["-S", socket, ...args], { encoding: "utf8", timeout });
    return { ok: true, stdout: String(stdout || "") };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function isAncestorPid(ancestorPid, childPid) {
  if (!ancestorPid || !childPid) return false;
  if (ancestorPid === childPid) return true;
  let pid = childPid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    try {
      const { stdout } = await execFileAsync("ps", ["-o", "ppid=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1500,
      });
      const ppid = Number(String(stdout || "").trim());
      if (!Number.isFinite(ppid) || ppid <= 1) return false;
      if (ppid === ancestorPid) return true;
      pid = ppid;
    } catch {
      return false;
    }
  }
  return false;
}

// Never infer a placeholder from color alone. An unrecognized prompt stays untouched.
export function idlePrompt(text) {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const busy =
    /↑\/↓ Navigate|enter Confirm|Yes, allow|Allow once|Allow always|esc to cancel|Do you want to proceed|esc to interrupt|ctrl\+c to interrupt|Working\.\.\.|Thinking\.\.\.|Generating\.\.\./i;
  if (lines.slice(-18).some((line) => busy.test(line))) return { reason: "busy or confirmation menu active" };
  const divider = /^─{16,}$/;
  const marker = /^[>❯›](?:\s|$)/;
  let last = lines.at(-1) || "";
  // Claude Code draws its input between two dividers, with a short footer below them.
  const end = lines.findLastIndex((line) => divider.test(line));
  if (end >= 0 && end >= lines.length - 4 && !marker.test(last)) {
    if (!divider.test(lines[end - 2])) return { reason: "user draft present" };
    last = lines[end - 1];
  }
  if (!marker.test(last)) return { reason: "user draft present" };
  return { input: last.slice(1).trim() };
}

export function createWake({
  state,
  save,
  isLive,
  log,
  wakeableDispatches,
  unread,
  isActionableMail,
  hasPendingWork,
}) {
  function scheduleWake(id) {
    const s = state.sessions[id];
    if (!s || !isLive(id)) return;
    if (!WAKE_HARNESSES.has(s.harness)) return;
    if (s.busy !== false) return;
    if (!s.tmux?.socket || !s.tmux?.pane) return;
    if (waking.has(id)) return;
    const cooldown = Math.min(
      WAKE_MAX_COOLDOWN_MS,
      Math.max(WAKE_MIN_COOLDOWN_MS, s.wakeBackoff || WAKE_MIN_COOLDOWN_MS),
    );
    if (Date.now() - (s.lastWake || 0) < cooldown) return;
    waking.add(id);
    setImmediate(() => {
      wakePane(id)
        .catch((e) => log(`wake ${id} failed: ${e.message}`))
        .finally(() => waking.delete(id));
    });
  }

  async function wakePane(id) {
    const s = state.sessions[id];
    if (!s || !isLive(id) || !s.tmux?.socket || !s.tmux?.pane) return;
    if (s.busy !== false) return;
    const dispatches = wakeableDispatches(id);
    const mails = unread(id).filter(isActionableMail);
    if (!dispatches.length && !mails.length) return;

    const { socket, pane } = s.tmux;
    const info = await tmuxCmd(socket, [
      "display-message",
      "-p",
      "-t",
      pane,
      "#{pane_pid}|#{pane_current_command}|#{pane_in_mode}|#{pane_width}",
    ]);
    if (!info.ok) {
      log(`wake ${id}: pane ${pane} unreachable`);
      return;
    }
    const [panePidStr, title = "", inMode = "0", width] = info.stdout.trim().split("|");
    // Claude Code's executable is named after its version.
    const cmd = /^\d+\.\d+\.\d+$/.test(title) ? "claude" : title;
    const panePid = Number(panePidStr);
    const bumpBackoff = (reason) => {
      s.lastWake = Date.now();
      s.wakeBackoff = Math.min(
        WAKE_MAX_COOLDOWN_MS,
        Math.max(WAKE_MIN_COOLDOWN_MS, (s.wakeBackoff || WAKE_MIN_COOLDOWN_MS) * 1.5),
      );
      for (const d of dispatches) {
        d.lastWakeReason = reason;
      }
      log(`wake ${id}: skipped (${reason})`);
    };
    if (inMode === "1") return bumpBackoff("copy-mode");
    if (!cmd || SHELL_CMDS.has(cmd) || !cmd.toLowerCase().includes(s.harness))
      return bumpBackoff(`shell '${cmd}'`);
    if (!s.pid || !(await isAncestorPid(panePid, s.pid)))
      return bumpBackoff(`pane pid ${panePid} not ancestor of ${s.pid}`);

    const cap1 = await tmuxCmd(socket, ["capture-pane", "-p", "-e", "-t", pane]);
    if (!cap1.ok) return bumpBackoff("capture-pane failed");
    const first = idlePrompt(cap1.stdout);
    if (first.input !== "") return bumpBackoff(first.reason || "user draft present");
    await sleepMs(250);
    const cap2 = await tmuxCmd(socket, ["capture-pane", "-p", "-e", "-t", pane]);
    if (!cap2.ok) return bumpBackoff("capture-pane #2 failed");
    if (cap2.stdout !== cap1.stdout) return bumpBackoff("pane changing");

    if (!isLive(id) || s.busy !== false || s.tmux?.pane !== pane || s.tmux?.socket !== socket) return;
    if (!wakeableDispatches(id).length && !unread(id).some(isActionableMail)) return;

    s.lastWake = Date.now();
    s.wakeBackoff = WAKE_MIN_COOLDOWN_MS;
    const topD = dispatches[0];

    const prompt = topD ? "[roster dispatch] Check pending tasks." : "[roster mail] Check incoming messages.";

    // Wrapped text cannot be checked before Enter, and would stay behind as a draft.
    if (Number(width) < prompt.length + 6) return bumpBackoff("pane too narrow");
    const sent = await tmuxCmd(socket, ["send-keys", "-t", pane, "-l", prompt]);
    if (!sent.ok) return bumpBackoff("send-keys text failed");
    await sleepMs(150);
    const check = await tmuxCmd(socket, ["capture-pane", "-p", "-e", "-t", pane]);
    if (!check.ok || idlePrompt(check.stdout).input !== prompt) return bumpBackoff("prompt changed");
    if (!hasPendingWork(id)) return;
    if (!isLive(id) || s.busy !== false || s.tmux?.pane !== pane || s.tmux?.socket !== socket) return;
    const enter = await tmuxCmd(socket, ["send-keys", "-t", pane, "Enter"]);
    if (!enter.ok) return bumpBackoff("send-keys Enter failed");
    for (const item of mails) item.wakeAttempts = (item.wakeAttempts || 0) + 1;
    for (const d of dispatches) {
      d.wakeAttempts = (d.wakeAttempts || 0) + 1;
      d.lastWakeReason = "woke";
    }
    save();
    log("Sent a wake notification to " + id);
  }

  function wakeSweep() {
    if (!WAKE_HARNESSES.size) return;
    for (const s of Object.values(state.sessions)) {
      if (!isLive(s.id) || !WAKE_HARNESSES.has(s.harness)) continue;
      if (!s.tmux?.socket || !s.tmux?.pane) continue;
      if (hasPendingWork(s.id)) scheduleWake(s.id);
    }
  }

  function normTmux(t) {
    if (!t || typeof t !== "object") return null;
    const socket = String(t.socket || "").trim();
    const pane = String(t.pane || "").trim();
    return WAKE_HARNESSES.size && socket.startsWith("/") && /^%\d+$/.test(pane) ? { socket, pane } : null;
  }

  return { WAKE_HARNESSES, scheduleWake, wakeSweep, normTmux };
}
