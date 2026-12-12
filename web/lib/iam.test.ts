import { describe, expect, it } from "vitest";
import { kindOf, sortBindings, tokenRole, type Binding } from "./iam";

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

  it("shows the role a token acts with, not owner by default (owner #9350)", () => {
    const list = [b(1, "owner", "roles/owner"), b(2, "bot:rake-quant", "roles/bot.default"), b(3, "bot:rake-quant", "rule.rw", "*", "perm")];
    expect(tokenRole({ principal: "owner", role_override: null }, list)).toBe("roles/owner");
    expect(tokenRole({ principal: "bot:rake-quant", role_override: null }, list)).toBe("roles/bot.default");
    expect(tokenRole({ principal: "owner", role_override: "roles/ops.login_minter" }, list)).toBe(
      "roles/ops.login_minter",
    );
    // No binding listed (or bindings not loaded): the kind's starting role.
    expect(tokenRole({ principal: "node:default", role_override: null }, list)).toBe("roles/node.default");
    expect(tokenRole({ principal: "bot:x", role_override: null }, null)).toBe("roles/bot.default");
    expect(tokenRole({ principal: "peer:y", role_override: null }, null)).toBe("–");
  });

  it("sorts the owner first, then by kind and id", () => {
    const list = [b(5, "node:default", "roles/node.default"), b(4, "bot:b", "x"), b(3, "bot:a", "y"), b(1, "owner", "roles/owner")];
    expect(sortBindings(list).map((x) => x.principal)).toEqual(["owner", "bot:a", "bot:b", "node:default"]);
  });
});
