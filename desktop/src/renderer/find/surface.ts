/**
 * What find (⌘F) needs from whatever it searches. The field, the keys and the
 * remembered words are the same everywhere (`find.ts`, `find-bar.tsx`); a
 * surface only says how its own content is searched:
 *
 * - `page-find.ts`: anything the app draws itself (docs, tasks, widgets);
 * - `view-find.ts`: native views (web pages, generated widgets);
 * - `terminal-find.ts`: a terminal's screen and scrollback;
 * - `HtmlFind` (`@axe-os/ui`): a stored HTML page, searched inside its frame;
 * - `chat-find.ts`: a chat's or a thread's messages, from the newest back.
 *
 * To make something findable, give its header a `useFind` and its content a
 * `useFindSource`. Without a source ⌘F opens nothing there.
 */

/** `current` counts from 1. No matches: both 0. `recent`: older messages could not be searched. */
export type FindCount = { current: number; total: number; recent?: boolean };

export type FindSurface = {
  /** Searches for `query` from where the reader is, and shows the first match. Never blank: see `clear`. */
  search(query: string): void;
  /** To the next or the previous match, past the end to the other one. */
  step(direction: 1 | -1): void;
  /** The field is empty: nothing is marked. */
  clear(): void;
  /** Find is over: every mark goes, the place stays. `focus`: the keyboard was in the field, take it back. */
  close(focus: boolean): void;
};

/** Starts a search; `report` takes each new count, null while it is not known. */
export type FindSource = {
  (report: (count: FindCount | null) => void): FindSurface;
  /** Find opens here only with words that were typed here, not with the last ones of the pane: a stored page sees them. */
  ownWords?: boolean;
};
