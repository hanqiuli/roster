import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { privateDir, stateDirectory } from "./config.mjs";

const daemonFile = fileURLToPath(new URL("../rosterd.mjs", import.meta.url));

// Node's default agent can follow HTTP_PROXY, which would hand the token to the proxy.
const loopback = new Agent({ keepAlive: true, timeout: 5000 });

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

async function launch(dir, stale) {
  privateDir(dir);
  const current = discover(dir);
  if (current && current.token !== stale?.token) return current;
  const log = join(dir, "daemon.log");
  const fd = openSync(log, "a", 0o600);
  let error;
  let exited = false;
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
    child.once("exit", () => {
      exited = true;
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
  // Our child also exits when another starter owns the lock. Give up early only
  // when the child is gone and the profile stays unowned.
  for (let i = 0, unowned = 0; i < 100 && unowned < 6; i++) {
    if (error) throw error;
    await delay(Math.min(5 + i * 5, 50));
    const d = discover(dir);
    if (d && d.token !== stale?.token) return d;
    if (exited) unowned = existsSync(join(dir, "daemon.lock")) ? 0 : unowned + 1;
  }
  throw new RosterError("Daemon failed to start. Check " + log);
}

// A shared startup belongs to the profile. Each caller can stop waiting independently.
async function awaitLaunch(startup, signal) {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([startup, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function validClaim(value, status) {
  if (status === 202) return value?.granted === false && Number.isInteger(value.place) && value.place > 0;
  if (status !== 200 || value?.granted !== true) return false;
  const grants = value.claims ?? [value];
  return Array.isArray(grants) && grants.length > 0 && grants.every((g) =>
    g?.granted === true && typeof g.key === "string" && g.key && Number.isSafeInteger(g.epoch) && g.epoch > 0);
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
        agent: loopback,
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
            } else if (route === "/claim" && !validClaim(value, res.statusCode)) {
              reject(new RosterError("Invalid claim reply from the daemon", res.statusCode));
            } else resolve(value);
          } catch (error) {
            reject(route === "/claim" && error instanceof SyntaxError
              ? new RosterError("Invalid claim reply from the daemon", res.statusCode)
              : error);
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
  function start(stale, signal) {
    if (!autoStart) throw new RosterError("Daemon is not running");
    pending ??= launch(dir, stale).finally(() => {
      pending = undefined;
    });
    return awaitLaunch(pending, signal);
  }

  async function call(method, route, data = {}, options = {}) {
    if (!/^\/[a-z0-9/-]+$/i.test(route) || route.startsWith("//") || route === "/events/sse") {
      throw new TypeError("Use a local JSON route and pass query parameters separately");
    }
    const wait = Math.min(55, Number(data.wait || 0));
    const deadline = AbortSignal.timeout(
      options.timeout ?? (wait > 0 ? Math.max(timeout, Math.ceil(wait * 1000) + 1500) : timeout),
    );
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    signal.throwIfAborted();
    let d = (endpoint ??= discover(dir));
    for (let attempt = 0; ; attempt++) {
      if (!d) d = endpoint = await start(undefined, signal);
      try {
        const result = await exchange(d, method, route, data, signal);
        if (route === "/shutdown" && endpoint === d) endpoint = undefined;
        return result;
      } catch (error) {
        // A new daemon rejects the old token before it handles a request.
        // Never retry a lost response, which could enqueue work twice.
        if (attempt || (error.status !== 401 && error.code !== "ECONNREFUSED")) throw error;
        signal.throwIfAborted();
        const current = discover(dir);
        if (current && current.token !== d.token) {
          d = endpoint = current;
          continue;
        }
        if (error.status === 401) throw error;
        if (endpoint === d) endpoint = undefined;
        d = endpoint = await start(d, signal);
      }
    }
  }
  return {
    dir,
    get: (route, query, options) => call("GET", route, query, options),
    post: (route, body, options) => call("POST", route, body, options),
  };
}
