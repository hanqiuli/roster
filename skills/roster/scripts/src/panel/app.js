const $ = (selector) => document.querySelector(selector);
const nav = document.querySelectorAll("nav button");
let key;
function readKey() {
  key = location.hash.slice(1) || key;
  history.replaceState(null, "", location.pathname);
  try {
    if (key) sessionStorage.setItem("board-key", key);
    else key = sessionStorage.getItem("board-key");
  } catch {
    // With browser storage disabled the link works until the page is reloaded.
  }
}
readKey();
const fields = {
  sessions: ["id", "harness", "task", "focus", "team", "repo"],
  claims: ["display", "holder", "mode", "keys", "who"],
  dispatches: ["id", "from", "to", "title", "status"],
  forums: ["channel", "latestTitle", "latestAuthor"],
};
const empty = {
  sessions: ["Register an agent to see its work here.", "roster hello --session editor --manual"],
  claims: ["No one holds a resource.", "roster claim --key task:review --session editor"],
  dispatches: ["No tasks have been sent to a peer."],
  forums: ["No one has posted to a forum."],
};
let view = "sessions";
let selectedHolder = "";
let data;
let limit = 50;
let paused = false;
let loading = false;
let previous = "";

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function pair(top, bottom) {
  const el = node("div");
  el.append(typeof top === "string" ? node("span", top) : top);
  if (bottom) el.append(node("small", bottom));
  return el;
}

function avatar(id) {
  const canvas = node("canvas", null, "avatar");
  canvas.width = canvas.height = 80;
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  let hash = 2166136261;
  for (const ch of id) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619) >>> 0;
  const hue = [214, 160, 22, 260, 335, 192][(hash >>> 16) % 6];
  ctx.fillStyle = "hsl(" + hue + " 74% 92%)";
  ctx.beginPath();
  ctx.roundRect(0, 0, 80, 80, 19);
  ctx.fill();
  ctx.fillStyle = "hsl(" + hue + " 65% 37%)";
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      const bit = y * 3 + Math.min(x, 4 - x);
      if (hash & (1 << bit)) ctx.fillRect(15 + 10 * x, 15 + 10 * y, 10, 10);
    }
  }
  return canvas;
}

function identity(name, text) {
  const el = node("div", null, "identity");
  el.append(avatar(name), pair(node("strong", name), text));
  return el;
}

function ago(time) {
  const delta = Math.max(0, (data.now - time) / 1000);
  if (delta < 60) return "just now";
  if (delta < 3600) return Math.floor(delta / 60) + " min ago";
  if (delta < 86400) return Math.floor(delta / 3600) + " hr ago";
  return Math.floor(delta / 86400) + " d ago";
}

function status(label, time) {
  return pair(node("span", label, "status " + label), ago(time));
}

function row(item, counts) {
  const el = node("div", null, "row");
  if (view === "sessions") {
    const claims = counts.get(item.id) || 0;
    const work = pair(item.focus || item.task || "No task set", item.repo);
    if (claims) {
      const link = node("button", claims + (claims === 1 ? " claim" : " claims"), "claimlink");
      link.onclick = () => switchView(nav[1], item.id);
      work.append(link);
    }
    el.append(
      identity(item.id, [item.harness, item.team].filter(Boolean).join(" / ")),
      work,
      status(item.status, item.lastBeat),
    );
  } else if (item.keys) {
    el.classList.add("resource");
    el.append(
      pair(node("code", item.keys.join(", ")), "Waiting for " + (item.behind.join(", ") || "its turn")),
      identity(item.who),
      pair("Number " + item.place + " in line", ago(item.since)),
    );
  } else if (view === "claims") {
    el.classList.add("resource");
    el.append(
      pair(node("code", item.display), item.auto ? "Automatic" : "Explicit"),
      identity(item.holder, item.owner && "Job of " + item.owner),
      pair(item.mode === "s" ? "Shared" : "Exclusive", ago(item.since)),
    );
  } else if (view === "dispatches") {
    el.append(
      pair(node("strong", item.title), item.id),
      pair(item.from, "To " + item.to),
      status(item.status, item.ts),
    );
  } else {
    el.append(
      pair(node("strong", item.channel), item.count + (item.count === 1 ? " post" : " posts")),
      pair(item.latestTitle, item.latestAuthor),
      pair(item.latestId, ago(item.latestTs)),
    );
  }
  return el;
}

