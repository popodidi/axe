/**
 * The pairing-code trade (`POST /api/tokens/pairing/redeem`): the key on
 * 201, and each refusal as a message that says what happened.
 */
import { describe, expect, it } from "vitest";
import { PairingError, redeemPairing } from "./pairing";

const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;

describe("redeemPairing", () => {
  it("posts the code and label with no credential and returns the key", async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      sent = { url, init };
      return new Response(JSON.stringify({ token: { id: 7 }, secret: "axe_k_KEY" }), { status: 201 });
    }) as unknown as typeof fetch;
    expect(await redeemPairing("https://axe.example.com", "axe_p_CODE", "Axe Desktop (mac)", f)).toBe("axe_k_KEY");
    expect(sent!.url).toBe("https://axe.example.com/api/tokens/pairing/redeem");
    expect(sent!.init.method).toBe("POST");
    expect(JSON.parse(sent!.init.body as string)).toEqual({ code: "axe_p_CODE", label: "Axe Desktop (mac)" });
    expect(Object.keys(sent!.init.headers as Record<string, string>).map((h) => h.toLowerCase())).not.toContain("authorization");
  });

  it.each([
    [400, {}, 400, "This pairing link was already used or has expired"],
    [404, {}, 404, "axe.example.com cannot pair Desktop by link yet (an older axe)"],
    [429, { "retry-after": "42" }, 429, "Too many pairing attempts on axe.example.com: try again in 42 s"],
    [500, {}, 502, "axe.example.com answered HTTP 500"],
  ])("HTTP %i is a refusal the dialog can show", async (status, headers, want, message) => {
    const e = await redeemPairing("https://axe.example.com", "c", "l", answer(status, { error: "x" }, headers)).catch((e: unknown) => e);
    expect(e).toBeInstanceOf(PairingError);
    expect(e).toMatchObject({ status: want, message });
  });

  it("an unreachable server says why", async () => {
    const f = (async () => Promise.reject(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }))) as unknown as typeof fetch;
    await expect(redeemPairing("https://axe.example.com", "c", "l", f)).rejects.toMatchObject({ status: 502, message: "Can't reach axe.example.com (ECONNREFUSED)" });
  });
});
