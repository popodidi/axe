/**
 * How Desktop draws each block a described widget is made of
 * (`@axe-os/client-core` blocks.ts). `BLOCKS` names every type, so a new one
 * without a component here does not compile. Styles are the overviews'
 * (`presets/overview-preset.module.css`).
 */
import { memo, type MouseEvent, type ReactNode } from "react";
import { same, type Action, type Block, type BlockOf, type BlockType, type Card, type Filter, type Managed, type Row, type Values } from "@axe-os/client-core";
import { Alert, Button, LiveDot, Search, Select, Skeleton, StatusIcon } from "@axe-os/ui";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { Chevron, markData, Pills, StatTile } from "./presets/overview-parts";
import styles from "./presets/overview-preset.module.css";

export type BlockContext = {
  /** The widget's name in test ids: `services` of `axe.services`. */
  name: string;
  paneId: string;
  /** The item a pane beside this one shows (`task:12`). */
  shown: string | null;
  /** Typed words as they are in the box, ahead of the blocks. */
  typed: Values;
  /** Stable, so a row that did not change is not drawn again. */
  act: (action: Action, e: LinkModifiers) => void;
  type: (key: string, text: string) => void;
  /** Opens a node or runtime in Settings. */
  manage: (what: Managed) => void;
  /** Inside a section. */
  nested?: boolean;
};

type Drawn<T extends BlockType> = { block: BlockOf<T>; ctx: BlockContext };

/** Of the context only the parts a row or card draws with. */
const sameDrawn = (a: { of: string; ctx: BlockContext; item: unknown; selected?: boolean }, b: typeof a) =>
  a.selected === b.selected && a.of === b.of && a.ctx.act === b.ctx.act && a.ctx.name === b.ctx.name && same(a.item, b.item);

function StatsBlock({ block, ctx }: Drawn<"stats">) {
  return (
    <dl className={styles.strip} aria-label={block.label} data-testid={`${ctx.name}-strip-${ctx.paneId}`}>
      {block.items.map((s) => (
        <StatTile key={s.label} {...s} />
      ))}
    </dl>
  );
}

function FilterField({ filter: f, ctx }: { filter: Filter; ctx: BlockContext }) {
  if (f.kind === "search")
    return (
      <Search
        data-command="pane.settings"
        compact
        className={styles.search}
        placeholder={f.placeholder}
        aria-label={f.label}
        value={String(ctx.typed[f.key] ?? "")}
        onChange={(e) => ctx.type(f.key, e.currentTarget.value)}
      />
    );
  const pick = (value: string) => ctx.act({ set: { [f.key]: value } }, {});
  if (f.kind === "select") return <Select data-command="pane.settings" ariaLabel={f.label} value={f.value} options={[...f.options]} onChange={pick} />;
  return <Pills data-command="pane.settings" label={f.label} options={f.options.map((o) => ({ id: o.value, label: o.label }))} value={f.value} onChange={pick} />;
}

function FiltersBlock({ block, ctx }: Drawn<"filters">) {
  const pills = block.items.filter((f) => f.kind === "pills");
  const fields = block.items.filter((f) => f.kind !== "pills");
  return (
    <div className={styles.controls}>
      {pills.map((f) => (
        <FilterField key={f.key} filter={f} ctx={ctx} />
      ))}
      {fields.length > 0 && (
        <div className={styles.fields}>
          {fields.map((f) => (
            <FilterField key={f.key} filter={f} ctx={ctx} />
          ))}
        </div>
      )}
    </div>
  );
}

