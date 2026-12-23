import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setting } from "./config.mjs";

const delay = setting("SAVE_MS", 250);
const file = join(process.env.ROSTER_DIR, "state.json");
function identity(stat) {
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a private regular file");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
}
function fingerprint(path) {
  return identity(lstatSync(path, { bigint: true, throwIfNoEntry: false }));
}
function unchanged(stamp, current, name) {
  if (stamp !== current) throw new Error(name + " changed outside the daemon");
}
let snapshotStamp = fingerprint(file);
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
state.waits ??= [];
if (!Array.isArray(state.waits)) throw new Error("Invalid waits in state.json");
if (!Array.isArray(state.events)) throw new Error("Invalid events in state.json");

function replace(path, text) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// Record a whole guard request on one line before reporting success. A heartbeat
// then writes only the small session snapshot, even with thousands of claims.
const journal = join(process.env.ROSTER_DIR, "claims.jsonl");
const dirty = new Set();
let bytes = 0;
let checkpointSize = 0;
let repair = false;
let journalStamp = fingerprint(journal);
let revision = 0;
let savedSeq = state.seq;
try {
  const text = readFileSync(journal, "utf8");
  const lines = text.split("\n");
  repair = !!lines.pop();
  if (!lines.length) throw new Error("Missing claims checkpoint");
  for (const [i, line] of lines.entries()) {
    const { epoch, entries, rev = 0, seq = 0 } = JSON.parse(line);
    if (![epoch, rev, seq].every((n) => Number.isSafeInteger(n) && n >= 0) || !Array.isArray(entries))
      throw new Error("Invalid claims journal");
    if (i && (rev || revision) && rev !== revision + 1) throw new Error("Nonconsecutive claim revisions");
    revision = rev;
    state.epoch = Math.max(state.epoch, epoch);
    state.seq = Math.max(state.seq, seq);
    if (!i) {
      state.claims = Object.create(null);
      checkpointSize = Buffer.byteLength(line) + 1;
    }
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || !entry[0] || typeof entry[0] !== "string")
        throw new Error("Invalid claims journal entry");
      const [slot, claim] = entry;
      if (claim === null) delete state.claims[slot];
      else state.claims[slot] = claim;
    }
  }
  bytes = Buffer.byteLength(text);
} catch (error) {
  if (error.code !== "ENOENT" || disk.journal) throw error;
}

if (
  disk.claimRev != null &&
  (!Number.isSafeInteger(disk.claimRev) || disk.claimRev < 0 || disk.claimRev > revision)
)
  throw new Error("Claims journal is older than state.json");
if (!snapshotStamp && (state.epoch || state.seq || Object.keys(state.claims).length))
  throw new Error("Missing state.json for an existing claims journal");

// A renewed lease may have reached the journal after the last batched heartbeat.
for (const claim of Object.values(state.claims)) {
  const owner = state.sessions[claim?.holder];
  if (!owner) throw new Error("Missing session for a stored claim");
  if (Number.isSafeInteger(claim.since) && owner.lastBeat < claim.since) owner.lastBeat = claim.since;
}

export function markClaim(slot) {
  dirty.add(slot);
}

function writeClaims() {
  if (!dirty.size && bytes && !repair) return;
  const checkpoint = !bytes || repair || bytes > Math.max(512_000, 2 * checkpointSize);
  const entries = checkpoint
    ? Object.entries(state.claims)
    : Array.from(dirty, (slot) => [slot, state.claims[slot] ?? null]);
  const line = JSON.stringify({ rev: revision + 1, seq: state.seq, epoch: state.epoch, entries }) + "\n";
  if (checkpoint) {
    unchanged(journalStamp, fingerprint(journal), "claims.jsonl");
    replace(journal, line);
    bytes = checkpointSize = Buffer.byteLength(line);
    repair = false;
  } else {
    const fd = openSync(journal, constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW || 0));
    try {
      unchanged(journalStamp, identity(fstatSync(fd, { bigint: true })), "claims.jsonl");
      writeFileSync(fd, line);
    } finally {
      closeSync(fd);
    }
    bytes += Buffer.byteLength(line);
  }
  revision++;
  journalStamp = fingerprint(journal);
  dirty.clear();
}

let timer;
export let storageFailure;

// Once persistence fails, RAM alone cannot establish ownership. Fence the
// profile until restart so an uncertain write is never followed by a grant.
export function commit(snapshot = false) {
  if (storageFailure) throw storageFailure;
  try {
    if (dirty.size || snapshot || savedSeq !== state.seq)
      unchanged(snapshotStamp, fingerprint(file), "state.json");
    writeClaims();
    if (!snapshot && savedSeq === state.seq) return;
    if (!dirty.size) unchanged(journalStamp, fingerprint(journal), "claims.jsonl");
    clearTimeout(timer);
    timer = undefined;
    const { passive, claims, ...persist } = state;
    replace(file, JSON.stringify({ ...persist, journal: 1, claimRev: revision }));
    snapshotStamp = fingerprint(file);
    savedSeq = state.seq;
  } catch (error) {
    storageFailure = error;
    clearTimeout(timer);
    timer = undefined;
    throw error;
  }
}

export function save() {
  if (storageFailure) return;
  timer ??= setTimeout(() => {
    try {
      commit(true);
    } catch (error) {
      console.error("Cannot save state:", error.message);
    }
  }, delay);
}
