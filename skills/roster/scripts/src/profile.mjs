import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { probe, pstartOf } from "./presence.mjs";

// Remove only the observed owner's unique marker. A replacement owner is
// always a nonempty directory, so a concurrent stale-lock cleanup cannot remove it.
function release(dir, marker) {
  try {
    if (marker) unlinkSync(join(dir, marker));
    rmdirSync(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function running(pid, started) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647) throw new Error("Invalid profile owner");
  if (pid === process.pid) return false;
  const live = probe([pid]);
  if (!live) return true;
  return live[pid] !== undefined && (!started || live[pid] === null || started === live[pid]);
}

function clearStale(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Unexpected profile lock");
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!names.length) return release(dir);
  const match = /^(\d+)\.(\d+)\.([a-f0-9-]{36})$/.exec(names[0]);
  if (names.length !== 1 || !match) throw new Error("Unrecognized profile lock");
  if (running(Number(match[1]), Number(match[2]))) throw new Error("Profile is already running");
  release(dir, names[0]);
}

// A directory rename publishes the complete lock in one operation. Profiles
// on the same machine can then use separate OS-assigned loopback ports.
export function lockProfile(root) {
  const dir = join(root, "daemon.lock");
  const candidate = mkdtempSync(join(root, ".startup-"));
  const marker = process.pid + "." + (pstartOf(process.pid) || 0) + "." + randomUUID();
  writeFileSync(join(candidate, marker), "", { mode: 0o600 });
  let held = false;
  try {
    for (let i = 0; i < 8 && !held; i++) {
      try {
        renameSync(candidate, dir);
        held = true;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
        clearStale(dir);
      }
    }
    if (!held) throw new Error("Cannot acquire profile lock");
    // A daemon from before the lock protocol may still own this profile.
    try {
      const old = JSON.parse(readFileSync(join(root, "daemon.json"), "utf8"));
      const start = Number(old.lock?.split(".")[1] || 0);
      if (running(old.pid, start)) throw new Error("Stop the previous daemon first");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  } catch (error) {
    release(held ? dir : candidate, marker);
    throw error;
  }

  function unlock() {
    if (!held) return;
    held = false;
    release(dir, marker);
  }
  process.once("exit", unlock);
  return { unlock, marker };
}
