import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { sandbox } from "./sandbox.mjs";

test("a full disk does not fill up further with abandoned snapshots", async (t) => {
  const s = sandbox();
  t.after(() => s.close());
  await s.start();
  await s.stop();
  const full = join(s.dir, "full-disk.mjs");
  writeFileSync(
    full,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  if (!String(file).endsWith(".tmp")) return write(file, data, options);
  write(file, data.slice(0, data.length / 2), options);
  throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
};
syncBuiltinESMExports();
`,
  );
  // Every hook starts the daemon again while the disk is full.
  for (let i = 0; i < 3; i++)
    await assert.rejects(s.start(["--import", pathToFileURL(full).href]), /ENOSPC/);
  assert.deepEqual(
    readdirSync(s.dir).filter((name) => name.endsWith(".tmp")),
    [],
  );
  await s.start();
});
