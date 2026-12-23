/** The window's connection state: a pushed change beats an older first answer. */
import { describe, expect, it } from "vitest";
import type { ConnState } from "../shared/ipc";
import { INITIAL, watchConnection } from "./use-connection";

function setup() {
  let push: (s: ConnState) => void = () => {};
  let answer: (s: ConnState) => void = () => {};
  const seen: string[] = [];
  const stop = watchConnection(
    {
      getState: () => new Promise((ok) => (answer = ok)),
      onState: (cb) => {
        push = cb;
        return () => (push = () => {});
      },
    },
    (s) => seen.push(s.status),
  );
  return { seen, stop, push: (status: ConnState["status"]) => push({ ...INITIAL, status }), answer: async (status: ConnState["status"]) => answer({ ...INITIAL, status }) };
}

describe("watchConnection", () => {
  it("keeps a refusal pushed before the first answer arrives", async () => {
    const c = setup();
    c.push("server_too_old");
    await c.answer("connecting");
    expect(c.seen).toEqual(["server_too_old"]);
  });

  it("takes the first answer, then every change, until stopped", async () => {
    const c = setup();
    await c.answer("connecting");
    c.push("connected");
    c.stop();
    c.push("offline");
    expect(c.seen).toEqual(["connecting", "connected"]);
  });

  it("drops an answer that arrives after it stopped", async () => {
    const c = setup();
    c.stop();
    await c.answer("connected");
    expect(c.seen).toEqual([]);
  });
});
