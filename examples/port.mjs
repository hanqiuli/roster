import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { root, sandbox } from "../tests/sandbox.mjs";

const box = sandbox(undefined, { ROSTER_STRICT: "1" });
const key = "port:3000";
const note = "Testing checkout";
const command = "vite --port 3000";

function hook(harness, session, event, details = {}) {
  const input = JSON.stringify({ hook_event_name: event, session_id: session, cwd: join(box.dir, session), ...details });
  const reply = spawnSync(process.execPath, [join(root, "roster.mjs"), "hook", "--harness", harness], {
    cwd: box.dir, env: box.env, input, encoding: "utf8", timeout: 15000,
  });
  assert.equal(reply.status, 0, reply.stderr);
  assert.equal(reply.stderr, "");
  return JSON.parse(reply.stdout || "{}");
}

function check(id) {
  return hook("claude", "finn", "PreToolUse", {
    tool_name: "Bash", tool_use_id: id, tool_input: { command },
  }).hookSpecificOutput ?? {};
}

try {
  await box.start();
  for (const [harness, session] of [["codex", "mira"], ["claude", "finn"]]) {
    mkdirSync(join(box.dir, session));
    await box.cli("hello", "--manual", "--session", session, "--harness", harness);
    assert.equal(hook(harness, session, "SessionStart").systemMessage, "Roster session " + session);
  }
  await box.cli("claim", "--session", "mira", "--key", key, "--note", note);
  const [claim] = (await box.request("/board")).claims;
  assert.equal(claim.holder, "mira");
  assert.equal(claim.note, note);
  console.log(`Codex: ${claim.holder} holds ${claim.display} (${claim.note})`);
  const denied = check("first");
  assert.equal(denied.permissionDecision, "deny");
  const [reason, advice] = denied.permissionDecisionReason.split("\n");
  assert.ok(reason.includes(key + " is claimed by " + claim.holder + " (" + note + ","));
  const wait = advice.slice(advice.indexOf("roster claim"));
  assert.equal(wait, "roster claim --session finn --key " + key + " --wait");
  console.log(`Claude Code: finn tries ${command}\n${denied.permissionDecisionReason}`);
  const [grant, place] = await Promise.all([
    box.cli(...wait.split(" ").slice(1)).then(JSON.parse),
    releaseWhenQueued(claim.holder),
  ]);
  assert.equal(grant.granted, true);
  assert.equal(grant.display, key);
  const [next] = (await box.request("/board")).claims;
  assert.equal(next.holder, place.who);
  assert.equal(next.epoch, grant.epoch);
  assert.deepEqual(check("retry"), {});
  console.log(`${claim.holder} releases ${key}. ${next.holder} holds it. The hook allows ${command} on retry.`);
  if (process.argv.includes("--svg")) {
    for (const theme of ["light", "dark"]) {
      const svg = picture(theme, claim, reason, wait, place, next);
      writeFileSync(new URL(`../docs/port-${theme}.svg`, import.meta.url), svg);
    }
  }
} finally {
  await box.close();
}

async function releaseWhenQueued(holder) {
  for (let i = 0; i < 200; i++) {
    const [place] = (await box.request("/board")).waits;
    if (place) {
      assert.equal(place.who, "finn");
      assert.deepEqual(place.behind, [holder]);
      assert.equal(place.place, 1);
      console.log(`${place.who} is number ${place.place} in line behind ${holder}.`);
      await box.cli("release", "--session", holder, "--key", key);
      return place;
    }
    await delay(25);
  }
  assert.fail("No place in line");
}

function picture(theme, claim, reason, wait, place, next) {
  const dark = theme === "dark";
  const ink = dark ? "#ffffff" : "#17253e";
  const paper = dark ? "#17253e" : "#ffffff";
  const mist = dark ? "#243552" : "#f4f7fb";
  const blue = dark ? "#98bbff" : "#2055c9";
  const amber = dark ? "#ffcd89" : "#945713";
  const green = dark ? "#85e2c4" : "#126652";
  const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const rows = [
    [blue, "M-7 0H7M0-7V7", `${claim.holder} claims ${claim.display}`, "Codex", claim.note],
    [amber, "M-6 0H6", `${place.who} tries ${command}`, "Claude Code · Refused", reason.replace(/, [^,]+\)$/, ")")],
    [blue, "M0-7V0L5 3", `${place.who} waits behind ${place.behind[0]}`, `No. ${place.place} in line`, wait],
    [green, "M-7 0L-2 5L7-5", `${claim.holder} releases ${key}. ${next.holder} retries.`, "Allowed", command],
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="700" height="320" viewBox="0 0 700 320" role="img">
  <title>Two agents take turns on ${key}</title>
  <desc>The hook refuses ${place.who}'s command, then allows it after the handoff.</desc>
  <style>
    text { font: 600 18px system-ui, sans-serif; fill: ${ink} }
    .line { font: 15px ui-monospace, Menlo, Consolas, monospace }
    .label { font-size: 15px; text-anchor: end }
    @media (prefers-reduced-motion: no-preference) {
      .pulse { animation: pulse 8s infinite }
      @keyframes pulse { 0%, 23%, 100% { opacity: 0 } 8%, 14% { opacity: .2 } }
    }
  </style>
  <rect width="700" height="320" rx="14" fill="${mist}"/>
  <path d="M0 80H700V160H0ZM0 240H700V306Q700 320 686 320H14Q0 320 0 306Z" fill="${paper}"/>
  <path d="M36 40V280" stroke="${blue}" stroke-width="2" opacity=".35"/>
${rows.map(([color, path, title, label, line], i) => `  <g transform="translate(0 ${i * 80 + 40})">
    <circle cx="36" r="24" fill="${color}" class="pulse" opacity="0" style="animation-delay:${2 * i}s"/>
    <circle cx="36" r="15" fill="${color}"/>
    <path transform="translate(36 0)" d="${path}" stroke="${paper}" stroke-width="2.5" stroke-linecap="round" fill="none"/>
    <text x="70" y="-5">${escape(title)}</text>
    <text x="674" y="-5" class="label" style="fill:${color}">${escape(label)}</text>
    <text x="70" y="21" class="line" style="fill:${i === 0 ? ink : color}">${escape(line)}</text>
  </g>`).join("\n")}
</svg>\n`;
}
