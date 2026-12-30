import { describe, expect, it } from "vitest";
import { Steady } from "./steady";

describe("live text that stays put", () => {
  const run = (...texts: string[]) => {
    const s = new Steady();
    return texts.map((t) => s.next("", t));
  };

  it("grows at once", () => {
    expect(run("Send", "Send the", "Send the report")).toEqual(["Send", "Send the", "Send the report"]);
  });

  it("replaces a shown word only when two results in a row agree", () => {
    // It changed its mind and back: nothing moved.
    expect(run("send the port", "send the report now", "send the port now")).toEqual(["send the port", "send the port", "send the port now"]);
    expect(run("send the port", "send the report", "send the report now")).toEqual(["send the port", "send the port", "send the report now"]);
    // Two different doubts are no agreement.
    expect(run("a b", "a c", "a d", "a d")).toEqual(["a b", "a b", "a b", "a d"]);
  });

  it("takes words away only when two results in a row leave them out", () => {
    expect(run("one two three", "one two", "one two three")).toEqual(["one two three", "one two three", "one two three"]);
    expect(run("one two three", "one two", "one two")).toEqual(["one two three", "one two three", "one two"]);
  });

  it("keeps capitals and punctuation until the sentence is fixed", () => {
    expect(run("So we go", "So, we go.", "so we Go on")).toEqual(["So we go", "So we go", "So we go on"]);
  });

  it("starts again with each fixed sentence", () => {
    const s = new Steady();
    s.next("", "one two");
    expect(s.next("One, two.", "")).toBe("");
    expect(s.next("One, two.", "three")).toBe("three");
  });

  it("compares text without letters as it is", () => {
    expect(run("5 % — ok", "5 % — ok then")).toEqual(["5 % — ok", "5 % — ok then"]);
  });
});
