import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setting } from "./config.mjs";

const delay = setting("SAVE_MS", 250);
const file = join(process.env.ROSTER_DIR, "state.json");
let disk = {};
try {
  disk = JSON.parse(readFileSync(file, "utf8"));
  if (!disk || typeof disk !== "object" || Array.isArray(disk)) throw new Error("Invalid state.json");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

export const state = { seq: 0, dispatchSeq: 0, epoch: 0, events: [], ...disk, passive: {} };
for (const field of [
  "sessions",
  "claims",
  "shares",
  "touches",
  "mail",
  "dispatches",
  "forumCursors",
  "forumReaders",
]) {
  const value = disk[field] ?? {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid " + field + " in state.json");
  state[field] = Object.assign(Object.create(null), value);
}
for (const field of ["seq", "epoch", "dispatchSeq"]) {
  if (!Number.isSafeInteger(state[field]) || state[field] < 0) throw new Error("Invalid state counter " + field);
}
if (!Array.isArray(state.events)) throw new Error("Invalid events in state.json");

function replace(path, text) {
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

// Record a whole guard request on one line before reporting success. A heartbeat
// then writes only the small session snapshot, even with thousands of claims.
const journal = join(process.env.ROSTER_DIR, "claims.jsonl");
const dirty = new Set();
let bytes = 0;
let checkpointSize = 0;
let repair = false;
try {
  const text = readFileSync(journal, "utf8");
  const lines = text.split("\n");
  repair = !!lines.pop();
  if (!lines.length) throw new Error("Missing claims checkpoint");
  for (const [i, line] of lines.entries()) {
    const { epoch, entries } = JSON.parse(line);
    if (!Number.isSafeInteger(epoch) || epoch < 0 || !Array.isArray(entries))
      throw new Error("Invalid claims journal");
    state.epoch = Math.max(state.epoch, epoch);
    if (!i) {
      state.claims = Object.create(null);
      checkpointSize = Buffer.byteLength(line) + 1;
    }
    for (const [slot, claim] of entries) {
      if (claim === null) delete state.claims[slot];
      else state.claims[slot] = claim;
    }
  }
  bytes = Buffer.byteLength(text);
} catch (error) {
  if (error.code !== "ENOENT" || disk.journal) throw error;
}

export function markClaim(slot) {
  dirty.add(slot);
}

export function flushClaims() {
  if (!dirty.size && bytes && !repair) return;
  const checkpoint = !bytes || repair || bytes > Math.max(512_000, 2 * checkpointSize);
  const entries = checkpoint
    ? Object.entries(state.claims)
    : Array.from(dirty, (slot) => [slot, state.claims[slot] ?? null]);
  const line = JSON.stringify({ epoch: state.epoch, entries }) + "\n";
  if (checkpoint) {
    replace(journal, line);
    bytes = checkpointSize = Buffer.byteLength(line);
    repair = false;
  } else {
    try {
      appendFileSync(journal, line);
    } catch (error) {
      repair = true;
      throw error;
    }
    bytes += Buffer.byteLength(line);
  }
  dirty.clear();
}

let timer;
export function saveNow() {
  flushClaims();
  clearTimeout(timer);
  timer = undefined;
  const { passive, claims, ...persist } = state;
  replace(file, JSON.stringify({ ...persist, journal: 1 }));
}

export function save() {
  timer ??= setTimeout(() => {
    try {
      saveNow();
    } catch (error) {
      console.error("Cannot save state:", error.message);
    }
  }, delay);
}
