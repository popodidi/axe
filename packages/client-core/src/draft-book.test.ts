import { expect, it } from "vitest";
import { DraftBook, draftKey, sendKeyFor } from "./draft-book";

const timers = { setTimeout: (fn: () => void) => fn, clearTimeout: () => {} };
const at = (place: string, chat = 1) => draftKey(place, "owner", chat);

it("is there again after a restart, per place and chat", () => {
  let disk: string | null = null;
  const book = new DraftBook(disk, (s) => void (disk = s), timers);
  book.set(at("a"), "one");
  book.set(at("a", 2), "two");
  book.set(at("b"), "other server");
  expect(disk).toBeNull();
  book.flush();
  const again = new DraftBook(disk, (s) => void (disk = s), timers);
  expect([again.get(at("a")), again.get(at("a", 2)), again.get(at("b"))]).toEqual(["one", "two", "other server"]);
  again.drop("a");
  const last = new DraftBook(disk, () => {}, timers);
  expect([last.get(at("a")), last.get(at("a", 2)), last.get(at("b"))]).toEqual(["", "", "other server"]);
});

it("starts empty from an unreadable book", () => {
  expect(new DraftBook("{oops", () => {}, timers).get(at("a"))).toBe("");
});

it("keeps a send's key until its text, reply or files change", () => {
  let n = 0;
  const key = () => `k${++n}`;
  const first = sendKeyFor(null, "hi", undefined, "", key);
  expect(sendKeyFor(first, "hi", undefined, "", key)).toBe(first);
  expect([sendKeyFor(first, "hi!", undefined, "", key).key, sendKeyFor(first, "hi", 4, "", key).key, sendKeyFor(first, "hi", undefined, "f", key).key]).toEqual(["k2", "k3", "k4"]);
});
