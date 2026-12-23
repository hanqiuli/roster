import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { localPath } from "./paths.mjs";

const OMP_SESSIONS = process.env.ROSTER_OMP_SESSIONS;

const PASSIVE_FRESH_MS = 10 * 60_000;

const PS_ENV = { ...process.env, TZ: "UTC0", LC_ALL: "C" };
// Asks the system about each process without learning when it started.
function probeSignals(pids, start) {
  const live = {};
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
      live[pid] = start;
    } catch (error) {
      if (error.code === "EPERM") live[pid] = start;
      else if (error.code !== "ESRCH") return null;
    }
  }
  return live;
}

function probe(pids) {
  if (!pids.length) return {};
  if (process.platform === "win32") return probeSignals(pids, 0);
  const r = spawnSync("ps", ["-o", "pid=,stat=,lstart=", "-p", pids.join(",")], {
    encoding: "utf8",
    timeout: 4000,
    env: PS_ENV,
  });
  // A sandbox can forbid ps, and small containers have none.
  if (["EPERM", "EACCES", "ENOENT"].includes(r.error?.code)) return probeSignals(pids, null);
  if (r.error || r.signal || (r.status !== 0 && (r.stderr || r.status !== 1))) {
    console.error(`probe failed: ${r.error?.message || r.signal}`);
    return null;
  }
  const alive = {};
  const missing = new Set(pids);
  for (const line of String(r.stdout || "").split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (!m && line.trim()) return null;
    if (!m) continue;
    const pid = Number(m[1]);
    missing.delete(pid);
    // A zombie has already exited. Only its parent can clear the entry.
    if (m[2].startsWith("Z")) continue;
    const start = Date.parse(m[3].trim() + " UTC") / 1000;
    if (!Number.isFinite(start)) return null;
    alive[pid] = start;
  }
  // Even successful ps output can be incomplete. Only ESRCH confirms a missing PID.
  if (!missing.size) return alive;
  const others = probeSignals(missing, null);
  return others && Object.assign(alive, others);
}

function pstartOf(pid) {
  return probe([pid])?.[pid] ?? null;
}

// Without a start time a reused process ID cannot be told apart.
const samePstart = (a, b) => a == null || b == null || a === b;

function scanOmp(state) {
  if (!OMP_SESSIONS) return;
  const found = Object.create(null);
  let buckets;
  try {
    buckets = fs.readdirSync(OMP_SESSIONS);
  } catch {
    state.passive = {};
    return;
  }
  const now = Date.now();
  const claimed = new Set(
    Object.values(state.sessions)
      .filter((s) => s.hsid)
      .map((s) => s.hsid),
  );
  for (const bucket of buckets) {
    const dir = path.join(OMP_SESSIONS, bucket);
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const fp = path.join(dir, f);
      let st;
      try {
        st = fs.statSync(fp);
      } catch {
        continue;
      }
      if (now - st.mtimeMs > PASSIVE_FRESH_MS) continue;
      const meta = readOmpHeader(fp, st.size);
      if (!meta || meta.exited) continue;
      if (claimed.has(meta.id)) continue; // already coordinating under its own record
      found[meta.id] = { id: meta.id, cwd: meta.cwd, title: meta.title, file: fp, mtime: st.mtimeMs };
    }
  }
  state.passive = found;
}

function readOmpHeader(fp, size) {
  try {
    const fd = fs.openSync(fp, "r");
    try {
      const head = Buffer.alloc(Math.min(4096, size));
      fs.readSync(fd, head, 0, head.length, 0);
      let id = null,
        cwd = null,
        title = null;
      for (const line of head.toString("utf8").split("\n")) {
        try {
          const obj = JSON.parse(line.trim());
          if (obj.type === "title" && obj.title) title = obj.title;
          if (obj.type === "session") {
            id = obj.id;
            cwd = obj.cwd;
            if (obj.title) title = title || obj.title;
            break;
          }
        } catch {
          /* partial trailing line */
        }
      }
      if (!id) return null;
      const tailLen = Math.min(32_768, size);
      const tail = Buffer.alloc(tailLen);
      fs.readSync(fd, tail, 0, tailLen, size - tailLen);
      const exited = tail.toString("utf8").includes('"customType":"session_exit"');
      return { id, cwd, title, exited };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function repoRoot(cwd) {
  let d = cwd && path.isAbsolute(cwd) ? cwd : null;
  if (d && process.platform === "win32") d = path.resolve(localPath(d));
  while (d && d !== path.dirname(d) && path.relative(os.homedir(), d) !== "") {
    try {
      if (fs.existsSync(path.join(d, ".git"))) return d;
    } catch {}
    d = path.dirname(d);
  }
  return null;
}

export { OMP_SESSIONS, probe, pstartOf, samePstart, scanOmp, repoRoot };
