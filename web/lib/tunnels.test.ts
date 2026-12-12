import { describe, expect, it } from "vitest";
import {
  accessText,
  bytesText,
  durationText,
  expiryText,
  hostText,
  isOff,
  openTunnels,
  ownerText,
  requestText,
  serviceName,
  targetText,
  type TunnelView,
} from "./tunnels";

const NOW = Date.parse("2026-12-07T12:00:00Z") / 1000;
const at = (secs: number) => new Date((NOW + secs) * 1000).toISOString().replace(/\.000Z$/, "Z");

function tunnel(p: Partial<TunnelView> = {}): TunnelView {
  return {
    id: "abc123defg",
    name: "vite",
    owner: "bot:ops",
    node: "vm",
    target: "http://127.0.0.1:5173",
    host_header: "target",
    visibility: "private",
    expires_at: at(3 * 3600),
    created_by: "bot:ops",
    created_at: at(-60),
    closed_at: null,
    state: "open",
    bytes_in: 2048,
    bytes_out: 3 * 1024 * 1024,
    url: "https://t-abc123defg.axe.lan/",
    ...p,
  };
}

describe("tunnels", () => {
  it("lists a bot's open tunnels by name", () => {
    const rows = [
      tunnel({ id: "b", name: "web" }),
      tunnel({ id: "a", name: "api" }),
      tunnel({ id: "c", state: "closed" }),
      tunnel({ id: "d", owner: "task:12" }),
    ];
    expect(openTunnels(rows, "bot:ops").map((t) => t.id)).toEqual(["a", "b"]);
    expect(openTunnels(rows).map((t) => t.id)).toEqual(["a", "d", "b"]);
  });

  it("filters by name, id, owner, target and service", () => {
    const rows = [
      tunnel({ id: "b", name: "web", service: "site" }),
      tunnel({ id: "a", name: "api", owner: "task:12", target: "http://devbox:8080" }),
    ];
    const ids = (q: string) => openTunnels(rows, undefined, q).map((t) => t.id);
    expect(ids("web")).toEqual(["b"]);
    expect(ids("site")).toEqual(["b"]);
    expect(ids("task #12")).toEqual(["a"]);
    expect(ids("devbox")).toEqual(["a"]);
    expect(ids("")).toEqual(["a", "b"]);
    expect(ids("nothing")).toEqual([]);
  });

  it("reads an access log line", () => {
    const r = {
      at: at(0),
      method: "GET",
      path: "/app.js",
      status: 200,
      bytes_in: 0,
      bytes_out: 10,
      duration_ms: 85,
      who: "owner",
      client_ip: "10.0.0.2",
      websocket: false,
    };
    expect(requestText(r)).toBe("GET /app.js");
    expect(requestText({ ...r, websocket: true })).toBe("WS /app.js");
    expect(durationText(85)).toBe("85 ms");
    expect(durationText(2400)).toBe("2.4 s");
    expect(durationText(180_000)).toBe("3m");
    expect(hostText(tunnel())).toBe("t-abc123defg.axe.lan");
  });

  it("reads owner, target, expiry, access and bytes", () => {
    expect(ownerText("bot:ops")).toBe("bot ops");
    expect(ownerText("task:12")).toBe("task #12");
    expect(targetText(tunnel())).toBe("127.0.0.1:5173");
    expect(expiryText(tunnel(), NOW)).toBe("in 3h");
    expect(expiryText(tunnel({ expires_at: at(-1) }), NOW)).toBe("expired");
    expect(expiryText(tunnel({ service: "web" }), NOW)).toBe("with service");
    expect([serviceName(tunnel({ service: "web" })), serviceName(tunnel({ service: "ops/web" })), serviceName(tunnel())]).toEqual([
      "web",
      "web",
      "",
    ]);
    expect(accessText(tunnel(), NOW)).toBe("No requests today");
    expect(accessText(tunnel({ access: { requests: 0 } }), NOW)).toBe("No requests today");
    expect(accessText(tunnel({ access: { requests: 1, last_at: at(-300), last_status: 200 } }), NOW)).toBe(
      "1 request · last 5m ago",
    );
    expect(accessText(tunnel({ access: { requests: 42, last_at: at(-30) } }), NOW)).toBe(
      "42 requests · last 30s ago",
    );
    expect(bytesText(tunnel())).toBe("3.0 MiB out · 2.0 KiB in");
  });

  it("knows tunnels are off from a 404", () => {
    expect(isOff(Object.assign(Error("HTTP 404"), { status: 404 }))).toBe(true);
    expect(isOff(Object.assign(Error("HTTP 500"), { status: 500 }))).toBe(false);
    expect(isOff(Error("network"))).toBe(false);
  });
});
