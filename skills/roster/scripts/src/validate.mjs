const idPattern = /^[a-zA-Z0-9_.-]{1,128}$/;
export function validId(id) {
  return typeof id === "string" && idPattern.test(id) && id !== "prototype" && !(id in Object.prototype);
}

export function validate(input, method) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "Expected a JSON object";
  if (method === "POST") {
    for (const key of [
      "quiet",
      "autoOnly",
      "allAuto",
      "trigger",
      "busy",
      "preserveBusy",
      "rejoin",
      "manual",
      "terse",
      "mail",
      "checkMail",
      "prompt",
      "keep",
    ]) {
      if (key in input && typeof input[key] !== "boolean") return "Invalid boolean " + key;
    }
    if ("epoch" in input && (!Number.isSafeInteger(input.epoch) || input.epoch < 1)) return "Invalid epoch";
    if (input.manual && input.pid != null) return "Choose a process ID or a manual session";
    if (input.from && input.session && input.from !== input.session) return "Session does not match sender";
    if (input.author && input.session && input.author !== input.session) return "Session does not match author";
  }
  for (const field of ["session", "from", "author", "owner"]) {
    if (field in input && !validId(input[field])) return "Invalid " + field;
  }
  if ("to" in input && input.to !== "*" && !validId(input.to)) return "Invalid recipient";
  if (input.pid != null && (!Number.isInteger(input.pid) || input.pid <= 1 || input.pid > 2147483647))
    return "Invalid pid";
  for (const field of [
    "harness",
    "hsid",
    "team",
    "cwd",
    "sfile",
    "task",
    "focus",
    "hint",
    "note",
    "ref",
    "key",
    "body",
    "id",
    "title",
    "topic",
    "kind",
    "channel",
    "user",
    "with",
    "tag",
    "uuid",
    "call",
    "postId",
  ]) {
    const value = input[field];
    const cap = field === "body" ? 64000 : field === "postId" ? 128 : 8192;
    if (value != null && (typeof value !== "string" || value.length > cap)) {
      return "Invalid " + field;
    }
  }
  for (const field of ["files", "keys", "check", "trees", "hold", "background", "dispatchIds", "tags"]) {
    const list = input[field];
    if (
      list !== undefined &&
      (!Array.isArray(list) ||
        list.length > 256 ||
        list.some((key) => typeof key !== "string" || !key || key.length > 8192))
    ) {
      return field + " must contain at most 256 nonempty strings";
    }
  }
  if (input.ttlMs != null && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) return "Invalid ttlMs";
  if (input.hop != null && (!Number.isSafeInteger(input.hop) || input.hop < 1)) return "Invalid hop";
  for (const field of ["wait", "after", "seq", "limit", "k"]) {
    const raw = input[field];
    if (raw == null) continue;
    if (!["number", "string"].includes(typeof raw) || !String(raw).trim()) return "Invalid " + field;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || (field !== "wait" && !Number.isSafeInteger(n))) return "Invalid " + field;
  }
  return null;
}
