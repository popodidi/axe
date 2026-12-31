"use client";
import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AlertDialog, Dialog } from "./dialog";
import { Button } from "./button";
import { Select } from "./field";
import { SlidePane, usePaneMotion, type PanePhase } from "./slide-pane";
import { Tabs } from "./tabs";
import { cx } from "./cx";
import { fullDate } from "@axe-os/client-core";
import {
  COMMENT_TABS,
  askNote,
  authorLabel,
  commentKey,
  findQuote,
  inTab,
  keyAt,
  keyIndex,
  openCount,
  placementNote,
  quoteAt,
  sectionSpan,
  suggestedBot,
  type CommentAnchor,
  type CommentList,
  type CommentTab,
  type DocComment,
} from "../lib/doc-comments";
import styles from "./doc-comments.module.css";

export interface CommentClient {
  list?(path: string, version: string): Promise<CommentList>;
  add(path: string, version: string, kind: "general" | "line", anchor: CommentAnchor, body: string): Promise<DocComment>;
  action(id: number, verb: "reply" | "resolve" | "reopen", text: string): Promise<DocComment>;
  remove(id: number, reply?: number): Promise<DocComment | { removed: number }>;
  bots(): Promise<BotRow[]>;
  ask(bot: string, note: string): Promise<unknown>;
  errorText(error: unknown): string;
}

// Where the drawer opens in a Desktop pane: inside the pane, not over the
// window (the portal's doc page is the window, and passes none).
export type CommentPanel = {
  // Null until the pane is mounted.
  host: HTMLElement | null;
  // Whether a key pressed now is this pane's: with several panes, Esc closes
  // the drawer of the one in use.
  ownsKey: (e: KeyboardEvent) => boolean;
};

type BotRow = { name: string; archived?: boolean };

// The metadata rail's Info | Comments switch (doc-page.tsx owns its tab).
export type RailTab = "info" | "comments";
export type CommentRail = { slot: HTMLElement | null; tab: RailTab; onTab: (t: RailTab) => void };

// Whether the rail's slot shows (the page's side rails, `bp-doc-rails`:
// doc-page.module.css `.railSlot`): then comments show in the metadata
// rail, else in the drawer.
const inRail = (rail?: CommentRail): rail is CommentRail & { slot: HTMLElement } =>
  !!rail?.slot && rail.slot.getClientRects().length > 0 && !rail.slot.closest("[inert]");

// Drafts live above both rail tabs and the drawer, scoped to this doc pane.
type DraftKey = number | "general";
type DraftMap = Map<DraftKey, string>;
const Drafts = createContext<{
  values: DraftMap;
  change: (key: DraftKey, text: string | null) => void;
} | null>(null);

// Drafts by `draftKey`, so closing a doc and opening it again keeps them.
const keptDrafts = new Map<string, DraftMap>();

function useCommentDraft(key: DraftKey, initial: string | null) {
  const drafts = useContext(Drafts);
  const [local, setLocal] = useState(initial);
  if (!drafts) return [local, setLocal] as const;
  return [drafts.values.get(key) ?? initial, (next: string | null) => drafts.change(key, next)] as const;
}

