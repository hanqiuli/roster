import { hostname } from "node:os";
import path from "node:path";
import { localPath } from "./paths.mjs";

const hosts = new Set(["host", "pod", "gpu", "job", "screen", "tmux"]);
// A claim on this machine means the same under each of its names.
const here = new Set(["localhost", "127.0.0.1", hostname(), hostname().split(".")[0]].map((name) => name.toLowerCase()));
const buckets = new Set(["s3", "gs", "r2"]);

function fileKey(value, hasSlashes) {
  let name = localPath(hasSlashes && !value ? "/" : value);
  // macOS opens the same file for composed and decomposed accents.
  if (process.platform === "darwin") name = name.normalize("NFC");
  if (process.platform === "win32") {
    name = name.replaceAll("\\", "/");
    // Keep the user's spelling for the board. Only the identity is case-insensitive.
    const drive = name.match(/^\/?([A-Za-z]:)\/(.*)$/) ?? name.match(/^\/([A-Za-z]:)$/);
    if (drive) {
      const tail = path.posix.resolve("/", drive[2] || "");
      const display = (drive[1] + tail).replaceAll("/", "\\");
      const segs = display.toLowerCase().split("\\").filter(Boolean);
      return { scheme: "file", authority: "", segs, key: "file:///" + segs.join("/"), display };
    }
    if (hasSlashes && !name.startsWith("/")) name = "//" + name;
    if (name.startsWith("//")) {
      const unc = name.match(/^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
      if (!unc) return null;
      const tail = path.posix.resolve("/", unc[3] || "");
      const display = ("//" + unc[1] + "/" + unc[2] + (tail === "/" ? "" : tail)).replaceAll("/", "\\");
      const [authority, ...segs] = display.slice(2).toLowerCase().split("\\");
      return { scheme: "file", authority, segs, key: "file://" + authority + "/" + segs.join("/"), display };
    }
  }
  if (!name.startsWith("/")) return null;
  const display = path.posix.resolve(name);
  const segs = display.split("/").filter(Boolean);
  return { scheme: "file", authority: "", segs, key: "file://" + (segs.length ? display : ""), display };
}

export function normKey(raw) {
  if (typeof raw !== "string" || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw)) return null;
  const text = raw.trim();
  if (process.platform === "win32" && /^(?:[a-z]:[\\/](?!\/)|\\\\|~\\)/i.test(text)) return fileKey(text, false);
  const match = text.match(/^([A-Za-z][A-Za-z0-9+.-]*):(\/\/)?(.*)$/);
  // Without this, a bare path would become a task that no file guard ever meets.
  if (!match && /^~?\/./.test(text)) return fileKey(text, false);
  const scheme = match ? match[1].toLowerCase() : "task";
  const rest = match ? match[3] : text;

  if (scheme === "file" || scheme === "dir" || scheme === "path") return fileKey(rest, !!match[2]);

  if (hosts.has(scheme)) {
    const segs = rest.split(/[:/]/).filter(Boolean);
    let authority = segs.shift()?.toLowerCase();
    if (!authority) return null;
    if (here.has(authority)) authority = "localhost";
    if (segs.length && scheme !== "pod" && scheme !== "host") segs.unshift(scheme === "gpu" ? "gpu" : "job");
    const tail = segs.length ? "/" + segs.join("/") : "";
    const display =
      segs.length > 1 && (segs[0] === "gpu" || segs[0] === "job")
        ? segs[0] + ":" + authority + ":" + segs.slice(1).join("/")
        : "pod:" + authority + tail;
    return { scheme: "host", authority, segs, key: "host://" + authority + tail, display };
  }

  const segs = rest.split("/").filter(Boolean);
  if (!segs.length) return null;
  const authority = buckets.has(scheme) ? segs.shift().toLowerCase() : "";
  const tail = segs.join("/");
  const key = scheme + "://" + authority + (tail ? "/" + tail : "");
  const display = authority ? scheme + "://" + authority + "/" + tail : scheme + ":" + tail;
  return { scheme, authority, segs, key, display };
}

export function relation(a, b) {
  if (a.scheme !== b.scheme || a.authority !== b.authority) return null;
  const n = Math.min(a.segs.length, b.segs.length);
  for (let i = 0; i < n; i++) if (a.segs[i] !== b.segs[i]) return null;
  if (a.segs.length === b.segs.length) return "eq";
  return a.segs.length < b.segs.length ? "a-anc" : "b-anc";
}

// A shared parent allows work on a child. An exclusive parent locks its whole subtree.
export function clashes(a, aMode, b, bMode) {
  const rel = relation(a, b);
  if (!rel) return false;
  if (rel === "eq") return aMode === "x" || bMode === "x";
  return (rel === "a-anc" ? aMode : bMode) === "x";
}

