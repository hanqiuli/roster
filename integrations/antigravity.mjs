#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runCommand } from "../skills/roster/scripts/integrations/antigravity.mjs";
export { runAntigravity } from "../skills/roster/scripts/integrations/antigravity.mjs";

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCommand();
}
