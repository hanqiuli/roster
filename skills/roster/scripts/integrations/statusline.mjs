#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { sep } from "node:path";
import { createInterface } from "node:readline";
import { stateDirectory } from "../src/config.mjs";
import { loadHookState } from "../src/hooks.mjs";
import { version } from "../src/version.mjs";

const colors = [
  "#00afff",
  "#ff87ff",
  "#ffaf00",
  "#5fff87",
  "#ff5f5f",
  "#00d7ff",
  "#ffd700",
  "#af87ff",
  "#5fd787",
  "#ff875f",
  "#00ffff",
  "#d75fff",
  "#d7ff00",
  "#87afff",
  "#d75f87",
  "#87ffaf",
];
const clean = (value) => (typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, "") : "");

function nameColor(name) {
  let hash = 0x811c9dc5;
  for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return colors[hash % colors.length];
}

function render(host, thread) {
  const id = thread.id || thread.session_id || thread.conversation_id || thread.conversationId;
  const name = id && clean(loadHookState(stateDirectory(), host, id).session);
  const context = thread.usage?.context || thread.context_window || {};
  const used = context.used_percentage ?? (100 * context.used_tokens) / context.context_window_size;
  const pct = Math.max(0, Math.min(100, Math.floor(used) || 0));
  const filled = Math.floor(pct / 10);
  const bar = "█".repeat(filled) + "░".repeat(10 - filled);
  const model = thread.model || {};
  const label = model.display_name || model.id || host;
  const tier = model.service_tier_display_name || model.service_tier;
  const children = [];
  function add(text, color, weight) {
    children.push({ type: "text", props: { color, weight }, children: [text] });
  }
  add(bar + " " + pct + "% context", pct >= 80 ? "red" : pct >= 50 ? "yellow" : "green");
  if (name) add("⬡ " + name, nameColor(name), "bold");
  add([label, model.reasoning_level, tier].map(clean).filter(Boolean).join(" "), "status-model");
  let cwd = clean(thread.workspace?.cwd);
  if (cwd) {
    const home = homedir();
    if (cwd === home || cwd.startsWith(home + sep)) cwd = "~" + cwd.slice(home.length);
    add(cwd, "status-path");
  }
  return { type: "row", props: { gap: 2, rowGap: 0, wrap: "wrap" }, children };
}

const uri = "ui://roster-statusline/footer";
const resource = { uri, name: "footer", mimeType: "application/json" };
const tool = {
  name: "statusline",
  title: "Roster and context",
  description: "Show the Roster username and context usage.",
  inputSchema: { type: "object", properties: {} },
  _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
};

function respond(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "roster-statusline", version },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [tool] };
    case "tools/call":
      if (params.name !== tool.name) throw new TypeError();
      return { content: [{ type: "text", text: "The statusline resource is " + uri }] };
    case "resources/list":
      return { resources: [resource] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "resources/read": {
      if (params.uri !== uri) throw new TypeError();
      const thread = params._meta?.["com.openai/codex-statusline-state"]?.thread || {};
      const text = JSON.stringify(render("codex", thread));
      return { contents: [{ uri, mimeType: resource.mimeType, text }] };
    }
  }
}

function rpc(line) {
  let id = null;
  const error = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return error(-32700, "Parse error");
  }
  if (typeof request?.method !== "string") return error(-32600, "Invalid request");
  if (!("id" in request)) return;
  id = request.id;
  try {
    const result = respond(request.method, request.params ?? {});
    return result ? { jsonrpc: "2.0", id, result } : error(-32601, "Method not found");
  } catch {
    return error(-32602, "Invalid parameters");
  }
}

const host = process.argv[2];
if (host === "codex") {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const reply = rpc(line);
    if (reply) console.log(JSON.stringify(reply));
  }
} else if (host === "agy" || host === "claude") {
  try {
    const row = render(host, JSON.parse(readFileSync(0, "utf8")));
    console.log(row.children.map((item) => item.children[0]).join(" | "));
  } catch {
    process.exitCode = 1;
  }
} else {
  console.error("usage: node integrations/statusline.mjs agy|claude|codex");
  process.exitCode = 2;
}
