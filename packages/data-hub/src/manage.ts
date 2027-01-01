/**
 * The writes of the Bots, Nodes, Runtimes and Routing screens: which request
 * each one is, which views it changes, and which servers take it. One table,
 * so every client sends the same and hides the same.
 *
 * Some carry a secret in (a Telegram token) or out (a join code, a node key,
 * a pairing code): the hub stores neither, and no refusal here quotes one.
 */
import type {
  BotArchiveChange,
  BotChannel,
  BotDetail,
  BotEdit,
  NewRule,
  NodeDetail,
  NodeJoinCode,
  NodeKey,
  NodeMigration,
  NodeRemoval,
  PairingCode,
  Rule,
} from "@axe-os/api-types";

/** A change to a bot's Telegram channel; `new_bot` lets `token` be another Telegram bot's. */
export type TelegramEdit = {
  enabled?: boolean;
  ops?: boolean;
  options?: { thinking_activity: boolean };
  token?: string;
  new_bot?: boolean;
  take_over?: boolean;
};

/** The parts of a bot a change replaces as a whole. */
export type BotExpect = { identity?: string; conduct?: string; repos?: string[] };

/** Status of a change refused because its bot's text is not what it was made from. */
export const CHANGED = 412;
/** The parts of `expect` the bot no longer has. */
export const changedParts = (bot: Pick<BotDetail, "identity" | "conduct" | "repos">, expect: BotExpect) =>
  (Object.keys(expect) as (keyof BotExpect)[]).filter((k) => JSON.stringify(k === "repos" ? (bot.repos ?? []) : bot[k]) !== JSON.stringify(expect[k]));

/** Each write's fields and what the server answers. */
type Manage = {
  /** `expect`: what the change was made from; the write is refused (`CHANGED`) when the server has something else by now. */
  editBot: [{ bot: string; edit: BotEdit; expect?: BotExpect }, BotDetail];
  pauseBot: [{ bot: string }, unknown];
  resumeBot: [{ bot: string }, unknown];
  /** Stops its live runs. */
  stopBot: [{ bot: string }, unknown];
  resetBot: [{ bot: string }, unknown];
  /** `transferTo`: the name of the bot its open work goes to. */
  archiveBot: [{ bot: string; transferTo?: string }, BotArchiveChange];
  unarchiveBot: [{ bot: string }, BotArchiveChange];
  /** `takeOver`: the token is in use elsewhere, take it. */
  connectTelegram: [{ bot: string; token: string; takeOver?: boolean }, BotChannel];
  editTelegram: [{ bot: string; edit: TelegramEdit }, BotChannel];
  /** A new link that pairs the owner. */
  pairTelegram: [{ bot: string }, BotChannel];
  disconnectTelegram: [{ bot: string }, unknown];
  resetTelegramOwner: [object, { removed: boolean }];
  createJoinCode: [{ name?: string }, NodeJoinCode];
  createPairingCode: [object, PairingCode];
  drainNode: [{ node: string; stopServices?: boolean }, NodeDetail];
  undrainNode: [{ node: string }, NodeDetail];
  /** Moves its bots to `to`; `dryRun` only says what would move, `stop` ends their live runs first. `oldNodeStopped`: the owner says that `node`, which is away, runs their services no more. */
  migrateNode: [{ node: string; to: string; why: string; dryRun?: boolean; stop?: boolean; oldNodeStopped?: boolean }, NodeMigration];
  labelNode: [{ node: string; add: string[]; remove: string[] }, NodeDetail];
  rotateNodeKey: [{ node: string; graceSeconds?: number }, NodeKey];
  /** Closes the runs an offline node left open. */
  reconcileNode: [{ node: string; note: string }, NodeDetail];
  removeNode: [{ node: string; force?: boolean; note?: string }, NodeRemoval];
  /** Drops a runtime whose first login was given up. */
  cancelAddRuntime: [{ name: string; node?: string }, { note: string }];
  checkRuntime: [{ name: string; node?: string }, unknown];
  retryRuntime: [{ name: string; node?: string }, { note: string; woken: number[] }];
  upgradeRuntime: [{ name: string; node?: string }, unknown];
  /** An empty name goes back to the runtime's own. */
  nameRuntime: [{ name: string; displayName: string; node?: string }, unknown];
  removeRuntime: [{ name: string; node?: string }, { note: string }];
  addRule: [{ rule: NewRule }, Rule];
  removeRule: [{ id: number }, unknown];
};

