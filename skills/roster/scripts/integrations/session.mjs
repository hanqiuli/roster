import { basename } from "node:path";
import { inert } from "../src/board.mjs";
import { isWriteTool, shellCall, toolResources } from "../src/resources.mjs";
import { rulesForCommand } from "../src/rules.mjs";

// Rejoin only on a definite session miss. A timeout may mean a write succeeded.
const recoverable = new Set(["/beat", "/brief", "/guard", "/idle", "/mail"]);

export function needsGuard(tool, input, cwd, profile) {
  if (isWriteTool(tool, input)) return true;
  const { files, check } = toolResources(tool, input, cwd);
  if (files.length || check?.length) return true;
  const shell = shellCall(tool, input, cwd);
  return !!shell && rulesForCommand(shell.command, shell.dir, profile).needs.length > 0;
}

export function participant(client, hsid, describe, joined, session, signal) {
  let joining;
  async function hello(options = {}) {
    signal?.throwIfAborted();
    if (joining) return joining;
    joining = client
      .post("/hello", {
        ...describe(),
        hsid,
        mode: "quiet",
        mail: false,
        ...options,
      })
      .then((result) => {
        session = result.session;
        joined(result);
        return result;
      });
    try {
      return await joining;
    } finally {
      joining = undefined;
    }
  }

  async function request(method, route, body, options) {
    if (route === "/leave") {
      // A shutdown can arrive while /hello is still in flight.
      if (joining) await joining;
      if (!session) return;
    } else {
      signal?.throwIfAborted();
      if (!session) await hello();
      signal?.throwIfAborted();
    }
    const send = () => client[method](route, { ...body, session, hsid }, options);
    try {
      return await send();
    } catch (error) {
      if (error.status !== 404 || !recoverable.has(route) || options?.signal?.aborted) throw error;
      await hello();
      signal?.throwIfAborted();
      return send();
    }
  }

  const post = (route, body, options) => request("post", route, body, options);
  const get = (route, query, options) => request("get", route, query, options);

  // A frozen daemon costs a full timeout per request, so a hook should not ask it twice.
  let frozen = false;
  function noteTimeout(error) {
    if ([error.name, error.cause?.name].some((name) => /^(?:Timeout|Abort)Error$/.test(name))) frozen = true;
  }

  // Returns a denial or warnings. The fingerprint of unreadable rules lets a host report them once.
  async function guard(tool, input, cwd, { call, badRules = "" } = {}) {
    let needs = [];
    let problems = [];
    try {
      const shell = shellCall(tool, input, cwd);
      if (shell) ({ needs, problems } = rulesForCommand(shell.command, shell.dir, client.dir, shell.background));
    } catch {
      problems = ["Roster could not read the rules for this command."];
    }
    const report = problems.join(" | ");
    const result = await check(tool, input, cwd, needs, call);
    if (report === badRules) return result;
    return { ...result, badRules: report, warnings: [...(result.warnings ?? []), ...problems] };
  }

  async function check(tool, input, cwd, needs, call) {
    let files, wanted;
    const strict = process.env.ROSTER_STRICT === "1";
    try {
      wanted = toolResources(tool, input, cwd, { strict });
      files = wanted.files;
      const keys = (background) =>
        [...new Set(needs.filter((n) => n.background === background).map((n) => n.key.key))].slice(0, 256);
      if (needs.length)
        Object.assign(wanted, { hold: keys(false), background: keys(true), call, note: needs[0].run });
      if (!files.length && isWriteTool(tool, input))
        return { warnings: ["Roster could not identify the edit path."] };
    } catch {
      const message = "Roster could not identify the requested resources.";
      return strict ? { denial: message } : { warnings: [message] };
    }
    if (!Object.values(wanted).some((list) => list?.length)) return {};
    const changes = files.length + needs.length + (wanted.check?.length ?? 0);
    const unavailable = (message = "Roster could not check the requested resources.") =>
      changes && strict ? { denial: message } : { warnings: [message] };
    let result;
    try {
      result = await post("/guard", wanted);
      if (result?.granted !== true || !Array.isArray(result.warn) || !result.warn.every((w) => typeof w === "string"))
        return unavailable();
      if ((needs.length || wanted.check?.length || wanted.trees?.length) && result.commandChecks !== true)
        return unavailable("Roster did not check this command. Restart the daemon with the updated CLI.");
      return { warnings: result.warn, guarded: true };
    } catch (error) {
      noteTimeout(error);
      if ([400, 413].includes(error.status) && files.length) {
        return { denial: error.message || "Roster rejected the edit." };
      }
      if (error.status === 429) return unavailable("Roster could not check this call. " + error.message + ".");
      if (error.status !== 409 || !Array.isArray(error.data?.conflicts)) return unavailable();
      result = error.data;
    }
    const holders = result.conflicts
      .map((c) => c?.holder)
      .filter(Boolean)
      .join(", ");
    if (!holders && !result.waiting?.length) return unavailable();
    const rule = needs.find((n) => n.key.key === result.key);
    const why = rule ? '. A rule in ' + basename(rule.file) + ' says "' + inert(rule.run) + '" needs it' : "";
    const [reason, ...advice] = Array.isArray(result.warn) ? result.warn : [];
    return {
      denial: [(reason || result.error || "File claimed by " + (holders || "another session")) + why, ...advice].join("\n"),
    };
  }

  // Ends what rules held for a tool call, or keeps it for a command that moved to the background.
  async function endCall(call, keep = false) {
    if (!session || !call) return [];
    const { warn = [] } = await post("/release", { call, keep }).catch((error) => noteTimeout(error) ?? {});
    return warn;
  }

  async function ack(mail) {
    const seq = mail.messages?.at(-1)?.seq;
    const dispatchIds = mail.dispatches?.map((d) => d.id);
    if (seq || dispatchIds?.length) await post("/ack", { seq, dispatchIds });
  }
  return {
    hello,
    post,
    get,
    guard,
    endCall,
    ack,
    noteTimeout,
    get frozen() {
      return frozen;
    },
    get id() {
      return session;
    },
  };
}
