/**
 * In-app sealing with the shared `@axe/sealed-form` module: a node-signed
 * link verifies and its reply opens on the node; a link for another form, a
 * forged or expired spec, or a malformed value is refused before anything
 * is sealed. A chat form also seals files (`{name, data}` in base64, as the
 * form page sends them) and multi-line text, and trusts the node key on
 * first use.
 */
import { describe, expect, it } from "vitest";
import { MockNode } from "../test/mock-node";
import { complete, keyTrust, openFormLink, openLoginForm, sealForm, sealLogin, trustKey, typedProblem } from "./sealing";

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

describe("sealing a chat form", () => {
  const chatFields = [
    { name: "cert", type: "file" as const, required: true, max: 64 * 1024 },
    { name: "note", type: "text" as const },
    { name: "pick", type: "choice" as const, choices: ["a", "b"] },
  ];

  it("seals a file and multi-line text; leaves empty optional fields out", async () => {
    const node = await MockNode.create();
    const f = await openFormLink(await node.link(FORM, chatFields, { expiresAt: Date.now() + 60_000 }), FORM);
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
    const big = new File([bytes], "big.p12");
    expect(typedProblem(f.spec.fields[0], big)).toBe("cert is over 65536 bytes");
    expect(complete(f.spec.fields, { cert: big })).toBe(false);
    await expect(sealForm(f, { cert: big })).rejects.toThrow("cert is over 65536 bytes");
    const file = new File([bytes.slice(0, 60_000)], "id.p12");
    expect(complete(f.spec.fields, {})).toBe(false);
    expect(complete(f.spec.fields, { cert: file })).toBe(true);
    const sealed = await sealForm(f, { cert: file, note: "a\nb", pick: "" });
    // Over the old 64 KiB IPC cap, under the server's 256 KiB.
    expect(sealed.length).toBeGreaterThan(64 * 1024);
    expect(sealed.length).toBeLessThan(256 * 1024);
    const opened = await node.open(sealed, f.spec);
    expect(opened).toEqual({ cert: { name: "id.p12", data: Buffer.from(bytes.slice(0, 60_000)).toString("base64") }, note: "a\nb" });
  });

  it("names a form the server did not post", async () => {
    const node = await MockNode.create();
    await expect(openFormLink(await node.link(FORM, chatFields, { expiresAt: Date.now() + 60_000 }), "b".repeat(32))).rejects.toThrow(/not the one the server posted/);
  });

  it("trusts a node key on first use and reports a changed one", () => {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    expect(keyTrust("node:mac", "SHA256:aaaa", store)).toBe("new");
    expect(keyTrust("node:mac", "SHA256:aaaa", store)).toBe("same");
    expect(keyTrust("node:mac", "SHA256:bbbb", store)).toBe("SHA256:aaaa");
    expect(keyTrust("node:pc", "SHA256:bbbb", store)).toBe("new");
    trustKey("node:mac", "SHA256:bbbb", store);
    expect(keyTrust("node:mac", "SHA256:bbbb", store)).toBe("same");
  });
});
