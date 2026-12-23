import { createNameAllocator } from "./names.mjs";

export function createRegistry(dir, sessions) {
  const allocate = createNameAllocator(dir, sessions);
  // Counting the whole profile at each admission makes a batch quadratic.
  let size = 0;
  const conversations = new Map();
  const key = (harness, hsid) => JSON.stringify([harness, hsid]);
  const find = (harness, hsid) => hsid && conversations.get(key(harness, hsid));

  function remember(s) {
    if (s.hsid) conversations.set(key(s.harness, s.hsid), s);
  }
  const live = (s) => s?.status === "active" || s?.status === "idle";
  for (const s of Object.values(sessions)) {
    size++;
    if (!live(find(s.harness, s.hsid))) remember(s);
  }

  function register(s) {
    if (Object.hasOwn(sessions, s.id)) forget(sessions[s.id]);
    sessions[s.id] = s;
    size++;
    remember(s);
  }

  function forget(s) {
    if (sessions[s.id] !== s) return;
    if (find(s.harness, s.hsid) === s) conversations.delete(key(s.harness, s.hsid));
    delete sessions[s.id];
    size--;
    allocate.reset();
  }

  function batch(input, hello, reserveRoom) {
    const { harness, team, hsids } = input;
    const valid = (s) => typeof s === "string" && s.length > 0 && s.length <= 128 && s.trim() === s;
    if (!valid(harness) || !valid(team) || Object.keys(input).length !== 3)
      return { code: 400, error: "Supply only harness, team and hsids" };
    if (
      !Array.isArray(hsids) ||
      !hsids.length ||
      hsids.length > 10000 ||
      !hsids.every(valid) ||
      new Set(hsids).size !== hsids.length
    )
      return { code: 400, error: "Supply 1 to 10000 distinct worker IDs up to 128 characters each" };
    let adding = 0;
    for (const hsid of hsids) {
      const existing = find(harness, hsid);
      if (existing && existing.team !== team)
        return { code: 409, error: "A worker ID is already registered with a different team" };
      if (!existing) adding++;
    }
    if (adding && reserveRoom && !reserveRoom(adding))
      return { code: 429, error: "Too many sessions in profile" };
    const workers = hsids.map((hsid) => {
      const { session } = hello({ harness, team, hsid, mode: "quiet" });
      return { hsid, session };
    });
    return { workers };
  }

  return { allocate, find, register, forget, batch, get size() { return size; } };
}
