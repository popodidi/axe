"use client";
// The portal's change feed (rules R3 and R4, docs/user/guides/development.md):
// every live read says which topics it shows and reads again only when the
// server says one of them changed, at most once a second. No view has a timer
// of its own; while the stream is down one `poll()` stands in for it.
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { poll } from "@axe-os/ui";
import { shareStream, type StreamStatus } from "./shared-stream";
import { paceFor, type Topics } from "./topics";

type Reader = { topics: () => Topics; read: () => void; last: number; due: number; timer?: ReturnType<typeof setTimeout> };

export class Feed {
  private status: StreamStatus = "connecting";
  private readonly readers = new Set<Reader>();
  private readonly watchers = new Set<() => void>();

  /** Follows `base`'s change stream until the returned stop. */
  follow(base: string): () => void {
    const stopStream = shareStream(base + "/api/stream", (topics) => this.changed(topics), (s) => this.set(s));
    const stopPoll = poll({ up: () => this.status !== "reconnecting", read: () => this.changed(["*"]) });
    return () => {
      stopStream();
      stopPoll();
    };
  }

  /** The server says `topics` changed. */
  changed(topics: readonly string[]) {
    for (const r of this.readers) {
      const pace = paceFor(r.topics(), topics);
      if (pace !== null) this.plan(r, pace);
    }
  }

  /** Every live read, now: the Refresh button, or a write that moves many. */
  refresh() {
    for (const r of this.readers) this.plan(r, -Infinity);
  }

  /** Reads now, or `pace` ms after the last read; one read waits at most. */
  private plan(r: Reader, pace: number) {
    const at = Math.max(Date.now(), r.last + pace);
    if (r.timer !== undefined) {
      if (r.due <= at) return;
      clearTimeout(r.timer);
    }
    r.due = at;
    const run = () => {
      r.timer = undefined;
      r.last = Date.now();
      r.read();
    };
    if (at <= Date.now()) run();
    else r.timer = setTimeout(run, at - Date.now());
  }

  /**
   * Calls `read` when a topic of `topics` changed, until the returned stop.
   * The caller reads once itself, now.
   */
  subscribe(topics: () => Topics, read: () => void): () => void {
    const r: Reader = { topics, read, last: Date.now(), due: 0 };
    this.readers.add(r);
    return () => {
      this.readers.delete(r);
      clearTimeout(r.timer);
    };
  }

  current = (): StreamStatus => this.status;
  watch = (f: () => void) => {
    this.watchers.add(f);
    return () => void this.watchers.delete(f);
  };
  private set(s: StreamStatus) {
    this.status = s;
    this.watchers.forEach((f) => f());
  }
}

// Outside a provider (a component on its own) nothing changes.
const Context = createContext(new Feed());

export function FeedProvider({ base, children }: { base: string; children: ReactNode }) {
  const [feed] = useState(() => new Feed());
  // Child effects run first: the first reads are out before the stream opens.
  useEffect(() => feed.follow(base), [feed, base]);
  return <Context value={feed}>{children}</Context>;
}

export const useFeed = () => useContext(Context);

const connecting = (): StreamStatus => "connecting";
/** How the stream stands: "live" while changes arrive. */
export function useFeedStatus(): StreamStatus {
  const feed = useFeed();
  return useSyncExternalStore(feed.watch, feed.current, connecting);
}
