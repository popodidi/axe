/**
 * How the window changes a node (Settings → Nodes): what of it a key may be
 * refused, and why, in plain words.
 */
import type { HubAction } from "@axe-os/data-hub";
import { withoutHints } from "@axe-os/client-core/node-manage";
import { sentence, serverWrites, type Writes } from "./server-writes";

/** What a key may be allowed apart from the rest, in words. */
const MAY = {
  add: "add nodes",
  drain: "drain nodes",
  undrain: "undrain nodes",
  move: "move bots",
  labels: "change a node's labels",
  key: "change a node's key",
  fix: "fix stuck runs",
  remove: "remove nodes",
  speech: "change a node's speech model",
} as const;
export type NodeRight = keyof typeof MAY;
export const NODE_RIGHTS = Object.keys(MAY) as NodeRight[];

const RIGHTS: Partial<Record<HubAction["type"], NodeRight>> = {
  createJoinCode: "add",
  drainNode: "drain",
  undrainNode: "undrain",
  migrateNode: "move",
  labelNode: "labels",
  rotateNodeKey: "key",
  reconcileNode: "fix",
  removeNode: "remove",
};

/** Why the server refused, without its command hints. */
export function plainNodeRefusal(error: string): string {
  if (/still live on node [^:]*: /.test(error)) return `${/still live on node [^:]*: ([^;]*)/.exec(error)![1]} would have no node left. Move them first, or remove it anyway.`;
  if (/holds open runs or claims/.test(error)) return "It still has runs open. Let them end or fix them first, or remove it anyway.";
  if (/^node \S+ is live/.test(error)) return "It was connected a moment ago. If it is really gone, try again in a minute.";
  if (/not found|is already removed|was removed/.test(error)) return "This node is not there any more.";
  return sentence(withoutHints(error));
}

/** What the server says holds a node back from being removed: the bots that live only there, or work; null: it refused for something else. */
export function heldBy(error: string): { only: string[]; work: boolean } | null {
  const bots = /still live on node [^:]*: ([^;]*)/.exec(error);
  if (bots) return { only: bots[1]!.split(", "), work: false };
  return /holds open runs or claims/.test(error) ? { only: [], work: true } : null;
}

export type NodeWrites = Writes<NodeRight>;
/** What a notice about `node` is filed under: a newer one takes the last one's place. */
export const aboutNode = (node: string) => `node ${node}`;

export const {
  useWrites: useNodeWrites,
  mayNot: mayNotNode,
  forget: forgetNodeRefusals,
} = serverWrites<NodeRight>({
  may: MAY,
  rightOf: (a) => RIGHTS[a.type] ?? "speech",
  plain: plainNodeRefusal,
  about: (a) => ("node" in a && typeof a.node === "string" ? aboutNode(a.node) : undefined),
});
