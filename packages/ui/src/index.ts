// @axe-os/ui: Quiet tokens (./styles/*), headless-based React primitives,
// shared style lint (./lint) and TS MBT helpers (./testing). Plan §5.
export { Button, type ButtonProps } from "./components/button";
export { Tag, StatusPill, StatusIcon, LabelChips, OneLine } from "./components/badge";
export { Panel, PanelHead } from "./components/panel";
export { SectionLabel } from "./components/section-label";
export { Table, Th, Td } from "./components/table";
export { Input, InputBox, Search, Select, Filter } from "./components/field";
export { choices, splitValue, type Option } from "./components/select";
export { EmptyState, Skeleton, Alert, Kbd, LiveDot, Spinner } from "./components/feedback";
export { Tabs } from "./components/tabs";
export { CopyButton, type CopyHandler } from "./components/command";
export { cx } from "./components/cx";
export { Dialog, AlertDialog, DialogClose, layerOpen } from "./components/dialog";
export { Popover, AnchoredPopover, PopoverRow, Tooltip, TooltipProvider } from "./components/popover";
export { ActionMenu, type ActionItem } from "./components/action-menu";
export { QrCode } from "./components/qr-code";
export {
  ToastProvider,
  useToast,
  TOAST_LIMIT,
  TOAST_TIMEOUT_MS,
  type ToastApi,
  type ToastKind,
} from "./components/toast";
export { IconShapes } from "./components/icon-shapes";
export { InlineEdit } from "./components/inline-edit";
export { useOptimisticAction } from "./hooks/use-optimistic-action";
export {
  optimisticReducer,
  initialOptimistic,
  shown as optimisticValue,
  PENDING_DELAY_MS,
  type OptimisticState,
  type OptimisticEvent,
} from "./hooks/optimistic";
export { RefChip, RefCard, RefDock, RefPreview, RefGlyph, TaskDot, refLabel } from "./components/ref-chip";
export { SlidePane, usePaneMotion, motionMs, type PanePhase } from "./components/slide-pane";
export {
  refView,
  byteSize,
  relTime,
  schedule,
  taskTone,
  type RefView,
  type RefTone,
  type ResolvedRef,
} from "@axe-os/client-core";
export { TocRail, TocFold, useHeadings, useScrollSpy } from "./components/toc";
export {
  slugify,
  rehypeHeadingIds,
  activeHeading,
  tocEntries,
  markHtmlHeadings,
  TOC_LEVELS,
  TOC_MIN,
  type TocHeading,
  type TocEntry,
} from "./lib/doc-toc";
export { DOCK_REACH, DOCK_GAIN, dockFalloff, dockPosition, dockFocus, dockLayout, type DockRow } from "./lib/toc-dock";
export { tocPinKey, readTocPinned, writeTocPinned, useTocPinned } from "./lib/toc-pin";
export {
  embedKind,
  previewKind,
  formatBytes,
  fullDate,
  splitFrontmatter,
  TEXT_PREVIEW_BYTES,
  type EmbedKind,
  type PreviewKind,
} from "@axe-os/client-core";
export { formatTaskStateLabel } from "@axe-os/client-core";
export { StateBadge, Facts, Chips, PaneSection, type Tone, type Fact } from "./components/side-pane-primitives";
export { StoreFacts } from "./components/store-facts";
export { NodeChain, type ChainNode } from "./components/node-chain";
export { nodeIdOf, taskNodeOf, type TaskNodeHow } from "@axe-os/client-core";
export {
  placementFrom,
  chosenNode,
  waitingFor,
  escalatesOn,
  type NodeLink,
  type PlacementView,
  type TupleItem,
  type TupleStatus,
  type Unplaced,
} from "./lib/placement";
export { codeLanguage, codeLanguageLabel, docKind, imageSrc, imageType, isBinary, parseDelimited, prettyJson, type DocKind } from "@axe-os/client-core";
export { highlightLines, HIGHLIGHT_CHARS, type Token } from "./lib/doc-render";
export {
  DocPageLayout,
  DocRailHeader,
  DocRailFacts,
  DocHistoryList,
  DocOldVersionNotice,
  DocClipped,
  type DocRailTab,
  type DocHistoryEntry,
} from "./components/doc-page-layout";
export {
  formatLog,
  logSize,
  MAX_LOG_BYTES,
  MAX_LOG_LINES,
  type LogBlock,
  type LogLine,
  type LogPage,
} from "@axe-os/client-core";
export {
  clock,
  count,
  duration,
  epochMs,
  fullTime,
  runtimeOf,
  size,
  usageTotals,
  type ModelUsage,
  type RunFile,
  type RunMeta,
  type Runtime,
} from "@axe-os/client-core";
export { poll, POLL_FLOOR_MS } from "./lib/poll";
export {
  parseAntigravityTranscript,
  buildTranscript,
  parseClaudeTranscript,
  parseCodexTranscript,
  parseOpencodeTranscript,
  parsePiTranscript,
  type TranscriptEntry,
} from "@axe-os/client-core";
export {
  Markdown,
  markdownUrlTransform,
  type MarkdownProps,
  type MarkdownAllow,
} from "./markdown/markdown";
export { Prose } from "./markdown/prose";
export { CodeBlock, DiffBlock } from "./markdown/code-block";
export { Callout } from "./markdown/callout";
export { rehypeCallouts } from "./markdown/callouts";
export { CALLOUTS, type CalloutType } from "@axe-os/client-core";
export { MathFormula } from "./markdown/math-formula";
export { remarkMathSafe } from "./markdown/math";
export { MermaidDiagram } from "./markdown/mermaid-diagram";
export type { HtmlFind } from "./lib/frame-find";
export { HtmlDoc, HtmlFrame, type HtmlFrameHost, type HtmlToc } from "./components/html-doc";
export { DocComments, type CommentClient, type CommentPanel } from "./components/doc-comments";
