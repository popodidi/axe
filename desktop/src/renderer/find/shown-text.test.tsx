// @vitest-environment jsdom
/**
 * What find (⌘F) reads of a message in the page: the words in shown-text.json,
 * which the server's reading of the same messages is held to as well
 * (crates/axe-core/src/shown_text.rs).
 */
import { expect, it } from "vitest";
import { MockApi } from "../../test/mock-api";
import { eventually, mountApp } from "../../test/render";
import { NOT_TEXT, TEXT } from "./chat-find";
import samples from "./shown-text.json";
import { foldQuery, TextIndex } from "./text-index";

type Sample = { name: string; kind?: string; text: string; refs?: unknown[]; attachments?: unknown[]; flags?: Record<string, unknown>; counts: Record<string, number> };

it.each(samples as unknown as Sample[])("$name", async (s) => {
  const api = new MockApi();
  const m = api.say(1, "bot:cos", s.text, { refs: s.refs ?? [], attachments: s.attachments ?? [], flags: s.flags ?? {}, kind: s.kind ?? "text" } as never);
  mountApp(api);
  const article = () => document.querySelector(`article[data-message-id="${m.id}"]`);
  await eventually(() => expect(article()).toBeTruthy());
  const index = new TextIndex(article()!.querySelectorAll(TEXT), NOT_TEXT);
  expect(Object.fromEntries(Object.keys(s.counts).map((q) => [q, index.find(foldQuery(q)).length])), JSON.stringify(index.text)).toEqual(s.counts);
});
