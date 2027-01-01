import { describe, expect, it } from "vitest";
import { pairingFields } from "./pairing";

const pair = `axe_p_${"a".repeat(43)}`;
const link = `axe-desktop://connect?server=axe.example.com&pair=${pair}`;

describe("a pairing link", () => {
  it("leaves the decoded address for the app's typed-address check", () => {
    expect(pairingFields(`axe-desktop-edge://connect?pair=${pair}&server=http%3A%2F%2F010.0.0.1%3A8790`)).toEqual({ server: "http://010.0.0.1:8790", pair });
    expect(pairingFields(link)?.pair).toBe(pair);
    expect(pairingFields("axe-desktop://connect?server=office&code=ABCD")?.code).toBe("ABCD");
  });

  it("refuses an ambiguous link or a malformed code", () => {
    for (const bad of [
      link + "&%73erver=other", link + "&pair=" + pair, link + "#fragment", link + "x",
      link.replace("connect", "user@connect"), link.replace("connect", "connect/else"),
      link.replace("axe-desktop", "axe"), link.replace("axe.example.com", "%zz"),
      link.replace(pair, "axe_k_key"), link.replace(pair, "a".repeat(4096)),
    ]) expect(pairingFields(bad)).toBeNull();
  });
});
