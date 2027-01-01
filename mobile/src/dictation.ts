/**
 * Dictation into a message box. The phone's own recognizer hears
 * (modules/dictation); its words go into the box's draft as they come, where
 * the cursor was, so whatever ends the recording, they are kept. One
 * recording at a time, and nothing is sent by it.
 */
import { Platform } from "react-native";
import { insertHeard, NO_SPEECH, type VoiceState } from "@axe-os/client-core";
import type { End, Language, Languages, Speech, SpeechEvent } from "../modules/dictation";
import type { Box, Store, Writing } from "./writing";

/** `action`: what helps, as a button beside it. */
export type Note = { box: Box; text: string; action?: "settings" | "language" | "cancel" | { download: Language; retry?: boolean }; choose?: boolean };
/** `words`: where what was heard stands in the draft. */
export type Voice = { box: Box; phase: VoiceState; words: { start: number; end: number }; language: Language | null };
export type DictationState = { voice: Voice | null; note: Note | null };

const LANGUAGE = "axe.voice.language";
/** How long the last words may take after Stop. */
const FINAL_MS = 4_000;
/** Without a word this long the microphone goes off: the phone stays awake while it is on. */
const SILENT_MS = 60_000;

export const NO_ENGINE = "This phone has no speech recognition that works on the phone itself. Axe does not send your voice to a service instead, so dictation is off here.";
export const notHere = (name: string) => `The phone's own speech recognition is not ready for ${name}.`;
export const downloading = (name: string) => `The phone is downloading ${name}. Tap the microphone again when it is there.`;
export const TURNED_OFF = "Dictation is turned off on this iPhone. Turn it on in Settings, under General and Keyboard.";
export const REFUSED = Platform.select({
  ios: "Axe may not listen. Allow the microphone and speech recognition in Settings.",
  default: "Axe may not listen. Allow the microphone in Settings.",
});
export const STOPPED = "Dictation was interrupted.";
export const BROKE = "The phone's speech recognition stopped working. Try again.";
export const SILENCE = "Dictation stopped after a minute without a word.";

/** Where a language is spoken by most, when the phone's own region has no recognizer of its own. */
const FIRST: Record<string, string> = { en: "en-US", zh: "zh-CN", "zh-Hant": "zh-TW", es: "es-ES", pt: "pt-BR", fr: "fr-FR", de: "de-DE", ar: "ar-SA", it: "it-IT", nl: "nl-NL" };

const parts = (id: string) => {
  const [language, ...rest] = id.split(/[-_]/);
  const script = rest.find((p) => p.length === 4);
  const region = rest.find((p) => /^([A-Za-z]{2}|\d{3})$/.test(p))?.toUpperCase();
  return { language: language.toLowerCase(), region, script: script ?? (language === "zh" && /^(TW|HK|MO)$/.test(region ?? "") ? "Hant" : undefined) };
};

