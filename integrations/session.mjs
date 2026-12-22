import { toolResources } from "../src/resources.mjs";

// Rejoin only on a definite session miss. A timeout may mean a write succeeded.
const recoverable = new Set(["/beat", "/brief", "/guard", "/idle", "/mail"]);

export function participant(client, hsid, describe, joined, session) {
  async function hello(options = {}) {
    const result = await client.post("/hello", {
      ...describe(),
      hsid,
      mode: "quiet",
      mail: false,
      ...options,
    });
    session = result.session;
    joined(result);
    return result;
  }

  async function request(method, route, body, options) {
    if (!session) await hello();
    const send = () => client[method](route, { ...body, session, hsid }, options);
    try {
      return await send();
    } catch (error) {
      if (error.status !== 404 || !recoverable.has(route) || options?.signal?.aborted) throw error;
      await hello();
      return send();
    }
  }

  const post = (route, body, options) => request("post", route, body, options);
  const get = (route, query, options) => request("get", route, query, options);

  async function guard(tool, input, cwd) {
    let files, keys;
    try {
      ({ files, keys } = toolResources(tool, input, cwd));
    } catch {
      const message = "Roster could not identify the requested resources.";
      return process.env.ROSTER_STRICT === "1" ? { denial: message } : { warnings: [message] };
    }
    if (!files.length && !keys.length) return {};
    let result;
    try {
      result = await post("/guard", { files, keys });
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 409 && files.length) {
        return { denial: error.message || "Roster rejected the edit." };
      }
      if (error.status !== 409) {
        const message = "Roster could not check the requested resources.";
        if (files.length && process.env.ROSTER_STRICT === "1") return { denial: message };
        return { warnings: [message] };
      }
      result = { ...error.data, granted: false };
    }
    if (result.granted) return { warnings: result.warn };
    const holders = result.conflicts
      ?.map((c) => c.holder)
      .filter(Boolean)
      .join(", ");
    return {
      denial: result.warn?.join(" | ") || result.error || "File claimed by " + (holders || "another session"),
    };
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
    ack,
    get id() {
      return session;
    },
  };
}
