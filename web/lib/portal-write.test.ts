import { describe, expect, it } from "vitest";
import { errorText, readError } from "./portal-write";

const http = (status: number, msg: string) => Object.assign(Error(msg), { status });

describe("errorText", () => {
  it("turns transport failures into a cause and a next step", () => {
    expect(errorText(new TypeError("Failed to fetch"))).toBe(
      "Could not reach the server. Check the connection, then try again.",
    );
    expect(errorText(new TypeError("Load failed"))).toMatch(/^Could not reach the server/);
    expect(errorText(new DOMException("signal timed out", "TimeoutError"))).toMatch(/^No answer from the server/);
    expect(errorText(new SyntaxError("Unexpected token n in JSON at position 1"))).toBe(
      "The server's reply could not be read. Reload to see whether the change applied.",
    );
  });

  it("keeps the server's message and status code", () => {
    expect(errorText(http(409, "HTTP 409: conflict"))).toBe("Conflict (HTTP 409). Reload to see the current state.");
    expect(errorText(http(500, "HTTP 500: internal"))).toBe(
      "The server failed: internal (HTTP 500). Try again in a moment.",
    );
    expect(errorText(http(500, "HTTP 500"))).toBe("The server failed (HTTP 500). Try again in a moment.");
    expect(errorText(http(403, "HTTP 403: owner only."))).toBe("Not allowed: owner only (HTTP 403).");
    expect(errorText(http(401, "HTTP 401"))).toBe(
      "Your sign-in has ended (HTTP 401). Reload the page to sign in again.",
    );
    expect(errorText(http(400, "HTTP 400: label is too long"))).toBe("Label is too long (HTTP 400).");
  });

  it("never shows the Error: prefix or a JS exception name", () => {
    expect(errorText(Error("no runtime named x"))).toBe("No runtime named x.");
    for (const e of [new TypeError("Failed to fetch"), new SyntaxError("bad"), http(502, "HTTP 502")])
      expect(errorText(e)).not.toMatch(/TypeError|SyntaxError|Failed to fetch|JSON|^Error/);
  });
});

describe("readError", () => {
  it("is the cause alone, for alerts that say they retry", () => {
    expect(readError(new TypeError("Failed to fetch"))).toBe("Could not reach the server");
    expect(readError(http(503, "HTTP 503"))).toBe("The server failed (HTTP 503)");
  });
});