export type ManageType = keyof Manage;
export type ManageAction = { [K in ManageType]: { type: K } & Manage[K][0] }[ManageType];
export type ManageResult<K extends ManageType> = Manage[K][1];

export type ManageRequest = { method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body: Record<string, unknown> };
/** The views a write changes. */
export type ManageScope = "bots" | "nodes" | "runtimes" | "rules";

/**
 * What came after the oldest server the clients talk to, by the protocol level
 * it came with. An older server ignores a field it does not know, so these are
 * hidden and refused here rather than sent.
 */
const SINCE = {
  /** A bot's allowed nodes (`allow_nodes`, `disallow_nodes`). */
  allowedNodes: 3,
  /** A rule's entry for one node (`use.node`). */
  ruleNode: 3,
  /** A rule for one channel (`match.channel`). */
  ruleChannel: 4,
  /** A runtime's display name. */
  runtimeName: 6,
} as const;

export type ServerFeature = keyof typeof SINCE;

/** Whether a server at `protocol` has it: a client shows no control for what it lacks. */
export const serverHas = (protocol: number, feature: ServerFeature) => protocol >= SINCE[feature];

/** What an action needs beyond the oldest server. */
function needs(a: ManageAction): ServerFeature[] {
  switch (a.type) {
    case "editBot":
      return a.edit.allow_nodes || a.edit.disallow_nodes ? ["allowedNodes"] : [];
    case "addRule":
      return [...(a.rule.use.some((u) => u.node) ? (["ruleNode"] as const) : []), ...(a.rule.match.channel ? (["ruleChannel"] as const) : [])];
    case "nameRuntime":
      return ["runtimeName"];
    default:
      return [];
  }
}

export const TOO_OLD = "This server is too old for that. Update it first.";

/** Whether a server at `protocol` takes the action. */
export const canSend = (a: ManageAction, protocol: number) => needs(a).every((f) => serverHas(protocol, f));

/** The server knows no such route (its router's 404, or a 405), as opposed to no such bot, node or runtime. */
export const noRoute = (r: { status: number; error: string }) => r.status === 405 || (r.status === 404 && /^no route for /.test(r.error));

const seg = encodeURIComponent;

