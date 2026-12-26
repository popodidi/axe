/**
 * The question of `axe rc ask` (shared/rc.ts `RcAsk`), read from a request.
 * RcHost shows it, waits for the answer and runs a pressed button's steps.
 */
import { TARGET_HINT, TARGET_PATTERN } from "../../shared/chat-rc";
import { RC_ASK_MAX_BUTTONS, rcError, type RcError } from "../../shared/rc";
import { parseSteps, type ParsedStep } from "./rc-steps";

export type ParsedAsk = {
  question: string;
  buttons: { id: string; label: string; steps: ParsedStep[] | null }[];
  text: { placeholder: string } | null;
  at: string | null;
};

const FORM = '{"question": "...", "buttons": [{"id": "yes", "label": "Yes", "steps": []}], "text": {"placeholder": "..."}, "at": "message-box"}';
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const CONTROL = /[\u0000-\u001f\u007f]/;
/** One line of at most `max` characters. */
const line = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max && !CONTROL.test(v);

export function parseAsk(body: unknown): { ok: true; ask: ParsedAsk } | { ok: false; error: RcError } {
  const bad = (message: string, hint?: string) => ({ ok: false as const, error: rcError(400, "rc_invalid", `${message}; nothing was asked`, hint) });
  if (!object(body)) return bad("ask takes a question", FORM);
  const extra = Object.keys(body).find((k) => !["question", "buttons", "text", "at"].includes(k));
  if (extra) return bad(`ask takes no ${extra}`, FORM);
  if (!line(body.question, 240)) return bad("question: one line of 1 to 240 characters");
  const raw = body.buttons ?? [];
  if (!Array.isArray(raw)) return bad("buttons is a list", FORM);
  if (raw.length > RC_ASK_MAX_BUTTONS) return bad(`a question has at most ${RC_ASK_MAX_BUTTONS} buttons, not ${raw.length}`);
  if (body.text !== undefined && !object(body.text)) return bad('text is an object, such as {"placeholder": "..."}');
  const text = body.text as Record<string, unknown> | undefined;
  if (text && Object.keys(text).some((k) => k !== "placeholder")) return bad("text takes only a placeholder");
  if (text?.placeholder !== undefined && !line(text.placeholder, 80)) return bad("placeholder: one line of 1 to 80 characters");
  if (!raw.length && !text) return bad("a question needs a button or a text field");
  if (body.at !== undefined && (typeof body.at !== "string" || !new RegExp(TARGET_PATTERN).test(body.at))) return bad(`at: no target ${String(body.at).slice(0, 80)}`, TARGET_HINT);
  const buttons: ParsedAsk["buttons"] = [];
  for (const [i, b] of raw.entries()) {
    const n = `button ${i + 1}`;
    if (!object(b)) return bad(`${n}: not an object`, FORM);
    const other = Object.keys(b).find((k) => !["id", "label", "steps"].includes(k));
    if (other) return bad(`${n} takes no ${other}`, FORM);
    if (!line(b.label, 40)) return bad(`${n}: label: one line of 1 to 40 characters`);
    // The id is the button's data once the question is in the chat.
    if (!line(b.id, 64) || Buffer.byteLength(b.id) > 64) return bad(`${n}: id: 1 to 64 bytes`);
    if (buttons.some((x) => x.id === b.id)) return bad(`${n}: two buttons have the id ${b.id}`);
    let steps: ParsedStep[] | null = null;
    if (b.steps !== undefined && !(Array.isArray(b.steps) && !b.steps.length)) {
      const p = parseSteps({ steps: b.steps });
      if (!p.ok) return { ok: false, error: { ...p.error, message: `${n} (${b.label}): ${p.error.message}`.replace("nothing was changed", "nothing was asked") } };
      steps = p.steps;
    }
    buttons.push({ id: b.id, label: b.label.trim(), steps });
  }
  return { ok: true, ask: { question: body.question.trim(), buttons, text: text ? { placeholder: (text.placeholder as string | undefined) ?? "" } : null, at: (body.at as string | undefined) ?? null } };
}
