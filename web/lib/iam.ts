import type { KeyAccess, KeyPerm } from "./api";

// IAM bindings as `GET /api/iam/bindings` lists them
// (crates/axe-core/src/iam.rs `Binding`), for the Access view.

export type Binding = {
  id: number;
  principal: string;
  /** `role` or `perm`. */
  grant_kind: string;
  grant: string;
  resource: string;
  created_by: string;
  created_at: string;
};

/** A principal's kind from its id, as iam.rs `kind_of` reads it. */
export function kindOf(principal: string): string {
  if (principal === "owner") return "owner";
  if (principal === "ops") return "ops";
  if (principal === "agent" || principal.startsWith("bot:")) return "bot";
  for (const k of ["node", "peer", "group"]) if (principal.startsWith(`${k}:`)) return k;
  return "human";
}

/** Principals in reading order: the owner, people and groups, then bots,
 * nodes and the rest, each kind by id. */
const kindOrder = ["owner", "human", "ops", "group", "bot", "node", "peer"];
export function sortBindings(list: Binding[]): Binding[] {
  const rank = (p: string) => kindOrder.indexOf(kindOf(p));
  return [...list].sort(
    (a, b) => rank(a.principal) - rank(b.principal) || a.principal.localeCompare(b.principal) || a.id - b.id,
  );
}

/**
 * The Access column's text for a key (task 3371, owner #9387): "Full owner"
 * (the owner, no override), "Narrowed: <role>" (an override role narrows its
 * principal) or "As <principal>". `access` is the server's `KeyAccess`;
 * without it (an older server) the token's own fields decide.
 */
export function accessLabel(
  t: { principal: string; role_override: string | null },
  access?: Pick<KeyAccess, "mode" | "role" | "principal">,
): string {
  const mode = access?.mode ?? (t.role_override ? "narrowed" : t.principal === "owner" ? "owner" : "principal");
  if (mode === "owner") return "Full owner";
  if (mode === "narrowed") return `Narrowed: ${access?.role ?? t.role_override}`;
  return `As ${access?.principal ?? t.principal}`;
}

/** Permissions grouped by resource, `*` first, each group in the server's
 * order. */
export function byResource(perms: KeyPerm[]): { resource: string; perms: string[] }[] {
  const groups: { resource: string; perms: string[] }[] = [];
  for (const p of perms) {
    let g = groups.find((x) => x.resource === p.resource);
    if (!g) groups.push((g = { resource: p.resource, perms: [] }));
    g.perms.push(p.perm);
  }
  return groups.sort((a, b) =>
    a.resource === "*" ? -1 : b.resource === "*" ? 1 : a.resource.localeCompare(b.resource),
  );
}
