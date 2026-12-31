/**
 * A pane's view of a shell: the terminal emulator (xterm.js) over the wire of
 * `shared/terminal.ts`. The shell itself is Main's (`main/terminal/`).
 */
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { AxeApi } from "../../../shared/ipc";
import { isMacPlatform } from "../../../shared/shortcuts";
import { terminalFind, type TerminalFind, type TerminalFindColors } from "../../find/terminal-find";
import { isAppKeyInTerminal, sameSource, type TerminalCall, type TerminalEnd, type TerminalEvent, type TerminalScreen, type TerminalSize, type TerminalSource } from "../../../shared/terminal";

const SCROLLBACK = 10_000;
/** What a pane too small to measure starts with. */
const DEFAULT_SIZE: TerminalSize = { cols: 80, rows: 24 };

const COLORS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

function theme(el: Element): ITheme {
  const css = getComputedStyle(el);
  const token = (name: string) => css.getPropertyValue(name).trim() || undefined;
  const text = token("--text-primary");
  const out: ITheme = {
    foreground: text,
    background: token("--canvas-pane-bg-focused"),
    cursor: text,
    cursorAccent: token("--canvas-pane-bg-focused"),
    selectionBackground: token("--selection-bg"),
  };
  for (const c of COLORS) {
    out[c] = token(`--term-${c}`);
    out[`bright${c[0].toUpperCase()}${c.slice(1)}` as "brightRed"] = token(`--term-bright-${c}`);
  }
  return out;
}

