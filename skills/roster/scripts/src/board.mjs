import path from "node:path";
const age = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "now" : `${m}m ago`;
};

// Peer text is placed inside tags that hosts treat as structure. Keep it from
// opening or closing one, and indent later lines so they cannot pose as entries.
const inert = (text) =>
  String(text ?? "")
    .replace(/<(?=[/!?a-z])/gi, "&lt;")
    .replace(/\n/g, "\n    ");

export function formatBoard(data, claimsOf) {
  const L = ["# roster board", ""];
  L.push(`## Live sessions (${data.sessions.length})`);
  for (const s of data.sessions) {
    const held = claimsOf(s.id);
    L.push(
      `- **${s.id}** [${s.harness}] ${s.status}${s.busy === false ? " (idle-ready)" : ""}${s.team ? ` team:\`${s.team}\`` : ""} · ${s.repo ? `repo \`${path.basename(s.repo)}\`` : `cwd \`${s.cwd}\``} · pid ${s.pid || "?"} · beat ${age(s.lastBeat)}\n  - task: ${s.task || "none"}${s.owner ? ` (started by ${s.owner})` : ""}\n  - focus: ${s.focus || "none"}${held.length ? `\n  - holds: ${held.join(", ")}` : ""}`,
    );
  }
  if (!data.sessions.length) L.push("- none");
  if (data.passive.length) {
    L.push("", `## Observed sessions (not coordinating)`);
    for (const p of data.passive)
      L.push(`- ${p.id} · "${p.title || "untitled"}" · cwd \`${p.cwd}\` · active ${age(p.mtime)}`);
  }
  L.push("", `## Claims (${data.claims.length})`);
  for (const c of data.claims)
    L.push(
      `- \`${c.display || c.key}\` [${c.mode || "x"}] to **${c.holder}**${c.owner ? `, a job of **${c.owner}**,` : ""} since ${age(c.since)} · epoch ${c.epoch}${c.note ? ` · ${c.note}` : ""}`,
    );
  if (!data.claims.length) L.push("- none");
  if (data.waits.length) {
    L.push("", `## Waiting in line (${data.waits.length})`);
    for (const w of data.waits)
      L.push(
        `- **${w.who}** is number ${w.place} for ${w.keys.map((k) => `\`${k}\``).join(", ")} [${w.mode}], behind ${w.behind.join(", ") || "no one"} since ${age(w.since)}${w.note ? ` · ${w.note}` : ""}`,
      );
  }
  const openDispatches = data.dispatches.filter((d) => d.status !== "done" && d.status !== "failed");
  if (openDispatches.length) {
    L.push("", `## Active dispatches (${openDispatches.length})`);
    for (const d of openDispatches.slice(0, 12))
      L.push(
        `- \`${d.id}\` [${d.status}] **${d.from}** to **${d.to}** (hop ${d.hop}): ${d.title}${d.lastWakeReason && d.lastWakeReason !== "woke" ? ` (${d.lastWakeReason})` : ""}`,
      );
  }
  if (data.forums.length) {
    L.push("", `## Forums (${data.forums.length})`);
    for (const f of data.forums.slice(0, 12))
      L.push(
        `- \`${f.channel}\` (${f.count} posts${f.bestScore != null ? `, best=${f.bestScore}` : ""}) · latest ${f.latestId} by **${f.latestAuthor}**: "${f.latestTitle}"`,
      );
  }
  if (data.shares.length) {
    L.push("", "## Co-owned files (user-approved)");
    for (const sh of data.shares)
      L.push(
        `- \`${sh.display}\` ← ${sh.members.join(", ")} · granted by ${sh.by} ${age(sh.since)} · instruction: "${sh.user}"`,
      );
  }
  if (data.touches.length) {
    L.push("", "## Shared resources touched by several sessions (unclaimed)");
    for (const t of data.touches) L.push(`- \`${t.key}\` ← ${t.by.join(", ")}`);
  }
  if (data.decisions.length) {
    L.push("", "## Decisions");
    for (const d of data.decisions) L.push(`- [${d.from}] ${d.body}`);
  }
  if (data.handoffs.length) {
    L.push("", "## Open handoffs");
    for (const h of data.handoffs) L.push(`- #${h.seq} from ${h.from}: ${h.body}`);
  }
  L.push("", "## Recent events");
  for (const e of data.recent)
    L.push(`- ${e.seq} [${e.kind || "msg"}] ${e.from} to ${e.to || "*"}: ${String(e.body).slice(0, 160)}`);
  return L.join("\n") + "\n";
}

export { age, inert };
