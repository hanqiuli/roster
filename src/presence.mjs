import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { validId } from "./validate.mjs";

const OMP_SESSIONS = process.env.ROSTER_OMP_SESSIONS;

const PASSIVE_FRESH_MS = 10 * 60_000;

const PS_ENV = { ...process.env, TZ: "UTC0", LC_ALL: "C" };
function probe(pids) {
  if (!pids.length) return {};
  if (process.platform === "win32") {
    const live = {};
    for (const pid of pids) {
      try {
        process.kill(pid, 0);
        live[pid] = 0;
      } catch (error) {
        if (error.code !== "ESRCH") return null;
      }
    }
    return live;
  }
  const r = spawnSync("ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], {
    encoding: "utf8",
    timeout: 4000,
    env: PS_ENV,
  });
  if (r.error || r.signal || (r.status !== 0 && (r.stderr || r.status !== 1))) {
    console.error(`probe failed: ${r.error?.message || r.signal}`);
    return null;
  }
  const alive = {};
  for (const line of String(r.stdout || "").split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m && line.trim()) return null;
    if (!m) continue;
    const start = Date.parse(m[2].trim() + " UTC") / 1000;
    if (!Number.isFinite(start)) return null;
    alive[Number(m[1])] = start;
  }
  return alive;
}

function pstartOf(pid) {
  return probe([pid])?.[pid] ?? null;
}

const samePstart = (a, b) => a === b;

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
  while (d && d !== path.dirname(d) && d !== os.homedir()) {
    try {
      if (fs.existsSync(path.join(d, ".git"))) return d;
    } catch {}
    d = path.dirname(d);
  }
  return null;
}

const ADJ =
  "amber alpine ash atlas azure bright cedar coral dusk gold green jade lake lunar mint moss navy north olive pine polar quiet red river silver solar stone teal west wild winter".split(
    " ",
  );
const NOUN =
  "badger bear birch comet crane dolphin dove eagle elm falcon fern finch fox gecko gull hare hawk heron ibis jay kite lark lynx maple otter owl puma raven reed seal sparrow swift wolf".split(
    " ",
  );
function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function allocId(sessions, cwd, hint, seed) {
  const taken = new Set(Object.keys(sessions));
  if (hint) {
    const base = String(hint)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (validId(base) && !taken.has(base)) return base;
  }
  let h = hash32(String(seed || cwd || Math.random()));
  for (let i = 0; i < 4096; i++) {
    const name = `${ADJ[h % ADJ.length]}-${NOUN[Math.floor(h / ADJ.length) % NOUN.length]}`;
    if (!taken.has(name)) return name;
    h = hash32(`${name}#${i}`);
  }
  return "agent-" + randomUUID();
}

export { OMP_SESSIONS, probe, pstartOf, samePstart, scanOmp, repoRoot, allocId };
