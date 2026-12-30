/**
 * Minimal ProseMirror plain-text + atomic inline mention editor (`MentionEditor`)
 * for Axe Desktop's main chat and thread composers.
 *
 * - Strictly plain text + one inline atomic `mention` node (zero rich-text marks).
 * - Built-in ProseMirror history (undo/redo) across typing, mention insert/delete,
 *   and paste.
 * - Full CJK IME composition safety (`view.composing`).
 * - Caret-anchored list-only `@` picker with visible-boundary collision clamping.
 * - Live permission-safe label resolution via `useHubRefs` (never caches protected
 *   titles in doc attrs or `DraftStore`).
 */
import {
  baseKeymap,
  chainCommands,
  deleteSelection,
  joinBackward,
  joinForward,
  splitBlock,
} from "prosemirror-commands";
import { actionIcons, refIcons } from "@axe-os/tokens";
import { closeHistory, history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node as PMNode } from "prosemirror-model";
import { EditorState, NodeSelection, Plugin, PluginKey, Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView, type NodeView } from "prosemirror-view";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ResolvedRef, SearchKind } from "../../shared/api-types";
import {
  CLIPBOARD_MIME,
  decodeDraftWire,
  encodeDraftWire,
  isValidMentionRef,
  matchesStoreWidget,
  MENTION_CAP,
  type MentionItem,
  sanitizeCanonicalDraft,
} from "@axe-os/client-core";
import { useStoreWidgets } from "../canvas/store-widgets";
import { useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { linkOptions } from "../link-router";
import { useHubRefs, useHubResourceSearch } from "../hub-client";
import { isLongPlainTextPaste } from "./long-paste";
import styles from "./mention-editor.module.css";
import {
  MentionPicker,
  type CaretRect,
  type RectBox,
} from "./mention-picker";
import {
  countMentions,
  detectMentionTrigger,
  docFromCanonicalDraft,
  mentionSchema,
  serializeDoc,
  type ActiveMentionTrigger,
  type SerializedComposer,
} from "./mention-schema";
import { SlashCommandPicker } from "./slash-command-picker";
import {
  DEFAULT_SLASH_COMMANDS,
  detectSlashTrigger,
  getAvailableSlashCommand,
  matchSlashCommands,
  type ActiveSlashTrigger,
  type SlashCommandContext,
  type SlashCommandIcon,
  type SlashCommandMatch,
  type SlashCommandRegistry,
} from "./slash-commands";

export type MentionEditorHandle = {
  focus(): void;
  focusEnd(): void;
  clear(): void;
  setDraft(raw: string): void;
  insertPlainText(text: string): void;
  ensureCommandPrefix(name: string): void;
  getSerialized(): SerializedComposer;
  getElement(): HTMLElement | null;
};

export type MentionEditorProps = {
  variant: "primary" | "thread";
  chatId: number | null;
  placeholder: string;
  ariaLabel: string;
  /** Accessible recipient/context description announced separately from placeholder. */
  ariaDescription?: string;
  /** Short recipient/context name exposed as `data-composer-context`. */
  composerContext?: string;
  disabled?: boolean;
  /** Words being dictated, shown after the text; no part of it. */
  liveText?: string;
  slashCommands?: SlashCommandRegistry;
  slashContext?: SlashCommandContext;
  onSlashUnavailable?: (reason: string) => void;
  onChange: (serialized: SerializedComposer, draftWire: string) => void;
  onSubmit: () => void;
  onPasteFiles: (files: File[]) => void;
  onLongPaste: (rawText: string) => void;
  onVoiceShortcut?: () => void;
};

const liveTextKey = new PluginKey<string>("live-text");

const SVG_NS = "http://www.w3.org/2000/svg";

function createKindSvg(kind: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", styles.pillIcon);

  const add = (tag: string, attrs: Record<string, string | number>) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  };

  if (kind === "bot") {
    add("rect", { x: "3", y: "4.5", width: "10", height: "8", rx: "2" });
    add("path", { d: "M8 2.5v2M6 8.5h.01M10 8.5h.01" });
  } else if (kind === "task") {
    for (const [tag, attrs] of refIcons.task) add(tag, attrs);
  } else if (kind === "doc") {
    add("path", { d: "M4 2.5h5.5L12.5 5.5v8H4z" });
    add("path", { d: "M9.5 2.5v3h3" });
  } else if (kind === "widget") {
    for (const [tag, attrs] of refIcons.widget) add(tag, attrs);
  } else {
    add("path", { d: "M4 2.5h5.5L12.5 5.5v8H4z" });
    add("circle", { cx: "8", cy: "9.5", r: "1.6" });
  }
  return svg;
}

function createSlashIconSvg(icon: SlashCommandIcon): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", styles.slashPillIcon);

  const add = (tag: string, attrs: Record<string, string | number>) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  };

  if (icon === "thread") {
    for (const [tag, attrs] of actionIcons.thread) add(tag, attrs);
  }
  return svg;
}

const LEADING_TYPED_SLASH_RE = /^\/([a-z][a-z0-9_-]*)([ \t])/i;
const EXACT_TYPED_SLASH_RE = /^\/([a-z][a-z0-9_-]*)$/i;

const CHAT_MENTION_KINDS = new Set(["bot", "chat"]);

function openHintForKind(kind: string): string {
  return CHAT_MENTION_KINDS.has(kind) ? "Click to open chat · ⌘-click pane" : "Click to preview · ⌘-click pane";
}

function resolvedLabelFor(refStr: string, resolved: ResolvedRef | null | undefined): {
  label: string;
  resolved: boolean;
  unavailable: boolean;
} {
  if (!resolved) {
    return { label: refStr, resolved: false, unavailable: false };
  }
  if (!resolved.found) {
    return { label: refStr, resolved: false, unavailable: true };
  }
  const title =
    (typeof resolved.title === "string" && resolved.title.trim()) ||
    (typeof resolved.name === "string" && resolved.name.trim()) ||
    (resolved.kind === "bot" ? resolved.id : null);
  if (title) {
    return { label: title, resolved: true, unavailable: false };
  }
  return { label: refStr, resolved: false, unavailable: false };
}

