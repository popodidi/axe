/**
 * Find in a chat or a thread: its whole history, from the newest match back.
 *
 * - The messages in the page are searched there, in what they show, so what is
 *   counted is what is marked.
 * - The older ones are searched by the server (`GET /api/chats/{id}/find`),
 *   which reads a message as the page would show it (shown_text.rs;
 *   `shown-text.json` holds both to it) and answers with ids and counts only.
 *   Once a message is loaded, the page's own count replaces the server's, so
 *   the two never disagree about a match that can be seen.
 *
 * The current match is a message and the place in it. Messages that arrive,
 * change or go move the numbers, never the match or the page.
 */
import { Painter, reveal } from "./marks";
import type { FindSource, FindSurface } from "./surface";
import { foldQuery, TextIndex } from "./text-index";

/** The searched text of a message: `data-find-text`, without these parts of it (`sup`: a footnote's number). */
export const TEXT = "[data-find-text]";
export const NOT_TEXT = "[data-find-skip], [data-math], [data-mermaid], sup";

/** Letters come faster than this: ask the server once they pause. */
const ASK_MS = 200;
/** The page changes in bursts: read it once they pause. */
const CHANGED_MS = 120;
/** Words still being typed do not open every long message on the way. */
const OPEN_MS = 350;

/** Messages with matches, newest first, and where the next page starts. */
export type OlderMatches = { matches: { id: number; count: number }[]; next: number | null };

/** The list of messages, as find needs it. */
export type ChatLane = {
  /** What scrolls. */
  box(): HTMLElement | null;
  /** The first message when it is of another chat: a thread's root. */
  root(): number | null;
  /** Every message of the chat is in the page. */
  whole(): boolean;
  /** Asks the server for the matches older than message `before`. Null: it cannot tell. */
  older: ((query: string, before: number | undefined) => Promise<OlderMatches | null>) | null;
  /** Loads the messages back to `id` and puts them in the page. False: there is no such message. */
  bring(id: number): Promise<boolean>;
  /** Opens a collapsed message, at once. */
  expand(id: number): void;
  /** While a match is current, nothing else moves the page. */
  hold(on: boolean): void;
};

/** A message with matches; `text` when it is in the page. */
type Hit = { id: number; count: number; text?: { index: TextIndex; at: number[] } };

