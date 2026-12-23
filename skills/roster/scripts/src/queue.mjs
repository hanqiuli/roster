import { clashes } from "./claims.mjs";

// Places in line for claims that could not be granted at once. A place holds all of
// its keys or none, and the array order is the order in which places are served.
// A job that waits holds nothing, and keeps the session that started it (its party) waiting.
// A job that runs ends by itself, so its claims never count as its party standing still.
export function createQueue({ waits, holders, shares, together = (a, b) => a === b, party = (id) => id }) {
  const overlap = (a, b) =>
    a.keys.find((x) => b.keys.some((y) => clashes(x, a.mode, y, b.mode) && !shares(a.who, b.who, x, y)));

  // Earlier places that want something this one wants too.
  function ahead(ask, end) {
    const found = [];
    for (const wait of waits.slice(0, end)) {
      const want = !together(wait.who, ask.who) && overlap(ask, wait);
      if (want) found.push({ want, wait });
    }
    return found;
  }

  const names = (ask, end) =>
    new Set([...holders(ask).map(({ claim }) => claim.holder), ...ahead(ask, end).map(({ wait }) => party(wait.who))]);

  // Maps each session that waits for this one, directly or through others, to the next one on that path.
  function dependents(id) {
    const who = party(id);
    const links = waits.map((wait, i) => names(wait, i));
    const next = new Map([[who, null]]);
    // A Map also visits the entries added during the loop.
    for (const name of next.keys())
      waits.forEach((wait, i) => {
        if (!next.has(party(wait.who)) && links[i].has(name)) next.set(party(wait.who), name);
      });
    return next;
  }

  // What keeps a request from being granted now. A session that itself waits for this
  // one cannot go first, so its places do not count.
  function blockers(ask, end = waits.length) {
    const held = holders(ask);
    let first = ahead(ask, end);
    if (first.length) {
      const later = dependents(ask.who);
      first = first.filter(({ wait }) => party(wait.who) === party(ask.who) || !later.has(party(wait.who)));
    }
    return [...held, ...first];
  }

  // Returns the circle that a new place would close, as a list of names.
  function circle(ask) {
    const next = dependents(ask.who);
    const start = holders(ask).find(({ claim }) => next.has(claim.holder));
    if (!start) return null;
    const path = [party(ask.who)];
    for (let name = start.claim.holder; name; name = next.get(name)) path.push(name);
    return path;
  }

  function join(ask) {
    const next = dependents(ask.who);
    const later = (wait) => party(wait.who) !== party(ask.who) && next.has(party(wait.who));
    waits.splice(0, waits.length, ...waits.filter((wait) => !later(wait)), ask, ...waits.filter(later));
  }

  function leave(match) {
    const gone = waits.filter(match);
    for (const wait of gone) waits.splice(waits.indexOf(wait), 1);
    return gone.length > 0;
  }

  const sameKeys = (a, b) => a.keys.length === b.keys.length && a.keys.every((x) => b.keys.some((y) => x.key === y.key));
  const find = (ask) => waits.find((wait) => wait.who === ask.who && wait.mode === ask.mode && sameKeys(wait, ask));

  return { ahead, blockers, circle, join, leave, find, names };
}
