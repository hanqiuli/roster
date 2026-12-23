import { dirname } from "node:path";
import { age, inert, oneLine } from "./board.mjs";
import { ClaimIndex, clashes, normKey, relation } from "./claims.mjs";
import { limitError, setting } from "./config.mjs";
import { repoRoot } from "./presence.mjs";
import { createQueue } from "./queue.mjs";

const leaseMs = setting("LEASE_MS", 45 * 60_000);
const ofSubagent = (call) => call.startsWith("sub:");
const covers = (a, b) => ["eq", "a-anc"].includes(relation(a, b));
const bad = (error) => ({ error, code: 400 });
const MAX_PLACES = 1000;
const MAX_PLACES_EACH = 32;
const MAX_CLAIMS = setting("MAX_CLAIMS", 20_000);
const MAX_TOUCHES = setting("MAX_TOUCHES", 4_000);
const MAX_SHARES = setting("MAX_SHARES", 500);
const claimLimit = () => ({
  granted: false,
  ...limitError("claims", "MAX_CLAIMS", MAX_CLAIMS, "Release claims you no longer need"),
});
function grantKey(raw) {
  const key = normKey(raw);
  return key && key.key.length <= 8192 ? key : null;
}

// Text for the agent that was refused: who is in the way, with what purpose, since when.
function describe(blockers) {
  const lines = blockers.slice(0, 3).map(({ want, claim, wait }) => {
    const { note, since } = claim ?? wait;
    const about = [oneLine(note, 120), age(since)].filter(Boolean).join(", ");
    const through = !claim || claim.key === want.key ? "" : " through " + oneLine(claim.display, 240);
    const who = claim ? " is claimed by " + claim.holder + (claim.owner ? ", a job of " + claim.owner : "") + through : " goes first to " + wait.who + ", who waits in line";
    return oneLine(want.display, 240) + who + " (" + about + ")";
  });
  if (blockers.length > 3) lines.push(blockers.length - 3 + " more claims overlap");
  return lines.join(". ");
}

function command(action, { who, keys, mode = "x" }) {
  const quote = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : "'" + text.replaceAll("'", "'\\''") + "'");
  const list = keys.map((k) => " --key " + quote((k.scheme === "file" ? "file:" : "") + k.display)).join("");
  return "roster " + action + " --session " + who + list + (mode === "s" ? " --mode s" : "");
}

