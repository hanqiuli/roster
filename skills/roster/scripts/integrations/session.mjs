import { isWriteTool, toolResources } from "../src/resources.mjs";

// Rejoin only on a definite session miss. A timeout may mean a write succeeded.
const recoverable = new Set(["/beat", "/brief", "/guard", "/idle", "/mail"]);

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

  async function guard(tool, input, cwd) {
    let files, wanted;
    const strict = process.env.ROSTER_STRICT === "1";
    try {
      wanted = toolResources(tool, input, cwd, { strict });
      files = wanted.files;
      if (!files.length && isWriteTool(tool, input))
        return { warnings: ["Roster could not identify the edit path."] };
    } catch {
      const message = "Roster could not identify the requested resources.";
      return strict ? { denial: message } : { warnings: [message] };
    }
    if (!Object.values(wanted).some((list) => list.length)) return {};
    const changes = files.length + (wanted.check?.length ?? 0);
    let result;
    try {
      result = await post("/guard", wanted);
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 409 && files.length) {
        return { denial: error.message || "Roster rejected the edit." };
      }
      if (error.status !== 409) {
        const message = "Roster could not check the requested resources.";
        if (changes && strict) return { denial: message };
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
