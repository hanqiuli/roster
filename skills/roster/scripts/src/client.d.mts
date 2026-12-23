export interface ClientOptions {
  dir?: string;
  autoStart?: boolean;
  timeout?: number;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface Session {
  id: string;
  hsid: string | null;
  harness: string;
  status: "active" | "idle" | "gone" | "left";
  pid: number | null;
  repo: string;
  cwd: string;
  team: string;
  task: string;
  focus: string;
  busy: boolean;
  owner?: string;
  joined: number;
  lastBeat: number;
}

export interface Claim {
  key: string;
  display: string;
  holder: string;
  owner?: string;
  epoch: number;
  mode: "x" | "s";
  auto: boolean;
  note: string;
  since: number;
  ttlMs: number | null;
}

export interface Place {
  who: string;
  keys: string[];
  mode: "x" | "s";
  note: string;
  since: number;
  place: number;
  behind: string[];
}

export interface Dispatch {
  id: string;
  seq: number;
  ts: number;
  from: string;
  to: string;
  title: string;
  body: string;
  status: "queued" | "delivered" | "accepted" | "done" | "failed";
  result: string;
  hop: number;
}

export interface RosterEvent {
  seq: number;
  ts: number;
  from: string;
  to: string;
  kind: string;
  topic: string;
  body: string;
  key?: string;
  dispatchId?: string;
  read?: boolean;
}

export interface ForumSummary {
  channel: string;
  count: number;
  unread: number;
  latestId: string;
  latestTitle: string;
  latestAuthor: string;
  latestTs: number;
  bestScore: number | null;
}

export interface ForumTitle {
  channel: string;
  id: string;
  author: string;
  ts: number;
  title: string;
  tags: string[];
  score: number | null;
  mentions: string[];
  readers: string[];
  bodyChars: number;
}

export interface Board {
  now: number;
  seq: number;
  sessions: Session[];
  past: Session[];
  passive: unknown[];
  claims: Claim[];
  touches: { key: string; by: string[] }[];
  waits: Place[];
  shares: { key: string; members: string[]; user: string; by: string; since: number }[];
  dispatches: Dispatch[];
  dispatchTotal: number;
  forums: ForumSummary[];
  decisions: RosterEvent[];
  handoffs: RosterEvent[];
  recent: RosterEvent[];
}

export interface RosterErrorData {
  code?: number;
  error?: string;
  advice?: string;
  granted?: false;
  waiting?: string[];
  circle?: string[];
  wait?: string;
  conflicts?: Pick<Claim, "key" | "display" | "holder" | "note" | "mode" | "since">[];
  warn?: string[];
}

export class RosterError extends Error {
  status: number;
  data?: RosterErrorData;
  constructor(message: string, status?: number, data?: RosterErrorData);
}

type Actor = { session: string; hsid?: string };
type Brief = { text: string; seq: number; notable: boolean };
type Mode = { mode?: "quiet" | "turn" | "start"; terse?: boolean; after?: number; mail?: boolean };
type Hello = Mode &
  Partial<Actor> & {
    harness?: string;
    owner?: string;
    manual?: boolean;
    pid?: number;
    hint?: string;
    task?: string;
    team?: string;
    cwd?: string;
    busy?: boolean;
    preserveBusy?: boolean;
    sfile?: string;
    tmux?: { socket: string; pane: string };
  };
type Grant = { granted: true; key: string; display: string; epoch: number; renewed: boolean; advice?: string };
type InLine = Omit<RosterErrorData, "granted"> & { granted: false; place: number; reason: string; advice: string; wait: string };
type Ask = { note?: string; mode?: Claim["mode"]; ttlMs?: number; quiet?: boolean };
type Mail = { messages: RosterEvent[]; dispatches: Dispatch[]; seq: number; text: string };
type Message = {
  body: string;
  kind?: string;
  topic?: string;
  to?: string;
  key?: string;
  trigger?: boolean;
  ref?: string;
};
type Position = { after?: number; wait?: number };
type Forum = { session?: string; channel?: string; cwd?: string };
type OK = { ok: true };
type Empty = Record<string, never>;
type Health = { ok: boolean; version: string; pid: number; seq: number };
type Delivery = { delivery: string; seq: number };
type Job = OK & { dispatch: Dispatch; alreadyTerminal?: boolean };

export interface GetRoutes {
  "/healthz": [Empty, Health];
  "/board": [{ format?: "json" }, Board];
  "/peers": [Empty, Pick<Board, "sessions" | "passive">];
  "/whoami": [
    Actor,
    Pick<Session, "id" | "harness" | "status" | "task" | "focus"> & { claims: string[]; peers: string[] },
  ];
  "/brief": [Actor & Mode, Brief];
  "/mail": [Actor & { wait?: number; queuedOnly?: boolean; once?: 0 | 1 }, Mail];
  "/inbox": [Actor & Position, Pick<Mail, "messages" | "seq"> & { hasMore: boolean }];
  "/events": [Position & { topic?: string }, { events: RosterEvent[]; seq: number }];
  "/dispatches": [
    { session?: string; id?: string; status?: Dispatch["status"]; limit?: number },
    { dispatches: Dispatch[] },
  ];
  "/forum/channels": [Forum, { channels: ForumSummary[] }];
  "/forum/posts": [
    Forum & { k?: number; since?: string; tag?: string; all?: boolean; mark?: 0 | 1 | boolean },
    { channel: string; cursor: string; total: number; shown: number; posts: (ForumTitle & { isNew: boolean })[] },
  ];
  "/forum/post": [Forum & { id: string }, ForumTitle & { body: string; ref: string; uuid: string }];
}

export interface PostRoutes {
  "/hello": [Hello, Brief & { session: string }];
  "/hello/batch": [
    { harness: string; team: string; hsids: string[] },
    { workers: { hsid: string; session: string }[] },
  ];
  "/join": [Hello & { task: string; focus?: string; rejoin?: boolean }, Brief & { session: string }];
  "/beat": [Actor & Mode & { prompt?: boolean; pid?: number; focus?: string; task?: string; busy?: boolean }, Brief & OK];
  "/idle": [Actor & { checkMail?: boolean }, OK & Omit<Mail, "text"> & { text?: string; busy: boolean }];
  "/claim": [
    Actor & Ask & ({ key: string } | { keys: string[] }) & { wait?: number },
    Grant | { granted: true; claims: Grant[] } | InLine,
  ];
  "/guard": [
    Actor & {
      files?: string[];
      keys?: string[];
      check?: string[];
      trees?: string[];
      hold?: string[];
      background?: string[];
      call?: string;
      note?: string;
    },
    { granted: true; warn: string[]; claims: Grant[]; commandChecks?: true },
  ];
  "/touch": [Actor & ({ keys: string[] } | { key: string }), OK & { warn: string[] }];
  "/release": [
    Actor &
      (
        | { key: string; epoch?: number; note?: string; autoOnly?: boolean }
        | { keys: string[]; autoOnly?: true; note?: string }
        | { call: string; keep?: boolean }
        | { allAuto: true }
      ),
    OK & { released?: string[]; skipped?: string; place?: string; warn?: string[] },
  ];
  "/share": [
    Actor & { key: string; with: string; user: string },
    OK & { key: string; display: string; members: string[] },
  ];
  "/unshare": [Actor & { key: string }, OK];
  "/post": [Actor & Message, OK & ({ deduped: true; seq: number } | (Delivery & { warn: string[] }))];
  "/dispatch": [
    Actor & { to: string; title: string; body: string; channel?: string; postId?: string; hop?: number },
    Job & Delivery & { id: string },
  ];
  "/dispatch/accept": [Actor & { id: string }, Job];
  "/dispatch/done": [Actor & { id: string; note?: string; status?: "failed" | "done" }, Job];
  "/ack": [Actor & { seq?: number; dispatchIds?: string[] }, OK & { acked: number; delivered: number }];
  "/forum/post": [
    Actor & Forum & { title: string; body: string; uuid?: string; tags?: string[]; score?: number; ref?: string },
    OK & { id: string; channel: string; dedup: boolean; post?: ForumTitle },
  ];
  "/scan": [Empty, { passive: unknown[] }];
  "/sweep": [Empty, OK & { sessions: string[] }];
  "/leave": [Actor & { note?: string }, OK];
  "/shutdown": [Empty, OK & { pid: number }];
  "/panel": [Empty, { url: string; expires: number }];
}

type Args<T> = {} extends T ? [value?: T, options?: RequestOptions] : [value: T, options?: RequestOptions];

export interface Client {
  readonly dir: string;
  get(route: "/board", query: { format: "md" }, options?: RequestOptions): Promise<string>;
  get<K extends keyof GetRoutes>(route: K, ...args: Args<GetRoutes[K][0]>): Promise<GetRoutes[K][1]>;
  post<K extends keyof PostRoutes>(route: K, ...args: Args<PostRoutes[K][0]>): Promise<PostRoutes[K][1]>;
}

export function createClient(options?: ClientOptions): Client;