/** The request an action is; `app` names the client in the bot's log. */
export function manageRequest(a: ManageAction, app: string): ManageRequest {
  const post = (path: string, body: Record<string, unknown> = {}): ManageRequest => ({ method: "POST", path, body });
  const del = (path: string, body: Record<string, unknown> = {}): ManageRequest => ({ method: "DELETE", path, body });
  const bot = (name: string, rest = "") => `/api/bots/${seg(name)}${rest}`;
  const node = (name: string, rest = "") => `/api/nodes/${seg(name)}${rest}`;
  const runtime = (r: { name: string; node?: string }, rest = "", q: string[] = []) => {
    const all = [...q, ...(r.node ? [`node=${seg(r.node)}`] : [])];
    return `/api/runtimes/${seg(r.name)}${rest}${all.length ? `?${all.join("&")}` : ""}`;
  };
  switch (a.type) {
    case "editBot":
      return { method: "PATCH", path: bot(a.bot), body: { ...a.edit, why: `edited in ${app}` } };
    case "pauseBot":
      return post(bot(a.bot, "/pause"));
    case "resumeBot":
      return post(bot(a.bot, "/resume"));
    case "stopBot":
      return post(bot(a.bot, "/stop"));
    case "resetBot":
      return post(bot(a.bot, "/reset"));
    case "archiveBot":
      return post(bot(a.bot, "/archive"), a.transferTo ? { transfer_to: `bot:${a.transferTo}` } : {});
    case "unarchiveBot":
      return post(bot(a.bot, "/unarchive"));
    case "connectTelegram":
      return { method: "PUT", path: bot(a.bot, "/channels/telegram"), body: { token: a.token, take_over: a.takeOver ?? false } };
    case "editTelegram":
      return { method: "PATCH", path: bot(a.bot, "/channels/telegram"), body: { ...a.edit } };
    case "pairTelegram":
      return post(bot(a.bot, "/channels/telegram/pair"));
    case "disconnectTelegram":
      return del(bot(a.bot, "/channels/telegram"));
    case "resetTelegramOwner":
      return del("/api/owner/identities/telegram");
    case "createJoinCode":
      return post("/api/nodes/join-codes", a.name ? { name: a.name } : {});
    case "createPairingCode":
      return post("/api/tokens/pairing");
    case "drainNode":
      return post(node(a.node, "/drain"), { stop_services: a.stopServices ?? false });
    case "undrainNode":
      return post(node(a.node, "/undrain"));
    case "migrateNode":
      return post(node(a.node, "/migrate"), { to: a.to, why: a.why, dry_run: a.dryRun ?? false, stop: a.stop ?? false, ...(a.oldNodeStopped ? { old_node_stopped: true } : {}) });
    case "labelNode":
      return { method: "PATCH", path: node(a.node), body: { label: a.add, unlabel: a.remove } };
    case "rotateNodeKey":
      return post(node(a.node, "/rotate-key"), a.graceSeconds === undefined ? {} : { grace_seconds: a.graceSeconds });
    case "reconcileNode":
      return post(node(a.node, "/reconcile"), { note: a.note });
    case "removeNode":
      return del(node(a.node), { force: a.force ?? false, ...(a.note ? { note: a.note } : {}) });
    case "cancelAddRuntime":
      return del(runtime(a, "", ["pending=1"]));
    case "checkRuntime":
      return post(runtime(a, "/check"));
    case "retryRuntime":
      return post(runtime(a, "/retry"));
    case "upgradeRuntime":
      return post(`/api/runtimes/upgrade${a.node ? `?node=${seg(a.node)}` : ""}`, { runtime: a.name });
    case "nameRuntime":
      return post(runtime(a, "/name"), { display_name: a.displayName });
    case "removeRuntime":
      return del(runtime(a));
    case "addRule":
      return post("/api/rules", { rule: a.rule });
    case "removeRule":
      return del(`/api/rules/${a.id}`);
  }
}

/** What each write changes: those views are read again after it. */
export const MANAGE_SCOPES: { [K in ManageType]: readonly ManageScope[] } = {
  // Its runtime and backup are a rule; its node lists it.
  editBot: ["bots", "nodes", "rules"],
  pauseBot: ["bots"],
  resumeBot: ["bots"],
  stopBot: ["bots"],
  resetBot: ["bots"],
  archiveBot: ["bots", "nodes"],
  unarchiveBot: ["bots", "nodes"],
  connectTelegram: ["bots"],
  editTelegram: ["bots"],
  pairTelegram: ["bots"],
  disconnectTelegram: ["bots"],
  resetTelegramOwner: ["bots"],
  createJoinCode: [],
  createPairingCode: [],
  drainNode: ["nodes"],
  undrainNode: ["nodes"],
  migrateNode: ["nodes", "bots"],
  labelNode: ["nodes"],
  rotateNodeKey: ["nodes"],
  reconcileNode: ["nodes"],
  removeNode: ["nodes", "bots", "runtimes"],
  cancelAddRuntime: ["runtimes"],
  checkRuntime: ["runtimes"],
  retryRuntime: ["runtimes"],
  upgradeRuntime: ["runtimes"],
  nameRuntime: ["runtimes"],
  removeRuntime: ["runtimes"],
  addRule: ["rules", "bots"],
  removeRule: ["rules", "bots"],
};

/**
 * The writes that save a value a page is edited from. They answer once it is
 * read back, so no page opens on the old one, which could then be saved again.
 */
export const SAVES: ReadonlySet<ManageType> = new Set<ManageType>(["editBot", "migrateNode", "connectTelegram", "editTelegram", "labelNode", "nameRuntime", "addRule", "removeRule"]);
