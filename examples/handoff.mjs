import { handoff, summary } from "../skills/roster/scripts/demo.mjs";

console.log(summary(await handoff()));
