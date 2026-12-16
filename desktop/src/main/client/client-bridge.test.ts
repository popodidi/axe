/**
 * ClientBridge's bot list (`GET /api/bots`) for onboarding State (d): the
 * request carries the token and the protocol header, and only well-formed
 * bots reach the renderer.
 */
import { describe, expect, it } from "vitest";
import { ClientBridge } from "./client-bridge";

function bridge(reply: () => Response) {
  const seen: { url: string; method?: string; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: init.method, headers: init.headers as Record<string, string> });
    return reply();
  }) as unknown as typeof globalThis.fetch;
  const b = new ClientBridge({ serverUrl: "https://axe.example.com", bearerToken: "t" }, { fetch, openWs: () => { throw new Error("no socket"); } });
  return { b, seen };
}

describe("ClientBridge.listBots", () => {
  it("reads GET /api/bots", async () => {
    const { b, seen } = bridge(() => Response.json([{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }, { bad: 1 }]));
    expect(await b.listBots()).toEqual({ ok: true, value: [{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "https://axe.example.com/api/bots", method: "GET" });
    expect(seen[0].headers.authorization).toBe("Bearer t");
    expect(seen[0].headers["x-axe-protocol"]).toBe("2");
  });

  it("keeps the server's error", async () => {
    const { b } = bridge(() => Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await b.listBots()).toEqual({ ok: false, status: 403, error: "forbidden" });
  });
});
