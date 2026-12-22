import { closeSync, openSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateDir, stateDirectory } from "./config.mjs";

const daemonFile = fileURLToPath(new URL("../rosterd.mjs", import.meta.url));

export class RosterError extends Error {
  constructor(message, status = 0, data) {
    super(message);
    this.name = "RosterError";
    this.status = status;
    this.data = data;
  }
}

function discover(dir) {
  try {
    privateDir(dir, false);
    const d = JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8"));
    if (!Number.isInteger(d.port) || d.port < 1 || d.port > 65535 || !/^[a-f0-9]{64}$/.test(d.token)) {
      throw new RosterError("Unrecognized daemon. Choose a separate ROSTER_DIR.");
    }
    return d;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function launch(dir, stale, signal) {
  privateDir(dir);
  const current = discover(dir);
  if (current && current.token !== stale?.token) return current;
  const log = join(dir, "daemon.log");
  const fd = openSync(log, "a", 0o600);
  let error;
  try {
    const env = { ROSTER_DIR: dir };
    const allowed = /^(PATH|HOME|LOCALAPPDATA|SystemRoot|USERPROFILE|TMPDIR|TEMP|TMP|LANG|TZ|LC_ALL)$/i;
    for (const [key, value] of Object.entries(process.env)) {
      if (allowed.test(key) || /^ROSTER_(.+_MS|MAX_.+|TMUX_WAKE|TMUX_BIN|POST_BUDGET|OMP_SESSIONS)$/.test(key))
        env[key] = value;
    }
    const node = process.release?.name === "node" && !process.versions.bun ? process.execPath : "node";
    const child = spawn(node, [daemonFile], {
      detached: true,
      windowsHide: true,
      cwd: dir,
      stdio: ["ignore", "ignore", fd],
      env,
    });
    child.once("error", (e) => {
      error = e;
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
  for (let i = 0; i < 100; i++) {
    if (error) throw error;
    await delay(Math.min(5 + i * 5, 50), undefined, { signal });
    const d = discover(dir);
    if (d && d.token !== stale?.token) return d;
  }
  throw new RosterError("Daemon failed to start. Check " + log);
}

function exchange(d, method, route, data, signal) {
  const url = new URL(route, "http://127.0.0.1");
  if (method === "GET") {
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }
  const body = method === "POST" ? JSON.stringify(data) : undefined;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: d.port,
        path: url.pathname + url.search,
        method,
        signal,
        headers: { authorization: "Bearer " + d.token, "content-type": "application/json" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            const value = res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : text;
            if (res.statusCode >= 400) {
              reject(
                new RosterError(value.error || value.advice || "HTTP " + res.statusCode, res.statusCode, value),
              );
            } else resolve(value);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export function createClient({ dir = stateDirectory(), autoStart = true, timeout = 6500 } = {}) {
  dir = stateDirectory(dir);
  let pending;
  let endpoint;
  async function call(method, route, data = {}, options = {}) {
    if (!/^\/[a-z0-9/-]+$/i.test(route) || route.startsWith("//") || route === "/events/sse") {
      throw new TypeError("Use a local JSON route and pass query parameters separately");
    }
    const deadline = AbortSignal.timeout(
      options.timeout ?? Math.max(timeout, Number(data.wait || 0) * 1000 + 1500),
    );
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    signal.throwIfAborted();
    const d = (endpoint ??= discover(dir));
    if (d) {
      try {
        const result = await exchange(d, method, route, data, signal);
        if (route === "/shutdown") endpoint = undefined;
        return result;
      } catch (error) {
        // A new daemon rejects the old token before it handles a request.
        // Never retry a lost response, which could enqueue work twice.
        if (error.status === 401) {
          endpoint = discover(dir);
          if (endpoint && endpoint.token !== d.token) return exchange(endpoint, method, route, data, signal);
        }
        if (error.code !== "ECONNREFUSED") throw error;
        endpoint = undefined;
      }
    }
    if (!autoStart) throw new RosterError("Daemon is not running");
    pending ??= launch(dir, d, signal).finally(() => {
      pending = undefined;
    });
    endpoint = await pending;
    return exchange(endpoint, method, route, data, signal);
  }
  return {
    dir,
    get: (route, query, options) => call("GET", route, query, options),
    post: (route, body, options) => call("POST", route, body, options),
  };
}