function RowContent({ row }: { row: Row }) {
  const mark = markData(row.mark);
  return (
    <>
      <span className={styles.lead} {...mark} aria-hidden="true">
        {"task" in row.mark ? <StatusIcon state={row.mark.task} /> : row.mark.live ? <LiveDot live /> : <span className={styles.dot} {...mark} />}
      </span>
      <span className={styles.main}>
        <span className={styles.line}>
          {row.id && <span className={styles.id}>{row.id}</span>}
          {row.name && <span className={styles.who}>{row.name}</span>}
          <span className={styles.rowTitle} data-named={row.whole ? "" : undefined}>
            {row.title}
          </span>
          {row.by && <span className={styles.who}>{row.by}</span>}
        </span>
        {row.detail && <span className={styles.detail}>{row.detail}</span>}
      </span>
      <span className={styles.rowMeta}>
        <span className={styles.status} {...mark}>
          {row.state}
        </span>
        {row.where && <span className={styles.agent}>{row.where}</span>}
        {row.took !== undefined && <span className={styles.num}>{row.took}</span>}
        {row.time &&
          (row.time.at ? (
            <time className={styles.time} dateTime={row.time.at}>
              {row.time.text}
            </time>
          ) : (
            <span className={styles.time}>{row.time.text}</span>
          ))}
        {row.inside !== undefined && <Chevron open={row.inside !== null} />}
      </span>
    </>
  );
}

const RowItem = memo(function RowItem({ item: row, of, selected, ctx }: { item: Row; of: string; selected: boolean; ctx: BlockContext }) {
  const { action } = row;
  const testId = `${ctx.name}-${of}-${row.key}`;
  const { manages } = row;
  if (manages)
    return (
      <li>
        <button data-command="node.view" type="button" className={styles.row} {...markData(row.mark)} data-testid={testId} title={row.about} onClick={() => ctx.manage(manages)}>
          <RowContent row={row} />
        </button>
      </li>
    );
  if (!action)
    return (
      <li className={styles.staticRow} data-testid={testId}>
        <RowContent row={row} />
      </li>
    );
  const link = "open" in action ? action.open : undefined;
  const folds = row.inside !== undefined;
  const press = (e: MouseEvent<HTMLButtonElement>) => ctx.act(action, e);
  const button = {
    type: "button",
    className: styles.row,
    ...markData(row.mark),
    "data-selected": selected || Boolean(row.inside) || undefined,
    "aria-current": selected ? "true" : undefined,
    "aria-expanded": folds ? row.inside !== null : undefined,
    "data-testid": testId,
    title: row.about,
    children: <RowContent row={row} />,
  } as const;
  return (
    <li className={folds ? styles.item : undefined}>
      {link ? <button data-command="link.open" data-link={link} onClick={press} {...button} /> : <button data-command="pane.press" onClick={press} {...button} />}
      {row.inside && (
        <div className={styles.drawer} data-testid={`${ctx.name}-log-${row.key}`}>
          <Blocks blocks={row.inside} ctx={ctx} />
        </div>
      )}
    </li>
  );
}, sameDrawn);

function ListBlock({ block, ctx }: Drawn<"list">) {
  return (
    <ul className={styles.list} aria-label={block.label} data-testid={block.of ? undefined : `${ctx.name}-list-${ctx.paneId}`}>
      {block.rows.map((r) => (
        <RowItem key={r.key} item={r} of={block.of ?? "row"} selected={r.action !== undefined && "open" in r.action && r.action.open === ctx.shown} ctx={ctx} />
      ))}
    </ul>
  );
}

const CardItem = memo(function CardItem({ item: card, of, ctx }: { item: Card; of: string; ctx: BlockContext }) {
  const mark = markData(card.mark);
  const { manages } = card;
  return (
    <article className={styles.card} data-opens={manages ? "" : undefined} aria-label={card.title} data-testid={`${ctx.name}-${of}-${card.key}`}>
      <header className={styles.cardHead}>
        <span className={styles.dot} {...mark} aria-hidden="true" />
        {manages ? (
          <button data-command="node.view" type="button" className={styles.cardTitle} aria-label={`${card.title}: open in Settings`} title={card.title} onClick={() => ctx.manage(manages)}>
            {card.title}
          </button>
        ) : (
          <span className={styles.cardTitle}>{card.title}</span>
        )}
        <span className={styles.status} {...mark}>
          {card.state}
        </span>
        {card.note && <span className={styles.cardMeta}>{card.note}</span>}
      </header>
      <Blocks blocks={card.blocks} ctx={ctx} />
    </article>
  );
}, sameDrawn);