function branch() {
  return { children: new Map(), entries: new Map() };
}

function segments(parsed) {
  return [parsed.scheme + "://" + parsed.authority, ...parsed.segs];
}

function parseClaim(slot, claim) {
  const parsed = claim?.parsed ?? normKey(claim?.raw ?? slot);
  if (
    typeof slot !== "string" ||
    !slot ||
    slot === "__proto__" ||
    typeof claim?.holder !== "string" ||
    !claim.holder ||
    (claim.mode != null && claim.mode !== "x" && claim.mode !== "s") ||
    !parsed?.scheme ||
    typeof parsed.authority !== "string" ||
    !Array.isArray(parsed.segs) ||
    parsed.key !==
      parsed.scheme + "://" + parsed.authority + (parsed.segs.length ? "/" + parsed.segs.join("/") : "")
  ) {
    throw new TypeError("Invalid claim at " + slot);
  }
  claim.parsed = parsed;
  claim.mode ??= "x";
  return parsed;
}

// The persisted object owns the claim records. The tree indexes overlapping
// paths, while holder -> key -> slots supports renewals and per-session cleanup.
export class ClaimIndex {
  #root = branch();
  #owners = new Map();
  #claims;
  #size = 0;

  constructor(claims) {
    this.#claims = claims;
    for (const [slot, claim] of Object.entries(claims)) this.#add(slot, claim, parseClaim(slot, claim));
  }

  get size() {
    return this.#size;
  }

  #add(slot, claim, parsed) {
    let node = this.#root;
    for (const part of segments(parsed)) {
      if (!node.children.has(part)) node.children.set(part, branch());
      node = node.children.get(part);
    }
    node.entries.set(slot, claim);
    this.#size++;

    if (!this.#owners.has(claim.holder)) this.#owners.set(claim.holder, new Map());
    const keys = this.#owners.get(claim.holder);
    if (!keys.has(parsed.key)) keys.set(parsed.key, new Set());
    keys.get(parsed.key).add(slot);
  }

  set(slot, claim) {
    const parsed = parseClaim(slot, claim);
    if (Object.hasOwn(this.#claims, slot)) this.delete(slot);
    this.#claims[slot] = claim;
    this.#add(slot, claim, parsed);
  }

  delete(slot) {
    if (!Object.hasOwn(this.#claims, slot)) return false;
    const { holder, parsed } = this.#claims[slot];
    const keys = this.#owners.get(holder);
    const slots = keys.get(parsed.key);
    slots.delete(slot);
    if (!slots.size) keys.delete(parsed.key);
    if (!keys.size) this.#owners.delete(holder);

    const parents = [];
    let node = this.#root;
    for (const part of segments(parsed)) {
      parents.push([node, part]);
      node = node.children.get(part);
    }
    node.entries.delete(slot);
    while (parents.length && !node.entries.size && !node.children.size) {
      const [parent, part] = parents.pop();
      parent.children.delete(part);
      node = parent;
    }
    return delete this.#claims[slot] && (--this.#size, true);
  }

  slots(parsed, who) {
    const { key } = parsed;
    const result = { x: [], s: [] };
    const held = this.#owners.get(who)?.get(key);
    if (held) for (const slot of held) result[this.#claims[slot].mode].push(slot);
    // A literal filename can contain the old "|mode|owner" suffix. A tuple
    // cannot collide with any canonical key, which starts with a scheme.
    if (!result.x.length) result.x.push(Object.hasOwn(this.#claims, key) ? JSON.stringify([key, "x", who]) : key);
    if (!result.s.length) result.s.push(JSON.stringify([key, "s", who]));
    return result;
  }

  hasExact(parsed) {
    if (!parsed) return false;
    let node = this.#root;
    for (const part of segments(parsed)) {
      node = node.children.get(part);
      if (!node) return false;
    }
    return node.entries.size > 0;
  }

  *owned(id) {
    const keys = this.#owners.get(id);
    if (!keys) return;
    for (const slots of keys.values()) for (const slot of slots) yield [slot, this.#claims[slot]];
  }

  *related(parsed) {
    let node = this.#root.children.get(parsed.scheme + "://" + parsed.authority);
    if (!node) return;
    for (const part of parsed.segs) {
      if (node.entries.size) yield* node.entries;
      node = node.children.get(part);
      if (!node) return;
    }
    if (!node.children.size) {
      yield* node.entries;
      return;
    }
    const stack = [node];
    while (stack.length) {
      const current = stack.pop();
      yield* current.entries;
      for (const child of current.children.values()) stack.push(child);
    }
  }
}
