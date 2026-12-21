/** The Local Network hint: only on a refused local connection, naming the app that asks. */
import { afterEach, describe, expect, it } from "vitest";
import { setLocalNetworkApp, withLocalNetworkHint } from "./local-network";

const HINT = "macOS refused a local network connection: allow Axe Edge in System Settings → Privacy & Security → Local Network";

describe("withLocalNetworkHint", () => {
  afterEach(() => setLocalNetworkApp("Axe"));

  it("adds what to do on a refused local connection, naming this app", () => {
    setLocalNetworkApp("Axe Edge");
    for (const reason of [
      "Can't reach 192.168.0.164 (net::ERR_ADDRESS_UNREACHABLE: EHOSTUNREACH: connect EHOSTUNREACH 192.168.0.164:80)",
      "Can't reach box.lan (net::ERR_ADDRESS_UNREACHABLE)",
      "error sending request: No route to host (os error 65)",
    ])
      expect(withLocalNetworkHint(reason)).toBe(`${reason}. ${HINT}`);
  });

  it("leaves other failures alone", () => {
    for (const reason of ["Can't reach a.example (ENOTFOUND: getaddrinfo ENOTFOUND a.example)", "box.lan stopped answering (net::ERR_CONNECTION_RESET)", "unauthorized"])
      expect(withLocalNetworkHint(reason)).toBe(reason);
  });
});
