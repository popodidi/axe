/**
 * A sealed form in chat (`axe form ask --channel chat`, `flags.form`; or a
 * form link pasted in a message): the owner fills it in right here. The
 * link's signed spec is verified in the renderer (`openFormLink`); the
 * values are checked as typed and sealed to the node's key in WebCrypto;
 * only the sealed reply crosses IPC (`submitForm`). The node key is trusted
 * on first use, per node, as the form page does: a changed key is shown
 * loudly and must be accepted before anything is sent.
 *
 * States: `open` (fields, expanded inline up to [`INLINE_FIELDS`] fields,
 * else behind Fill form), `submitting` (locked while the reply is sent or
 * held for an offline node), `delivered` and `expired` (one compact row),
 * `invalid` (a forged or tampered link: nothing to fill in). The server
 * keeps the card's state current (`message_updated`); `getForm` reads it
 * once on mount, so a form the server forgot (finished over an hour ago)
 * shows as finished. In a read-only chat the card shows no inputs.
 */
import { b64urlDecode, tokenFrom, type Field } from "@axe/sealed-form";
import { Alert, Button } from "@axe-os/ui";
import { useEffect, useState } from "react";
import type { FormCard, FormState } from "../../shared/api-types";
import { unwrap, useAxe } from "../api";
import { useHubForm } from "../hub-client";
import { complete, keyTrust, openFormLink, sealForm, trustKey, type FormValue, type OpenedForm } from "../../shared/sealing";
import styles from "./sealed-form-card.module.css";
import { SealedFormFields } from "./sealed-form-fields";

/** Up to this many fields, an open card starts expanded (owner msg #129). */
export const INLINE_FIELDS = 5;

export type CardState = "checking" | "open" | "submitting" | "delivered" | "expired" | "invalid";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Who the values go to, from the signed spec's target. */
function targetOf(spec: OpenedForm["spec"]): string {
  const t = spec.target as { kind?: string; task?: number; bot?: string; host?: string } | undefined;
  if (t?.kind === "task") return `task ${t.task}`;
  if (t?.kind === "bot") return `bot ${t.bot}`;
  if (t?.kind === "git") return `git ${t.host}`;
  return t?.kind ?? "";
}

