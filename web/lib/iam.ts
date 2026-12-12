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

/** The role a new principal of each kind gets on `*` (iam.rs `default_role`). */
const defaultRoles: Record<string, string> = {
  owner: "roles/owner",
  ops: "roles/ops.login_minter",
  bot: "roles/bot.default",
  node: "roles/node.default",
};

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
 * The role a token acts with (owner #9350): its override if it has one,
 * else its principal's own role bindings on `*`, else the role its kind
 * starts with (`bindings` null: not loaded). Display only.
 */
export function tokenRole(
  t: { principal: string; role_override: string | null },
  bindings: Binding[] | null,
): string {
  if (t.role_override) return t.role_override;
  const own = (bindings ?? [])
    .filter((b) => b.principal === t.principal && b.grant_kind === "role" && b.resource === "*")
    .map((b) => b.grant);
  if (own.length) return own.join(", ");
  return defaultRoles[kindOf(t.principal)] ?? "–";
}
