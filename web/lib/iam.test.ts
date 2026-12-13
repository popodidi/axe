import { describe, expect, it } from "vitest";
import { accessLabel, byResource, kindOf, sortBindings, type Binding } from "./iam";

const b = (id: number, principal: string, grant: string, resource = "*", grant_kind = "role"): Binding => ({
  id,
  principal,
  grant_kind,
  grant,
  resource,
  created_by: "system",
  created_at: "2026-12-11T09:00:00Z",
});

describe("iam", () => {
  it("reads principal kinds as the server does", () => {
    expect(kindOf("owner")).toBe("owner");
    expect(kindOf("bot:cos")).toBe("bot");
    expect(kindOf("agent")).toBe("bot");
    expect(kindOf("node:hlab")).toBe("node");
    expect(kindOf("group:local_bots")).toBe("group");
    expect(kindOf("alice")).toBe("human");
  });

  it("names a key's access: full owner, as its principal, or narrowed (task 3371)", () => {
    expect(
      accessLabel({ principal: "owner", role_override: null }, { mode: "owner", role: null, principal: "owner" }),
    ).toBe("Full owner");
    expect(
      accessLabel(
        { principal: "node:default", role_override: null },
        { mode: "principal", role: null, principal: "node:default" },
      ),
    ).toBe("As node:default");
    const narrowed = { mode: "narrowed", role: "roles/ops.login_minter", principal: "owner" };
    expect(accessLabel({ principal: "owner", role_override: "roles/ops.login_minter" }, narrowed)).toBe(
      "Narrowed: roles/ops.login_minter",
    );
    // An older server sends no access: the token's own fields decide.
    expect(accessLabel({ principal: "owner", role_override: null })).toBe("Full owner");
    expect(accessLabel({ principal: "bot:x", role_override: null })).toBe("As bot:x");
    expect(accessLabel({ principal: "owner", role_override: "roles/ops.login_minter" })).toBe(
      "Narrowed: roles/ops.login_minter",
    );
  });

  it("groups permissions by resource, everything first", () => {
    const g = byResource([
      { perm: "meta.read", resource: "*" },
      { perm: "bot.reach", resource: "bot:z" },
      { perm: "bot.reach", resource: "bot:cos" },
      { perm: "task.rw", resource: "*" },
    ]);
    expect(g).toEqual([
      { resource: "*", perms: ["meta.read", "task.rw"] },
      { resource: "bot:cos", perms: ["bot.reach"] },
      { resource: "bot:z", perms: ["bot.reach"] },
    ]);
  });

  it("sorts the owner first, then by kind and id", () => {
    const list = [
      b(5, "node:default", "roles/node.default"),
      b(4, "bot:b", "x"),
      b(3, "bot:a", "y"),
      b(1, "owner", "roles/owner"),
    ];
    expect(sortBindings(list).map((x) => x.principal)).toEqual(["owner", "bot:a", "bot:b", "node:default"]);
  });
});
