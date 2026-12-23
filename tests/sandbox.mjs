import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const root = fileURLToPath(new URL("../", import.meta.url));

export function sandbox(location = root, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: dir,
    USERPROFILE: dir,
    NO_COLOR: "1",
    ROSTER_MUTEX_PORT: "0",
    ...extra,
    ROSTER_DIR: dir,
  };
  const opts = { cwd: dir, env };
  const pointer = () => JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8"));
  let child;
  let stderr = "";
  let auth;
  let url;
  const daemonPath = resolve(location, "rosterd.mjs");
  const cliPath = resolve(location, "roster.mjs");
  async function start(flags = []) {
    child = spawn(process.execPath, [...flags, daemonPath], { ...opts, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    for (let i = 0; i < 1000 && child.exitCode === null && !child.signalCode; i++) {
      try {
        const d = pointer();
        if (d.pid === child.pid) {
          auth = d.token ? { authorization: "Bearer " + d.token } : {};
          url = "http://127.0.0.1:" + d.port;
          return d;
        }
      } catch {}
      await delay(10);
    }
    throw new Error("Daemon did not start: " + stderr);
  }
  async function request(route, data, status = 200, headers = auth) {
    const response = await fetch(url + route, {
      method: data === undefined ? "GET" : "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json();
    assert.equal(response.status, status, route + " " + (body.error || response.status));
    return body;
  }
  async function cli(...args) {
    const { stdout } = await promisify(execFile)(process.execPath, [cliPath, ...args], {
      ...opts,
      timeout: args[0] === "demo" ? 60_000 : 20_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  }
  async function waitForExit() {
    if (child.exitCode !== null || child.signalCode) return assert.equal(child.exitCode, 0, stderr);
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    const [code, signal] = await once(child, "exit");
    clearTimeout(timeout);
    assert.equal(code, 0, signal ? "Daemon exited on " + signal + " " + stderr : stderr);
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    if (process.platform === "win32") await request("/shutdown", {});
    else child.kill("SIGTERM");
    await waitForExit();
  }
  async function crash() {
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
  }
  async function close() {
    await stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  }
  return {
    dir,
    env,
    start,
    stop,
    waitForExit,
    crash,
    pointer,
    request,
    cli,
    close,
    get url() {
      return url;
    },
    get log() {
      return stderr;
    },
    get auth() {
      return auth;
    },
  };
}