export function createLeases({
  state,
  emit,
  isLive,
  save,
  markClaim,
  commit = save,
  longPoll = (check) => check(true),
  notifyWaiters = () => {},
  running = () => true,
}) {
  const waits = (state.waits ??= []);
  function restore(k) {
    const parsed = normKey(k.key);
    if (process.platform === "win32" && parsed?.scheme === "file" && k.display) {
      const original = normKey("file:" + k.display);
      if (original?.key === parsed.key) return original;
    }
    return parsed;
  }
  for (const wait of waits) wait.keys = wait.keys.map(restore);
  // Older profiles used different spellings for this host and for macOS filenames.
  for (const claim of Object.values(state.claims)) {
    if (!["host", "file"].includes(claim.parsed?.scheme)) continue;
    claim.parsed = restore(claim.parsed) ?? claim.parsed;
    claim.display = claim.parsed.display;
  }
  for (const [id, share] of Object.entries(state.shares)) {
    const parsed = restore(share);
    if (!parsed || (parsed.key === share.key && parsed.display === share.display)) continue;
    delete state.shares[id];
    state.shares[JSON.stringify([parsed.key, share.members])] = { ...share, parsed, key: parsed.key, display: parsed.display };
  }
  const index = new ClaimIndex(state.claims);
  let touchCount = Object.keys((state.touches ??= {})).length;

  function addTouch(key, display) {
    const known = state.touches[key];
    if (known) {
      // The oldest entry goes first, so a resource in use moves to the end.
      delete state.touches[key];
      return (state.touches[key] = known);
    }
    if (touchCount >= MAX_TOUCHES) {
      const existing = Object.keys(state.touches);
      for (const old of existing.slice(0, Math.max(0, existing.length - MAX_TOUCHES + 1))) delete state.touches[old];
      touchCount = Object.keys(state.touches).length;
    }
    touchCount++;
    return (state.touches[key] = { key, raw: display, by: {} });
  }

  function fits({ who, keys, mode = "x" }) {
    if (index.size + keys.length <= MAX_CLAIMS) return true;
    const added = new Set();
    for (const want of keys) {
      const slot = index.slots(want, who)[mode][0];
      if (!Object.hasOwn(state.claims, slot)) added.add(slot);
    }
    return index.size + added.size <= MAX_CLAIMS;
  }

  const ownerOf = (id) => state.sessions?.[id]?.owner;
  // A session and a job it started never block each other. Two of its jobs do.
  const together = (a, b) => a === b || ownerOf(a) === b || ownerOf(b) === a;
  const queue = createQueue({ waits, holders, shares, together, party: (id) => ownerOf(id) ?? id });
  const polls = new Map();
  const grants = new WeakMap();

  // Serves the line once the current request has finished changing claims.
  let scheduled = false;
  function settleLater() {
    if (scheduled || !waits.length) return;
    scheduled = true;
    queueMicrotask(settle);
  }

  function settle() {
    scheduled = false;
    if (!running()) return;
    let changed = false;
    for (const wait of [...waits]) {
      const live = isLive(wait.who);
      if (live && (holders(wait).length || queue.ahead(wait, waits.indexOf(wait)).length || !fits(wait))) continue;
      changed = true;
      queue.leave((w) => w === wait);
      if (!live) continue;
      grants.set(wait, served(wait));
      if (wait.quiet) notifyWaiters();
      if (!polls.has(wait)) tell(wait);
    }
    if (!changed) return;
    try {
      commit(true);
    } catch (error) {
      console.error("Cannot save the line:", error.message);
    }
  }

  // Whoever waited was sent here by a refusal, so the reply also says how to finish.
  function served(ask) {
    const given = grant(ask, ask.quiet);
    if (ask.quiet) return given;
    return { ...given, advice: "When you are done, run: " + command("release", { ...ask, mode: "x" }) };
  }

  // A session that stopped listening learns about its claim by mail, which can also wake it.
  function tell(wait) {
    const names = wait.keys.map((k) => k.display).join(", ");
    emit({
      from: "roster",
      to: wait.who,
      topic: "claims",
      kind: "granted",
      key: wait.keys[0].key,
      body: "Your turn. You now hold " + names + ". When you are done, run: " + command("release", { ...wait, mode: "x" }),
    });
  }

  function remove(slot) {
    index.delete(slot);
    markClaim(slot);
    settleLater();
  }

  function shares(who, other, a, b) {
    return Object.values(state.shares).some(
      (s) => s.members.includes(who) && s.members.includes(other) && covers(s.parsed, a) && covers(s.parsed, b),
    );
  }

  function drop(slot, c, reason) {
    remove(slot);
    if (!c.auto)
      emit({
        from: "roster",
        to: "*",
        topic: "claims",
        kind: "released",
        body: "Claim " + c.parsed.display + " " + reason,
        key: c.parsed.key,
      });
    save();
  }

  function prune(slot, c, now) {
    if (!isLive(c.holder)) drop(slot, c, "released after exit");
    else if ((c.auto || c.ttlExplicit) && c.ttlMs && now - c.since >= c.ttlMs) drop(slot, c, "expired");
    else return false;
    return true;
  }

  function releaseAllOf(id, why) {
    for (const [slot, c] of index.owned(id)) drop(slot, c, why);
    if (queue.leave((wait) => wait.who === id)) settleLater();
    for (const [key, share] of Object.entries(state.shares)) {
      share.members = share.members.filter((member) => member !== id);
      if (share.members.length < 2) delete state.shares[key];
    }
  }

  function conflicts(want, mode, who) {
    const hits = [];
    const now = Date.now();
    for (const [slot, c] of index.related(want)) {
      if (prune(slot, c, now) || together(who, c.holder)) continue;
      if (!clashes(want, mode, c.parsed, c.mode) || shares(who, c.holder, want, c.parsed)) continue;
      hits.push({
        key: c.parsed.key,
        display: c.parsed.display,
        holder: c.holder,
        ...(ownerOf(c.holder) && { owner: ownerOf(c.holder) }),
        note: c.note,
        mode: c.mode,
        since: c.since,
        focus: state.sessions[c.holder]?.focus,
      });
    }
    return hits;
  }

  function holders({ who, keys, mode }) {
    return keys.flatMap((want) => conflicts(want, mode, who).map((claim) => ({ want, claim })));
  }

  function deny(ask, blockers) {
    const [{ want }] = blockers;
    const first = blockers.filter((b) => b.wait).map((b) => b.wait.who);
    return {
      granted: false,
      key: want.key,
      display: want.display,
      code: 409,
      conflicts: blockers.filter((b) => b.claim).map((b) => b.claim),
      ...(first.length && { waiting: [...new Set(first)] }),
      advice: describe(blockers),
      wait: command("claim", ask) + " --wait",
    };
  }

  function grant({ who, keys, mode, note, ttlMs }, quiet) {
    const claims = keys.map((want) => acquire(who, want, { mode, note, ttlMs: ttlMs ?? undefined, quiet }));
    return claims.length > 1 ? { granted: true, claims } : claims[0];
  }

  // Keeps a place in line and answers when it is served or the time is up.
  async function wait(ask, seconds, response) {
    let place = queue.find(ask);
    if (!place) {
      const circle = queue.circle(ask);
      if (circle) {
        const links = circle.slice(1).map((name, i) => circle[i] + " waits for " + name);
        const advice = "Waiting would never end: " + links.join(", ") + ". Release a claim first";
        return { granted: false, code: 409, circle, conflicts: holders(ask).map((b) => b.claim), advice };
      }
      const mine = waits.filter((w) => w.who === ask.who).length;
      if (waits.length >= MAX_PLACES || mine >= MAX_PLACES_EACH) {
        const full = mine >= MAX_PLACES_EACH ? "You already wait in " + mine + " lines" : "The line has no room";
        return { granted: false, code: 429, error: full + ". Give up a place with roster release, or try again later" };
      }
      place = ask;
      queue.join(place);
      commit(true);
    }
    polls.set(place, (polls.get(place) ?? 0) + 1);
    const check = (final) => {
      if (grants.has(place)) return grants.get(place);
      if (!running()) return { granted: false, code: 503, error: "Daemon is restarting" };
      if (!waits.includes(place)) return { granted: false, code: 409, error: "This place in line was given up" };
      return final ? inLine(place) : null;
    };
    try {
      return await longPoll(check, Math.min(seconds, 55) * 1000, response, ask.who);
    } finally {
      const left = polls.get(place) - 1;
      if (left) polls.set(place, left);
      else polls.delete(place);
      if (!left && grants.has(place) && response?.destroyed) tell(place);
    }
  }

  function inLine(place) {
    const at = waits.indexOf(place);
    const ahead = queue.ahead(place, at);
    const blockers = [...holders(place), ...ahead];
    // The timeout itself can be the first check to notice an expired lease.
    if (!blockers.length) {
      settle();
      if (grants.has(place)) return grants.get(place);
    }
    const number = 1 + ahead.length;
    const { wait: again, conflicts: held, waiting, advice } = blockers.length
      ? deny(place, blockers)
      : { wait: command("claim", place) + " --wait", conflicts: [], advice: "Waiting for room under the profile claim limit" };
    const text = "You are number " + number + " in line. " + advice + ". Your place is kept, and roster sends you mail when it is your turn. To give it up, run: ";
    const { key, display } = place.keys[0];
    return {
      granted: false,
      code: 202,
      place: number,
      reason: advice,
      ...(place.keys.length > 1 ? { keys: place.keys.map((k) => k.display) } : { key, display }),
      conflicts: held,
      ...(waiting && { waiting }),
      advice: text + command("release", { ...place, mode: "x" }),
      wait: again,
    };
  }

  function line() {
    return waits.map((place, i) => ({
      who: place.who,
      keys: place.keys.map((k) => k.display),
      mode: place.mode,
      note: place.note,
      since: place.since,
      place: 1 + queue.ahead(place, i).length,
      behind: [...queue.names(place, i)],
    }));
  }

  // A stash or hard reset rewrites every file of a checkout, except in a checkout nested inside it.
  function rewrites(who, tree) {
    const root = tree.display;
    const checkout = (path) => normKey("file:" + repoRoot(dirname(path)))?.key;
    const hits = conflicts(tree, "x", who).filter(
      ({ key, display }) => !key.startsWith(tree.key + "/") || checkout(display) === tree.key,
    );
    if (!hits.length) return [];
    const held = hits.slice(0, 3).map((c) => oneLine(c.display, 240) + " (" + c.holder + ")");
    if (hits.length > 3) held.push(hits.length - 3 + " more");
    return ["This command changes all of " + oneLine(root, 240) + ", where peers hold " + held.join(", ")];
  }

  function acquire(who, want, { mode = "x", note = "", ttlMs, quiet = false }) {
    const slot = index.slots(want, who)[mode][0];
    const previous = state.claims[slot];
    const claim = previous || {
      holder: who,
      mode,
      parsed: want,
      raw: want.key,
      display: want.display,
      epoch: ++state.epoch,
    };
    const announce = !quiet && (!previous || claim.auto);
    if (!quiet || !previous || claim.auto) {
      const inherited = claim.auto === quiet ? claim.ttlMs : null;
      claim.auto = quiet;
      claim.ttlMs = ttlMs ?? inherited ?? (quiet ? leaseMs : null);
      claim.ttlExplicit = !quiet && !!claim.ttlMs;
      claim.note = note || claim.note || "";
      if (!quiet) delete claim.calls;
    }
    claim.since = Date.now();
    if (!previous) index.set(slot, claim);
    markClaim(slot);
    if (announce) {
      for (const ev of state.events) {
        if (ev.kind === "handoff" && ev.key === want.key && !ev.taken) ev.taken = who;
      }
      emit({
        from: who,
        to: "*",
        topic: "claims",
        kind: "claimed",
        key: want.key,
        body: "Claimed " + want.display + (mode === "s" ? " [shared]" : "") + (note ? " (" + note + ")" : ""),
      });
    }
    save();
    return { granted: true, key: want.key, display: want.display, epoch: claim.epoch, renewed: !!previous };
  }

  // A stopped subagent may never report its end, so what only subagents hold expires.
  function setCalls(claim, calls) {
    claim.calls = calls;
    claim.ttlMs = calls.every(ofSubagent) ? leaseMs : Infinity;
  }

  // Holds a key while a tool call runs. A claim made on purpose already covers it.
  function holdForCall(who, want, call, note) {
    for (const [, c] of index.owned(who)) if (!c.calls && c.mode === "x" && covers(c.parsed, want)) return;
    const { key } = acquire(who, want, { quiet: true, ttlMs: Infinity, note });
    for (const [slot, c] of index.owned(who))
      if (c.parsed.key === key && c.mode === "x") {
        setCalls(c, [...new Set([...(c.calls ?? []), call])]);
        markClaim(slot);
      }
  }

  function endCalls(who, call) {
    const ended = [];
    for (const [slot, c] of index.owned(who)) {
      if (!c.calls || (call && !c.calls.includes(call))) continue;
      ended.push(c);
      setCalls(c, c.calls.filter((id) => (call ? id !== call : ofSubagent(id))));
      if (c.calls.length) markClaim(slot);
      else remove(slot);
    }
    if (ended.length) save();
    return ended;
  }

  // A background command outlives its tool call, so only the agent can tell when it ends.
  function keep(who, keys, note) {
    const kept = [];
    for (const want of keys) {
      let mine = false;
      for (const [, c] of index.owned(who)) mine ||= !c.auto && c.mode === "x" && covers(c.parsed, want);
      if (mine) continue;
      acquire(who, want, { note });
      kept.push(want);
    }
    return kept.map(
      (want) =>
        "You hold " +
        oneLine(want.display, 240) +
        " because the command runs in the background. When it has ended, run: " +
        command("release", { who, keys: [want], mode: "x" }),
    );
  }

  function release(who, want, autoOnly, note, epoch) {
    const { x, s } = index.slots(want, who);
    const mine = [...x, ...s].filter((key) => state.claims[key]?.holder === who);
    if (!mine.length) {
      const waiting = (w) => w.who === who && w.keys.some((k) => k.key === want.key);
      if (epoch != null && waits.some(waiting)) return { ok: false, error: "Stale claim epoch", code: 409 };
      if (!autoOnly && queue.leave(waiting)) {
        settleLater();
        commit(true);
        notifyWaiters();
        return { ok: true, place: "given up" };
      }
      const job = [...index.related(want)].find(([, c]) => ownerOf(c.holder) === who && c.parsed.key === want.key);
      if (job && !autoOnly) return release(job[1].holder, want, false, note, epoch);
      return { ok: false, error: "No matching claim held by " + who, code: 404 };
    }
    const slots = epoch == null ? mine : mine.filter((key) => state.claims[key].epoch === epoch);
    if (!slots.length) return { ok: false, error: "Stale claim epoch", code: 409 };
    const drop = autoOnly ? slots.filter((slot) => state.claims[slot].auto) : slots;
    if (!drop.length) return { ok: true, skipped: "explicit" };
    const explicit = drop.some((slot) => !state.claims[slot].auto);
    drop.forEach(remove);
    if (explicit)
      emit({
        from: who,
        to: "*",
        topic: "claims",
        kind: "released",
        key: want.key,
        body: "Released " + want.display + (note ? " (" + note + ")" : ""),
      });
    save();
    return { ok: true };
  }

  function touch(who, keys) {
    const now = Date.now();
    const warn = [];
    for (const k of keys) {
      const t = addTouch(k.key, k.display);
      t.by[who] = now;
      let owners, coOwners, using;
      for (const [slot, c] of index.related(k)) {
        if (prune(slot, c, now) || c.holder === who) continue;
        if (c.mode === "s") (using ??= new Set()).add(c.holder);
        else if (shares(who, c.holder, k, c.parsed)) (coOwners ??= new Set()).add(c.holder);
        else (owners ??= new Set()).add(c.holder);
      }
      for (const id in t.by) {
        if (id !== who && isLive(id)) (using ??= new Set()).add(id);
      }
      if (!owners && !coOwners && !using) continue;
      const name = "\x60" + oneLine(k.display, 240) + "\x60";
      if (owners) warn.push(name + " is claimed by " + [...owners].join(", "));
      else if (coOwners)
        warn.push(name + " is co-owned with " + [...coOwners].join(", ") + ". Re-read before editing.");
      else warn.push(name + " is also in use by " + [...using].join(", "));
    }
    save();
    return { ok: true, warn };
  }

  function claimsOf(id) {
    return Array.from(index.owned(id), ([, c]) => c.parsed.display);
  }

  function refuse(ask, blockers) {
    const denial = deny(ask, blockers);
    return { ...denial, warn: [denial.advice, "To wait for it, run: " + denial.wait] };
  }

  const handlers = {
    "POST /claim"(b, response) {
      const keys = [...new Map((b.keys ?? [b.key]).map(grantKey).map((k) => [k?.key, k])).values()];
      if (!keys.length || keys.includes(null))
        return bad("Invalid key. Use file:/absolute/path, pod:host, or task:slug.");
      if (b.mode !== undefined && b.mode !== "x" && b.mode !== "s") return bad("Mode must be x or s");
      const { session: who, mode = "x", note = "", ttlMs = null } = b;
      const ask = { who, keys, mode, note, ttlMs, quiet: b.quiet, since: Date.now() };
      if (keys.length > MAX_CLAIMS)
        return claimLimit();
      const place = queue.find(ask);
      const blockers = queue.blockers(ask, place ? waits.indexOf(place) : waits.length);
      if (blockers.length) return b.wait == null ? deny(ask, blockers) : wait(ask, Number(b.wait), response);
      if (!fits(ask)) {
        if (place && b.wait != null) return wait(ask, Number(b.wait), response);
        return claimLimit();
      }
      if (place) queue.leave((w) => w === place);
      return b.wait == null ? grant(ask, b.quiet) : served(ask);
    },

    // files are claimed for editing, hold until the tool call ends, and background until
    // released. check must be free of peers, trees only warn, and keys are recorded.
    "POST /guard"({ session, files = [], keys = [], check = [], trees = [], hold = [], background = [], call, note }) {
      const paths = files.map(grantKey);
      const during = hold.map(grantKey);
      const lasting = background.map(grantKey);
      if ([...during, ...lasting].some((k) => !k || k.scheme === "file")) return bad("Invalid guard key");
      const remote = keys.map(normKey);
      if (paths.some((k) => k?.scheme !== "file") || remote.includes(null)) return bad("Invalid guard key");
      const edits = [...new Map(paths.map((file) => [file.key, file])).values()];
      // The full check and all grants run synchronously in one turn of the event loop.
      for (const key of [...edits, ...during, ...lasting]) {
        const ask = { who: session, keys: [key], mode: "x" };
        const blockers = queue.blockers(ask);
        if (blockers.length) return refuse(ask, blockers);
      }
      for (const key of check.map(normKey).filter(Boolean)) {
        // A shared claim protects a file's content. It does not reserve a port, GPU or prefix.
        const hits = conflicts(key, "x", session).filter((c) => key.scheme === "file" || c.mode === "x");
        if (hits.length)
          return refuse({ who: session, keys: [key] }, hits.map((claim) => ({ want: key, claim })));
      }
      const wanted = [...edits, ...during, ...lasting];
      if (!fits({ who: session, keys: wanted }))
        return claimLimit();
      const { warn } = touch(session, [...edits, ...remote]);
      for (const key of check.map(normKey).filter(Boolean))
        for (const [, c] of index.related(key))
          if (ownerOf(c.holder) === session && c.mode === "x")
            warn.push(inert(key.display) + " is in use by " + c.holder + ", a job you started");
      for (const key of during) holdForCall(session, key, call || "call", note);
      warn.push(...keep(session, lasting, note));
      for (const tree of trees.map(normKey).filter(Boolean)) warn.push(...rewrites(session, tree));
      const claims = edits.map((file) => acquire(session, file, { quiet: true, note: "editing" }));
      return { granted: true, claims, warn, commandChecks: true };
    },

    "POST /release"(b) {
      if (b.call) {
        const ended = endCalls(b.session, b.call);
        const warn = b.keep ? ended.flatMap((c) => keep(b.session, [c.parsed], c.note)) : [];
        return { ok: true, released: b.keep ? [] : ended.map((c) => c.parsed.display), warn };
      }
      if (b.allAuto) {
        const released = [];
        for (const [slot, c] of index.owned(b.session)) {
          if (!c.auto) continue;
          released.push(c.parsed.display);
          remove(slot);
        }
        if (released.length) save();
        return { ok: true, released };
      }
      if (b.keys && b.autoOnly) {
        const wants = b.keys.map(normKey);
        if (wants.includes(null)) return bad("Invalid release key");
        const released = wants.filter((k) => {
          const r = release(b.session, k, true);
          return r.ok && !r.skipped;
        });
        return { ok: true, released: released.map((k) => k.display) };
      }
      const wants = (b.keys ?? [b.key]).map(normKey);
      if (!wants.length || wants.includes(null)) return bad("Invalid release key");
      const [want, ...more] = wants;
      if (more.length) {
        if (b.epoch != null) return bad("An epoch belongs to a single key");
        const results = wants.map((k) => release(b.session, k, false, b.note));
        const released = wants.filter((_, i) => results[i].ok).map((k) => k.display);
        return released.length ? { ok: true, released } : results[0];
      }
      return release(b.session, want, b.autoOnly, b.note, b.epoch);
    },

    "POST /touch"(b) {
      const keys = (b.keys || [b.key]).map(normKey);
      if (!keys.length || keys.includes(null)) return bad("Invalid touch key");
      return touch(b.session, keys);
    },

    "POST /share"(b) {
      const want = grantKey(b.key);
      if (want?.scheme !== "file") return bad("Only file keys can be co-owned");
      if (!b.user?.trim()) return bad("Quote the user's explicit instruction in --user");
      const peers = [
        ...new Set(
          (b.with || "")
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s && s !== b.session),
        ),
      ];
      if (!peers.length) return bad("Name a co-owner in --with");
      if (!peers.every(isLive)) return { code: 404, error: "Co-owners must be live sessions" };
      const members = [b.session, ...peers].sort();
      const id = JSON.stringify([want.key, members]);
      if (!Object.hasOwn(state.shares, id) && Object.keys(state.shares).length >= MAX_SHARES)
        return limitError("shared files", "MAX_SHARES", MAX_SHARES, "End one with roster unshare");
      state.shares[id] = {
        key: want.key,
        display: want.display,
        parsed: want,
        members,
        by: b.session,
        user: b.user,
        since: Date.now(),
      };
      for (const to of peers)
        emit({
          from: b.session,
          to,
          topic: "claims",
          kind: "shared",
          body:
            "Co-ownership of " + want.display + " granted to " + members.join(", ") + ". Re-read before editing.",
          key: want.key,
        });
      settleLater();
      save();
      return { ok: true, key: want.key, display: want.display, members };
    },

    "POST /unshare"(b) {
      const want = normKey(b.key);
      const mine = Object.entries(state.shares).filter(
        ([, s]) => s.key === want?.key && s.members.includes(b.session),
      );
      if (!mine.length) return { code: 404, error: "No matching co-ownership grant" };
      for (const [id, sh] of mine) {
        delete state.shares[id];
        const members = sh.members.filter((m) => m !== b.session);
        if (members.length >= 2) state.shares[JSON.stringify([sh.key, members])] = { ...sh, members };
        for (const [slot, c] of index.owned(b.session)) if (covers(sh.parsed, c.parsed)) remove(slot);
        for (const to of members)
          emit({
            from: b.session,
            to,
            topic: "claims",
            kind: "unshared",
            body: b.session + " stepped back from " + sh.display,
            key: sh.key,
          });
      }
      save();
      return { ok: true };
    },
  };

  settleLater();
  return {
    routes: handlers,
    claimsOf,
    releaseAllOf,
    endCalls,
    prune,
    line,
    hasClaim: (key) => index.hasExact(normKey(key)),
  };
}
