import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Translate Git Bash mounts before native resolution can attach the current drive.
export function localPath(name) {
  const windows = process.platform === "win32";
  if (name === "~" || name.startsWith("~/") || (windows && name.startsWith("~\\")))
    return join(homedir(), name.slice(1));
  if (!windows) return name;
  if (/^\/tmp(?:\/|$)/.test(name)) return join(tmpdir(), name.slice(4));
  return name.replace(/^\/([a-z])(?:\/|$)/i, (_, drive) => drive.toUpperCase() + ":/");
}
