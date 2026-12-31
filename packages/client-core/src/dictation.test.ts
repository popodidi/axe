import { expect, test } from "vitest";
import { gapBetween, insertHeard } from "./dictation";

test("heard words stand apart from what was typed around them", () => {
  expect(insertHeard("", "Hello")).toEqual({ text: "Hello", start: 0, end: 5 });
  expect(insertHeard("Oh", "hello", "you")).toEqual({ text: "Oh hello you", start: 3, end: 8 });
  expect(insertHeard("Oh ", "hello", ", you")).toEqual({ text: "Oh hello, you", start: 3, end: 8 });
  expect(insertHeard("Oh\n", "hello", " you").text).toBe("Oh\nhello you");
  expect(insertHeard("Oh", "", "you")).toEqual({ text: "Ohyou", start: 2, end: 2 });
});

test("Chinese and Japanese take no space between them, and one beside other words", () => {
  expect([gapBetween("你好", "再见"), gapBetween("你好。", "再见"), gapBetween("Hello", "你好"), gapBetween("안녕", "하세요")]).toEqual(["", "", " ", " "]);
});
