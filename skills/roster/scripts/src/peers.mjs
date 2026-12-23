import { relative } from "node:path";

export function peerSummary(sessions, me, terse) {
  const limit = terse ? 8 : 16;
  const local = [];
  const others = [];
  const teams = new Map();
  let count = 0;
  let sameRepo = 0;
  for (const peer of Object.values(sessions)) {
    if (peer === me || (peer.status !== "active" && peer.status !== "idle")) continue;
    if ((peer.team || "") !== (me.team || "")) {
      if (!me.team) teams.set(peer.team, (teams.get(peer.team) ?? 0) + 1);
      continue;
    }
    count++;
    if (me.repo && peer.repo && relative(me.repo, peer.repo) === "") {
      sameRepo++;
      if (local.length < limit) local.push(peer);
    } else if (others.length < limit) others.push(peer);
  }
  const shown = local.concat(others).slice(0, limit);
  const labels = [...teams].slice(0, limit).map(([team, n]) => team.slice(0, 80) + "(" + n + ")");
  if (teams.size > limit) labels.push("+" + (teams.size - limit) + " more teams");
  const names = local.map((p) => p.id);
  if (sameRepo > limit) names.push("+" + (sameRepo - limit) + " more");
  return {
    count,
    shown,
    omitted: count - shown.length,
    teams: labels.join(", "),
    repo: names.join(", "),
  };
}
