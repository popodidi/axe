/**
 * Find (⌘F), the same for every surface: one `Find` per header, which owns
 * the field's state, and one set of keys that goes to the surface in use.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from "react";
import { isMacPlatform } from "../../shared/shortcuts";
import { useAxe } from "../api";
import { isEditableElement, MODAL_GUARD_SELECTOR } from "../canvas/close-active-pane";
import { chatOwnsKey } from "../key-scope";
import { pageFind } from "./page-find";
import type { FindCount, FindSource, FindSurface } from "./surface";
import { viewFind } from "./view-find";

export type FindState = {
  open: boolean;
  query: string;
  /** null: still searching. */
  count: FindCount | null;
  /** Goes up each time ⌘F asks for the field. */
  asked: number;
};

const NONE: FindCount = { current: 0, total: 0 };
/** The last words searched on each surface, until the window closes. */
const last = new Map<string, { query: string; source: FindSource | null }>();

const inField = (el: Element | null) => !!el?.closest("[data-find-bar]");

export class Find {
  private state: FindState = { open: false, query: "", count: NONE, asked: 0 };
  private readonly listeners = new Set<() => void>();
  private source: FindSource | null = null;
  private surface: FindSurface | null = null;
  private before: Element | null = null;

  /** `memory`: what the last words are kept under. */
  constructor(private readonly memory: string) {}

  readonly get = (): FindState => this.state;
  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  private set(next: Partial<FindState>): void {
    this.state = { ...this.state, ...next };
    this.listeners.forEach((fn) => fn());
  }

  /** What is shown now can be searched with `source`; null: it cannot. */
  setSource(source: FindSource | null): void {
    this.source = source;
    if (!this.state.open) return;
    // Content that is replaced leaves and comes back in one go.
    queueMicrotask(() => {
      if (!this.state.open || this.source !== source) return;
      if (!source) return this.close();
      this.surface?.close(false);
      if (source.ownWords && last.get(this.memory)?.source !== source) this.set({ query: "", count: NONE });
      this.start(source);
    });
  }

  private start(source: FindSource): void {
    const surface = source((count) => this.surface === surface && this.set({ count }));
    this.surface = surface;
    if (this.state.query.trim()) surface.search(this.state.query);
  }

  /** ⌘F. False when there is nothing here to search. */
  show(): boolean {
    if (!this.source) return false;
    if (this.state.open) {
      this.set({ asked: this.state.asked + 1 });
      return true;
    }
    this.before = document.activeElement;
    const words = last.get(this.memory);
    this.set({ open: true, query: words && (!this.source.ownWords || words.source === this.source) ? words.query : "", count: NONE, asked: this.state.asked + 1 });
    this.start(this.source);
    return true;
  }

  type(query: string): void {
    last.set(this.memory, { query, source: this.source });
    this.set({ query });
    if (query.trim()) this.surface?.search(query);
    else {
      this.surface?.clear();
      this.set({ count: NONE });
    }
  }

  step(direction: 1 | -1): void {
    this.surface?.step(direction);
  }

  close(): void {
    if (!this.state.open) return;
    const active = document.activeElement;
    const had = !active || active === document.body || inField(active);
    const { before, surface } = this;
    this.surface = this.before = null;
    this.set({ open: false, count: NONE });
    surface?.close(had);
    if (had && before instanceof HTMLElement && before !== document.body && before.isConnected) before.focus({ preventScroll: true });
  }
}

export const useFindState = (find: Find): FindState => useSyncExternalStore(find.subscribe, find.get, find.get);

/* ---- A surface: its header and its content ---- */

const finds = new Map<string, Find>();
/** The preview above the canvas; a pane goes by its id. */
export const PREVIEW = "preview";

/** The find of a header. `id`: what the keys call the surface, `memory` what its last words are kept under. */
export function useFind(id: string, memory: string = id): Find {
  const find = useMemo(() => new Find(memory), [memory]);
  useEffect(() => {
    finds.set(id, find);
    return () => {
      if (finds.get(id) === find) finds.delete(id);
      find.close();
    };
  }, [id, find]);
  return find;
}

export type FindScope = { id: string; find: Find; box: RefObject<HTMLElement | null> };
/** From the header's owner to its content. `id`: as in `useFind`, `box`: the element around both. */
export const FindContext = createContext<FindScope | null>(null);

/** What ⌘F searches while this content is shown. */
export function useFindSource(source: FindSource | null): void {
  const find = useContext(FindContext)?.find;
  useLayoutEffect(() => {
    if (!find || !source) return;
    find.setSource(source);
    return () => find.setSource(null);
  }, [find, source]);
}

/** The pane's own page can be searched. */
export function usePageFind(on = true): void {
  const box = useContext(FindContext)?.box;
  useFindSource(useMemo(() => (on && box ? pageFind(() => box.current?.querySelector<HTMLElement>("[data-pane-body]") ?? null) : null), [on, box]));
}

/** The pane's native view can be searched. */
export function useViewFind(paneId: string, on: boolean): void {
  const api = useAxe();
  useFindSource(useMemo(() => (on && api.findInView ? viewFind(api, paneId) : null), [api, paneId, on]));
}

/** The side or full chat; a chat in a pane goes by the pane's id. */
export const CHAT = "chat";
/** A chat and its open thread are searched apart: the keys ask which of the two is in use. */
const chats = new Map<string, () => Find>();
export function useChatFinds(id: string, inUse: () => Find): void {
  const now = useRef(inUse);
  useLayoutEffect(() => {
    now.current = inUse;
  });
  useEffect(() => {
    const ask = () => now.current();
    chats.set(id, ask);
    return () => {
      if (chats.get(id) === ask) chats.delete(id);
    };
  }, [id]);
}

/* ---- Keys ---- */

/** The find of the surface in use: the preview, else the chat or the focused pane. Nothing under another layer. */
function findFor(e: KeyboardEvent, form: string | null, paneId: string | null): Find | undefined {
  const layers = [...document.querySelectorAll(MODAL_GUARD_SELECTOR)];
  if (layers.some((l) => !l.matches("[data-preview-modal]"))) return undefined;
  if (layers.length) return finds.get(PREVIEW);
  const id = chatOwnsKey(e, form ?? "side") ? CHAT : paneId;
  if (!id) return undefined;
  return chats.get(id)?.() ?? finds.get(id);
}

/** ⌘F, ⌘G, ⌘⇧G and Esc (Ctrl for ⌘ elsewhere). Returns the cleanup. */
export function findKeys(now: () => { form: string | null; paneId: string | null }): () => void {
  const mac = isMacPlatform();
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.altKey) return;
    const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    const key = e.key.toLowerCase();
    const esc = e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    // Without ⌘ a shell keeps Ctrl+F and Ctrl+G: there, as in other terminals, Ctrl+Shift+F opens find.
    const shell = !mac && e.target instanceof Element && !!e.target.closest("[data-terminal] .xterm");
    if (!esc && !(primary && (shell ? key === "f" && e.shiftKey : key === "g" || (key === "f" && !e.shiftKey)))) return;
    const { form, paneId } = now();
    const find = findFor(e, form, paneId);
    if (!find) return;
    if (key === "f") {
      if (!e.repeat && !find.show()) return;
    } else {
      if (!find.get().open) return;
      if (key === "g") find.step(e.shiftKey ? -1 : 1);
      // Another field of the pane has its own Esc.
      else if (e.target instanceof Element && isEditableElement(e.target) && !inField(e.target)) return;
      else find.close();
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  // Before the layers' and the chat's own Esc.
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