export function DocComments({
  client,
  snapshot,
  path,
  version,
  markdown,
  latestAuthor,
  pageUrl,
  navSlot,
  rail,
  panel,
  draftKey,
  children,
}: {
  client: CommentClient;
  snapshot?: { comments: CommentList | null; error: string | null } | null;
  path: string;
  // The version shown (comments are placed in it and new ones left on it).
  version: string;
  // Inline comments: a Markdown doc only (lib/doc-render.ts).
  markdown: boolean;
  // Who wrote the doc's latest version: Ask a bot's suggestion.
  latestAuthor?: string;
  pageUrl: string;
  // The page's top bar slot the Comments button renders into (app/d); the
  // button sits over the doc without one.
  navSlot?: HTMLElement | null;
  // The metadata rail's switch and Comments panel (wide windows).
  rail?: CommentRail;
  // The pane the drawer opens in; the window without one.
  panel?: CommentPanel;
  // Keeps unsent text under this key after the doc closes, until the app does.
  draftKey?: string;
  children: ReactNode;
}) {
  const [values, setValues] = useState<DraftMap>(() => (draftKey && keptDrafts.get(draftKey)) || new Map());
  useEffect(() => {
    if (!draftKey) return;
    if (values.size) keptDrafts.set(draftKey, values);
    else keptDrafts.delete(draftKey);
  }, [draftKey, values]);
  const drafts = useMemo(() => ({
    values,
    change(key: DraftKey, text: string | null) {
      setValues((previous) => {
        const next = new Map(previous);
        if (text === null || (key === "general" && !text)) next.delete(key);
        else next.set(key, text);
        return next;
      });
    },
  }), [values]);
  const [list, setList] = useState<CommentList | null>(null);
  const [loadError, setError] = useState("");
  const error = snapshot?.error ?? loadError;
  const [drawer, setDrawer] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);
  // Each Ask a bot opens a fresh dialog (its note prefilled again).
  const [askSeq, setAskSeq] = useState(0);
  const ask = () => {
    setAskSeq((n) => n + 1);
    setAsking(true);
  };
  const paneId = useId();
  const drawerId = snapshot === undefined ? "doc-comments-drawer" : `doc-comments-${paneId}`;
  const marked = useRef(new Map<number, Range>());
  const trigger = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!client.list) return;
    let live = true;
    client.list(path, version).then((next) => {
      if (live) {
        setList(next);
        setError("");
      }
    }).catch((e) => {
      if (live) setError(client.errorText(e));
    });
    return () => { live = false; };
  }, [client, path, version]);
  // One comment changed: put the server's copy in the list.
  const update = useCallback((c: DocComment) => {
    setList((l) =>
      l
        ? {
            ...l,
            comments: l.comments.some((x) => x.id === c.id)
              ? l.comments.map((x) => (x.id === c.id ? c : x))
              : [...l.comments, c],
          }
        : l,
    );
  }, []);

  // One comment deleted with its thread: out of the list.
  const removed = useCallback((id: number) => {
    setList((l) => (l ? { ...l, comments: l.comments.filter((x) => x.id !== id) } : l));
    setActive((a) => (a === id ? null : a));
  }, []);

  // A hub snapshot already includes updates from other panes. The portal
  // owns its local list and patches it with the reply to each write.
  const comments = snapshot?.comments?.comments ?? list?.comments ?? [];
  const open = openCount(comments);
  // Wide: the rail switches to Comments; narrow: the drawer opens.
  const show = (id: number | null) => {
    setActive(id);
    if (inRail(rail)) rail.onTab("comments");
    else setDrawer(true);
  };
  const addGeneral = async (text: string) =>
    update(await client.add(path, version, "general", {}, text));
  const thread = (c: DocComment) => (
    <Thread
      key={c.id}
      client={client}
      c={c}
      onRemoved={removed}
      onChange={(next) => {
        update(next);
        // A resolved thread leaves the Open tab; no thread is active.
        if (next.state === "resolved") setActive(null);
      }}
      active={c.id === active}
      jumpable={snapshot !== undefined && c.placement?.status === "anchored" && c.state !== "resolved"}
      onSelect={() => {
        setActive(c.id);
        if (snapshot !== undefined && c.kind === "line") {
          const range = marked.current.get(c.id);
          range?.startContainer.parentElement?.scrollIntoView({ block: "center" });
          if (range && drawer) close();
        }
      }}
    />
  );
  // Focus goes back to the button without scrolling: it sits in the sticky
  // top bar, and a plain focus() scrolled the page to it.
  // The drawer opens and closes like the task pane (slide-pane.tsx).
  const drawerMotion = usePaneMotion(drawer ? "drawer" : null, true, "", "overlay");
  const close = () => {
    setDrawer(false);
    trigger.current?.focus({ preventScroll: true });
  };

  // A pane that has its rail again (made wider, or out of reading mode) shows
  // the comments there: the drawer goes, its drafts and thread stay.
  const inPane = panel !== undefined;
  const slot = rail?.slot;
  useEffect(() => {
    if (!inPane || !drawer || !slot || typeof ResizeObserver === "undefined") return;
    const settle = () => {
      if (!inRail(rail)) return;
      setDrawer(false);
      rail.onTab("comments");
    };
    settle();
    const ro = new ResizeObserver(settle);
    ro.observe(slot);
    return () => ro.disconnect();
  }, [inPane, drawer, slot, rail]);

  const button = (
    <Button
      ref={trigger}
      variant="ghost"
      aria-expanded={drawer}
      aria-controls={drawerId}
      className={snapshot === undefined ? styles.navButton : undefined}
      data-comment-ui
      onClick={() => (drawer ? close() : show(null))}
    >
      Comments{open > 0 && <span className={styles.count}>{open}</span>}
    </Button>
  );
  return (
    <Drafts.Provider value={snapshot === undefined ? null : drafts}>
      {navSlot ? createPortal(button, navSlot) : null}
      {rail?.slot &&
        createPortal(
          <>
            <Tabs
              tabs={["Info", open > 0 ? `Comments ${open}` : "Comments"]}
              value={rail.tab === "info" ? "Info" : open > 0 ? `Comments ${open}` : "Comments"}
              onChange={(t) => rail.onTab(t === "Info" ? "info" : "comments")}
              aria-label="Doc panel"
              className={styles.railTabs}
            />
            {rail.tab === "comments" && (
              <section className={styles.panel} aria-label="Comments" data-comment-ui>
                {open > 0 && (
                  <Button variant="secondary" className={styles.panelAsk} onClick={ask}>
                    Ask a bot
                  </Button>
                )}
                <ThreadList comments={comments} active={active} onActive={setActive} thread={thread} />
                <Composer errorText={client.errorText} onAdd={addGeneral} />
              </section>
            )}
          </>,
          rail.slot,
        )}
      {(error || !navSlot) && (
        <div className={styles.bar} data-comment-ui>
          {error && <span className={styles.error}>Comments unavailable: {error}</span>}
          {!navSlot && button}
        </div>
      )}
      <div ref={body} className={styles.body}>
        {children}
      </div>
      {markdown && (
        <InlineLayer
          version={version}
          errorText={client.errorText}
          ranges={marked}
          root={body}
          comments={comments}
          active={active}
          onOpen={show}
          // With the rail, the pill switches it to Comments (the drawer
          // stays closed: on a phone it covers the doc).
          onCompose={() => inRail(rail) && rail.onTab("comments")}
          onCreate={async (source, anchor, text) => {
            // The new highlight and the count confirm it; the drawer stays
            // closed. In the rail the new thread is active.
            const c = await client.add(path, source, "line", anchor, text);
            update(c);
            if (inRail(rail)) setActive(c.id);
          }}
        />
      )}
      {drawerMotion.shown && panel?.host !== null && createPortal(
        <Drawer
          errorText={client.errorText}
          panel={panel}
          id={drawerId}
          phase={drawerMotion.phase}
          comments={comments}
          open={open}
          active={active}
          onActive={setActive}
          onClose={close}
          onAsk={ask}
          onAdd={addGeneral}
          thread={thread}
        />, panel?.host ?? document.body
      )}
      <AskBot
        key={askSeq}
        client={client}
        path={path}
        open={asking}
        onOpenChange={setAsking}
        ids={comments.filter((c) => c.state !== "resolved").map((c) => c.id)}
        latestAuthor={latestAuthor}
        pageUrl={pageUrl}
      />
    </Drafts.Provider>
  );
}

