import { dirname } from "node:path";
import { age, inert } from "./board.mjs";
import { ClaimIndex, normKey, relation } from "./claims.mjs";
import { setting } from "./config.mjs";
import { repoRoot } from "./presence.mjs";

const leaseMs = setting("LEASE_MS", 45 * 60_000);
const covers = (a, b) => ["eq", "a-anc"].includes(relation(a, b));
const bad = (error) => ({ error, code: 400 });
function grantKey(raw) {
  const key = normKey(raw);
  return key && key.key.length <= 8192 ? key : null;
}


function describe(want, hits) {
  const lines = hits.slice(0, 3).map((c) => {
    const through = c.key === want.key ? "" : " through " + c.display;
    const about = [inert(c.note).replace(/\s+/g, " ").slice(0, 120), age(c.since)].filter(Boolean).join(", ");
    return inert(want.display) + " is claimed by " + c.holder + inert(through) + " (" + about + ")";
  });
  if (hits.length > 3) lines.push(hits.length - 3 + " more claims overlap");
  return lines.join(". ");
}

export function createLeases({ state, emit, isLive, save, markClaim }) {
  // A stored host claim can predate the common name for this machine.
  for (const claim of Object.values(state.claims))
    if (claim.parsed?.scheme === "host") claim.parsed = normKey(claim.parsed.key) ?? claim.parsed;
  const index = new ClaimIndex(state.claims);

  function remove(slot) {
    index.delete(slot);
    markClaim(slot);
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
    for (const [key, share] of Object.entries(state.shares)) {
      share.members = share.members.filter((member) => member !== id);
      if (share.members.length < 2) delete state.shares[key];
    }
  }

  function conflicts(want, mode, who) {
    const hits = [];
    const now = Date.now();
    for (const [slot, c] of index.related(want)) {
      if (prune(slot, c, now) || c.holder === who) continue;
      const rel = relation(want, c.parsed);
      // A shared parent allows work on a child. An exclusive parent locks its whole subtree.
      const blocked =
        rel === "eq" ? mode === "x" || c.mode === "x" : rel === "b-anc" ? c.mode === "x" : mode === "x";
      if (!blocked || shares(who, c.holder, want, c.parsed)) continue;
      hits.push({
        key: c.parsed.key,
        display: c.parsed.display,
        holder: c.holder,
        note: c.note,
        mode: c.mode,
        since: c.since,
        focus: state.sessions[c.holder]?.focus,
      });
    }
    return hits;
  }

  function deny(want, hits) {
    return {
      granted: false,
      key: want.key,
      display: want.display,
      code: 409,
      conflicts: hits,
      advice: describe(want, hits),
    };
  }

  // A stash or hard reset rewrites every file of a checkout, except in a checkout nested inside it.
  function rewrites(who, tree) {
    const root = tree.display;
    const onDisk = (path) => (process.platform === "win32" ? path.replace(/^\/(?=\w:)/, "") : path);
    const checkout = (path) => normKey("file:" + repoRoot(dirname(onDisk(path))))?.display;
    const hits = conflicts(tree, "x", who).filter(
      ({ display }) => !display.startsWith(root + "/") || checkout(display) === root,
    );
    if (!hits.length) return [];
    const held = hits.slice(0, 3).map((c) => inert(c.display) + " (" + c.holder + ")");
    if (hits.length > 3) held.push(hits.length - 3 + " more");
    return ["This command changes all of " + inert(root) + ", where peers hold " + held.join(", ")];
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

  // Holds a key while a tool call runs. A claim made on purpose already covers it.
  function holdForCall(who, want, call, note) {
    for (const [, c] of index.owned(who)) if (!c.calls && c.mode === "x" && covers(c.parsed, want)) return;
    const { key } = acquire(who, want, { quiet: true, ttlMs: Infinity, note });
    for (const [slot, c] of index.owned(who))
      if (c.parsed.key === key && c.mode === "x") {
        c.calls = [...new Set([...(c.calls ?? []), call])];
        markClaim(slot);
      }
  }

  function endCalls(who, call) {
    const ended = [];
    for (const [slot, c] of index.owned(who)) {
      if (!c.calls || (call && !c.calls.includes(call))) continue;
      ended.push(c);
      c.calls = call ? c.calls.filter((id) => id !== call) : [];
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
      kept.push(want.display);
    }
    return kept.map(
      (key) =>
        "You hold " + key + " because the command runs in the background. When it has ended, run: " +
        "roster release --session " + who + " --key " + key,
    );
  }

  function release(who, want, autoOnly, note, epoch) {
    const { x, s } = index.slots(want, who);
    const mine = [...x, ...s].filter((key) => state.claims[key]?.holder === who);
    if (!mine.length) return { ok: false, error: "No matching claim held by " + who, code: 404 };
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
      const t = (state.touches[k.key] ??= { key: k.key, raw: k.display, by: {} });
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
      const name = "\x60" + k.display + "\x60";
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

  function refuse(want, hits) {
    const denial = deny(want, hits);
    return { ...denial, warn: [denial.advice] };
  }

  const handlers = {
    "POST /claim"(b) {
      const want = grantKey(b.key);
      if (!want) return bad("Invalid key. Use file:/absolute/path, pod:host, or task:slug.");
      if (b.mode !== undefined && b.mode !== "x" && b.mode !== "s") return bad("Mode must be x or s");
      const hits = conflicts(want, b.mode || "x", b.session);
      return hits.length ? deny(want, hits) : acquire(b.session, want, b);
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
      for (const file of edits) {
        const hits = conflicts(file, "x", session);
        if (hits.length) return refuse(file, hits);
      }
      for (const key of check.map(normKey).filter(Boolean)) {
        // A shared claim protects a file's content. It does not reserve a port, GPU or prefix.
        const hits = conflicts(key, "x", session).filter((c) => key.scheme === "file" || c.mode === "x");
        if (hits.length) return refuse(key, hits);
      }
      for (const key of [...during, ...lasting]) {
        const hits = conflicts(key, "x", session);
        if (hits.length) return refuse(key, hits);
      }
      const { warn } = touch(session, [...edits, ...remote]);
      for (const key of during) holdForCall(session, key, call || "call", note);
      warn.push(...keep(session, lasting, note));
      for (const tree of trees.map(normKey).filter(Boolean)) warn.push(...rewrites(session, tree));
      const claims = edits.map((file) => acquire(session, file, { quiet: true, note: "editing" }));
      return { granted: true, claims, warn };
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
      const want = normKey(b.key);
      if (!want) return bad("Invalid release key");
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

  return { routes: handlers, claimsOf, releaseAllOf, endCalls, prune, hasClaim: (key) => index.hasExact(normKey(key)) };
}