/** The one of `all` that `id` means: the same region, else the same language as it is mostly spoken. */
export function matching(id: string, all: readonly Language[]): Language | null {
  const want = parts(id);
  const same = all.filter((l) => {
    const p = parts(l.id);
    return p.language === want.language && (p.script === "Hant") === (want.script === "Hant");
  });
  const first = FIRST[want.script === "Hant" ? `${want.language}-Hant` : want.language];
  return same.find((l) => parts(l.id).region === want.region) ?? same.find((l) => l.id === first) ?? same[0] ?? null;
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/** `text` begins with the words of `start`, give or take one it now hears otherwise. */
function holds(text: string, start: string) {
  const [all, first] = [wordsOf(text), wordsOf(start)];
  return all.length >= first.length && first.filter((w, i) => all[i] !== w).length <= first.length / 4;
}

/**
 * All that was heard. A recognizer says the current sentence anew each time;
 * iOS now and then also starts from nothing after a pause, without saying so.
 */
export class Heard {
  private fixed = "";
  /** What came before such a silent new start. */
  private guessed = "";
  private now = "";

  next(text: string, final: boolean, segment = false) {
    if (!segment && this.startsAnew(text)) this.guessed = insertHeard(this.guessed, this.now.trim()).text;
    // The last result can hold all of it again.
    else if (this.guessed && holds(text, this.guessed)) this.guessed = "";
    this.now = text;
    if (!final) return;
    this.fixed = this.text;
    this.guessed = this.now = "";
  }

  /** Far fewer words than before, and not those it began with. */
  private startsAnew(text: string) {
    const [was, is] = [wordsOf(this.now), wordsOf(text)];
    return was.length > 1 && is.length > 0 && is.length <= was.length / 2 && is[0] !== was[0];
  }

  get text() {
    return insertHeard(insertHeard(this.fixed, this.guessed).text, this.now.trim()).text;
  }
}

type Run = {
  id: number;
  box: Box;
  phase: VoiceState;
  language: Language | null;
  /** The draft around the words. */
  before: string;
  after: string;
  heard: Heard;
  /** The draft as it was. */
  typed: string;
  send: boolean;
  /** Tells `stop` whether to send. */
  done: ((send: boolean) => void)[];
  timer?: ReturnType<typeof setTimeout>;
};

export type DictationParts = {
  speech: Speech;
  writing: Writing;
  store: Store;
  /** Says why the microphone is needed, where the system does not; false: not now. */
  explain: () => Promise<boolean>;
  /** Whether the app is in front, once the system's own question is gone. */
  inFront: () => Promise<boolean>;
};

export class Dictation {
  private run: Run | null = null;
  private installing: { id: number; box: Box; language: Language } | null = null;
  private asking = false;
  private ids = 0;
  private known: Languages | null = null;
  private state: DictationState = { voice: null, note: null };
  private listeners = new Set<() => void>();
  private meters = new Set<(level: number) => void>();
  /** Where the last words ended, for the cursor. */
  private ended: { box: Box; at: number } | null = null;

  constructor(private readonly parts: DictationParts) {
    parts.speech.listen((e) => this.on(e));
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };
  getState = () => this.state;

  /** The level while it listens, 0 to 1. */
  meter = (cb: (level: number) => void) => {
    this.meters.add(cb);
    return () => void this.meters.delete(cb);
  };

  private set(patch: Partial<DictationState>) {
    this.state = { ...this.state, ...patch };
    for (const cb of this.listeners) cb();
  }

  private show(run: Run) {
    const { start, end } = this.placed(run);
    this.set({ voice: { box: run.box, phase: run.phase, words: { start, end }, language: run.language } });
  }

  private placed = (run: Run) => insertHeard(run.before, run.heard.text, run.after);

  /** Listens for the box; the words go in at `cursor`, or after the text. */
  async start(box: Box, cursor?: number) {
    if (this.run || this.installing) return;
    const { speech, writing } = this.parts;
    const typed = writing.draft(box);
    const at = Math.min(cursor ?? typed.length, typed.length);
    const run: Run = { id: ++this.ids, box, phase: "starting", language: null, before: typed.slice(0, at), after: typed.slice(at), typed, heard: new Heard(), send: false, done: [] };
    this.run = run;
    this.set({ note: null });
    this.show(run);
    const refuse = (text: string, action?: Note["action"]) => this.run === run && this.finish(run, { box, text, action });
    try {
      let known = this.known && !this.known.reserved ? this.known : await this.languages();
      let language = this.pick(known);
      // One may have been added since.
      if (!known.reserved && (!known.on || !language)) {
        known = await this.languages();
        language = this.pick(known);
      }
      if (this.run !== run) return;
      if (!known.on) return refuse(NO_ENGINE);
      if (known.reserved && language && known.more.includes(language)) return this.finish(run, this.offer(box, language));
      if (!language) return refuse(notHere(known.phone.name), this.help(known));
      this.asking = true;
      const reason = await speech.needsReason();
      if (reason && !(await this.parts.explain())) return this.run === run && this.finish(run, null);
      const allowed = await speech.allow();
      const inFront = await this.parts.inFront();
      this.asking = false;
      if (!allowed) return refuse(known.reserved ? "Axe may not listen. Allow the microphone in Settings." : REFUSED, "settings");
      if (this.run !== run) return;
      if (!inFront) return this.finish(run, null);
      run.language = language;
      run.phase = "recording";
      this.quiet(run);
      this.show(run);
      await speech.start(run.id, language.id);
    } catch {
      this.asking = false;
      refuse(BROKE);
      void speech.abort();
    }
  }

  /** The languages ready on the phone and those it can fetch. */
  async languages(): Promise<Languages> {
    return (this.known = await this.parts.speech.languages());
  }

  /** On iOS 26 match across downloads too. An installed Taiwan Mandarin
   * model must not take the place of the phone's Hong Kong Cantonese. */
  private pick(known: Languages): Language | null {
    if (!known.all) return known.phone;
    const chosen = this.parts.store.read(LANGUAGE);
    const all = known.reserved ? [...known.all, ...known.more] : known.all;
    return (chosen && all.find((l) => l.id === chosen)) || matching(known.phone.id, all);
  }

  /** What helps where the phone's language is not ready. */
  private help(known: Languages): Note["action"] {
    if (known.reserved) return "language";
    const more = matching(known.phone.id, known.more);
    return more ? { download: more } : known.all?.length ? "language" : undefined;
  }

  private offer(box: Box, language: Language, retry = false): Note {
    const text = retry ? `Could not download ${language.name}. Check the connection and free space on this iPhone.` : `Download ${language.name} from Apple to dictate on this iPhone.`;
    return { box, text, action: { download: language, retry }, choose: true };
  }

  /** Managing a model ends the recording and keeps what was heard. */
  offerDownload(box: Box, language: Language) {
    this.leave(box);
    this.set({ note: this.offer(box, language) });
  }

  async release(box: Box, language: Language) {
    this.leave(box);
    const note: Note = { box, text: `Releasing ${language.name}…` };
    this.set({ note });
    const released = await this.parts.speech.release(language.id).catch(() => false);
    if (this.state.note !== note) return;
    const text = released ? `Released ${language.name}. iOS decides when to remove it.` : `Could not release ${language.name}.`;
    this.set({ note: { box, text, action: "language" } });
  }

  async download(box: Box, language: Language) {
    if (this.installing) return;
    if (this.known?.reserved) {
      const id = ++this.ids;
      this.installing = { id, box, language };
      this.on({ type: "progress", id, fraction: 0 });
      return this.parts.speech.install(id, language.id).catch(() => this.on({ type: "failed", id }));
    }
    this.set({ note: { box, text: downloading(language.name) } });
    await this.parts.speech.download(language.id).catch(() => this.set({ note: { box, text: notHere(language.name) } }));
  }

  cancelDownload() {
    if (!this.installing) return;
    const { box, language } = this.installing;
    this.installing = null;
    void this.parts.speech.cancelDownload();
    this.set({ note: this.offer(box, language) });
  }

  /** Dictates in another language from now on: where it listens, it goes on in that one. */
  async choose(box: Box, id: string) {
    this.parts.store.write(LANGUAGE, id);
    const run = this.run;
    const at = run && this.placed(run).end;
    if (run) {
      this.finish(run, null);
      await this.parts.speech.abort();
    }
    await this.start(box, at ?? undefined);
  }

  /** The microphone goes off and the last words come. True: Send was pressed, and there is something to send. */
  stop(send = false, note: Note | null = null): Promise<boolean> {
    const run = this.run;
    if (!run || run.phase === "starting") return Promise.resolve(false);
    run.send ||= send;
    const answer = new Promise<boolean>((done) => run.done.push(done));
    if (run.phase === "recording") {
      run.phase = "transcribing";
      clearTimeout(run.timer);
      run.timer = setTimeout(() => {
        void this.parts.speech.abort();
        this.finish(run, note);
      }, FINAL_MS);
      if (note) this.set({ note });
      this.show(run);
      void this.parts.speech.stop();
    }
    return answer;
  }

  /** Drops the words; what was typed stays. */
  cancel() {
    const run = this.run;
    if (!run) return;
    this.sync(run);
    const { before, after, typed } = run;
    // As it was, when nothing was typed meanwhile.
    this.parts.writing.setDraft(run.box, typed.startsWith(before) && typed.endsWith(after) && typed.length === before.length + after.length ? typed : before + after);
    run.heard = new Heard();
    void this.parts.speech.abort();
    this.finish(run, null);
  }

  /** The app or the box is left: over at once, with the words as they are. The system's own question also hides the app. */
  leave(box?: Box) {
    if (this.installing && (box === undefined || this.installing.box === box)) this.cancelDownload();
    const run = this.run;
    if (!run || (box === undefined ? this.asking : run.box !== box)) return;
    const recording = run.phase !== "starting";
    void this.parts.speech.abort();
    this.finish(run, recording && box === undefined ? { box: run.box, text: STOPPED } : null, true);
  }

  /** What the person typed while it listens. In the words themselves, the text is theirs and it stops. */
  typed(box: Box, text: string): boolean {
    if (this.run?.box !== box) {
      if (!this.installing && this.state.note?.box === box) this.set({ note: null });
      return false;
    }
    this.parts.writing.setDraft(box, text);
    this.sync(this.run);
    return true;
  }

  /** Where the cursor belongs after the words that just went into this box, once. */
  takeCursor(box: Box): number | undefined {
    if (this.ended?.box !== box) return undefined;
    const { at } = this.ended;
    this.ended = null;
    return at;
  }

  /** The draft may have changed around the words, by typing or by a message put back into the box. */
  private sync(run: Run): boolean {
    const draft = this.parts.writing.draft(run.box);
    const was = this.placed(run);
    if (draft === was.text) return true;
    const [head, tail] = [was.text.slice(0, was.end), was.text.slice(was.start)];
    if (draft.startsWith(head)) {
      run.after = draft.slice(head.length);
      run.before = was.text.slice(0, was.start);
    } else if (draft.endsWith(tail)) {
      run.before = draft.slice(0, draft.length - tail.length);
      run.after = was.text.slice(was.end);
    } else {
      void this.parts.speech.abort();
      this.finish(run, null, true);
      return false;
    }
    this.show(run);
    return true;
  }

  private quiet(run: Run) {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => void this.stop(false, { box: run.box, text: SILENCE }), SILENT_MS);
  }

  private on(e: SpeechEvent) {
    if (e.type === "progress" || e.type === "installed" || e.type === "failed") {
      if (this.installing?.id !== e.id) return;
      const { box, language } = this.installing;
      if (e.type === "progress") {
        const percent = Math.round(100 * Math.max(0, Math.min(1, e.fraction)));
        return this.set({ note: { box, text: `Downloading ${language.name}… ${percent}%`, action: "cancel" } });
      }
      this.installing = null;
      if (e.type === "failed") return this.set({ note: this.offer(box, language, true) });
      this.parts.store.write(LANGUAGE, language.id);
      return this.set({ note: { box, text: `${language.name} is ready. Tap the microphone to dictate.`, action: "language" } });
    }
    const run = this.run;
    if (!run || run.id !== e.id) return;
    if (e.type === "level") return this.meters.forEach((cb) => cb(e.level));
    if (e.type === "words") {
      if (!this.sync(run)) return;
      run.heard.next(e.text, e.final, e.segment);
      this.parts.writing.setDraft(run.box, this.placed(run).text);
      if (run.phase === "recording") this.quiet(run);
      return this.show(run);
    }
    this.finish(run, this.why(run, e.why));
  }

  private why(run: Run, why: End): Note | null {
    const { box } = run;
    if (why === "language") return { box, text: notHere(run.language!.name), action: this.known ? this.help(this.known) : undefined };
    if (why === "off") return { box, text: TURNED_OFF };
    if (why === "interrupted") return { box, text: STOPPED };
    if (why === "failed") return { box, text: BROKE };
    return this.state.note;
  }

  /** `dropSend`: a Send still waiting for the last words is off. */
  private finish(run: Run, note: Note | null, dropSend = false) {
    if (this.run !== run) return;
    clearTimeout(run.timer);
    this.run = null;
    const heard = !!run.heard.text;
    if (heard) this.ended = { box: run.box, at: this.placed(run).end };
    this.parts.writing.flush();
    this.set({ voice: null, note: note ?? (run.phase === "transcribing" && !heard && !dropSend ? { box: run.box, text: NO_SPEECH } : null) });
    const send = run.send && heard && !dropSend && (!note || note.text === SILENCE);
    run.done.forEach((done) => done(send));
  }
}