function CardsBlock({ block, ctx }: Drawn<"cards">) {
  return (
    <div className={styles.cards} data-testid={`${ctx.name}-${block.of}s-${ctx.paneId}`}>
      {block.items.map((c) => (
        <CardItem key={c.key} item={c} of={block.of} ctx={ctx} />
      ))}
    </div>
  );
}

function BarsBlock({ block }: Drawn<"bars">) {
  return (
    <dl className={styles.meters}>
      {block.items.map((b) => (
        <div key={b.label} className={styles.meter}>
          <dt className={styles.meterLabel}>{b.label}</dt>
          <dd className={styles.meterValue}>{b.text}</dd>
          <div className={styles.bar} role="meter" aria-label={b.about} aria-valuemin={0} aria-valuemax={100} aria-valuenow={b.percent === null ? undefined : Math.round(b.percent)}>
            <span className={styles.barFill} data-high={b.high || undefined} style={{ width: `${Math.min(100, Math.max(0, b.percent ?? 0))}%` }} />
          </div>
          {b.detail && <span className={styles.meterDetail}>{b.detail}</span>}
        </div>
      ))}
    </dl>
  );
}

function SectionBlock({ block, ctx }: Drawn<"section">) {
  const inside = <Blocks blocks={block.blocks} ctx={{ ...ctx, nested: true }} />;
  if (ctx.nested)
    return (
      <div className={styles.group} data-testid={block.key && `${ctx.name}-${block.key}`}>
        <h4 className={styles.groupHead}>
          <span>{block.title}</span>
          {block.aside !== undefined && <span>{block.aside}</span>}
        </h4>
        {inside}
      </div>
    );
  return (
    <section className={styles.section} aria-label={block.title}>
      <h3 className={styles.sectionHead}>
        <span>{block.title}</span>
        {block.aside !== undefined && <span className={styles.sectionCount}>{block.aside}</span>}
      </h3>
      {inside}
    </section>
  );
}

function NoticeBlock({ block, ctx }: Drawn<"notice">) {
  const { action } = block;
  const press = (e: MouseEvent<HTMLButtonElement>) => action && ctx.act(action.action, e);
  const look = { size: "sm", variant: block.kind === "empty" ? "ghost" : undefined, children: action?.label } as const;
  const button =
    action && ("reload" in action.action ? <Button data-command="pane.press" onClick={press} {...look} /> : <Button data-command="pane.settings" onClick={press} {...look} />);
  switch (block.kind) {
    case "error":
      return (
        <div className={styles.stateBox}>
          <Alert>{block.text}</Alert>
          {button}
        </div>
      );
    case "empty":
      return (
        <div className={styles.empty} role="status">
          <span>{block.text}</span>
          {button}
        </div>
      );
    case "partial":
      return (
        <p className={styles.more} role="status">
          {block.text}
        </p>
      );
  }
}

const BLOCKS: { [T in BlockType]: (p: Drawn<T>) => ReactNode } = {
  stats: StatsBlock,
  filters: FiltersBlock,
  list: ListBlock,
  cards: CardsBlock,
  bars: BarsBlock,
  section: SectionBlock,
  notice: NoticeBlock,
  text: ({ block }) => <p className={block.quiet ? styles.more : styles.cardFoot}>{block.text}</p>,
  log: ({ block }) => (
    <pre className={styles.logText} tabIndex={0} aria-label={block.label}>
      {block.text}
    </pre>
  ),
  loading: ({ block }) => (
    <div className={styles.stateBox}>
      <Skeleton label={block.label} lines={block.rows} />
    </div>
  ),
};

export function Blocks({ blocks, ctx }: { blocks: readonly Block[]; ctx: BlockContext }) {
  return blocks.map((block, i) => {
    const Draw = BLOCKS[block.type] as (p: { block: Block; ctx: BlockContext }) => ReactNode;
    return <Draw key={`${block.type}-${i}`} block={block} ctx={ctx} />;
  });
}
