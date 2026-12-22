import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function linearReference(root, touchOnly = false) {
  const dir = mkdtempSync(join(tmpdir(), "roster-linear-"));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["roster.mjs", "rosterd.mjs", "src", "integrations", "package.json"]) {
    if (file === "package.json" && !existsSync(join(root, file))) continue;
    cpSync(join(root, file), join(dir, file), { recursive: true });
  }
  if (touchOnly) {
    // Reconstruct the previous read path for the live, non-expiring benchmark claims.
    // It enumerated Object.values on each key and checked liveness before overlap.
    const leases = join(dir, "src", "leases.mjs");
    const source = readFileSync(leases, "utf8");
    const start = source.indexOf("for (const [slot, c] of index.related(k)) {");
    const end = source.indexOf('if (c.mode === "s")', start);
    if (start < 0 || end < 0) throw new Error("Cannot locate the touch lookup in src/leases.mjs");
    const scan = `for (const c of Object.values(state.claims)) {
        if (c.holder === who || !isLive(c.holder)) continue;
        const held = c.parsed || normKey(c.raw || "");
        if (!held || !relation(k, held)) continue;
        `;
    writeFileSync(leases, source.slice(0, start) + scan + source.slice(end));
    return dir;
  }
  // A second comparison walks the table without allocating a per-key array.
  const claims = join(dir, "src", "claims.mjs");
  renameSync(claims, join(dir, "src", "indexed.mjs"));
  writeFileSync(
    claims,
    `
import { ClaimIndex as Indexed, relation } from "./indexed.mjs";
export { relation, normKey } from "./indexed.mjs";

export class ClaimIndex extends Indexed {
  constructor(claims) {
    super(claims);
    this.claims = claims;
  }
  *related(want) {
    for (const slot in this.claims) {
      const claim = this.claims[slot];
      if (relation(want, claim.parsed)) yield [slot, claim];
    }
  }
}
`,
  );
  return dir;
}