// --- the review drawer ---

function Drawer({
  id,
  panel,
  errorText,
  phase,
  comments,
  open,
  active,
  onActive,
  onClose,
  onAsk,
  onAdd,
  thread,
}: {
  errorText: CommentClient["errorText"];
  panel?: CommentPanel;
  id: string;
  phase: PanePhase;
  comments: DocComment[];
  open: number;
  active: number | null;
  onActive: (id: number | null) => void;
  onClose: () => void;
  onAsk: () => void;
  onAdd: (text: string) => Promise<void>;
  thread: (c: DocComment) => ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  // Focus moves into the drawer when it opens; Esc closes it (after any
  // open dialog or menu, which takes Esc first).
  const inPane = panel !== undefined;
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: inPane });
    if (inPane) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("[data-axe-layer]")) closeRef.current();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [inPane]);
  // In a pane, Esc is the pane's in use, and only under the layers drawn over
  // that pane (the preview is itself a layer). On the document: after the
  // fields' own Esc, before the app's on the window.
  const ownsKey = panel?.ownsKey;
  useEffect(() => {
    if (!ownsKey) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !ownsKey(e)) return;
      if ([...document.querySelectorAll("[data-axe-layer]")].some((l) => !l.contains(ref.current))) return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [ownsKey]);
  // On a phone the on-screen keyboard shrinks only the visual viewport: a
  // fixed full-height drawer keeps its foot (the box, Comment and Cancel)
  // under the keyboard, out of reach by scrolling. The
  // drawer follows the visual viewport instead.
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const el = ref.current;
    if (inPane || !vv || !el) return;
    const fit = () => {
      el.style.setProperty("--drawer-top", `${vv.offsetTop}px`);
      el.style.setProperty("--drawer-height", `${vv.height}px`);
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, [inPane]);
  return (
    <SlidePane
      as="aside"
      variant="overlay"
      phase={phase}
      ref={ref}
      id={id}
      className={inPane ? styles.paneDrawer : styles.drawer}
      innerClassName={styles.drawerInner}
      aria-label="Comments"
      data-comment-ui
    >
      <header className={styles.drawerHead}>
        <h2 tabIndex={-1} className={styles.drawerTitle}>
          Comments
        </h2>
        {open > 0 && (
          <Button variant="primary" onClick={onAsk}>
            Ask a bot
          </Button>
        )}
        <Button variant="ghost" icon aria-label="Close comments" onClick={onClose}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </Button>
      </header>
      <ThreadList comments={comments} active={active} onActive={onActive} thread={thread} />
      <div className={styles.drawerFoot}>
        <Composer errorText={errorText} onAdd={onAdd} />
      </div>
    </SlidePane>
  );
}

