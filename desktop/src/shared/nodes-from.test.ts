import { expect, it } from "vitest";
import { nodesFrom } from "./api-types";

it("knows the computer that asked, and what each node says of shells", () => {
  const node = (name: string, more: object = {}) => ({ name, state: "active", connected: true, ...more });
  const nodes = nodesFrom([node("mine", { machine_id: "m1", sessions: { tcp: true, shell: false } }), node("other", { machine_id: "m2", sessions: { shell: true } }), node("old", { sessions: null }), node("server-before")], "m1");
  expect(nodes.map((n) => [n.name, n.here, n.shell])).toEqual([["mine", true, false], ["other", undefined, true], ["old", undefined, null], ["server-before", undefined, undefined]]);
  // A computer that does not know its own id is none of them.
  expect(nodesFrom([node("none", { machine_id: null })]).some((n) => n.here)).toBe(false);
});
