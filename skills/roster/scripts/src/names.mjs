import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validId } from "./validate.mjs";

const names = (
  "alex ali amir ana andy anna arun ash ben blair cam casey charlie chris dana dani " +
  "dev drew eli ellis emma erin finn gabriel harper hugo iris jae jamie jordan kai kim " +
  "lee leo lily luis maya mia mina nico noa nova oliver omar pat priya quinn ravi " +
  "ren riley robin rosa sam sasha sean sky taylor theo val wei yara yasmin yuki zoe"
).split(" ");

function words(list) {
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.every((word) => typeof word === "string" && /^[a-z][a-z0-9]{0,47}$/.test(word)) &&
    new Set(list).size === list.length
  );
}

function readNames(dir) {
  const file = join(dir, "names.json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536)
    throw new Error("Expected names.json to be a private regular file up to 64 KiB");
  let table;
  try {
    table = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Cannot read names.json as JSON");
  }
  if (!words(table?.prefixes) || !words(table?.suffixes) || Object.keys(table).length !== 2)
    throw new Error("Expected names.json with nonempty prefixes and suffixes lists of unique lowercase words");
  return table;
}

function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function createNameAllocator(dir, sessions) {
  const table = readNames(dir);
  const next = new Map();
  return function allocId(seed, hint) {
    if (hint) {
      const base = hint.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
      if (validId(base) && !Object.hasOwn(sessions, base)) return base;
    }
    let h = hash32(seed);
    let name = names[h % names.length];
    if (!table) {
      for (let i = 0; i < names.length; i++) {
        const candidate = names[(h + i) % names.length];
        if (!Object.hasOwn(sessions, candidate)) return candidate;
      }
    } else {
      const { prefixes, suffixes } = table;
      // Keep the established two-word sequence, including how collisions are rehashed.
      const used = new Set();
      for (let i = 0; i < 4096; i++) {
        name = prefixes[h % prefixes.length] + "-" + suffixes[Math.floor(h / prefixes.length) % suffixes.length];
        if (!Object.hasOwn(sessions, name)) return name;
        used.add(name);
        if (used.size === prefixes.length * suffixes.length) break;
        h = hash32(name + "#" + i);
      }
    }
    let n = next.get(name) ?? 2;
    while (Object.hasOwn(sessions, name + n)) n++;
    next.set(name, n + 1);
    return name + n;
  };
}