// The threads by state (Open, Resolved, All), the active one in its tab
// and in view: the drawer's and the rail panel's.
function ThreadList({
  comments,
  active,
  onActive,
  thread,
}: {
  comments: DocComment[];
  active: number | null;
  onActive: (id: number | null) => void;
  thread: (c: DocComment) => ReactNode;
}) {
  const [chosen, setTab] = useState<CommentTab>("Open");
  const ref = useRef<HTMLDivElement>(null);
  const current = comments.find((x) => x.id === active);
  const tab: CommentTab =
    current && !inTab(current, chosen) ? (current.state === "resolved" ? "Resolved" : "Open") : chosen;
  useEffect(() => {
    if (active == null) return;
    ref.current
      ?.querySelector(`[data-comment="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, tab]);
  const shown = comments.filter((c) => inTab(c, tab));
  return (
    <>
      <Tabs
        tabs={[...COMMENT_TABS]}
        value={tab}
        onChange={(t) => {
          setTab(t as CommentTab);
          onActive(null);
        }}
        aria-label="Comment states"
        className={styles.tabs}
      />
      <div ref={ref} className={styles.threads}>
        {shown.length ? (
          shown.map(thread)
        ) : (
          <p className={styles.empty}>
            {tab === "Resolved" ? "No resolved comments." : tab === "Open" ? "No open comments." : "No comments."}
          </p>
        )}
      </div>
    </>
  );
}

function submitShortcut(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  }
}

// --- one thread: the comment, its entries, reply and resolve ---

function Thread({
  client,
  c,
  onChange,
  onRemoved,
  active = false,
  onSelect,
  jumpable,
}: {
  client: CommentClient;
  c: DocComment;
  onChange: (c: DocComment) => void;
  // The comment was deleted with its thread.
  onRemoved: (id: number) => void;
  active?: boolean;
  onSelect: () => void;
  jumpable: boolean;
}) {
  const [reply, setReply] = useCommentDraft(c.id, null);
  // What the delete confirm is for: the whole comment, or one reply.
  const [deleting, setDeleting] = useState<{ reply?: number } | null>(null);
  const replies = c.replies.filter((r) => r.kind === "reply").length;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (verb: "reply" | "resolve" | "reopen", text = "") => {
    setBusy(true);
    setError("");
    try {
      onChange(await client.action(c.id, verb, text));
      if (verb === "reply") setReply(null);
    } catch (e) {
      setError(client.errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const note = placementNote(c);
  return (
    <article
      className={cx(styles.thread, active && styles.active)}
      data-comment={c.id}
      data-state={c.state}
      onClick={(e) => { if (!(e.target as Element).closest("button, textarea")) onSelect(); }}
    >
      {c.kind === "line" && c.anchor.quote && (
        jumpable ? (
          <button type="button" className={styles.quote} aria-label={`Show in document: ${c.anchor.quote}`} onClick={onSelect}>
            {c.anchor.quote}
          </button>
        ) : <blockquote className={styles.quote}>{c.anchor.quote}</blockquote>
      )}
      {c.kind === "section" && c.anchor.section && (
        <p className={styles.quote}>Section: {c.anchor.section.text}</p>
      )}
      {note && <p className={styles.note}>{note}</p>}
      <Entry author={c.author} at={c.created_at} body={c.body} />
      {c.replies.map((r) =>
        r.kind === "reply" ? (
          <Entry
            key={r.id}
            author={r.author}
            at={r.created_at}
            body={r.body}
            onDelete={() => setDeleting({ reply: r.id })}
          />
        ) : (
          <p key={r.id} className={styles.system}>
            {authorLabel(r.author)} {VERBS[r.kind] ?? r.kind}
            {r.body ? `: ${r.body}` : ""} · {fullDate(r.created_at)}
          </p>
        ),
      )}
      {reply !== null ? (
        <form
          className={styles.composer}
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && reply.trim()) act("reply", reply);
          }}
        >
          <textarea
            spellCheck
            className={styles.input}
            aria-label="Reply"
            value={reply}
            autoFocus
            rows={3}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              submitShortcut(e);
              if (e.key === "Escape") {
                e.stopPropagation();
                setReply(null);
              }
            }}
          />
          <div className={styles.actions}>
            <Button variant="ghost" onClick={() => setReply(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" busy={busy} disabled={!reply.trim()}>
              Reply
            </Button>
          </div>
        </form>
      ) : (
        <div className={styles.actions}>
          <Button variant="link" className={styles.act} onClick={() => setReply("")}>
            Reply
          </Button>
          {c.state === "resolved" ? (
            <Button variant="link" className={styles.act} busy={busy} onClick={() => act("reopen")}>
              Reopen
            </Button>
          ) : (
            <Button variant="link" className={styles.act} busy={busy} onClick={() => act("resolve")}>
              Resolve
            </Button>
          )}
          <Button variant="link" className={cx(styles.act, styles.delete)} onClick={() => setDeleting({})}>
            Delete
          </Button>
        </div>
      )}
      {error && <p className={styles.error}>{error}</p>}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={deleting?.reply ? "Delete this reply?" : "Delete this comment?"}
        description={
          deleting?.reply
            ? "The reply is removed from the thread. This cannot be undone."
            : replies > 0
              ? `The comment goes with its thread (${replies} repl${replies === 1 ? "y" : "ies"}). This cannot be undone.`
              : "The comment is removed. This cannot be undone."
        }
        confirmLabel="Delete"
        errorText={client.errorText}
        onConfirm={async () => {
          const r = deleting?.reply;
          const out = await client.remove(c.id, r);
          if (r === undefined) onRemoved(c.id);
          else onChange(out as DocComment);
        }}
      />
    </article>
  );
}

const VERBS: Record<string, string> = {
  resolve: "resolved",
  reopen: "reopened",
  stale: "marked it outdated",
  unstale: "found it again",
};

function Entry({
  author,
  at,
  body,
  onDelete,
}: {
  author: string;
  at: string;
  body: string;
  // A reply's own Delete (the comment's is in its actions).
  onDelete?: () => void;
}) {
  return (
    <div className={styles.entry}>
      <p className={styles.byline}>
        <span className={styles.author} title={author}>
          {authorLabel(author)}
        </span>
        <span className={styles.time}>{fullDate(at)}</span>
        {onDelete && (
          <Button
            variant="link"
            className={cx(styles.act, styles.delete)}
            aria-label="Delete reply"
            onClick={onDelete}
          >
            Delete
          </Button>
        )}
      </p>
      <p className={styles.text}>{body}</p>
    </div>
  );
}

// --- the box for a comment on the whole doc ---

// At the foot of the Comments pane (the rail's tab or the drawer). It is
// always there, so a tap focuses it where
// it is (no button swapped for a form, which moved the page on a phone);
// its actions show while it is in use.
function Composer({ errorText, onAdd }: { errorText: CommentClient["errorText"]; onAdd: (text: string) => Promise<void> }) {
  const [saved, setDraft] = useCommentDraft("general", "");
  const draft = saved ?? "";
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const cancel = () => {
    setDraft("");
    setError("");
    box.current?.blur();
  };
  return (
    <form
      className={styles.composer}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !draft.trim()) return;
        setBusy(true);
        setError("");
        try {
          await onAdd(draft);
          setDraft("");
          box.current?.blur();
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <textarea
        spellCheck
        ref={box}
        className={cx(styles.input, styles.general)}
        aria-label="Comment on this doc"
        placeholder="Add a comment on this doc…"
        value={draft}
        rows={focused || draft ? 3 : 1}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          submitShortcut(e);
          if (e.key === "Escape") cancel();
        }}
      />
      {(focused || draft.trim() !== "" || busy) && (
        <div className={styles.actions}>
          <Button variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={cancel}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!draft.trim()}
            onMouseDown={(e) => e.preventDefault()}
          >
            Comment
          </Button>
        </div>
      )}
      {error && <p className={styles.error}>{error}</p>}
    </form>
  );
}

// --- inline: selection pill, composer and highlights (Markdown only) ---

// Text nodes of `root` in order outside the comment UI, each with whether
// it starts a new block (a space before it, as the server joins blocks),
// and its headings' start indexes among them.
function textOf(root: HTMLElement) {
  const nodes: Text[] = [];
  const breaks: boolean[] = [];
  const headings: { node: number; el: HTMLElement }[] = [];
  let lastBlock: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) =>
      n.parentElement?.closest("[data-comment-ui], script, style, svg, .katex-mathml")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const block = n.parentElement?.closest("p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote, dt, dd, figcaption") ?? null;
    const h = n.parentElement?.closest<HTMLElement>("h1, h2, h3, h4, h5, h6");
    if (h && h !== headings[headings.length - 1]?.el) headings.push({ node: nodes.length, el: h });
    breaks.push(block !== lastBlock);
    lastBlock = block;
    nodes.push(n as Text);
  }
  return { nodes, breaks, headings };
}

// A DOM boundary point as [text node index, offset].
function posOf(nodes: Text[], container: Node, offset: number): [number, number] {
  if (container.nodeType === Node.TEXT_NODE) {
    const i = nodes.indexOf(container as Text);
    if (i >= 0) return [i, offset];
  }
  const r = document.createRange();
  r.setStart(container, offset);
  for (let i = 0; i < nodes.length; i++) if (r.comparePoint(nodes[i]!, 0) >= 0) return [i, 0];
  return [nodes.length, 0];
}

export function anchorFromRange(el: HTMLElement, r: Range): CommentAnchor | null {
  const { nodes, breaks, headings } = textOf(el);
  const { key, map } = keyIndex(
    nodes.map((n) => n.data),
    breaks,
  );
  const a = keyAt(map, posOf(nodes, r.startContainer, r.startOffset));
  const b = keyAt(map, posOf(nodes, r.endContainer, r.endOffset));
  const q = quoteAt(key, a, b);
  if (!q.quote) return null;
  const start = posOf(nodes, r.startContainer, r.startOffset)[0];
  const h = [...headings].reverse().find((x) => x.node <= start);
  return {
    ...q,
    section: h ? { id: h.el.id, text: h.el.textContent ?? "" } : undefined,
  };
}

type Pill = { version: string; top: number; left: number; anchor: CommentAnchor };

// The pill and composer keep this far (px) from the viewport's sides; a
// touch pill sits this far below the selection's end, past its drag handle.
const EDGE = 8;
const HANDLE = 22;

const HIGHLIGHT = "doc-comment";
const HIGHLIGHT_ACTIVE = "doc-comment-active";

function InlineLayer({
  ranges,
  version,
  errorText,
  root,
  comments,
  active,
  onOpen,
  onCompose,
  onCreate,
}: {
  version: string;
  errorText: CommentClient["errorText"];
  ranges: RefObject<Map<number, Range>>;
  root: RefObject<HTMLDivElement | null>;
  comments: DocComment[];
  active: number | null;
  onOpen: (id: number) => void;
  // The pill was pressed: the composer opens.
  onCompose: () => void;
  onCreate: (source: string, anchor: CommentAnchor, text: string) => Promise<void>;
}) {
  const [pill, setPill] = useState<Pill | null>(null);
  const [composing, setComposing] = useState<Pill | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // The pill and composer sit at page coordinates (set on the element: no
  // inline style literals), kept 8px inside the viewport at their own width.
  // The composer takes focus only once it is in place: focused before (as
  // autoFocus does), it sat at the end of the page and the browser scrolled
  // there.
  const at = (p: Pill | null) => (el: HTMLElement | null) => {
    if (el && p) {
      const min = window.scrollX + EDGE;
      const max = window.scrollX + window.innerWidth - el.offsetWidth - EDGE;
      el.style.top = `${Math.max(window.scrollY + EDGE, Math.min(p.top, window.scrollY + window.innerHeight - el.offsetHeight - EDGE))}px`;
      el.style.left = `${Math.max(min, Math.min(p.left, max))}px`;
      if (el instanceof HTMLFormElement && !el.dataset.positioned) {
        el.dataset.positioned = "true";
        el.querySelector("textarea")?.focus({ preventScroll: true });
      }
    }
  };

  // Each open line comment's text, found again in the page, as a CSS
  // highlight (the Markdown stays as rendered).
  const lines = useMemo(
    () =>
      comments.filter(
        (c) =>
          c.kind === "line" && c.state !== "resolved" && c.placement?.status === "anchored",
      ),
    [comments],
  );
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const place = () => {
      const { nodes, breaks, headings } = textOf(el);
      const { key, map } = keyIndex(
        nodes.map((n) => n.data),
        breaks,
      );
      const headAt = headings.map((h) => keyAt(map, [h.node, 0]));
      ranges.current.clear();
      for (const c of lines) {
        const quote = commentKey(c.anchor.quote ?? "");
        const sec = c.placement?.section ?? c.anchor.section;
        const h = sec ? headings.findIndex((x) => commentKey(x.el.textContent ?? "") === commentKey(sec.text) || x.el.id === sec.id) : -1;
        const within = h >= 0 ? sectionSpan(headAt, headAt[h]!, key.length) : null;
        const at = findQuote(key, quote, commentKey(c.anchor.prefix ?? ""), commentKey(c.anchor.suffix ?? ""), within);
        if (at < 0) continue;
        const [sn, so] = map[at]!;
        const [en, eo] = map[at + quote.length - 1]!;
        const r = document.createRange();
        r.setStart(nodes[sn]!, so);
        r.setEnd(nodes[en]!, Math.min(eo + 1, nodes[en]!.length));
        ranges.current.set(c.id, r);
      }
      paint();
    };
    // The registry belongs to the window. Remove only this pane's ranges.
    const painted = new Map<Range, string>();
    const clear = () => {
      for (const [range, name] of painted) CSS.highlights.get(name)?.delete(range);
      painted.clear();
    };
    const paint = () => {
      if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
      clear();
      for (const [id, range] of ranges.current) {
        const name = id === active ? HIGHLIGHT_ACTIVE : HIGHLIGHT;
        if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
        CSS.highlights.get(name)!.add(range);
        painted.set(range, name);
      }
    };
    // The Markdown renders (Mermaid, math) after this effect: place again
    // once it settles.
    place();
    const t = setTimeout(place, 600);
    return () => {
      clearTimeout(t);
      if (typeof CSS !== "undefined" && "highlights" in CSS) {
        clear();
      }
    };
  }, [root, lines, active, ranges, version]);

  // A selection inside the doc offers the Comment pill; a click on marked
  // text opens its thread.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    // The last pointer's type ("mouse", "touch", "pen"); none yet on a
    // selection made without one.
    let pointer = "";
    let dragging = false;
    let rest: ReturnType<typeof setTimeout> | undefined;
    const selected = () => {
      const s = document.getSelection();
      if (!s || s.isCollapsed || !s.rangeCount) return setPill(null);
      const r = s.getRangeAt(0);
      if (!el.contains(r.commonAncestorContainer)) return setPill(null);
      const anchor = anchorFromRange(el, r);
      if (!anchor) return setPill(null);
      // A mouse selection takes the pill under its start; a touch one under
      // its end handle, clear of the native menu above the selection.
      const rects = r.getClientRects();
      const end = rects[rects.length - 1] ?? r.getBoundingClientRect();
      const rect = r.getBoundingClientRect();
      const touch = pointer ? pointer !== "mouse" : matchMedia("(pointer: coarse)").matches;
      setPill(
        touch
          ? { version, top: end.bottom + window.scrollY + HANDLE, left: end.right + window.scrollX - HANDLE, anchor }
          : { version, top: rect.bottom + window.scrollY + 6, left: rect.left + window.scrollX, anchor },
      );
    };
    const up = () => setTimeout(selected, 0);
    // Touch selection (long-press, drag handles) fires no mouseup or keyup:
    // follow the selection itself once it rests inside the doc, unless a
    // mouse is dragging it (its mouseup places the pill). A selection that
    // ends is left to mouseup/keyup/touchend, so a tap on the pill that
    // clears the native selection first still reaches the pill.
    const change = () => {
      clearTimeout(rest);
      if (dragging) return;
      rest = setTimeout(() => {
        const s = document.getSelection();
        if (!s || s.isCollapsed || !s.rangeCount) return;
        if (el.contains(s.getRangeAt(0).commonAncestorContainer)) selected();
      }, 250);
    };
    const down = (e: PointerEvent) => {
      pointer = e.pointerType;
      dragging = e.pointerType === "mouse";
    };
    const release = () => {
      dragging = false;
    };
    const click = (e: MouseEvent) => {
      const s = document.getSelection();
      if (s && !s.isCollapsed) return;
      const doc = document as Document & {
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      const p = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
      const node = p?.offsetNode ?? doc.caretRangeFromPoint?.(e.clientX, e.clientY)?.startContainer;
      const off = p?.offset ?? doc.caretRangeFromPoint?.(e.clientX, e.clientY)?.startOffset ?? 0;
      if (!node) return;
      for (const [id, r] of ranges.current)
        if (r.isPointInRange(node, off)) {
          onOpen(id);
          return;
        }
    };
    el.addEventListener("mouseup", up);
    el.addEventListener("keyup", up);
    el.addEventListener("touchend", up);
    el.addEventListener("click", click);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("selectionchange", change);
    // A selection made while this layer (re)mounted is offered too.
    change();
    return () => {
      clearTimeout(rest);
      el.removeEventListener("mouseup", up);
      el.removeEventListener("keyup", up);
      el.removeEventListener("touchend", up);
      el.removeEventListener("click", click);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("selectionchange", change);
    };
  }, [root, onOpen, version, ranges]);

  // Page coordinates: on the body, outside the page's positioned layout.
  return createPortal(
    <>
      {pill && !composing && (
        <button
          type="button"
          className={styles.pill}
          ref={at(pill)}
          data-comment-ui
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onCompose();
            setComposing(pill);
            setPill(null);
            setDraft("");
            setError("");
          }}
        >
          Comment
        </button>
      )}
      {composing && (
        <form
          className={styles.popover}
          ref={at(composing)}
          data-comment-ui
          aria-label="New comment"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !draft.trim()) return;
            setBusy(true);
            setError("");
            try {
              await onCreate(composing.version, composing.anchor, draft);
              setComposing(null);
              document.getSelection()?.removeAllRanges();
            } catch (err) {
              setError(errorText(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <blockquote className={styles.quote}>{composing.anchor.quote}</blockquote>
          <textarea
            spellCheck
            className={styles.input}
            aria-label="Comment"
            placeholder="Comment on this text…"
            value={draft}
            rows={3}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              submitShortcut(e);
              if (e.key === "Escape") {
                e.stopPropagation();
                setComposing(null);
              }
            }}
          />
          <div className={styles.actions}>
            <Button variant="ghost" onClick={() => setComposing(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" busy={busy} disabled={!draft.trim()}>
              Comment
            </Button>
          </div>
          {error && <p className={styles.error}>{error}</p>}
        </form>
      )}
    </>,
    document.body,
  );
}

// --- Ask a bot: a prefilled note to a bot the owner always sees ---

function AskBot({
  client,
  path,
  open,
  onOpenChange,
  ids,
  latestAuthor,
  pageUrl,
}: {
  client: CommentClient;
  path: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ids: number[];
  latestAuthor?: string;
  pageUrl: string;
}) {
  // Mounted afresh for each open (DocComments keys it), so the note starts
  // prefilled and is then the owner's.
  const [bots, setBots] = useState<string[] | null>(null);
  const [bot, setBot] = useState("");
  const [note, setNote] = useState(() => askNote(path, ids, pageUrl));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState("");
  useEffect(() => {
    if (!open) return;
    client.bots()
      .then((rows) => {
        const names = rows.filter((b) => !b.archived).map((b) => b.name);
        setBots(names);
        setBot((b) => (b && names.includes(b) ? b : suggestedBot(latestAuthor, names)));
      })
      .catch((e) => {
        setBots([]);
        setError(client.errorText(e));
      });
  }, [open, client, latestAuthor]);
  const send = async () => {
    setBusy(true);
    setError("");
    try {
      await client.ask(bot, note);
      setSent(bot);
    } catch (e) {
      setError(client.errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      busy={busy}
      title="Ask a bot"
      description="One wake in the bot's background with this note. It reports where you get notified and replies in each thread in one short line."
      footer={
        sent ? (
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button variant="primary" busy={busy} disabled={!bot || !note.trim()} onClick={send}>
              {bot ? `Send to ${bot}` : "Pick a bot"}
            </Button>
          </>
        )
      }
    >
      {sent ? (
        <p className={styles.sent} role="status">
          Sent to {sent}. The wake is queued in its background.
        </p>
      ) : (
        <div className={styles.ask}>
          <label className={styles.field}>
            <span className={styles.label}>To</span>
            <Select
              ariaLabel="Bot to ask"
              value={bot}
              options={[
                ...(bot ? [] : [{ value: "", label: bots === null ? "Loading bots…" : "Pick a bot" }]),
                ...(bots ?? []).map((b) => ({ value: b, label: b })),
              ]}
              onChange={setBot}
            />
          </label>
          {bot && suggestedBot(latestAuthor, bots ?? []) === bot && (
            <p className={styles.hint}>Suggested: it wrote the latest version.</p>
          )}
          <label className={styles.field}>
            <span className={styles.label}>Note</span>
            <textarea
              spellCheck
              className={styles.input}
              aria-label="Note to the bot"
              value={note}
              rows={7}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          {error && <p className={styles.error}>{error}</p>}
        </div>
      )}
    </Dialog>
  );
}
