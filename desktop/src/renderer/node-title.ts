import type { NodeSummary } from "../shared/api-types";

/** A node id's title: its host for a generated id (a UUID), else its name (as the portal's `nodeTitle`). */
export function nodeTitleOf(id: string, nodes: NodeSummary[] | undefined): string {
  const n = nodes?.find((x) => x.name === id);
  return n?.host && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? n.host : id;
}
