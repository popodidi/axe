/** GitHub alert blockquotes (`> [!NOTE]`) and the words Axe shows for them. */
export const CALLOUTS = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutType = (typeof CALLOUTS)[number];

/** The line that makes a quote a callout, at its start. */
export const CALLOUT_MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)/i;

export const CALLOUT_LABEL: Record<CalloutType, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};
