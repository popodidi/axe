import type { FormState } from "@axe-os/api-types";
import { complete, createSealing, type FormValue, type OpenedForm } from "@axe-os/client-core/sealing";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getRandomValues } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import type { Session } from "./session";
import { sealCrypto } from "./seal-crypto";

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
export const parseUrl = (link: string) => new URL(link);
export function sealing(server: string) {
  const name = (k: string) => "axe.form." + bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([server, k]))));
  return createSealing({
    crypto: sealCrypto(getRandomValues),
    parseUrl,
    strictStore: true,
    store: {
      getItem: (k) => SecureStore.getItem(name(k), options),
      setItem: (k, v) => SecureStore.setItem(name(k), v, options),
    },
  });
}

// The session owns these, independently of recycled messages and sheet mounts.
// The hub subscription outlives the sheet so delivery clears a closed form too.
export class FormBook {
  private records = new Map<string, Answer>();
  current?: Answer;
  open(session: Session, link: string, opened: OpenedForm) {
    const server = session.getState().server;
    if (!server || opened.expires <= Date.now()) return;
    let answer = this.records.get(link);
    if (!answer) {
      answer = new Answer(session, opened, server.url, () => this.records.delete(link));
      this.records.set(link, answer);
      answer.watch();
    }
    this.current = answer;
    return answer;
  }
  clear() {
    for (const a of this.records.values()) a.finish("expired");
    this.current = undefined;
  }
}

export class Answer {
  values: Record<string, FormValue> = Object.create(null);
  state = "open";
  busy = false;
  uncertain = false;
  error = "";
  changed = "";
  first = false;
  private api: ReturnType<typeof sealing>;
  private stop?: () => void;
  private listeners = new Set<() => void>();
  private revision = 0;
  snapshot = () => this.revision;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update() {
    this.revision++;
    for (const fn of this.listeners) fn();
  }

  constructor(
    private session: Session,
    readonly opened: OpenedForm,
    server: string,
    private release: () => void,
  ) {
    this.api = sealing(server);
    this.trusted("inspect");
  }

  watch() {
    const sub = this.session.hub.subscribe({ kind: "form.detail", formId: this.opened.spec.form }, (v) => this.observe(v.form));
    const timer = setInterval(() => {
      if (Date.now() >= this.opened.expires) this.finish("expired");
    }, 1000);
    this.stop = () => {
      clearInterval(timer);
      sub.unsubscribe();
    };
    this.observe(sub.snapshot.form);
  }
  private observe(r: FormState | undefined) {
    if ((this.state !== "open" && this.state !== "submitted") || r === undefined) return;
    if (!r || r.state === "expired") this.finish("expired");
    else if (r.state === "delivered") this.finish(r.state);
    else if (r.state === "submitted") {
      this.state = "submitted";
      this.values = Object.create(null);
      this.update();
    }
  }
  finish(state: string) {
    this.stop?.();
    this.release();
    this.state = state;
    this.values = Object.create(null);
    this.update();
  }
  set(name: string, value: FormValue) {
    if (this.state !== "open" || this.busy || this.uncertain) return;
    this.values[name] = value;
    this.error = "";
    this.update();
  }
  private trusted(mode: "inspect" | "accept" | "send") {
    const { spec, fingerprint } = this.opened;
    try {
      // Read and conditionally write synchronously. Another sheet may have
      // saved a different key since this one was opened.
      const old = this.api.keyTrust(spec.dispatcher, fingerprint, false);
      const warned = this.first;
      this.first = old === "new";
      if (mode === "send" && this.first && !warned) return false;
      if ((mode === "send" && this.first) || (mode === "accept" && old === this.changed && !!this.changed)) {
        this.api.trustKey(spec.dispatcher, fingerprint);
        this.first = false;
        this.changed = "";
        return true;
      }
      this.changed = old === "same" || old === "new" ? "" : old;
      return !this.changed;
    } catch {
      this.error = "Cannot access the saved node key. Unlock the phone and try again.";
      return false;
    }
  }
  accept() {
    this.error = "";
    this.trusted("accept");
    this.update();
  }
  get ready() {
    return this.state === "open" && !this.busy && !this.changed && complete(this.opened.spec.fields, this.values);
  }
  async send() {
    if (!this.ready) return;
    this.busy = true;
    this.error = "";
    this.update();
    const id = this.opened.spec.form;
    try {
      if (this.session.getState().conn.status !== "connected") {
        this.error = "Offline. Reconnect and try again.";
        return;
      }
      if (this.uncertain) return await this.check();
      // The hub can still have an open snapshot from before a disconnect.
      // Confirm directly before pinning a key or sealing a second reply.
      const current = await this.session.readForm(id).catch(() => null);
      if (this.state !== "open") return;
      if (!current?.ok) {
        this.error = "Could not check the form. Reconnect and try again.";
        return;
      }
      this.observe(current.value);
      if (current.value?.state !== "open" || Date.now() >= this.opened.expires || !this.trusted("send")) return;
      const sealed = await this.api.sealForm(this.opened, this.values);
      if (this.state !== "open" || Date.now() >= this.opened.expires) return;
      this.uncertain = true;
      const r = await this.session.hub.action({ type: "submitForm", formId: id, sealed });
      if (this.state !== "open") return;
      if (r.ok) this.observe(r.value);
      if ((r.ok && r.value.state === "open") || (!r.ok && r.status >= 400 && r.status < 500 && r.status !== 408)) {
        this.uncertain = false;
        this.error = "The server declined the reply. Check the form and try again.";
      } else if (this.state === "open") await this.check();
    } catch {
      if (this.uncertain && this.state === "open") await this.check();
      else this.error = "Could not seal this form. Check the fields and try again.";
    } finally {
      this.busy = false;
      this.update();
    }
  }
  private async check() {
    this.error = "Delivery unknown. Check status before sending again.";
    const r = await this.session.readForm(this.opened.spec.form).catch(() => null);
    if (!r?.ok || this.state !== "open") return;
    this.observe(r.value);
    if (r.value?.state === "open") {
      this.uncertain = false;
      this.error = "The form is still open. Try sending again.";
    }
  }
}
