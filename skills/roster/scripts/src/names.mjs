import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { firstNames, lastNames } from "./name-data.mjs";
import { validId } from "./validate.mjs";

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
  const { prefixes, suffixes } = table ?? { prefixes: firstNames, suffixes: lastNames };
  const size = prefixes.length * suffixes.length;
  const pair = (index) => prefixes[index % prefixes.length] + "-" + suffixes[Math.floor(index / prefixes.length)];
  const free = (name) => !Object.hasOwn(sessions, name);
  const numbers = new Map();
  let first = 0;
  let fallback = 0;

  function allocate(seed, hint) {
    if (hint) {
      const base = hint
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      if (validId(base) && base !== "roster" && free(base)) return base;
    }
    const h = hash32(seed);
    if (!table && first < firstNames.length) {
      const wanted = firstNames[h % firstNames.length];
      if (free(wanted)) return wanted;
      while (first < firstNames.length && !free(firstNames[first])) first++;
      if (first < firstNames.length) return firstNames[first];
    }

    const wanted = pair(h % size);
    if (free(wanted)) return wanted;
    const alternate = pair(hash32(wanted + "#0") % size);
    if (free(alternate)) return alternate;
    // A diagonal walk varies both words even if every worker sends the same seed.
    // Each occupied pair is skipped at most once between session purges.
    while (fallback < size) {
      const row = fallback % prefixes.length;
      const column = (Math.floor(fallback / prefixes.length) + row) % suffixes.length;
      const name = prefixes[row] + "-" + suffixes[column];
      if (free(name)) return name;
      fallback++;
    }
    let n = numbers.get(wanted) ?? 2;
    while (!free(wanted + n)) n++;
    numbers.set(wanted, n + 1);
    return wanted + n;
  }

  allocate.reset = () => {
    first = fallback = 0;
    numbers.clear();
  };
  return allocate;
}
