/** What the search page lists: Desktop's ⌘K questions, order and words (client-core), over the phone's own hub. */
import { unchatted, type BotSummary } from "@axe-os/api-types";
import {
  CMDK_DEBOUNCE_MS,
  CMDK_PAGE,
  CMDK_WORDS,
  cmdkAsks,
  cmdkBundledWidgetItems,
  cmdkEmptyMessage,
  cmdkOverviewItems,
  cmdkResults,
  cmdkWebItem,
  cmdkWidgetItems,
  matchLeadingCmdkPrefix,
  typedWebUrl,
  type CmdkChats,
  type CmdkFilter,
  type CmdkResources,
  type CmdkResult,
} from "@axe-os/client-core";
import type { ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { router } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { act, useMadeWidgets, useSession, useView } from "./hooks";
import { shows } from "./links";

/** Typed text as a filter and the words after it: `task: calendar`. Any other word with a colon stays as it is. */
export function readTyped(text: string): { filter: CmdkFilter; rest: string } | null {
  return matchLeadingCmdkPrefix(text);
}

export const openSearch = () => router.navigate("/search");

type Asked = Extract<ViewSpec, { kind: "chats.search" | "search.resources" }>;

/**
 * The answer to one question. Typed words are asked once typing rests; the
 * last answer stays until the next one is here, and an answer to older words
 * never takes the place of a newer one: only the view asked last is read.
 * Without a connection a failed refresh does not empty what these words found.
 */
function useAnswer<S extends Asked>(spec: S | null, inSight: boolean, connected: boolean) {
  const key = spec && JSON.stringify(spec);
  const [rested, setRested] = useState(key);
  const wait = !!spec?.q;
  useEffect(() => {
    if (!wait) return setRested(key);
    const t = setTimeout(() => setRested(key), CMDK_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [key, wait]);
  const asked = wait ? rested : key;
  const view = useView(useMemo(() => asked && (JSON.parse(asked) as S), [asked]) || null, inSight);
  const [good, setGood] = useState<{ asked: string; view: ViewSnapshotFor<S> } | null>(null);
  if (view?.status === "ready" && view !== good?.view) setGood({ asked: asked!, view });
  const lost = view?.status === "error" && !connected && good?.asked === asked;
  const settled = lost ? good!.view : view?.status === "ready" || view?.status === "error" ? view : null;
  const [last, setLast] = useState<{ asked: string; view: ViewSnapshotFor<S> } | null>(null);
  if (key === null) {
    if (last) setLast(null);
  } else if (settled && settled !== last?.view) setLast({ asked: asked!, view: settled });
  const shown = key === null ? null : settled ? { asked: asked!, view: settled } : last;
  return { spec: shown && (JSON.parse(shown.asked) as S), view: shown?.view ?? null, current: key !== null && asked === key && !!settled };
}

const noBots: BotSummary[] = [];

export type Search = {
  results: CmdkResult[];
  /** In place of the rows, or under them; none while there is nothing to say. */
  says: string[];
  /** Nothing was found under a filter. */
  clear: boolean;
  /** An answer is on its way. */
  loading: boolean;
  more: () => void;
};

export function useSearch(q: string, filter: CmdkFilter | null, inSight: boolean): Search {
  const { conn } = useSession();
  const me = conn.principal;
  const offline = conn.status !== "connected" && conn.status !== "connecting" && conn.status !== "reconnecting";
  const asks = useMemo(() => cmdkAsks(q, filter), [q, filter]);
  const { chats: c, resources: r } = asks;
  const chats = useAnswer(c && { kind: "chats.search", q: c.q, ...(c.kind ? { chatKind: c.kind } : {}), limit: CMDK_PAGE }, inSight, conn.status === "connected");
  const resources = useAnswer(r && { kind: "search.resources", q: r.q, kinds: r.kinds }, inSight, conn.status === "connected");

  const summary = useView({ kind: "chats.summary" }, inSight);
  const bots = useView({ kind: "bots.list" }, inSight)?.bots ?? noBots;
  const fresh = useMemo(() => (summary?.status === "ready" ? unchatted(bots, summary.chats, me) : noBots), [bots, me, summary]);

  const gotChats = useMemo<CmdkChats>(() => {
    const v = chats.view;
    return { q: v?.q ?? "", chatKind: v?.chatKind ?? null, chats: v?.chats ?? [], next: v?.next ?? null, loaded: !!v, error: v?.error ?? null };
  }, [chats.view]);
  const kinds = resources.spec?.kinds?.join(",") ?? "";
  const gotResources = useMemo<CmdkResources>(() => {
    const v = resources.view;
    return { q: v?.q ?? "", kindsKey: kinds, items: v?.items ?? [], facets: v?.facets ?? {}, loaded: !!v, error: v?.error ?? null };
  }, [resources.view, kinds]);

  const web = useMemo(() => (filter === null ? typedWebUrl(q, (url) => new URL(url)) : null), [filter, q]);
  const stale = (!!c && !chats.current) || (!!r && !resources.current);
  const found = useMemo(() => cmdkResults({ filter, asks, me, fresh, chats: gotChats, resources: gotResources }), [filter, asks, me, fresh, gotChats, gotResources]);
  // Offline no newer answer is on its way: what older words found is not the answer to these.
  const old = offline && !!c && !chats.current;
  // The built-in widgets are known here: they need no answer.
  const overviews = useMemo(
    () => (filter === "widget" ? cmdkBundledWidgetItems(q) : filter === null && !web ? cmdkOverviewItems(q) : []).filter((i) => shows(i.overview!)),
    [filter, web, q],
  );
  // Under Widgets all of them; among everything only those typed words name.
  const wanted = filter === "widget" || (filter === null && !web && q.trim() !== "");
  const { widgets, loading: finding } = useMadeWidgets(wanted, inSight);
  const made = useMemo(() => {
    const by = new Map(widgets.map((w) => [`widget-${w.id}`, w.by]));
    return wanted ? cmdkWidgetItems(widgets, q).map((i) => ({ ...i, meta: by.get(i.id)!, hint: by.get(i.id)! })) : [];
  }, [wanted, widgets, q]);
  const results = useMemo(() => {
    const rest = old ? [] : found;
    // As in Desktop's list: a title typed in full comes first, the others after what is as near.
    const listed = filter === null ? [...rest, ...made].sort((a, b) => a.rank - b.rank) : [...made, ...rest];
    return [...(web ? [cmdkWebItem(web)] : []), ...overviews, ...listed];
  }, [web, overviews, made, old, found, filter]);

  const says: string[] = [];
  const failed = (c && gotChats.error !== null) || (r && gotResources.error !== null);
  if (!offline) {
    if (!results.length && !failed) says.push(stale || (wanted && finding) ? CMDK_WORDS.loading : cmdkEmptyMessage(filter, c ? gotChats.q : r ? gotResources.q : q, asks, gotResources));
    if (chats.view?.loadingMore || resources.view?.loadingMore) says.push(CMDK_WORDS.loadingMore);
    if (c && gotChats.error !== null) says.push(CMDK_WORDS.chatsFailed(gotChats.error));
    if (r && gotResources.error !== null) says.push(CMDK_WORDS.resourcesFailed(gotResources.error));
  }

  const more = () => {
    if (chats.current && chats.view?.next && !chats.view.loadingMore) void act({ type: "loadMoreChats", ...omitKind(chats.spec!) });
    const v = resources.current ? resources.view : null;
    if (v && !v.loadingMore && (v.nextCursor || Object.values(v.facets).some((f) => f.has_more && !!f.next_cursor))) void act({ type: "loadMoreResources", ...omitKind(resources.spec!) });
  };
  return { results, says, clear: !offline && !results.length && !failed && !stale && filter !== null, loading: stale, more };
}

function omitKind<S extends Asked>({ kind: _, ...rest }: S) {
  return rest;
}

/** `text` in parts, those that match the typed words marked. */
export function marked(text: string, q: string): { text: string; hit: boolean }[] {
  const low = text.toLowerCase();
  const words = low.length === text.length ? q.trim().toLowerCase() : "";
  const all = !words ? [] : low.includes(words) ? [words] : words.split(/\s+/);
  const hits: [number, number][] = [];
  for (const w of all) for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) hits.push([i, i + w.length]);
  hits.sort((a, b) => a[0] - b[0]);
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [from, to] of hits) {
    if (to <= at) continue;
    if (from > at) out.push({ text: text.slice(at, from), hit: false });
    out.push({ text: text.slice(Math.max(from, at), to), hit: true });
    at = to;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}
