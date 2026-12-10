import { describe, expect, it } from "vitest";
import { heldWake } from "./bots";

// A wake the bot's limited primary runtime holds (task 3126).
describe("heldWake", () => {
  const hold = { until: "2026-12-11T09:00:00Z", why: "runtime limited" };
  it("holds a wake due before the limit ends", () => {
    expect(heldWake({ next_wake: "2026-12-09T02:25:42Z", wake_hold: hold })).toEqual(hold);
  });
  it("leaves a wake due after the limit ends", () => {
    expect(heldWake({ next_wake: "2026-12-12T00:00:00Z", wake_hold: hold })).toBeNull();
  });
  it("holds any wake when the limit has no end", () => {
    const credit = { until: null, why: "runtime out of credit" };
    expect(heldWake({ next_wake: "2030-01-01T00:00:00Z", wake_hold: credit })).toEqual(credit);
  });
  it("needs a hold and a wake", () => {
    expect(heldWake({ next_wake: "2026-12-09T02:25:42Z" })).toBeNull();
    expect(heldWake({ next_wake: null, wake_hold: hold })).toBeNull();
  });
});
