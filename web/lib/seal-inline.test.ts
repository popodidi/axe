// The sign-in dialog's sealing paths (task 4269): Desktop's bridge, then
// in-page WebCrypto on a secure context, then the form page. Each sealed
// reply is opened with the node's key.
import { describe, expect, it, vi } from "vitest";
import type { Field } from "@axe/sealed-form";
import { inlineFields, sealInline, sealPath, type SealHost } from "./seal-inline";
import { testNode } from "../tests/sealed-node";

const FORM = "0123456789abcdef0123456789abcdef";
const KEY: Field[] = [{ name: "secret", label: "API key", type: "secret", required: true }];
const CUSTOM: Field[] = [{ name: "base_url", label: "base URL", type: "text", required: true }, ...KEY];
const subtle = globalThis.crypto.subtle;

describe("sealPath", () => {
  it("prefers Desktop, then a secure context, else the form page", () => {
    const seal = vi.fn();
    expect(sealPath({ axeDesktop: { seal }, isSecureContext: false })).toBe("desktop");
    expect(sealPath({ axeDesktop: { seal }, isSecureContext: true, crypto: { subtle } })).toBe("desktop");
    expect(sealPath({ isSecureContext: true, crypto: { subtle } })).toBe("page");
    expect(sealPath({ isSecureContext: false, crypto: {} })).toBe("form");
    expect(sealPath({ isSecureContext: true, crypto: {} })).toBe("form");
    expect(sealPath({ axeDesktop: {}, isSecureContext: false })).toBe("form");
    expect(sealPath(undefined)).toBe("form");
  });
});

describe("inlineFields", () => {
  it("reads a login form's fields; null for another form, a bad link or a field it does not lay out", async () => {
    const node = await testNode();
    expect(inlineFields(await node.link(FORM, CUSTOM), FORM)).toEqual(CUSTOM);
    expect(inlineFields(await node.link(FORM, KEY), "f".repeat(32))).toBeNull();
    expect(inlineFields(await node.link(FORM, [{ name: "doc", type: "file" }]), FORM)).toBeNull();
    expect(inlineFields("https://forms.example.com/form/#f=spec.sig", FORM)).toBeNull();
    expect(inlineFields("not a link", FORM)).toBeNull();
    expect(inlineFields(await node.link(FORM, KEY), FORM, Date.now() + 3_600_000)).toBeNull();
  });
});

describe("sealInline", () => {
  it("page: seals in WebCrypto to the node's key; the node opens it", async () => {
    const node = await testNode();
    const link = await node.link(FORM, CUSTOM);
    const sealed = await sealInline("page", link, FORM, { base_url: "https://llm.example/v1", secret: "sk-live-1" }, node.fingerprint);
    expect(sealed.startsWith(`sealed.v1.${FORM}.`)).toBe(true);
    expect(sealed).not.toContain("sk-live-1");
    expect(await node.open(sealed, FORM)).toEqual({ base_url: "https://llm.example/v1", secret: "sk-live-1" });
  });

  it("page: refuses a forged link, another form, a value the form refuses, or another key", async () => {
    const node = await testNode();
    const other = await testNode();
    const link = await node.link(FORM, KEY);
    const [spec] = link.split("#f=")[1].split(".");
    const forged = `${link.split("#")[0]}#f=${spec}.${(await other.link(FORM, KEY)).split(".").pop()}`;
    await expect(sealInline("page", forged, FORM, { secret: "k" })).rejects.toThrow(/signature/);
    await expect(sealInline("page", link, "f".repeat(32), { secret: "k" })).rejects.toThrow(/not the one/);
    await expect(sealInline("page", link, FORM, {})).rejects.toThrow(/required/);
    await expect(sealInline("page", link, FORM, { secret: "a b" })).resolves.toMatch(/^sealed\.v1\./);
    await expect(sealInline("page", link, FORM, { secret: "k" }, other.fingerprint)).rejects.toThrow(/not the node's/);
  });

  it("desktop: hands the link and values to Desktop and checks what comes back", async () => {
    const node = await testNode();
    const link = await node.link(FORM, KEY);
    // Desktop's seal (stood in by the page path's code: Desktop runs the same module).
    const seal = vi.fn(async (req: { link: string; form: string; values: Record<string, string> }) => ({
      ok: true as const,
      sealed: await sealInline("page", req.link, req.form, req.values),
      fingerprint: node.fingerprint,
    }));
    const host: SealHost = { axeDesktop: { seal }, isSecureContext: false };
    const sealed = await sealInline("desktop", link, FORM, { secret: "code-42", empty: "" }, node.fingerprint, host);
    expect(seal).toHaveBeenCalledWith({ link, form: FORM, values: { secret: "code-42" } });
    expect(await node.open(sealed, FORM)).toEqual({ secret: "code-42" });

    const refused: SealHost = { axeDesktop: { seal: async () => ({ ok: false as const, error: "this form expired" }) } };
    await expect(sealInline("desktop", link, FORM, { secret: "k" }, null, refused)).rejects.toThrow(/expired/);
    const wrongKey: SealHost = { axeDesktop: { seal: async () => ({ ok: true as const, sealed: `sealed.v1.${FORM}.x`, fingerprint: "SHA256:0000" }) } };
    await expect(sealInline("desktop", link, FORM, { secret: "k" }, node.fingerprint, wrongKey)).rejects.toThrow(/not the node's/);
    const wrongForm: SealHost = { axeDesktop: { seal: async () => ({ ok: true as const, sealed: "sealed.v1.ffff.x", fingerprint: node.fingerprint }) } };
    await expect(sealInline("desktop", link, FORM, { secret: "k" }, node.fingerprint, wrongForm)).rejects.toThrow(/not for this form/);
    await expect(sealInline("desktop", link, FORM, { secret: "k" }, null, {})).rejects.toThrow(/not available/);
  });
});
