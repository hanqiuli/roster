import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";

export function stateDirectory(dir = process.env.ROSTER_DIR) {
  const base =
    (process.platform === "win32" ? process.env.LOCALAPPDATA : process.env.XDG_STATE_HOME) ||
    join(homedir(), ".local", "state");
  return resolve(dir || join(base, "roster"));
}

export function privateDir(dir, create = true) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error("Use a dedicated directory for ROSTER_DIR");
  if (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) {
    throw new Error("Use a private directory owned by you with mode 0700 for ROSTER_DIR: " + dir);
  }
  return realpathSync(dir);
}

export function setting(name, fallback, min = 1, max = 2_147_483_647) {
  const raw = process.env["ROSTER_" + name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("ROSTER_" + name + " must be an integer between " + min + " and " + max);
  }
  return value;
}

// A limit that stops work says how to get past it.
export const limitError = (what, name, value, advice) => ({
  code: 429,
  error: "This profile has reached its limit of " + value + " " + what + ". " + advice +
    ", or set ROSTER_" + name + " higher and restart the daemon",
});