// Unchanged items stay in the page, so a refresh keeps keyboard focus and selected text.
function update(list, items) {
  items.forEach((item, i) => {
    const old = list.children[i];
    if (!old) return list.append(item);
    if (old.isEqualNode(item)) return;
    const focused = old.contains(document.activeElement);
    old.replaceWith(item);
    if (focused) item.querySelector("button")?.focus();
  });
  while (list.children.length > items.length) list.lastChild.remove();
}

function render() {
  if (!data) return;
  const filter = $("input").value.trim().toLowerCase();
  const all = view === "claims" ? [...data.claims, ...(data.waits ?? [])] : data[view];
  const items = all.filter((item) =>
    selectedHolder
      ? (item.holder ?? item.who) === selectedHolder
      : !filter ||
        fields[view].some((k) =>
          String(item[k] ?? "")
            .toLowerCase()
            .includes(filter),
        ),
  );
  const total = view === "dispatches" ? data.dispatchTotal : 0;
  $("#count").textContent = total > all.length ? items.length + " of " + total : items.length;
  const counts = new Map();
  if (view === "sessions") for (const c of data.claims) counts.set(c.holder, (counts.get(c.holder) || 0) + 1);
  const rows = items.slice(0, limit).map((item) => row(item, counts));
  $("#more").hidden = items.length <= limit;
  if (!items.length) {
    const [message, example] = filter ? ["No matches. Try a different filter."] : empty[view];
    const notice = node("p", message, "empty");
    if (example) notice.append(node("code", example));
    rows.push(notice);
  }
  update($("#rows"), rows);
  const events = data.recent.slice(-8).reverse();
  $("#events").replaceChildren(
    ...events.map((ev) => {
      const item = node("li");
      const time = new Date(ev.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      item.append(node("time", time), node("strong", ev.from), node("p", ev.body));
      return item;
    }),
  );
  if (!events.length) $("#events").append(node("li", "New events will appear here."));
}

function switchView(button, holder = "") {
  for (const item of nav) item.removeAttribute("aria-current");
  button.setAttribute("aria-current", "page");
  view = button.textContent.toLowerCase();
  $("#title").textContent = button.textContent;
  selectedHolder = holder;
  $("input").value = holder;
  $("input").placeholder = "Filter " + view;
  $("input").setAttribute("aria-label", "Filter " + view);
  limit = 50;
  render();
}

function connection(text, state) {
  $("#connection").textContent = text;
  $("#connection").className = state;
}

async function refresh() {
  if (paused || loading || document.hidden) return;
  loading = true;
  try {
    const response = await fetch("/board", {
      headers: { authorization: "Bearer " + key },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Open a fresh link with roster panel.");
    const next = await response.json();
    if (paused) return;
    data = next;
    connection("Live", "live");
    $("#error").hidden = true;
    $("#time").textContent = "Updated " + new Date(data.now).toLocaleTimeString();
    const fingerprint = JSON.stringify({ ...data, now: Math.floor(data.now / 60000) });
    if (previous !== fingerprint) render();
    previous = fingerprint;
  } catch {
    if (paused) return;
    connection("Disconnected", "failed");
    $("#error").textContent = "Could not reach this board. Run roster panel to open a fresh link.";
    $("#error").hidden = false;
  } finally {
    loading = false;
  }
}

for (const button of nav) button.onclick = () => switchView(button);
$("input").oninput = () => {
  selectedHolder = "";
  limit = 50;
  render();
};
$("#more").onclick = () => {
  limit += 100;
  render();
};
$("#pause").onclick = () => {
  paused = !paused;
  $("#pause").title = paused ? "Resume updates" : "Pause updates";
  $("#pause").setAttribute("aria-label", $("#pause").title);
  $("#icon").setAttribute("d", paused ? "M3 2v12l10-6z" : "M3 2h4v12H3zM9 2h4v12H9z");
  if (paused) connection("Paused", "paused");
  else refresh();
};
document.addEventListener("visibilitychange", refresh);
addEventListener("hashchange", () => {
  readKey();
  refresh();
});
refresh();
setInterval(refresh, 3000);