function closesIn(ms: number) {
  const m = Math.ceil(ms / 60_000);
  return m >= 60 ? `closes in ${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `closes in ${m}m`;
}

/** The unverified spec a form link carries (its id and expiry), or a throw. */
function specOf(link: string): { form: string; expires: string } {
  const token = tokenFrom(new URL(link).hash);
  const spec = token ? JSON.parse(new TextDecoder().decode(b64urlDecode(token.split(".")[0]))) : null;
  if (!spec || typeof spec.form !== "string" || typeof spec.expires !== "string") throw new Error("the form link carries no form");
  return spec;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The card's state from the verified spec, the server's word and the clock. */
export function cardState(o: { opened: OpenedForm | null; bad: string | null; card: string; server: FormState | undefined; done: boolean; sending: boolean; now: number }): CardState {
  if (o.bad) return "invalid";
  if (!o.opened) return "checking";
  // The server forgot it (404): finished over an hour ago.
  const server = o.server === null ? (o.card === "delivered" ? "delivered" : "expired") : (o.server?.state ?? o.card);
  if (o.done || server === "delivered" || o.card === "delivered") return "delivered";
  if (server === "expired" || o.card === "expired" || o.now > o.opened.expires) return "expired";
  if (o.sending || server === "submitted") return "submitting";
  return "open";
}

export function SealedFormCard({ card, readOnly }: { card: FormCard; readOnly: boolean }) {
  const api = useAxe();
  const [opened, setOpened] = useState<OpenedForm | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, FormValue>>({});
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [trust, setTrust] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Verify the signed link; a pasted link (no id) takes the spec's. An
  // expired form is still a genuine one: verified as of just before its
  // expiry, and shown expired by the clock.
  useEffect(() => {
    let live = true;
    const go = async () => {
      try {
        const head = specOf(card.link);
        const at = Math.min(Date.now(), Date.parse(head.expires) - 1000);
        const o = await openFormLink(card.link, card.id || head.form, at, "form");
        if (live) setOpened(o);
      } catch (e) {
        if (live) setBad(e instanceof Error ? e.message : String(e));
      }
    };
    void go();
    return () => {
      live = false;
    };
  }, [card.id, card.link]);

  // The server's state via Main's AxeDataHub (plaintext values never cross IPC).
  const form = opened?.spec.form ?? null;
  const formView = useHubForm(form);
  const server = formView.data;

  // The countdown, and the expiry when it comes.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  // Trust on first use, once the form is verified and may be filled in.
  useEffect(() => {
    if (!opened || readOnly) return;
    const r = keyTrust(opened.spec.dispatcher, opened.fingerprint);
    void Promise.resolve().then(() => setTrust(r === "new" || r === "same" ? null : r));
  }, [opened, readOnly]);

  const state = cardState({ opened, bad, card: card.state, server, done, sending, now });
  const fields: Field[] = opened?.spec.fields ?? [];
  const purpose = opened?.spec.purpose || card.purpose || "Sealed form";
  const target = opened ? targetOf(opened.spec) : "";

  // Delivered or expired: nothing typed stays in memory.
  useEffect(() => {
    if (state === "delivered" || state === "expired") void Promise.resolve().then(() => setValues({}));
  }, [state]);

  const send = async () => {
    if (!opened || state !== "open" || trust || !complete(fields, values)) return;
    setSending(true);
    setError(null);
    try {
      const sealed = await sealForm(opened, values);
      const r = await unwrap(api.hubAction({ type: "submitForm", formId: opened.spec.form, sealed }));
      if (r.error && r.state === "open") throw new Error(r.error);
      if (r.state === "delivered") {
        setDone(true);
        setValues({});
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const label = `Sealed form: ${purpose}`;
  if (state === "checking")
    return (
      <section className={styles.card} data-sealed-form="" data-testid="sealed-form-card" data-state={state} aria-label={label} aria-busy="true">
        <p className={styles.meta}>Checking the form’s signature…</p>
      </section>
    );
  if (state === "invalid")
    return (
      <section className={styles.card} data-sealed-form="" data-testid="sealed-form-card" data-state={state} aria-label={label}>
        <Alert>{`This sealed form could not be verified: ${bad}. Nothing can be sent to it.`}</Alert>
      </section>
    );
  if (state === "delivered" || state === "expired") {
    const at = opened ? opened.expires : Date.parse(card.expires);
    return (
      <section className={styles.row} data-state={state} aria-label={label}>
        <span className={styles.status}>{state === "delivered" ? "✓ Delivered" : "Expired"}</span>
        <span className={styles.rowText}>
          {purpose}
          {state === "delivered" ? ` · ${plural(fields.length, "field")} · ${target}` : ` · ${Number.isNaN(at) ? "" : clock(at)}`}
        </span>
      </section>
    );
  }

  const open = (expanded ?? fields.length <= INLINE_FIELDS) && !readOnly;
  const meta = [target && `For ${target}`, plural(fields.length, "field"), closesIn(opened!.expires - now)].filter(Boolean).join(" · ");
  return (
    <section className={styles.card} data-sealed-form="" data-testid="sealed-form-card" data-state={state} aria-label={label}>
      <header className={styles.head}>
        <span className={styles.lock} aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <rect x="3" y="7" width="10" height="7" rx="1.5" />
            <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
          </svg>
        </span>
        <span className={styles.title}>
          <strong className={styles.purpose}>{purpose}</strong>
          <span className={styles.meta}>{meta}</span>
        </span>
        {!readOnly && state === "open" && (
          <Button data-control="sealed-form-open" variant={open ? "ghost" : "primary"} onClick={() => setExpanded(!open)} aria-expanded={open}>
            {open ? "Collapse" : "Fill form"}
          </Button>
        )}
      </header>
      {readOnly && (
        <>
          <ul className={styles.names}>
            {fields.map((f) => (
              <li key={f.name}>
                {f.label || f.name} · {f.type}
                {f.required ? " · required" : ""}
              </li>
            ))}
          </ul>
          <p className={styles.meta}>Read-only: this chat is not yours to answer in.</p>
        </>
      )}
      {open && (
        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <SealedFormFields fields={fields} values={values} disabled={state !== "open"} onChange={(name, v) => setValues((x) => ({ ...x, [name]: v ?? "" }))} />
          {trust && (
            <Alert>
              {`The node key changed since you last sealed to node ${opened!.spec.dispatcher} (was ${trust}). Seal only if you expected this.`}
              <Button
                variant="danger"
                onClick={() => {
                  trustKey(opened!.spec.dispatcher, opened!.fingerprint);
                  setTrust(null);
                }}
              >
                Trust the new key
              </Button>
            </Alert>
          )}
          <p className={styles.meta} data-testid="sealed-note">
            Sealed on this device to the node key <code className={styles.chip}>{opened!.fingerprint}</code>. The server sees only ciphertext.
          </p>
          {state === "submitting" && !sending && <p className={styles.meta}>Sent; held until the node reconnects.</p>}
          {error && <Alert>{error}</Alert>}
          <div className={styles.actions}>
            <Button data-control="sealed-form-send" type="submit" variant="primary" busy={state === "submitting"} disabled={state !== "open" || !!trust || !complete(fields, values)}>
              Seal and send
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
