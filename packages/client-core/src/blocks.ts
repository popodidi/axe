/**
 * The blocks a described widget is made of. A widget's `describe()` returns
 * them, and each client draws each type once, in its own style.
 *
 * Blocks carry meaning, never layout: no widths, columns or colours. A widget
 * that needs those is `custom` (widget.ts).
 */
import type { TouchScope } from "@axe-os/data-hub";

/** How a thing does: `ok` working, `warn` waiting or degraded, `failed` needs a look, `idle` stopped or over. */
export type Tone = "ok" | "warn" | "failed" | "idle";

/** The sign beside a thing: how it does (`live` while it is at work), or a task's state, which has its own sign everywhere. */
export type Mark = { tone: Tone; live?: boolean } | { task: string };

/** What a tap does: opens an item (`task:12`, `run:bot/9`), changes settings, or reads data again. */
export type Action = { open: string } | { set: Readonly<Record<string, string | undefined>> } | { reload: TouchScope };

/** One number with its label; `null` while it is not known. */
export type Stat = { label: string; value: number | string | null; mark: Mark };

export type Choice = { value: string; label: string };

/** A control that sets the setting `key`: `pills` for a few choices all in sight, `select` for a longer list, `search` for typed words. */
export type Filter =
  | { kind: "pills" | "select"; key: string; label: string; value: string; options: readonly Choice[] }
  | { kind: "search"; key: string; label: string; value: string; placeholder: string };

/** A node or a runtime that a client with a settings page for it opens there; the widget itself changes nothing. */
export type Managed = { node: string; runtime?: string };

export type Row = {
  /** Names the row in its list. */
  key: string;
  mark: Mark;
  /** Its state in a word or two. */
  state: string;
  /** What it belongs to, read before the title: an id (`#12`) or a name. */
  id?: string;
  name?: string;
  title: string;
  /** The title is someone's own words for it: never cut. */
  whole?: boolean;
  /** Whose or what kind it is, read after the title. */
  by?: string;
  /** One quiet line below: why it fails, what it does now. */
  detail?: string;
  /** Where it runs or who has it; the first to go where there is little room. */
  where?: string;
  /** How long it took, or takes so far. */
  took?: string;
  /** A time in words, and the moment it means. */
  time?: { text: string; at?: string };
  /** Its full name, for a tooltip. */
  about?: string;
  /** What a tap does. Without one the row is only read. */
  action?: Action;
  /** What it is, for a client that has a settings page for it. */
  manages?: Managed;
  /** A row that opens in place: what is in it, or `null` while it is closed. */
  inside?: readonly Block[] | null;
};

/** One thing with its state and what is known about it. */
export type Card = { key: string; mark: Mark; state: string; title: string; note?: string; manages?: Managed; blocks: readonly Block[] };

/** A share of a whole; `percent` is null when not known, `high` when it is close to full. */
export type Bar = { label: string; about: string; percent: number | null; text: string; detail?: string; high?: boolean };

export type Block =
  | { type: "stats"; label: string; items: readonly Stat[] }
  | { type: "filters"; items: readonly Filter[] }
  /** `of` says what the rows are where a widget has more than one kind. */
  | { type: "list"; of?: string; label: string; rows: readonly Row[] }
  | { type: "cards"; of: string; items: readonly Card[] }
  | { type: "bars"; items: readonly Bar[] }
  /** Blocks under a heading; `aside` is a count or a word about them. */
  | { type: "section"; key?: string; title: string; aside?: number | string; blocks: readonly Block[] }
  /** `quiet` for a remark beside the content. */
  | { type: "text"; text: string; quiet?: boolean }
  | { type: "log"; label: string; text: string }
  /** `error`: it could not be read. `empty`: there is nothing. `partial`: there is more than is shown. */
  | { type: "notice"; kind: "error" | "empty" | "partial"; text: string; action?: { label: string; action: Action } }
  /** Not here yet; about `rows` rows will come. */
  | { type: "loading"; label: string; rows: number };

export type BlockType = Block["type"];
export type BlockOf<T extends BlockType> = Extract<Block, { type: T }>;
