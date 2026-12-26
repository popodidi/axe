/**
 * A question of `axe rc ask`: a card with the bot's name, up to four buttons
 * and a text field, next to what it is about or in the corner away from the
 * chat. It looks like the chat's own cards, not like the permission dialog:
 * it takes no focus, covers nothing with a scrim and can always be closed.
 * Main's RcHost owns the question and its minute; this only forwards the
 * owner's answer, and may be told that it came too late.
 */
import { useToast } from "@axe-os/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RcAnswer, RcQuestionView } from "../../shared/rc";
import { useAxe } from "../api";
import { useHud } from "../hud-store";
import { beside, putAt, useTargetBox } from "../rc-targets";
import { makeBox, useAbovePanes, type PanesState } from "./above-panes";
import { BotMonogram } from "./bot-monogram";
import styles from "./rc-question.module.css";

/** A card that has just come up takes no press: the click was meant for what was there. */
const SETTLE_MS = 400;
const TYPING_EVERY_MS = 2000;
const WIDTH = 340;
const EDGE = 16;

function QuestionCard({ q }: { q: RcQuestionView }) {
  const api = useAxe();
  const toast = useToast();
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const shownAt = useRef(0);
  const typedAt = useRef(0);
  useEffect(() => void (shownAt.current = performance.now()), []);
  const busy = sent !== null || q.state === "running";
  const pressed = q.pressed ?? sent;
  const from = q.bot ?? "axe";

  const answer = async (a: RcAnswer) => {
    if (a && (busy || performance.now() - shownAt.current < SETTLE_MS)) return;
    if (a) setSent(a.button ?? "");
    const r = await api.rcAnswer(q.id, a);
    if (r.ok) return;
    setSent(null);
    if (a) toast.info(q.toChat ? "Too late here: answer in the chat" : "This question is closed");
  };
  const withText = (button?: string): RcAnswer => ({ ...(button !== undefined ? { button } : {}), ...(text.trim() ? { text: text.trim() } : {}) });

  return (
    <section
      className={styles.card}
      data-testid="rc-question"
      data-control="rc-question"
      data-rc-chrome=""
      role="group"
      aria-label={`Question from ${from}`}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        void answer(null);
      }}
    >
      <header className={styles.head}>
        <BotMonogram name={from} />
        <span className={styles.name}>{from}</span>
        <button type="button" className={styles.close} aria-label="Dismiss" title="Dismiss" onClick={() => void answer(null)} data-testid="rc-question-dismiss">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>
      <p className={styles.question} role="status">
        {q.question}
      </p>
      <form
        className={styles.answer}
        onSubmit={(e) => {
          e.preventDefault();
          if (q.buttons.length) void answer(withText(q.buttons[0].id));
          else if (text.trim()) void answer(withText());
        }}
      >
        {q.text && (
          <input
            className={styles.input}
            value={text}
            maxLength={2000}
            placeholder={q.text.placeholder || "Your answer"}
            aria-label={q.text.placeholder || "Your answer"}
            disabled={busy}
            onChange={(e) => {
              setText(e.target.value);
              const now = performance.now();
              if (typedAt.current && now - typedAt.current < TYPING_EVERY_MS) return;
              typedAt.current = now;
              api.rcAnswerTyping(q.id);
            }}
            data-testid="rc-question-text"
          />
        )}
        <div className={styles.buttons}>
          {q.buttons.map((b, i) => {
            const mine = pressed === b.id && busy;
            return (
              <button
                key={b.id}
                type="button"
                className={styles.button}
                data-primary={(i === 0 && !busy) || undefined}
                aria-pressed={mine}
                aria-busy={mine || undefined}
                disabled={busy}
                onClick={() => void answer(withText(b.id))}
                data-testid="rc-question-button"
              >
                {mine && <span className={styles.spinner} aria-hidden="true" />}
                {b.label}
              </button>
            );
          })}
          {!q.buttons.length && (
            <button type="submit" className={styles.button} data-primary={!busy || undefined} disabled={busy || !text.trim()} data-testid="rc-question-button">
              Answer
            </button>
          )}
        </div>
      </form>
      {q.toChat && !busy && <p className={styles.hint}>Moves to the chat after a minute</p>}
    </section>
  );
}

/** The open questions, one under the other. */
export function RcQuestions({ questions, ...panes }: PanesState & { questions: RcQuestionView[] }) {
  const home = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const [box] = useState(() => makeBox(styles.box));
  const [height, setHeight] = useState(0);
  const form = useHud((s) => s.form);
  const side = useHud((s) => s.side);
  const target = useTargetBox(questions.find((q) => q.at)?.at ?? null);
  // In full, the message box is at the bottom: the corner is above it.
  const composer = useTargetBox(questions.length && form === "full" ? "message-box" : null);
  const [win, setWin] = useState({ width: innerWidth, height: innerHeight });

  useEffect(() => {
    const on = () => setWin({ width: innerWidth, height: innerHeight });
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const inner = box.firstElementChild;
    if (!inner) return;
    const ro = new ResizeObserver(() => setHeight((inner as HTMLElement).offsetHeight));
    ro.observe(inner);
    return () => ro.disconnect();
  }, [box, questions.length]);

  const width = Math.min(WIDTH, win.width - 2 * EDGE);
  const next = target && height ? beside(target, { width, height }, win) : null;
  const corner = {
    left: form === "side" && side === "right" ? EDGE + 8 : win.width - width - EDGE - 8,
    top: Math.max(EDGE, (composer ? composer.top - EDGE : win.height - EDGE - 8) - height),
  };
  const { left, top } = next ?? corner;
  useLayoutEffect(() => putAt(home.current, { left, top, width }), [left, top, width]);
  useAbovePanes({ frame: "axe-question", filled: questions.length > 0, ...panes, home, slot, box, at: `${left},${top},${width}` });

  return (
    <div ref={home} className={styles.layer} data-placed={height > 0 || undefined}>
      <div ref={slot} className={styles.slot} />
      {createPortal(
        <div className={styles.list}>
          {questions.map((q) => (
            <QuestionCard key={q.id} q={q} />
          ))}
        </div>,
        box,
      )}
    </div>
  );
}
