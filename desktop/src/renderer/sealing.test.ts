/**
 * In-app sealing with the shared `@axe/sealed-form` module: a node-signed
 * link verifies and its reply opens on the node; a link for another form, a
 * forged or expired spec, or a malformed value is refused before anything
 * is sealed.
 */
import { describe, expect, it } from "vitest";
import { MockNode } from "../test/mock-node";
import { openLoginForm, sealLogin, typedProblem } from "./sealing";

const FORM = "a".repeat(32);
const fields = [{ name: "secret", label: "API key", type: "secret" as const, required: true, check: { prefix: "sk-ant-", min: 40, max: 256, chars: "nospace" as const } }];

describe("sealing a runtime login", () => {
  it("verifies the node's spec and seals a reply only the node opens", async () => {
    const node = await MockNode.create();
    const link = await node.link(FORM, fields, { expiresAt: Date.now() + 60_000 });
    const f = await openLoginForm(link, FORM);
    expect(f.fingerprint).toMatch(/^SHA256:([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
    const key = "sk-ant-" + "k".repeat(40);
    const sealed = await sealLogin(f, { secret: key });
    expect(sealed.startsWith(`sealed.v1.${FORM}.`)).toBe(true);
    expect(sealed).not.toContain(key);
    expect(await node.open(sealed, f.spec)).toEqual({ secret: key });
  });

  it("refuses a forged, expired or mismatched form", async () => {
    const node = await MockNode.create();
    await expect(openLoginForm(await node.link(FORM, fields, { expiresAt: Date.now() + 60_000, forge: true }), FORM)).rejects.toThrow(/signature does not match/);
    await expect(openLoginForm(await node.link(FORM, fields, { expiresAt: Date.now() - 1000 }), FORM)).rejects.toThrow(/expired/);
    await expect(openLoginForm(await node.link(FORM, fields, { expiresAt: Date.now() + 60_000 }), "b".repeat(32))).rejects.toThrow(/not the one the server started/);
    await expect(openLoginForm("not a url", FORM)).rejects.toThrow(/malformed/);
    await expect(openLoginForm("https://forms.example.com/form/", FORM)).rejects.toThrow(/carries no form/);
  });

  it("checks values as typed and again before sealing", async () => {
    const node = await MockNode.create();
    const f = await openLoginForm(await node.link(FORM, fields, { expiresAt: Date.now() + 60_000 }), FORM);
    expect(typedProblem(f.spec.fields[0], "")).toBeNull();
    expect(typedProblem(f.spec.fields[0], "sk-ant-abc def")).toBe("API key contains 1 space: likely a wrapped line");
    expect(typedProblem(f.spec.fields[0], "sk-xyz")).toBe("API key must start with sk-ant-");
    await expect(sealLogin(f, { secret: "" })).rejects.toThrow("API key is required");
    await expect(sealLogin(f, { secret: "sk-ant-" + "k".repeat(40) }, f.expires + 1)).rejects.toThrow(/expired/);
  });
});