/** The place in `hits` (oldest first) of the first one from message `id` on. */
function from(hits: Hit[], id: number): number {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hits[mid].id < id) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function chatFind(lane: ChatLane): FindSource {
  return (report): FindSurface => {
    let query = "";
    /** What the server is asked: the words as typed. */
    let words = "";
    const read = new Map<Element, TextIndex>();
    let hits: Hit[] = [];
    /** The current match: match `nth` of message `id`, from its top. */
    let current: { id: number; nth: number } | null = null;
    /** The server's counts, for messages before `below`. */
    let older = new Map<number, number>();
    let below = Infinity;
    /** `asking`: more may come. `failed`: the server did not say. */
    let state: "none" | "asking" | "done" | "failed" = "none";
    let asked = 0;
    /** Enter was pressed at the oldest match known so far. */
    let onward = false;
    /** The match on its way into the page, and the way there. `within`: Enter went on inside its message since. */
    let coming: { direction: 1 | -1; within: boolean } | null = null;
    let moves = 0;
    /** The page changed since it was read. */
    let dirty = false;
    const timers: Record<"read" | "ask" | "open", ReturnType<typeof setTimeout> | undefined> = { read: undefined, ask: undefined, open: undefined };

    /** The matches in the page, in its order, for the marks. */
    let shown: { hit: Hit; nth: number }[] = [];
    const paint = new Painter((i) => {
      const m = shown[i];
      return m?.hit.text?.index.range(m.hit.text.at[m.nth], query.length) ?? null;
    });
    const mark = () => {
      const now = current;
      paint.all(shown.length, now ? shown.findIndex((m) => m.hit.id === now.id && m.nth === now.nth) : -1);
    };

    const articles = () => [...(lane.box()?.querySelectorAll<HTMLElement>("article[data-message-id]") ?? [])];
    const idOf = (el: HTMLElement) => Number(el.dataset.messageId);
    const articleOf = (id: number) => lane.box()?.querySelector<HTMLElement>(`article[data-message-id="${id}"]`) ?? null;

    /** The matches as they are now. The page speaks for every message from its oldest on. */
    const tally = () => {
      const page = articles();
      const root = lane.root();
      const oldest = page.map(idOf).find((id) => id !== root) ?? Infinity;
      const inPage: Hit[] = [];
      for (const el of page) {
        let index = read.get(el);
        if (!index) read.set(el, (index = new TextIndex(el.querySelectorAll(TEXT), NOT_TEXT)));
        const at = index.find(query);
        if (at.length) inPage.push({ id: idOf(el), count: at.length, text: { index, at } });
      }
      const before: Hit[] = [];
      for (const [id, count] of older) if (id < oldest && count > 0) before.push({ id, count });
      hits = [...before, ...inPage].sort((a, b) => a.id - b.id);
      shown = inPage.flatMap((hit) => hit.text!.at.map((_, nth) => ({ hit, nth })));
      return oldest;
    };

    /** The hit the current match is in, when it is still there. */
    const place = () => {
      if (!current) return -1;
      const i = from(hits, current.id);
      return hits[i]?.id === current.id ? i : -1;
    };

    const say = () => {
      const recent = state === "failed" || (!lane.older && !lane.whole());
      if (state === "asking") return report(null);
      const total = hits.reduce((n, h) => n + h.count, 0);
      const i = place();
      let at = 0;
      if (i >= 0) for (let j = hits.length - 1; j > i; j--) at += hits[j].count;
      report({ current: i < 0 ? Math.min(1, total) : at + hits[i].count - current!.nth, total, ...(recent && { recent }) });
    };

    const set = (to: { id: number; nth: number } | null) => {
      current = to;
      lane.hold(!!to);
    };

    /** Shows the current match, loading the messages up to it first. */
    const go = (direction: 1 | -1, typing: boolean, within = false) => {
      clearTimeout(timers.open);
      coming = null;
      const move = ++moves;
      if (!current) return;
      const { id } = current;
      const article = articleOf(id);
      if (!article) {
        coming = { direction, within };
        paint.current(-1);
        void lane.bring(id).then(
          (found) => {
            if (move !== moves) return;
            if (found) return arrived();
            // Deleted since: on to the next one.
            coming = null;
            older.delete(id);
            tally();
            pass(id, direction);
            say();
          },
          () => move === moves && (coming = null),
        );
        return;
      }
      if (article.querySelector("[data-collapsed]")) {
        if (typing) {
          timers.open = setTimeout(() => move === moves && go(direction, false), OPEN_MS);
          article.scrollIntoView?.({ block: "nearest" });
          return;
        }
        lane.expand(id);
      }
      const range = paint.solid;
      const box = lane.box();
      if (!range || !box) return;
      reveal(range, box);
      // Parts drawn only when seen get their real height now.
      requestAnimationFrame(() => move === moves && range === paint.solid && reveal(range, box));
    };

    /** Makes the next match after message `id` the current one. */
    const pass = (id: number, direction: 1 | -1) => {
      const i = from(hits, id);
      const to = direction > 0 ? hits[i - 1] : (hits[i]?.id === id ? hits[i + 1] : hits[i]);
      const hit = to ?? hits[hits.length - 1];
      if (!hit) return set(null);
      set({ id: hit.id, nth: direction > 0 || !to ? hit.count - 1 : 0 });
      mark();
      go(direction, false);
    };

    /** The match being loaded may be in the page now. */
    const arrived = () => {
      if (!coming || !current || !articleOf(current.id)) return;
      const { direction, within } = coming;
      const { id, nth } = current;
      coming = null;
      clearTimeout(timers.read);
      tally();
      const i = place();
      // The page shows no match where the server saw one.
      if (i < 0) pass(id, direction);
      else {
        const last = hits[i].count - 1;
        set({ id, nth: within ? Math.min(nth, last) : direction > 0 ? last : 0 });
        mark();
        go(direction, false);
      }
      say();
    };

    /** The newest match, once one is known. */
    const start = () => {
      const hit = hits[hits.length - 1];
      if (!hit) return;
      set({ id: hit.id, nth: hit.count - 1 });
      mark();
      go(1, true);
    };

    const step = (direction: 1 | -1) => {
      onward = false;
      const i = place();
      if (i < 0) return start();
      const nth = current!.nth - direction;
      let to: { id: number; nth: number } | null = nth >= 0 && nth < hits[i].count ? { id: hits[i].id, nth } : null;
      if (!to) {
        const next = hits[i - direction];
        if (next) to = { id: next.id, nth: direction > 0 ? next.count - 1 : 0 };
        else if (direction > 0) {
          if (state === "asking") {
            onward = true;
            return;
          }
          const newest = hits[hits.length - 1];
          to = { id: newest.id, nth: newest.count - 1 };
        }
        // Back past the newest goes to the oldest, but never loads the whole history for it.
        else if (state !== "asking" && hits[0].text) to = { id: hits[0].id, nth: 0 };
        else return;
      }
      const within = !!coming && to.id === current!.id;
      set(to);
      const now = to;
      paint.current(shown.findIndex((m) => m.hit.id === now.id && m.nth === now.nth));
      go(direction, false, within);
      say();
    };

    /** Asks the server about everything before message `oldest`, page by page. */
    const ask = (oldest: number) => {
      clearTimeout(timers.ask);
      const mine = ++asked;
      older = new Map();
      below = oldest;
      onward = false;
      if (!lane.older || lane.whole()) {
        state = "none";
        return;
      }
      state = "asking";
      const looking = lane.older;
      const next = async (before: number | undefined) => {
        const page = await looking(words, before).catch(() => null);
        if (mine !== asked) return;
        if (!page) state = "failed";
        else {
          for (const m of page.matches) older.set(m.id, m.count);
          if (page.next === null) state = "done";
        }
        tally();
        if (!current) start();
        else if (onward && (state !== "asking" || page?.matches.length)) {
          onward = false;
          step(1);
        }
        say();
        if (page && page.next !== null) void next(page.next);
      };
      timers.ask = setTimeout(() => void next(Number.isFinite(oldest) ? oldest : undefined), ASK_MS);
    };

    /** The page changed: the same match stays the current one, and nothing moves. */
    const changed = () => {
      dirty = false;
      clearTimeout(timers.read);
      if (coming) return arrived();
      const oldest = tally();
      // Loaded anew after a lost connection, the page can start later than what the server was asked.
      if (oldest > below || (state === "none" && lane.older && !lane.whole())) ask(oldest);
      const i = place();
      if (current && i >= 0) current.nth = Math.min(current.nth, hits[i].count - 1);
      else if (current && (current.id >= oldest || state !== "asking")) {
        // Its message has it no more: the one next to it, without going there.
        const above = hits[from(hits, current.id) - 1];
        const near = above ?? hits[0];
        set(near ? { id: near.id, nth: above ? near.count - 1 : 0 } : null);
      } else if (!current && hits.length) {
        const hit = hits[hits.length - 1];
        set({ id: hit.id, nth: hit.count - 1 });
      }
      mark();
      say();
    };

    const observer = new MutationObserver((records) => {
      for (const r of records) {
        const el = r.target instanceof Element ? r.target : r.target.parentElement;
        const article = el?.closest("article[data-message-id]");
        if (article) read.delete(article);
        else r.removedNodes.forEach((n) => n instanceof Element && read.delete(n));
      }
      if (!query) return;
      if (coming && current && articleOf(current.id)) return arrived();
      dirty = true;
      clearTimeout(timers.read);
      timers.read = setTimeout(changed, CHANGED_MS);
    });
    const el = lane.box();
    if (el) observer.observe(el, { subtree: true, childList: true, characterData: true });

    const reset = () => {
      Object.values(timers).forEach(clearTimeout);
      asked++;
      moves++;
      query = "";
      coming = null;
      hits = [];
      shown = [];
      older = new Map();
      set(null);
      paint.clear();
    };

    return {
      search(q) {
        const next = foldQuery(q);
        words = q;
        if (next === query) return say();
        reset();
        query = next;
        ask(tally());
        if (hits.length) start();
        else mark();
        say();
      },
      step(direction) {
        if (!query) return;
        if (dirty) changed();
        step(direction);
      },
      clear: reset,
      close() {
        reset();
        observer.disconnect();
      },
    };
  };
}
