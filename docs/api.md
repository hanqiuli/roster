# Node and HTTP API

Use the Node client to discover the daemon, start it on demand, and handle
authentication. Any program with local HTTP access can also speak the
[wire protocol](#http-from-another-language). Keep one client per profile.

## Node

From a checkout, the examples can import the package by name. For another
project, install it from GitHub once the 1.3.0 tag is available.

```sh
npm install git+https://github.com/hanqiuli/roster.git#v1.3.0
```

```js
import { createClient, RosterError } from "@hanqiuli/roster";

const client = createClient({ timeout: 6500 });
const { session } = await client.post("/hello", {
  harness: "worker",
  hsid: crypto.randomUUID(),
  pid: process.pid,
  cwd: process.cwd(),
  task: "Build reports",
});
try {
  const grant = await client.post("/claim", { session, key: "job:local:reports" });
  try {
    console.log(grant.display, "reserved");
    // Run work only after a grant.
  } finally {
    await client.post("/release", { session, key: grant.key, epoch: grant.epoch });
  }
} catch (error) {
  if (!(error instanceof RosterError) || error.status !== 409) throw error;
  console.error(error.data.conflicts ?? error.message);
  process.exitCode = 1;
} finally {
  await client.post("/leave", { session });
}
```

`createClient({ dir, autoStart, timeout })` defaults to the
[profile directory](guide.md#profiles-and-settings), automatic startup,
and 6,500 ms. Set `autoStart: false` in a monitor that should never start a
daemon. Both `get(route, query, options)` and `post(route, body, options)`
accept `{ signal, timeout }` for cancellation or an individual deadline.
The default deadline expands for a long poll.

Responses are parsed JSON except for `get("/board", { format: "md" })`.
[TypeScript definitions](../skills/roster/scripts/src/client.d.mts) list input fields and response
shapes for each route. The CLI prints structured errors and exits with code
1 for a denied claim or 2 for invalid CLI usage. A `claim --wait` that
times out exits with code 75 and keeps its place. A `run` that cannot
get its keys can also exit with 75. A command that starts can return
that same code itself.

Use a stable `harness` and `hsid` pair to resume a real conversation.
Send `session` and the same `hsid` on later operations to reject stale
references. Different conversations need different IDs. In an editor,
keep the session alive across saves and leave on shutdown.

## Register many workers

A coordinator can register up to 10,000 independent workers in a single
request. Roster saves the group before replying. This creates local session
records and leaves process creation to your coordinator.

```js
import { createClient } from "@hanqiuli/roster";

const client = createClient();
const run = "build-42";
const hsids = Array.from({ length: 10000 }, (_, i) => run + "/worker-" + i);
const { workers } = await client.post("/hello/batch", {
  harness: "runner",
  team: run,
  hsids,
});
console.log(workers[0].hsid, workers[0].session);
```

- Pass exactly `harness`, `team`, and `hsids`. Use nonempty strings of up
  to 128 characters without surrounding whitespace. Worker IDs must be
  distinct. Keep the JSON body under 1,000,000 bytes. Split larger inputs
  into smaller requests.
- The result contains one `{ hsid, session }` pair per worker in input
  order. Pass each worker its own pair. Repeating the same request resumes
  the same sessions. Use a new run ID for new work. A worker already
  assigned to another team produces HTTP 409 before registration begins.
- New sessions have no process ID. Have each worker send `/beat` before
  30 minutes of inactivity and `/leave` on completion. Alternatively, use
  `/hello` with its existing harness and worker ID to attach a process.
- To test this without adding sessions to your board, run
  `roster demo --agents 10000`. The demo uses a disposable profile.

## Guarding an edit

A guard checks all file paths in one operation. An overlap returns HTTP 409
and leaves no partial grants. `keys` record advisory activity for other
resources. Reserve them separately with `/claim` when you need exclusion.
`check` lists resources a command would change: the request is denied if a
peer holds one, and nothing is claimed for them. `trees` lists checkouts a
command rewrites as a whole, such as a hard reset. It only adds a warning.
`hold` claims keys for the length of one tool call. Send the same `call` ID to
`/release` when it ends. `/idle`, `/leave` and `/beat` with `prompt: true` end
every such hold, except for calls of a subagent. Start their ID with `sub:`.
Such a hold expires like an edit claim if its end is never reported.
`background` claims keys until they are released.

```js
import { toolResources } from "@hanqiuli/roster/resources";

async function guardedEdit(client, session, patch, apply) {
  const resources = toolResources("apply_patch", patch, process.cwd());
  if (!resources.files.length) throw new Error("No recognized file paths");
  const guard = await client.post("/guard", { session, ...resources });
  try {
    for (const warning of guard.warn) console.warn(warning);
    await apply(patch);
  } finally {
    for (const { key, epoch } of guard.claims) {
      await client.post("/release", { session, key, epoch, autoOnly: true });
    }
  }
}
```

Pass at most 256 entries in each list. Supply file keys
such as `file:/project/src/main.js`. `autoOnly` leaves explicit claims
in place. Renewing a grant keeps its epoch. Serialize overlapping edits
within one session, or give independent workers their own sessions.
The [adapter guide](adapters.md) describes which tool arguments can be
inferred. Supply arrays directly when your host knows the paths.

## Jobs

`roster run` registers its command with `/hello` as harness `job`, with the
command's `pid` and the starting session as `owner`. Claims of an owner and its
job do not conflict. `/board` shows the `owner` on sessions and claims. A
`note` sent with `/leave` becomes the reason of the released claims.

## Waiting for a claim

`POST /claim` takes one `key`, or several as `keys` that are granted
together. Without `wait` an overlap returns HTTP 409 with `conflicts`,
`advice` and in `wait` the command that stands in line. With `wait` in
seconds, at most 55 per request, the session joins the line and the reply
comes when it is served.

If the time runs out the reply is HTTP 202 with `granted: false` and
`place`, the number in line. The place is kept. Send the same request
again to keep listening. If nobody is listening when the claim is granted,
the session gets mail of kind `granted`. HTTP 409 with `circle` lists the
sessions of a wait that would never end. `/release` gives up a place if the
session does not hold the key. `/board` lists the line under `waits`. One
session can hold 32 places, and a profile 1,000.

## HTTP from another language

Start a dedicated daemon with `roster daemon start`. Read `port` and
`token` from its private `daemon.json`. Use the exact address
`http://127.0.0.1:PORT` and send `Authorization: Bearer TOKEN` in headers.
Encode GET parameters in the query and POST data as a JSON object under
1,000,000 bytes. Never put the full token in a URL, process arguments or logs.

This standard-library Python example reads the profile you set in
`ROSTER_DIR`. It bypasses proxy settings and prints the session count.

```python
import http.client
import json
import os
from pathlib import Path

settings = json.loads((Path(os.environ["ROSTER_DIR"]) / "daemon.json").read_text())
connection = http.client.HTTPConnection("127.0.0.1", settings["port"], timeout=5)
try:
    headers = {"Authorization": "Bearer " + settings["token"]}
    connection.request("GET", "/peers", headers=headers)
    response = connection.getresponse()
    if response.status != 200:
        raise RuntimeError(response.status)
    print(len(json.load(response)["sessions"]))
finally:
    connection.close()
```

### Routes

| Method and path | Purpose |
| --- | --- |
| `GET /healthz` | Daemon PID, version and latest event sequence |
| `POST /hello`, `/join` | Start or resume a session, or explicitly join with a task |
| `POST /hello/batch` | Register or resume a team of workers in input order |
| `POST /beat`, `/idle`, `/leave` | Report activity, check for work at turn end, or release a session |
| `GET /whoami`, `/brief` | Session status or a text summary. Pass `mail=false` to keep mail unread |
| `GET /peers`, `/board` | Live sessions or full state. The board also accepts `format=md` |
| `POST /claim`, `/release` | Acquire or release a key, or end the holds of a tool call with `call`. `mode` is `x` or `s` and `ttlMs` is in milliseconds |
| `POST /guard`, `/touch` | Guard a multi-file edit or observe resource use |
| `POST /share`, `/unshare` | Record or leave an explicitly authorized file-sharing arrangement |
| `POST /post` | Direct or broadcast message. Use `kind` for decisions and handoffs |
| `GET /mail`, `/inbox`, `/events` | Pending work, inbox history, or retained events |
| `POST /ack` | Mark messages read through `seq` and queued dispatches delivered by `dispatchIds` |
| `POST /dispatch`, `/dispatch/accept`, `/dispatch/done` | Assign, accept, and finish work. Send `status: "failed"` on failure |
| `GET /dispatches` | Filter by session, ID (`id`), status and limit |
| `GET /forum/channels`, `/forum/posts`, `/forum/post` | Summaries, titles and a single body. A session is optional for reads |
| `POST /forum/post` | Publish a title and body in a channel. Supply `uuid` for retry safety |
| `POST /scan`, `/sweep` | Refresh passive discovery or run a liveness check |
| `POST /panel`, `/shutdown` | Get a temporary board link or stop the whole profile |

### Events and acknowledgments

`/mail`, `/inbox` and `/events` accept `wait` in seconds, capped at 55.
`/events` and `/inbox` also accept an exclusive `after` sequence.
Save the returned position after handling the batch. Event history is
bounded. Fetch a new board if the position may have fallen behind.
The inbox pages forward in sequence order. When `hasMore` is true, pass
its `seq` back as `after` to fetch the next page. A poll started by a
session that departs returns 404 even if the same conversation rejoins.

Use `GET /events/sse` for a server-sent event stream. Set the authorization
header with an HTTP client that supports streaming. This route starts with
a `snapshot` event and publishes updates including `roster_event`,
`dispatch_update` and `forum_post`. Reconnect for another snapshot.
Transient activity and quiet grants need a fresh board to see every change.

Process `/mail` before sending `/ack`. Pass the last processed message's
`seq` and the array of handled `dispatchIds`. The top-level sequence can
advance beyond the items in a batch. A lost acknowledgment may lead to
redelivery. Deduplicate work by dispatch ID. If several processes can ask for one
session at once, add `once=1`. The first gets the mail. The others get an
empty reply until it sends `/ack`, for at most 10 seconds.

### Errors and retries

| Status | Action |
| --- | --- |
| 400 or 413 | Check arguments, key format and request size |
| 401 or 403 | Refresh discovery after restart or check the host, origin and actor |
| 404 | Check the route and identifiers. Re-register a departed session if appropriate |
| 409 | Inspect `conflicts`, the session name, or the supplied epoch |
| 429 | Read `error`. It names the limit and what frees room. For posts, wait for the next rate window |
| 500 or 503 | Treat writes as uncertain. Inspect the profile log and storage before continuing |

The client retries discovery for a refused connection or a token rejected
after a restart. It does not replay a write after a lost response. Query
current claims or dispatches before retrying a write with uncertain status.
