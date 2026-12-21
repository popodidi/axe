/**
 * The Control Plane's sealing bridge in Main (task 4269): only a pane's main
 * frame on the connected server's Control Plane gets an answer; the values
 * are sealed with Desktop's sealing code to the key the node signed the form
 * with, and the node opens them; a forged, foreign or expired link, a bad
 * value or an unsupported field is refused with a reason, never thrown.
 */
import { describe, expect, it } from "vitest";
import type { Field } from "@axe/sealed-form";
import { MockNode } from "../test/mock-node";
import { PANE_SEAL, PANE_SEAL_ALLOWED } from "../shared/pane-seal";
import { paneSeal, parseSealRequest, registerPaneSeal, sealAllowed, type PaneSender } from "./pane-seal";

const FORM = "0123456789abcdef0123456789abcdef";
const SERVER = "http://axe.lan";
const PANE: PaneSender = { frameUrl: "http://axe.lan/runtimes", mainFrame: true, pane: true };
const SECRET: Field[] = [{ name: "secret", label: "API key", type: "secret", required: true }];
const CUSTOM: Field[] = [{ name: "base_url", label: "base URL", type: "text", required: true }, ...SECRET];

describe("pane seal", () => {
  it("allows only a pane's main frame on the server's Control Plane origin", () => {
    expect(sealAllowed(PANE, SERVER)).toBe(true);
    expect(sealAllowed({ ...PANE, frameUrl: "http://axe.lan:80/x" }, SERVER)).toBe(true);
    expect(sealAllowed({ ...PANE, pane: false }, SERVER)).toBe(false);
    expect(sealAllowed({ ...PANE, mainFrame: false }, SERVER)).toBe(false);
    expect(sealAllowed({ ...PANE, frameUrl: "http://evil.example/" }, SERVER)).toBe(false);
    expect(sealAllowed({ ...PANE, frameUrl: "https://axe.lan/" }, SERVER)).toBe(false);
    expect(sealAllowed({ ...PANE, frameUrl: "http://t-7a2.axe.lan/" }, SERVER)).toBe(false);
    expect(sealAllowed({ ...PANE, frameUrl: null }, SERVER)).toBe(false);
    expect(sealAllowed(PANE, "")).toBe(false);
  });

  it("seals a runtime login's values so the node opens them", async () => {
    const node = await MockNode.create();
    const expiresAt = Date.now() + 600_000;
    const link = await node.link(FORM, CUSTOM, { expiresAt, target: { kind: "runtime", runtime: "opencode-1" } });
    const r = await paneSeal({ link, form: FORM, values: { base_url: "https://llm.example/v1", secret: "sk-123" } }, PANE, SERVER);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sealed.startsWith(`sealed.v1.${FORM}.`)).toBe(true);
    expect(r.sealed).not.toContain("sk-123");
    expect(r.fingerprint).toMatch(/^SHA256:[0-9a-f]{4}( [0-9a-f]{4}){7}$/);
    const expires = new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(await node.open(r.sealed, { form: FORM, expires })).toEqual({ base_url: "https://llm.example/v1", secret: "sk-123" });
  });

  it("refuses other senders, forged, foreign or expired links, bad values and file fields", async () => {
    const node = await MockNode.create();
    const expiresAt = Date.now() + 600_000;
    const link = await node.link(FORM, SECRET, { expiresAt });
    const ok = { link, form: FORM, values: { secret: "sk-1" } };
    const err = async (req: unknown, from = PANE, now?: number) => {
      const r = await paneSeal(req, from, SERVER, now);
      expect(r.ok).toBe(false);
      return r.ok ? "" : r.error;
    };
    expect(await err(ok, { ...PANE, frameUrl: "https://evil.example/" })).toMatch(/Control Plane/);
    expect(await err({ ...ok, link: await node.link(FORM, SECRET, { expiresAt, forge: true }) })).toMatch(/signature/);
    expect(await err({ ...ok, form: "f".repeat(32) })).toMatch(/not the one/);
    expect(await err(ok, PANE, expiresAt + 1)).toMatch(/expired/);
    expect(await err({ ...ok, values: {} })).toMatch(/required/);
    expect(await err({ ...ok, values: { secret: "a\nb" } })).toMatch(/line/);
    expect(await err({ ...ok, link: await node.link(FORM, [{ name: "f", type: "file" }], { expiresAt }) })).toMatch(/does not seal/);
    expect(await err("x")).toMatch(/expected/);
    expect(await err({ ...ok, link: "not a url" })).toMatch(/malformed/);
  });

  it("checks the request's shape before anything", () => {
    const req = { link: "https://x/#f=a.b", form: FORM, values: { secret: "s" } };
    expect(parseSealRequest(req)).toEqual(req);
    expect(() => parseSealRequest({ ...req, form: "nope" })).toThrow(/form id/);
    expect(() => parseSealRequest({ ...req, link: 1 })).toThrow(/link/);
    expect(() => parseSealRequest({ ...req, link: "x".repeat(20_000) })).toThrow(/link/);
    expect(() => parseSealRequest({ ...req, values: { Secret: "s" } })).toThrow(/value/);
    expect(() => parseSealRequest({ ...req, values: { secret: 1 } })).toThrow(/value/);
    expect(() => parseSealRequest({ ...req, values: { secret: "x".repeat(9000) } })).toThrow(/value/);
    expect(() => parseSealRequest({ ...req, values: Object.fromEntries([..."abcdefghi"].map((c) => [c, "v"])) })).toThrow(/too many/);
    expect(() => parseSealRequest({ ...req, values: [] })).toThrow(/values/);
  });

  it("registers both channels and reads the sender from the IPC event", async () => {
    const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    const pane = {};
    registerPaneSeal(
      { handle: (ch, fn) => void handlers.set(ch, fn as (e: unknown, ...a: unknown[]) => unknown) },
      { isPane: (s) => s === pane, getServerUrl: () => SERVER },
    );
    const allowed = handlers.get(PANE_SEAL_ALLOWED)!;
    expect(allowed({ sender: pane, senderFrame: { url: "http://axe.lan/", parent: null } })).toBe(true);
    expect(allowed({ sender: pane, senderFrame: { url: "http://axe.lan/", parent: {} } })).toBe(false);
    expect(allowed({ sender: {}, senderFrame: { url: "http://axe.lan/", parent: null } })).toBe(false);
    expect(allowed({ sender: pane, senderFrame: null })).toBe(false);
    const node = await MockNode.create();
    const link = await node.link(FORM, SECRET, { expiresAt: Date.now() + 600_000 });
    const r = (await handlers.get(PANE_SEAL)!({ sender: pane, senderFrame: { url: "http://axe.lan/" } }, { link, form: FORM, values: { secret: "k" } })) as { ok: boolean };
    expect(r.ok).toBe(true);
    const refused = (await handlers.get(PANE_SEAL)!({ sender: {}, senderFrame: { url: "http://axe.lan/" } }, { link, form: FORM, values: { secret: "k" } })) as { ok: boolean };
    expect(refused.ok).toBe(false);
  });
});