/** Find's marks (styles/desktop-tokens.css) as a cell can have them: laid over the pane's own color. */
function findColors(el: Element): TerminalFindColors {
  const css = getComputedStyle(el);
  const g = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
  const over = (...names: string[]) => {
    for (const name of names) {
      g.fillStyle = css.getPropertyValue(name).trim();
      g.fillRect(0, 0, 1, 1);
    }
    return `#${[...g.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  };
  return { match: over("--canvas-pane-bg-focused", "--find-match-bg"), current: over("--find-current-bg"), ink: over("--find-current-ink") };
}

/** What the pane shows: no session yet, one that runs, or one that is over. */
export type TerminalSession = { id: string; source: TerminalSource; owner: boolean; end: TerminalEnd | null };
export type TerminalState = "none" | TerminalSession;

export class TerminalView {
  private readonly term: Terminal;
  /** ⌘F in the shell's screen and scrollback. */
  readonly find: TerminalFind;
  private readonly fitter = new FitAddon();
  private readonly encoder = new TextEncoder();
  private readonly mac = isMacPlatform();
  private readonly off: () => void;
  private size: TerminalSize | null = null;
  private session: TerminalSession | null = null;
  /** The session whose output is drawn now, and which gets what is typed. */
  private drawing: string | null = null;
  /** The shell the user asked for and that is not there yet, what they typed for it, and what the last one still draws. */
  private starting: { source: TerminalSource; owner: boolean; typed: Uint8Array[]; last: { undrawn: number } } | null = null;
  /** Of the session shown: its output the emulator has not drawn yet. */
  private output = { undrawn: 0 };
  /** Output from before this view came: its questions were answered then. */
  private replaying = 0;

  constructor(
    private readonly box: HTMLElement,
    private readonly api: AxeApi,
    private readonly paneId: string,
    on: { state(s: TerminalState): void; link(e: MouseEvent, url: string): void },
  ) {
    const css = getComputedStyle(box);
    const number = (name: string, fallback: number) => Number(css.getPropertyValue(name)) || fallback;
    const term = new Terminal({
      allowProposedApi: true, // Wide characters by today's Unicode.
      cursorInactiveStyle: "outline",
      fontFamily: css.fontFamily || "monospace",
      fontSize: number("--term-font-size", 13),
      lineHeight: number("--term-line-height", 1.25),
      linkHandler: { activate: (e, url) => on.link(e, url) },
      logLevel: "off", // It would quote the output.
      macOptionClickForcesSelection: true,
      minimumContrastRatio: 4.5,
      scrollback: SCROLLBACK,
      theme: theme(box),
    });
    this.term = term;
    this.find = terminalFind(term, () => findColors(box));
    term.loadAddon(this.fitter);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon((e, url) => on.link(e, url)));
    term.attachCustomKeyEventHandler((e) => this.key(e));
    term.onData((text) => this.write(this.encoder.encode(text)));
    term.onBinary((text) => this.write(Uint8Array.from(text, (c) => c.charCodeAt(0))));
    term.open(box);
    term.textarea?.addEventListener("focus", () => this.call({ op: "focus", on: true }));
    term.textarea?.addEventListener("blur", () => this.call({ op: "focus", on: false }));

    this.off = api.onTerminal!((e: TerminalEvent) => {
      if (e.paneId !== paneId) return;
      if (e.type === "data") this.show(e.data);
      else if (e.type === "size") term.resize(e.size.cols, e.size.rows);
      else if (e.type === "end") {
        this.over();
        if (this.session) on.state((this.session = { ...this.session, end: e.end }));
      } else {
        // After what the last session still has to draw.
        const { screen } = e;
        this.output = { undrawn: 0 };
        term.write("", () => {
          term.reset();
          this.drawing = screen?.sessionId ?? null;
          if (screen) this.started(screen);
        });
        term.options.disableStdin = false;
        this.session = null;
        if (!e.screen) return on.state("none");
        const { cols, rows, data, end, sessionId: id, source, owner } = e.screen;
        term.resize(cols, rows);
        if (data.byteLength) {
          this.replaying++;
          this.show(data, () => this.replaying--);
        }
        if (end) this.over();
        on.state((this.session = { id, source, owner, end }));
      }
    });
    this.size = this.measure();
    this.call({ op: "attach", size: this.size });
  }

  /** A new shell in place of the one shown. */
  start(source: TerminalSource, owner: boolean): void {
    this.starting = { source, owner, typed: [], last: this.output };
    this.term.options.disableStdin = false;
    this.call({ op: "start", source, owner, after: this.session?.id ?? null, size: this.size ?? DEFAULT_SIZE });
    this.term.focus();
  }

  focus(): void {
    this.term.focus();
  }

  /** The pane has a new size, or shows again. */
  fit(): void {
    const size = this.measure();
    if (!size || (size.cols === this.size?.cols && size.rows === this.size.rows)) return;
    this.size = size;
    this.call({ op: "resize", size });
  }

  retheme(): void {
    this.term.options.theme = theme(this.box);
    this.find.retheme();
  }

  dispose(): void {
    this.off();
    this.call({ op: "detach" });
    this.term.dispose();
  }

  private measure(): TerminalSize | null {
    if (!this.box.clientWidth || !this.box.clientHeight) return null;
    const size = this.fitter.proposeDimensions();
    return size && size.cols > 0 && size.rows > 0 ? { cols: size.cols, rows: size.rows } : null;
  }

  private show(data: Uint8Array, then?: () => void): void {
    const { output } = this;
    output.undrawn++;
    this.term.write(data, () => {
      output.undrawn--;
      if (data.byteLength) this.call({ op: "drawn", bytes: data.byteLength });
      then?.();
    });
  }

  private over(): void {
    this.term.options.disableStdin = true;
    this.term.write("\x1b[?25l");
  }

  /** Hands over what was typed for this shell, if it is the one asked for. */
  private started({ sessionId: to, source, owner }: TerminalScreen): void {
    const asked = this.starting;
    this.starting = null;
    if (asked && asked.owner === owner && sameSource(asked.source, source)) for (const data of asked.typed) this.call({ op: "write", to, data });
  }

  private write(data: Uint8Array): void {
    if (this.starting) {
      // While the last shell's output is drawn, this may be the emulator's answer to it.
      if (!this.starting.last.undrawn) this.starting.typed.push(data);
      return;
    }
    if (this.drawing && !this.replaying) this.call({ op: "write", to: this.drawing, data });
  }

  private call(call: TerminalCall): void {
    this.api.terminal?.(this.paneId, call);
  }

  /** Whether the shell takes the key; the rest stays with the app and the system (copy, paste). */
  private key(e: KeyboardEvent): boolean {
    const key = e.key.toLowerCase();
    if (isAppKeyInTerminal({ key: e.key, meta: e.metaKey, control: e.ctrlKey, shift: e.shiftKey, alt: e.altKey }, this.mac)) {
      if (e.type !== "keydown") return false;
      if (this.mac && key === "a" && !e.shiftKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        this.term.selectAll();
      } else if (!this.mac && key === "x") {
        e.preventDefault();
        this.term.blur();
        this.box.focus();
      }
      return false;
    }
    // Ctrl+C and Ctrl+V are the shell's here: with Shift they copy and paste.
    const clipboard = !this.mac && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (key === "c" || key === "v");
    if (e.type === "keydown") {
      // Not the app's shortcuts, which listen above.
      e.stopPropagation();
      if (clipboard && key === "c") {
        e.preventDefault();
        document.execCommand("copy");
      }
    }
    return !clipboard;
  }
}
