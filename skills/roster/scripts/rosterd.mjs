#!/usr/bin/env node
import { version } from "./src/version.mjs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { privateDir, stateDirectory } from "./src/config.mjs";
import { validate } from "./src/validate.mjs";
import { lockProfile } from "./src/profile.mjs";

const dir = privateDir(stateDirectory());
process.env.ROSTER_DIR = dir;
const pointer = join(dir, "daemon.json");
const token = randomBytes(32).toString("hex");

// Claim the profile before loading state. A concurrent starter cannot write a stale snapshot.
const { unlock, marker } = lockProfile(dir);
let host;
let service;
let stopping = false;
let panel;
const immediate = new Set([
  "POST /hello",
  "POST /hello/batch",
  "POST /join",
  "POST /leave",
  "POST /post",
  "POST /dispatch",
  "POST /share",
  "POST /unshare",
  "POST /dispatch/accept",
  "POST /dispatch/done",
  "POST /ack",
]);
const assets = new Map([
  ["/panel", ["index.html", "text/html"]],
  ["/panel/app.js", ["app.js", "text/javascript"]],
  ["/panel/icon.svg", ["icon.svg", "image/svg+xml"]],
  ["/panel/style.css", ["style.css", "text/css"]],
]);

const TOO_LARGE = Symbol("too-large");

function sameBearer(header, secret) {
  if (typeof header !== "string" || !secret) return false;
  const a = Buffer.from(header);
  const b = Buffer.from("Bearer " + secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let bytes = 0;
    let done = false;
    req.setEncoding("utf8");
    req.on("data", (part) => {
      if (done) return;
      bytes += Buffer.byteLength(part);
      if (bytes > 1_000_000) {
        done = true;
        req.pause();
        resolve(TOO_LARGE);
      } else raw += part;
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    req.on("close", () => {
      if (!done) {
        done = true;
        reject(new Error("Request aborted"));
      }
    });
    req.on("error", (error) => {
      if (!done) {
        done = true;
        reject(error);
      }
    });
  });
}

const server = createServer(async (req, res) => {
  const send = (status, data, type = "application/json") => {
    if (res.destroyed) return;
    const body = typeof data === "string" ? data : JSON.stringify(data);
    res.statusCode = status;
    res.setHeader("content-type", type + "; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    if (type === "text/html") {
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader(
        "content-security-policy",
        "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
    }
    res.end(body);
  };
  const fail = (status, error) => send(status, { code: status, error });
  if (stopping || !service) return fail(503, "Daemon is restarting");
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
    return fail(403, "Local requests only");
  }
  let url;
  try {
    url = new URL(req.url, "http://" + host);
  } catch {
    return fail(400, "Invalid URL");
  }
  const route = req.method + " " + url.pathname;
  if (req.method === "GET" && assets.has(url.pathname)) {
    const [file, type] = assets.get(url.pathname);
    try {
      return send(200, readFileSync(new URL("./src/panel/" + file, import.meta.url), "utf8"), type);
    } catch {
      return fail(404, "Panel asset missing");
    }
  }
  const auth = req.headers.authorization;
  const readPanel = panel?.expires > Date.now() && sameBearer(auth, panel.key) && route === "GET /board";
  if (!sameBearer(auth, token) && !readPanel) return fail(401, "Use the token in your private daemon.json");
  const unavailable = () =>
    fail(503, "Storage error. Stop the daemon, inspect daemon.log and restore a consistent profile.");
  if (route === "GET /healthz")
    return send(200, { ok: !service.storageFailure, pid: process.pid, seq: service.sequence(), version });
  if (service.storageFailure && route !== "POST /shutdown") return unavailable();
  if (route === "GET /events/sse") return service.stream(res);
  const handler = service.routes[route];
  if (!handler && route !== "POST /shutdown" && route !== "POST /panel") return fail(404, "No such route");
  let input;
  if (req.method === "GET") input = Object.fromEntries(url.searchParams);
  else {
    if (Number(req.headers["content-length"]) > 1_000_000) {
      res.setHeader("connection", "close");
      return fail(413, "Request too large");
    }
    try {
      input = await readBody(req);
    } catch {
      return fail(400, "Invalid JSON");
    }
    if (input === TOO_LARGE) {
      res.setHeader("connection", "close");
      fail(413, "Request too large");
      res.once("finish", () => req.socket?.end());
      return;
    }
  }
  try {
    const error = validate(input, req.method);
    if (error) return fail(400, error);
    if (stopping) return fail(503, "Daemon is restarting");
    if (route === "POST /shutdown") {
      res.setHeader("connection", "close");
      closeProfile();
      return send(200, { ok: true, pid: process.pid });
    }
    if (service.storageFailure) return unavailable();
    if (route === "POST /panel") {
      if (!panel || panel.expires < Date.now() + 60_000) {
        panel = { key: randomBytes(32).toString("hex"), expires: Date.now() + 8 * 3600_000 };
      }
      return send(200, { url: "http://" + host + "/panel#" + panel.key, expires: panel.expires });
    }
    if (!service.checkSession(route, input)) return fail(404, "Unknown or ended session. Run hello first.");
    const result = readPanel ? service.panelBoard() : await handler(input, res);
    if (service.storageFailure) return unavailable();
    if (!stopping) service.commit(immediate.has(route));
    if (typeof result === "string") return send(200, result, "text/markdown");
    return send(result?.code || 200, result);
  } catch (error) {
    console.error(route, error.message);
    if (service.storageFailure) return unavailable();
    return fail(500, "Request failed. See daemon.log");
  }
});

server.on("error", (error) => {
  console.error(
    error.code === "EADDRINUSE"
      ? "Profile is already running or its local port is occupied. Check roster daemon status."
      : error.message,
  );
  process.exitCode = 1;
});
server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  host = "127.0.0.1:" + port;
  service = await import("./src/roster.mjs");
  service.commit(true);
  const tmp = pointer + "." + process.pid + ".tmp";
  writeFileSync(
    tmp,
    JSON.stringify({ port, pid: process.pid, started: Date.now(), version, token, lock: marker }),
    {
      mode: 0o600,
    },
  );
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => stop(sig));
  renameSync(tmp, pointer);
  console.log("rosterd ready on " + host);
});

function closeProfile() {
  if (!service.storageFailure) service.commit(true);
  if (JSON.parse(readFileSync(pointer, "utf8")).token === token) unlinkSync(pointer);
  stopping = true;
  // 'finish' only hands bytes to the operating system. Wait for the sockets to close.
  server.close(() => process.exit(0));
  service.drain();
  unlock();
  setTimeout(() => server.closeAllConnections(), 1500).unref();
}

function stop(reason) {
  if (stopping) return;
  try {
    closeProfile();
  } catch (error) {
    console.error(reason, error.message);
    process.exit(1);
  }
}