export const MentionEditor = forwardRef<MentionEditorHandle, MentionEditorProps>(
  function MentionEditor(
    {
      variant,
      chatId,
      placeholder,
      ariaLabel,
      ariaDescription,
      composerContext,
      disabled = false,
      liveText = "",
      slashCommands = DEFAULT_SLASH_COMMANDS,
      slashContext,
      onSlashUnavailable,
      onChange,
      onSubmit,
      onPasteFiles,
      onLongPaste,
      onVoiceShortcut,
    },
    ref,
  ) {
    const pickerId = useId();
    const slashPickerId = useId();
    const descId = useId();
    const api = useAxe();
    const links = useLinkDispatch();
    const hostRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const nodeViewsRef = useRef<Set<{ refStr: string; updateLabel: (r: ResolvedRef | null | undefined) => void }>>(new Set());
    const resolvedMapRef = useRef<Map<string, ResolvedRef | null | undefined>>(new Map());

    const [empty, setEmpty] = useState(true);
    const [mentionRefs, setMentionRefs] = useState<string[]>([]);
    const [trigger, setTrigger] = useState<ActiveMentionTrigger | null>(null);
    const [dismissedAt, setDismissedAt] = useState<number | null>(null);
    const [slashTrigger, setSlashTrigger] = useState<ActiveSlashTrigger | null>(null);
    const [slashDismissedAt, setSlashDismissedAt] = useState<number | null>(null);
    const [caretRect, setCaretRect] = useState<CaretRect | null>(null);
    const [paneRect, setPaneRect] = useState<RectBox | null>(null);
    const [activeIndex, setActiveIndex] = useState(0);
    const [slashActiveIndex, setSlashActiveIndex] = useState(0);
    const [capNotice, setCapNotice] = useState(false);
    const [announcement, setAnnouncement] = useState("");

    const openMentionRef = useCallback(
      (kind: string, id: string, e: LinkModifiers = {}) => {
        if (!isValidMentionRef(kind, id)) return;
        const normalizedId = kind === "blob" ? id.toLowerCase() : id;
        const refStr = `${kind}:${normalizedId}`;
        const resolved = resolvedMapRef.current.get(refStr);
        const info = resolvedLabelFor(refStr, resolved);
        if (info.unavailable) {
          setAnnouncement(`${refStr} is unavailable`);
          return;
        }
        if (links) {
          void links.openLink(refStr, linkOptions(e));
        } else {
          void api.openPortal(refStr);
        }
        setAnnouncement(`Opened ${info.label}`);
      },
      [api, links],
    );

    const openMentionRefCallback = useRef(openMentionRef);
    openMentionRefCallback.current = openMentionRef;

    // Latest callbacks kept in refs so ProseMirror plugins never capture stale closures.
    const callbacksRef = useRef({
      onChange,
      onSubmit,
      onPasteFiles,
      onLongPaste,
      onVoiceShortcut,
      onSlashUnavailable,
    });
    callbacksRef.current = {
      onChange,
      onSubmit,
      onPasteFiles,
      onLongPaste,
      onVoiceShortcut,
      onSlashUnavailable,
    };

    const resolvedSlashContext = useMemo<SlashCommandContext>(
      () =>
        slashContext ?? {
          variant,
          canThread: variant === "primary",
          inThread: variant === "thread",
        },
      [slashContext, variant],
    );

    const slashConfigRef = useRef({
      registry: slashCommands,
      context: resolvedSlashContext,
    });
    slashConfigRef.current = {
      registry: slashCommands,
      context: resolvedSlashContext,
    };

    const slashMatches = useMemo<SlashCommandMatch[]>(
      () =>
        slashTrigger
          ? matchSlashCommands(slashCommands, slashTrigger.query, resolvedSlashContext)
          : [],
      [slashCommands, slashTrigger, resolvedSlashContext],
    );

    const slashPickerOpen =
      slashTrigger !== null &&
      slashDismissedAt !== slashTrigger.from &&
      slashMatches.length > 0 &&
      caretRect !== null;

    const pickerOpen =
      !slashPickerOpen &&
      trigger !== null &&
      dismissedAt !== trigger.from &&
      caretRect !== null;

    const kindFilter = trigger?.kindFilter;
    const searchKinds = useMemo<SearchKind[] | undefined>(
      () => (kindFilter && kindFilter !== "widget" ? [kindFilter] : undefined),
      [kindFilter],
    );
    const scope = chatId !== null ? `chat:${chatId}` : undefined;
    const resourceSearch = useHubResourceSearch({
      enabled: pickerOpen && kindFilter !== "widget",
      q: trigger?.query ?? "",
      kinds: searchKinds,
      scope,
      limit: kindFilter ? 15 : 5,
    });
    // Store widgets come from the `widgets/` docs (no server search kind):
    // all of them under `@widget:`, the first few matches after a typed query.
    const mentionQuery = (trigger?.query ?? "").trim();
    const widgetsWanted = pickerOpen && (kindFilter === "widget" || (!kindFilter && mentionQuery !== ""));
    const storeWidgets = useStoreWidgets(widgetsWanted);
    const search = useMemo(() => {
      const widgets: MentionItem[] = widgetsWanted
        ? storeWidgets.widgets
            .filter((w) => matchesStoreWidget(w, mentionQuery))
            .slice(0, kindFilter ? 15 : 3)
            .map((w) => ({
              ref: `widget:${w.id}`,
              kind: "widget" as const,
              id: w.id,
              title: w.title || w.id,
              subtitle: `Widget · v${w.version}`,
              path_or_id: w.id,
              owner: "",
              archived: false,
              updated_at: w.updatedAt,
            }))
        : [];
      if (kindFilter === "widget") {
        return {
          ...resourceSearch,
          items: widgets,
          facets: {},
          loading: !storeWidgets.loaded && storeWidgets.error === null,
          error: storeWidgets.error,
        };
      }
      return { ...resourceSearch, items: [...(resourceSearch.items as MentionItem[]), ...widgets] };
    }, [resourceSearch, storeWidgets, widgetsWanted, kindFilter, mentionQuery]);

    // Live permission-safe label resolution for every pill currently in the editor.
    const resolvedMap = useHubRefs(mentionRefs);
    resolvedMapRef.current = resolvedMap;

    useEffect(() => {
      for (const nv of nodeViewsRef.current) {
        nv.updateLabel(resolvedMap.get(nv.refStr));
      }
    }, [resolvedMap]);

    // Clamp activeIndex whenever search results change.
    useEffect(() => {
      setActiveIndex(0);
    }, [trigger?.raw, search.items.length]);

    useEffect(() => {
      setSlashActiveIndex(0);
    }, [slashTrigger?.raw, slashMatches.length]);

    const pickerStateRef = useRef({
      open: false,
      trigger: null as ActiveMentionTrigger | null,
      items: [] as MentionItem[],
      activeIndex: 0,
      slashOpen: false,
      slashTrigger: null as ActiveSlashTrigger | null,
      slashItems: [] as SlashCommandMatch[],
      slashActiveIndex: 0,
    });
    pickerStateRef.current = {
      open: pickerOpen,
      trigger,
      items: search.items,
      activeIndex,
      slashOpen: slashPickerOpen,
      slashTrigger,
      slashItems: slashMatches,
      slashActiveIndex,
    };

    const measureCaret = useCallback(() => {
      const view = viewRef.current;
      const host = hostRef.current;
      if (!view || !host) {
        setCaretRect(null);
        return;
      }
      const curMention = detectMentionTrigger(view.state);
      const curSlash = detectSlashTrigger(view.state);
      if ((!curMention && !curSlash) || view.composing) {
        setCaretRect(null);
        return;
      }
      try {
        const coords = view.coordsAtPos(view.state.selection.from);
        const hostBox = host.getBoundingClientRect();
        // Dismiss cleanly if active caret has scrolled outside the visible composer scrollport.
        if (coords.bottom < hostBox.top - 2 || coords.top > hostBox.bottom + 2) {
          setCaretRect(null);
          return;
        }
        // The lists sit clear of the whole message box, not only of the caret's line.
        const row = host.closest<HTMLElement>("[data-composer-row]")?.getBoundingClientRect() ?? coords;
        setCaretRect({
          left: coords.left,
          right: coords.right,
          top: row.top,
          bottom: row.bottom,
        });
        const paneEl = host.closest<HTMLElement>("[data-pane]") ?? host.closest<HTMLElement>("[data-composer-pane]");
        if (paneEl) {
          const r = paneEl.getBoundingClientRect();
          setPaneRect({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
        } else {
          setPaneRect(null);
        }
      } catch {
        setCaretRect(null);
      }
    }, []);

    const selectSlashItem = useCallback((match: SlashCommandMatch) => {
      const view = viewRef.current;
      const cur = pickerStateRef.current.slashTrigger;
      if (!view || !cur) return;
      if (!match.availability.available) {
        setSlashDismissedAt(cur.from);
        setAnnouncement(match.availability.reason);
        callbacksRef.current.onSlashUnavailable?.(match.availability.reason);
        view.focus();
        return;
      }
      const node = mentionSchema.nodes.slashCommand.create({
        name: match.descriptor.name,
      });
      const firstParaEnd = 1 + (view.state.doc.firstChild?.content.size ?? 0);
      const nextChar =
        cur.to < firstParaEnd ? view.state.doc.textBetween(cur.to, cur.to + 1) : "";
      const replaceTo = nextChar === " " || nextChar === "\t" ? cur.to + 1 : cur.to;
      const tr = closeHistory(view.state.tr.replaceWith(cur.from, replaceTo, node));
      tr.setSelection(TextSelection.create(tr.doc, cur.from + node.nodeSize));
      view.dispatch(tr.scrollIntoView());
      setSlashTrigger(null);
      setSlashDismissedAt(null);
      setAnnouncement(`Selected /${match.descriptor.name}`);
      view.focus();
    }, []);

    const selectSlashRef = useRef(selectSlashItem);
    selectSlashRef.current = selectSlashItem;

    const insertMentionItem = useCallback(
      (item: MentionItem) => {
        const view = viewRef.current;
        const cur = pickerStateRef.current.trigger;
        if (!view || !cur) return;

        if (countMentions(view.state.doc) >= MENTION_CAP) {
          setCapNotice(true);
          setDismissedAt(cur.from);
          setAnnouncement(`Up to ${MENTION_CAP} references per message`);
          return;
        }

        const node = mentionSchema.nodes.mention.create({
          kind: item.kind,
          id: item.id,
        });
        const space = mentionSchema.text(" ");
        const tr = closeHistory(view.state.tr.replaceWith(cur.from, cur.to, [node, space]));
        tr.setSelection(TextSelection.create(tr.doc, cur.from + node.nodeSize + 1));
        view.dispatch(tr.scrollIntoView());
        view.focus();
        setTrigger(null);
        setDismissedAt(null);
        setCapNotice(false);
        setAnnouncement(`Inserted ${item.kind} ${item.title || item.id}`);
      },
      [],
    );

    const insertMentionRef = useRef(insertMentionItem);
    insertMentionRef.current = insertMentionItem;

    // Mount ProseMirror synchronously before paint so parent useLayoutEffect focus calls always find the live view.
    useLayoutEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const syncFromState = (state: EditorState, view: EditorView, emitChange: boolean) => {
        const ser = serializeDoc(state.doc);
        setEmpty(ser.text.length === 0 && ser.mentionCount === 0);
        setMentionRefs((prev) => {
          if (prev.length === ser.refs.length && prev.every((v, i) => v === ser.refs[i])) {
            return prev;
          }
          return ser.refs;
        });
        if (ser.mentionCount < MENTION_CAP) setCapNotice(false);

        if (emitChange) {
          const wire = encodeDraftWire({ text: ser.text, mentions: ser.mentions });
          callbacksRef.current.onChange(ser, wire);
        }

        if (view.composing) {
          setTrigger(null);
          setSlashTrigger(null);
          return;
        }
        const nextSlash = detectSlashTrigger(state);
        const nextTrigger = nextSlash ? null : detectMentionTrigger(state);
        setSlashTrigger(nextSlash);
        setTrigger(nextTrigger);
        if (!nextSlash) setSlashDismissedAt(null);
        if (!nextTrigger) setDismissedAt(null);
        if (!nextSlash && !nextTrigger) {
          setCaretRect(null);
        } else {
          requestAnimationFrame(() => measureCaret());
        }
      };

      const atomicBackspace = (state: EditorState, dispatch?: (tr: EditorState["tr"]) => void) => {
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        const nodeBefore = $from.nodeBefore;
        if (
          nodeBefore &&
          (nodeBefore.type.name === "mention" || nodeBefore.type.name === "slashCommand")
        ) {
          if (dispatch) {
            const from = selection.from - nodeBefore.nodeSize;
            dispatch(closeHistory(state.tr.delete(from, selection.from)).scrollIntoView());
            setAnnouncement(
              nodeBefore.type.name === "slashCommand"
                ? `Removed /${nodeBefore.attrs.name}`
                : `Removed ${nodeBefore.attrs.kind} ${nodeBefore.attrs.id}`,
            );
          }
          return true;
        }
        return false;
      };

      const atomicDelete = (state: EditorState, dispatch?: (tr: EditorState["tr"]) => void) => {
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        const nodeAfter = $from.nodeAfter;
        if (
          nodeAfter &&
          (nodeAfter.type.name === "mention" || nodeAfter.type.name === "slashCommand")
        ) {
          if (dispatch) {
            const to = selection.from + nodeAfter.nodeSize;
            dispatch(closeHistory(state.tr.delete(selection.from, to)).scrollIntoView());
            setAnnouncement(
              nodeAfter.type.name === "slashCommand"
                ? `Removed /${nodeAfter.attrs.name}`
                : `Removed ${nodeAfter.attrs.kind} ${nodeAfter.attrs.id}`,
            );
          }
          return true;
        }
        return false;
      };

      const slashCommandPlugin = new Plugin({
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          if (transactions.some((tr) => tr.getMeta("history$"))) return null;
          if (viewRef.current?.composing) return null;

          const { registry, context } = slashConfigRef.current;

          // 1. Unwrap any slashCommand pill that is no longer at position 1 or is unavailable.
          const misplaced: Array<{ from: number; to: number; name: string }> = [];
          newState.doc.descendants((node, pos) => {
            if (node.type.name === "slashCommand") {
              const name = String(node.attrs.name);
              const isLeading = pos === 1;
              const available = isLeading && getAvailableSlashCommand(registry, context, name) !== null;
              if (!available) {
                misplaced.push({ from: pos, to: pos + node.nodeSize, name });
              }
            }
          });
          if (misplaced.length > 0) {
            const tr = newState.tr;
            for (let i = misplaced.length - 1; i >= 0; i--) {
              const item = misplaced[i];
              tr.replaceWith(item.from, item.to, mentionSchema.text(`/${item.name} `));
            }
            return tr;
          }

          // 2. Auto-pillify a newly completed leading `/command ` or `/command\n` token.
          const firstPara = newState.doc.firstChild;
          if (!firstPara || firstPara.type.name !== "paragraph") return null;
          const firstChild = firstPara.firstChild;
          if (!firstChild || !firstChild.isText || !firstChild.text) return null;

          if (newState.doc.childCount > 1 && firstPara.childCount === 1) {
            const exact = EXACT_TYPED_SLASH_RE.exec(firstChild.text);
            if (exact) {
              const name = exact[1].toLowerCase();
              if (getAvailableSlashCommand(registry, context, name)) {
                const node = mentionSchema.nodes.slashCommand.create({ name });
                return newState.tr.replaceWith(1, 1 + firstChild.text.length, node);
              }
            }
          }

          const leading = LEADING_TYPED_SLASH_RE.exec(firstChild.text);
          if (leading) {
            const name = leading[1].toLowerCase();
            if (getAvailableSlashCommand(registry, context, name)) {
              const node = mentionSchema.nodes.slashCommand.create({ name });
              return newState.tr.replaceWith(1, 1 + leading[0].length, node);
            }
          }

          return null;
        },
        props: {
          decorations(editorState) {
            if (editorState.doc.childCount !== 1) return DecorationSet.empty;
            const firstPara = editorState.doc.firstChild;
            if (!firstPara || firstPara.childCount !== 1) return DecorationSet.empty;
            const firstChild = firstPara.firstChild;
            if (!firstChild || firstChild.type.name !== "slashCommand") return DecorationSet.empty;
            const name = String(firstChild.attrs.name);
            const descriptor = slashConfigRef.current.registry.get(name);
            if (!descriptor?.placeholder) return DecorationSet.empty;
            const placeholderText = descriptor.placeholder;
            const widget = Decoration.widget(
              1 + firstChild.nodeSize,
              () => {
                const span = document.createElement("span");
                span.className = styles.slashPlaceholder;
                span.setAttribute("data-placeholder", placeholderText);
                span.setAttribute("aria-hidden", "true");
                return span;
              },
              { side: 1, ignoreSelection: true },
            );
            return DecorationSet.create(editorState.doc, [widget]);
          },
        },
      });

      const liveTextPlugin = new Plugin<string>({
        key: liveTextKey,
        state: { init: () => "", apply: (tr, was) => (tr.getMeta(liveTextKey) as string | undefined) ?? was },
        props: {
          decorations(state) {
            const words = liveTextKey.getState(state);
            if (!words) return DecorationSet.empty;
            const typed = state.doc.textContent;
            const span = document.createElement("span");
            span.className = styles.liveText;
            span.setAttribute("data-live-text", "");
            // The state is announced (VoiceStrip), not every changing word.
            span.setAttribute("aria-hidden", "true");
            span.textContent = (typed && !/\s$/.test(typed) ? " " : "") + words;
            return DecorationSet.create(state.doc, [Decoration.widget(state.doc.content.size - 1, span, { side: 1, ignoreSelection: true })]);
          },
        },
      });

      const backspaceCommand = chainCommands(atomicBackspace, deleteSelection, joinBackward);
      const deleteCommand = chainCommands(atomicDelete, deleteSelection, joinForward);

      const state = EditorState.create({
        schema: mentionSchema,
        plugins: [
          history(),
          slashCommandPlugin,
          liveTextPlugin,
          keymap({
            "Mod-z": undo,
            "Mod-Shift-z": redo,
            "Mod-y": redo,
            "Shift-Enter": splitBlock,
            "Mod-Enter": splitBlock,
            Backspace: backspaceCommand,
            "Mod-Backspace": backspaceCommand,
            "Shift-Backspace": backspaceCommand,
            "Alt-Backspace": backspaceCommand,
            Delete: deleteCommand,
            "Mod-Delete": deleteCommand,
            "Alt-Delete": deleteCommand,
          }),
          keymap(baseKeymap),
        ],
      });

      const view = new EditorView(host, {
        state,
        editable: () => !disabled,
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-autocomplete": "list",
          "aria-label": ariaLabel,
          "data-composer": variant,
          "data-composer-input": "true",
          "data-no-drag": "true",
          spellcheck: "true",
          "data-placeholder": placeholder,
          "aria-placeholder": placeholder,
        },
        nodeViews: {
          slashCommand(node: PMNode): NodeView {
            const name = String(node.attrs.name);
            const descriptor = slashConfigRef.current.registry.get(name);
            const dom = document.createElement("span");
            dom.className = styles.slashPill;
            dom.setAttribute("contenteditable", "false");
            dom.setAttribute("data-slash-command", name);
            dom.setAttribute("aria-label", `/${name} command`);
            if (descriptor?.description) {
              dom.setAttribute("title", `/${name} — ${descriptor.description}`);
            }

            if (descriptor?.icon) dom.appendChild(createSlashIconSvg(descriptor.icon));
            const labelEl = document.createElement("span");
            labelEl.className = styles.slashPillText;
            labelEl.textContent = `/${name}`;
            dom.appendChild(labelEl);

            return {
              dom,
              ignoreMutation: () => true,
            };
          },
          mention(node: PMNode, pmView: EditorView, getPos: () => number | undefined): NodeView {
            const kind = String(node.attrs.kind);
            const id = String(node.attrs.id);
            const normalizedId = kind === "blob" ? id.toLowerCase() : id;
            const refStr = `${kind}:${normalizedId}`;
            const valid = isValidMentionRef(kind, id);
            let unavailable = !valid;

            const dom = document.createElement("span");
            dom.className = styles.pill;
            dom.setAttribute("contenteditable", "false");
            dom.setAttribute("role", "button");
            dom.setAttribute("tabindex", "0");
            dom.setAttribute("data-mention-ref", refStr);
            dom.setAttribute("data-mention-kind", kind);
            dom.setAttribute("data-mention-id", normalizedId);

            dom.appendChild(createKindSvg(kind));
            const labelEl = document.createElement("span");
            labelEl.className = styles.pillText;
            dom.appendChild(labelEl);

            const applyLabel = (resolved: ResolvedRef | null | undefined) => {
              const info = resolvedLabelFor(refStr, resolved);
              unavailable = !valid || info.unavailable;
              labelEl.textContent = info.label;
              dom.setAttribute("data-resolved", info.resolved ? "true" : "false");
              if (unavailable) {
                dom.setAttribute("data-unavailable", "true");
                dom.setAttribute("aria-disabled", "true");
                dom.setAttribute("aria-label", `${refStr}, unavailable`);
                dom.setAttribute("title", `${refStr} (unavailable)`);
              } else {
                dom.removeAttribute("data-unavailable");
                dom.removeAttribute("aria-disabled");
                dom.setAttribute(
                  "aria-label",
                  info.resolved && info.label !== refStr ? `Open ${refStr}: ${info.label}` : `Open ${refStr}`,
                );
                dom.setAttribute("title", `${info.label} — ${openHintForKind(kind)}`);
              }
            };
            applyLabel(resolvedMapRef.current.get(refStr));

            const onMouseDown = (event: MouseEvent) => {
              // Preserve plain Shift+Click range selection, right-click menus, and selection of unavailable pills.
              const primaryMod = event.metaKey || event.ctrlKey;
              if (event.button !== 0 || (event.shiftKey && !primaryMod) || unavailable) return;
              // Prevent ProseMirror from turning an open-click into a destructive NodeSelection.
              event.preventDefault();
              event.stopPropagation();
            };

            const onClick = (event: MouseEvent) => {
              const primaryMod = event.metaKey || event.ctrlKey;
              if (event.button !== 0 || (event.shiftKey && !primaryMod)) return;
              event.preventDefault();
              event.stopPropagation();
              if (unavailable) {
                setAnnouncement(`${refStr} is unavailable`);
                return;
              }
              openMentionRefCallback.current(kind, id, event);
            };

            const onKeyDown = (event: KeyboardEvent) => {
              if (document.activeElement !== dom) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                if (unavailable) {
                  setAnnouncement(`${refStr} is unavailable`);
                  return;
                }
                openMentionRefCallback.current(kind, id, event);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                pmView.focus();
                return;
              }
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                event.stopPropagation();
                const pos = getPos();
                if (typeof pos === "number") {
                  const targetPos = event.key === "ArrowLeft" ? pos : pos + node.nodeSize;
                  pmView.dispatch(
                    pmView.state.tr.setSelection(TextSelection.create(pmView.state.doc, targetPos)),
                  );
                }
                pmView.focus();
                return;
              }
              if (event.key === "Backspace" || event.key === "Delete") {
                // Editing keys on a focused pill never accidentally navigate or submit.
                event.preventDefault();
                event.stopPropagation();
              }
            };

            dom.addEventListener("mousedown", onMouseDown);
            dom.addEventListener("click", onClick);
            dom.addEventListener("keydown", onKeyDown);

            const handle = { refStr, updateLabel: applyLabel };
            nodeViewsRef.current.add(handle);

            return {
              dom,
              stopEvent(event: Event) {
                if (event.type === "mousedown") {
                  const me = event as MouseEvent;
                  return me.button === 0 && !me.shiftKey && !unavailable;
                }
                if (event.type === "click") {
                  const me = event as MouseEvent;
                  return me.button === 0 && !me.shiftKey;
                }
                if (event.type === "keydown") {
                  return document.activeElement === dom;
                }
                return false;
              },
              ignoreMutation: () => true,
              destroy() {
                dom.removeEventListener("mousedown", onMouseDown);
                dom.removeEventListener("click", onClick);
                dom.removeEventListener("keydown", onKeyDown);
                nodeViewsRef.current.delete(handle);
              },
            };
          },
        },
        clipboardTextSerializer(slice) {
          // Canonical plain-text copy (`kind:id`) for CLI / external apps.
          const tmpDoc = mentionSchema.nodes.doc.createAndFill(null, slice.content);
          if (tmpDoc) return serializeDoc(tmpDoc).text;
          return slice.content.textBetween(0, slice.content.size, "\n", (n) =>
            n.type.name === "mention"
              ? `${n.attrs.kind}:${n.attrs.id}`
              : n.type.name === "slashCommand"
                ? `/${n.attrs.name} `
                : "",
          );
        },
        dispatchTransaction(tr) {
          const nextState = view.state.apply(tr);
          view.updateState(nextState);
          syncFromState(nextState, view, tr.docChanged);
        },
        handleDOMEvents: {
          compositionend(v) {
            requestAnimationFrame(() => syncFromState(v.state, v, false));
            return false;
          },
          copy(v, event) {
            const { selection } = v.state;
            if (selection.empty || !event.clipboardData) return false;
            const slice = selection.content();
            const tmpDoc = mentionSchema.nodes.doc.createAndFill(null, slice.content);
            if (!tmpDoc) return false;
            const ser = serializeDoc(tmpDoc);
            event.clipboardData.setData("text/plain", ser.text);
            if (ser.mentions.length > 0) {
              event.clipboardData.setData(
                CLIPBOARD_MIME,
                JSON.stringify({ text: ser.text, mentions: ser.mentions }),
              );
            }
            event.preventDefault();
            return true;
          },
          cut(v, event) {
            const { selection } = v.state;
            if (selection.empty || !event.clipboardData) return false;
            const slice = selection.content();
            const tmpDoc = mentionSchema.nodes.doc.createAndFill(null, slice.content);
            if (!tmpDoc) return false;
            const ser = serializeDoc(tmpDoc);
            event.clipboardData.setData("text/plain", ser.text);
            if (ser.mentions.length > 0) {
              event.clipboardData.setData(
                CLIPBOARD_MIME,
                JSON.stringify({ text: ser.text, mentions: ser.mentions }),
              );
            }
            v.dispatch(v.state.tr.deleteSelection().scrollIntoView());
            event.preventDefault();
            return true;
          },
          paste(v, event) {
            const dt = event.clipboardData;
            if (!dt) return false;
            // 1. Files -> upload()
            const files = [...dt.files];
            if (files.length > 0) {
              event.preventDefault();
              callbacksRef.current.onPasteFiles(files);
              return true;
            }
            const plain = dt.getData("text/plain");
            // 2. Long plain text (>= 4000 chars) -> reversible .txt attachment card (task 3903)
            if (isLongPlainTextPaste(plain)) {
              event.preventDefault();
              callbacksRef.current.onLongPaste(plain);
              return true;
            }
            // 3. Validated rich composer JSON (application/x-axe-composer+json)
            const richRaw = dt.getData(CLIPBOARD_MIME);
            if (richRaw) {
              try {
                const clean = sanitizeCanonicalDraft(JSON.parse(richRaw));
                if (clean && clean.mentions.length > 0) {
                  event.preventDefault();
                  const existing = countMentions(v.state.doc);
                  const room = Math.max(0, MENTION_CAP - existing);
                  const allowed = clean.mentions.slice(0, room);
                  if (clean.mentions.length > room) setCapNotice(true);
                  const fragDoc = docFromCanonicalDraft({ text: clean.text, mentions: allowed });
                  const tr = v.state.tr.replaceSelection(
                    fragDoc.slice(1, fragDoc.content.size - 1),
                  );
                  v.dispatch(tr.scrollIntoView());
                  return true;
                }
              } catch {
                // Malformed/untrusted payload: fall through to plain text.
              }
            }
            // 4. Plain text (preserve surrounding pills, strip rich HTML formatting)
            if (plain) {
              event.preventDefault();
              const fragDoc = docFromCanonicalDraft({ text: plain, mentions: [] });
              const tr = v.state.tr.replaceSelection(
                fragDoc.slice(1, fragDoc.content.size - 1),
              );
              v.dispatch(tr.scrollIntoView());
              return true;
            }
            return false;
          },
          keydown(v, event) {
            // Alt+Space push-to-talk shortcut (composer.tsx contract)
            if (event.altKey && !event.metaKey && !event.ctrlKey && event.code === "Space") {
              event.preventDefault();
              if (!event.repeat) callbacksRef.current.onVoiceShortcut?.();
              return true;
            }

            if (v.composing || event.isComposing) return false;

            const ps = pickerStateRef.current;
            if (ps.slashOpen) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (ps.slashItems.length > 0) {
                  setSlashActiveIndex((i) => (i + 1) % ps.slashItems.length);
                }
                return true;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                if (ps.slashItems.length > 0) {
                  setSlashActiveIndex((i) => (i - 1 + ps.slashItems.length) % ps.slashItems.length);
                }
                return true;
              }
              if (
                (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) ||
                event.key === "Tab"
              ) {
                if (ps.slashItems.length > 0) {
                  event.preventDefault();
                  const chosen = ps.slashItems[Math.min(ps.slashActiveIndex, ps.slashItems.length - 1)];
                  if (chosen) selectSlashRef.current(chosen);
                  return true;
                }
              }
              if (event.key === "Escape") {
                event.preventDefault();
                if (ps.slashTrigger) setSlashDismissedAt(ps.slashTrigger.from);
                return true;
              }
            }
            if (ps.open) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (ps.items.length > 0) {
                  setActiveIndex((i) => (i + 1) % ps.items.length);
                }
                return true;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                if (ps.items.length > 0) {
                  setActiveIndex((i) => (i - 1 + ps.items.length) % ps.items.length);
                }
                return true;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                if (ps.items.length > 0) {
                  event.preventDefault();
                  const chosen = ps.items[Math.min(ps.activeIndex, ps.items.length - 1)];
                  if (chosen) insertMentionRef.current(chosen);
                  return true;
                }
              }
              if (event.key === "Escape") {
                event.preventDefault();
                if (ps.trigger) setDismissedAt(ps.trigger.from);
                return true;
              }
            }

            // When the mention picker is closed, let Escape bubble to the outer HUD/modal
            // without ProseMirror's captureKeyDown calling preventDefault().
            if (event.key === "Escape") {
              return true;
            }

            // Plain Enter sends the message when picker is closed.
            if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
              event.preventDefault();
              callbacksRef.current.onSubmit();
              return true;
            }

            // Atomic caret stepping over selected mention nodes.
            if (v.state.selection instanceof NodeSelection) {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                const pos = v.state.selection.to;
                v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos)));
                return true;
              }
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                const pos = v.state.selection.from;
                v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos)));
                return true;
              }
            }
            return false;
          },
        },
      });

      viewRef.current = view;
      return () => {
        view.destroy();
        viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useLayoutEffect(() => {
      const view = viewRef.current;
      const host = hostRef.current;
      if (!view || !host || liveTextKey.getState(view.state) === liveText) return;
      view.dispatch(view.state.tr.setMeta(liveTextKey, liveText));
      // The newest words stay in sight.
      if (liveText) host.scrollTop = host.scrollHeight;
    }, [liveText]);

    // Keep dynamic ARIA attributes on ProseMirror DOM in sync.
    useEffect(() => {
      const el = viewRef.current?.dom;
      if (!el) return;
      el.setAttribute("aria-label", ariaLabel);
      if (ariaDescription) {
        el.setAttribute("aria-describedby", descId);
      } else {
        el.removeAttribute("aria-describedby");
      }
      if (composerContext) {
        el.setAttribute("data-composer-context", composerContext);
      } else {
        el.removeAttribute("data-composer-context");
      }
      el.setAttribute("data-composer", variant);
      el.setAttribute("data-placeholder", placeholder);
      el.setAttribute("aria-placeholder", placeholder);
      const anyPickerOpen = slashPickerOpen || pickerOpen;
      el.setAttribute("aria-expanded", anyPickerOpen ? "true" : "false");
      if (slashPickerOpen) {
        el.setAttribute("aria-controls", slashPickerId);
        if (slashMatches.length > 0) {
          el.setAttribute(
            "aria-activedescendant",
            `${slashPickerId}-opt-${Math.min(slashActiveIndex, slashMatches.length - 1)}`,
          );
        } else {
          el.removeAttribute("aria-activedescendant");
        }
      } else if (pickerOpen) {
        el.setAttribute("aria-controls", pickerId);
        if (search.items.length > 0) {
          el.setAttribute(
            "aria-activedescendant",
            `${pickerId}-opt-${Math.min(activeIndex, search.items.length - 1)}`,
          );
        } else {
          el.removeAttribute("aria-activedescendant");
        }
      } else {
        el.removeAttribute("aria-controls");
        el.removeAttribute("aria-activedescendant");
      }
    }, [
      ariaLabel,
      ariaDescription,
      descId,
      composerContext,
      variant,
      placeholder,
      slashPickerOpen,
      slashPickerId,
      slashMatches.length,
      slashActiveIndex,
      pickerOpen,
      pickerId,
      search.items.length,
      activeIndex,
    ]);

    // rAF-coalesced geometry recomputation on scroll and pane/window resize.
    useEffect(() => {
      if (!trigger && !slashTrigger) return;
      let raf = 0;
      const schedule = () => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          measureCaret();
        });
      };
      const host = hostRef.current;
      const pane = host?.closest<HTMLElement>("[data-pane]") ?? host?.closest<HTMLElement>("[data-composer-pane]") ?? null;
      const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
      if (ro && host) ro.observe(host);
      if (ro && pane) ro.observe(pane);
      host?.addEventListener("scroll", schedule, { passive: true });
      pane?.addEventListener("scroll", schedule, { passive: true });
      window.addEventListener("scroll", schedule, { passive: true, capture: true });
      window.addEventListener("resize", schedule, { passive: true });
      return () => {
        if (raf) cancelAnimationFrame(raf);
        ro?.disconnect();
        host?.removeEventListener("scroll", schedule);
        pane?.removeEventListener("scroll", schedule);
        window.removeEventListener("scroll", schedule, true);
        window.removeEventListener("resize", schedule);
      };
    }, [trigger, slashTrigger, measureCaret]);

    useImperativeHandle(
      ref,
      () => ({
        focus() {
          viewRef.current?.focus();
        },
        focusEnd() {
          const view = viewRef.current;
          if (!view) return;
          const end = view.state.doc.content.size;
          const sel = TextSelection.near(view.state.doc.resolve(end), -1);
          view.dispatch(view.state.tr.setSelection(sel).scrollIntoView());
          view.focus();
        },
        clear() {
          const view = viewRef.current;
          if (!view) return;
          const emptyDoc = mentionSchema.nodes.doc.create(null, [
            mentionSchema.nodes.paragraph.create(),
          ]);
          const next = EditorState.create({
            doc: emptyDoc,
            schema: mentionSchema,
            plugins: view.state.plugins,
          });
          view.updateState(next);
          setEmpty(true);
          setMentionRefs([]);
          setTrigger(null);
          setDismissedAt(null);
          setSlashTrigger(null);
          setSlashDismissedAt(null);
          setCaretRect(null);
          setCapNotice(false);
        },
        setDraft(raw: string) {
          const view = viewRef.current;
          if (!view) return;
          const draft = decodeDraftWire(raw);
          const { registry, context } = slashConfigRef.current;
          const doc = docFromCanonicalDraft(draft, {
            canPillifySlashCommand: (name) =>
              getAvailableSlashCommand(registry, context, name) !== null,
          });
          const next = EditorState.create({
            doc,
            schema: mentionSchema,
            // Typing goes on after the draft, not in front of it.
            selection: Selection.atEnd(doc),
            plugins: view.state.plugins,
          });
          view.updateState(next);
          const ser = serializeDoc(doc);
          setEmpty(ser.text.length === 0 && ser.mentionCount === 0);
          setMentionRefs(ser.refs);
          setTrigger(null);
          setDismissedAt(null);
          setSlashTrigger(null);
          setSlashDismissedAt(null);
          setCaretRect(null);
        },
        insertPlainText(text: string) {
          const view = viewRef.current;
          if (!view || !text) return;
          const fragDoc = docFromCanonicalDraft({ text, mentions: [] });
          const tr = view.state.tr.replaceSelection(
            fragDoc.slice(1, fragDoc.content.size - 1),
          );
          view.dispatch(tr.scrollIntoView());
          view.focus();
        },
        ensureCommandPrefix(name: string) {
          const view = viewRef.current;
          if (!view) return;
          const normalized = name.toLowerCase();
          const firstBlock = view.state.doc.firstChild;
          const alreadyPill =
            firstBlock?.firstChild?.type.name === "slashCommand" &&
            String(firstBlock.firstChild.attrs.name) === normalized;
          if (!alreadyPill) {
            const cur = serializeDoc(view.state.doc).text;
            if (cur.trim().toLowerCase() === `/${normalized}` && firstBlock) {
              const from = 1;
              const to = 1 + firstBlock.content.size;
              const { registry, context } = slashConfigRef.current;
              if (getAvailableSlashCommand(registry, context, normalized)) {
                const node = mentionSchema.nodes.slashCommand.create({ name: normalized });
                view.dispatch(closeHistory(view.state.tr.replaceWith(from, to, node)).scrollIntoView());
              } else {
                view.dispatch(view.state.tr.insertText(`/${name} `, from, to).scrollIntoView());
              }
            }
          }
          const end = view.state.doc.content.size;
          const sel = TextSelection.near(view.state.doc.resolve(end), -1);
          view.dispatch(view.state.tr.setSelection(sel).scrollIntoView());
          view.focus();
        },
        getSerialized() {
          const view = viewRef.current;
          if (!view) return { text: "", refs: [], mentions: [], mentionCount: 0 };
          return serializeDoc(view.state.doc);
        },
        getElement() {
          return viewRef.current?.dom ?? null;
        },
      }),
      [],
    );

    return (
      <>
        <div
          ref={hostRef}
          className={styles.host}
          data-composer-host={variant}
        >
          {empty && !liveText && <span className={styles.placeholder}>{placeholder}</span>}
        </div>
        {capNotice && (
          <div className={styles.capNotice} role="status">
            Up to {MENTION_CAP} references per message
          </div>
        )}
        {ariaDescription && (
          <span id={descId} className={styles.srOnly}>
            {ariaDescription}
          </span>
        )}
        <div className={styles.srOnly} aria-live="polite" aria-atomic="true">
          {announcement}
        </div>
        <SlashCommandPicker data-command="chat.write"
          id={slashPickerId}
          open={slashPickerOpen}
          caret={caretRect}
          paneRect={paneRect}
          query={slashTrigger?.query ?? ""}
          items={slashMatches}
          activeIndex={Math.min(slashActiveIndex, Math.max(0, slashMatches.length - 1))}
          onSelect={selectSlashItem}
          onHover={setSlashActiveIndex}
        />
        <MentionPicker data-command="chat.write"
          id={pickerId}
          open={pickerOpen}
          caret={caretRect}
          paneRect={paneRect}
          query={trigger?.query ?? ""}
          kindFilter={trigger?.kindFilter}
          items={search.items}
          facets={search.facets}
          activeIndex={Math.min(activeIndex, Math.max(0, search.items.length - 1))}
          loading={search.loading}
          error={search.error}
          onSelect={insertMentionItem}
          onHover={setActiveIndex}
        />
      </>
    );
  },
);
