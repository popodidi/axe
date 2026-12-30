/**
 * Voice input's pieces in the composer: the microphone button and its
 * options menu (the speech model among those installed on this Mac, with
 * "Manage models…" opening Settings → Voice; microphone and language,
 * remembered), the first-use picker (no model installed yet: pick one and
 * download it, with progress and Cancel, instead of a silent download), and
 * the recording strip that replaces the text field while the microphone is
 * live (a red dot, a live level meter, the elapsed time, Cancel and Done)
 * or while the recording is being transcribed (Cancel kills it). Settings →
 * Voice shows the microphone and language too (`VoiceDefaults`).
 */
import { Menu } from "@base-ui/react/menu";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { actionIcons } from "@axe-os/tokens";
import { Alert, Button, Panel, PanelHead, Select, Spinner } from "@axe-os/ui";
import { englishOnly, megabytes, modelFor, modelLabel, type LocalStt } from "../../shared/stt";
import { VOICE_LANGUAGES, type VoiceLanguage } from "../../shared/voice";
import { unwrap, useAxe } from "../api";
import { micLabels, useRecorder, type Microphone } from "../recorder";
import { pickVoiceModel, refreshLocalStt, requestVoiceSettings, useLocalStt } from "../stt";
import { setVoicePrefs, useVoicePrefs, voicePrefs } from "../voice-prefs";
import { Progress } from "./speech-models";
import { Row } from "./settings-parts";
import styles from "./voice.module.css";

const BARS = 48;
/** How often the meter samples the level. */
export const METER_MS = 60;

export const elapsedText = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function Icon({ d, filled }: { d: string; filled?: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon} data-filled={filled || undefined}>
      <path d={d} />
    </svg>
  );
}
const CHEVRON = "M4.5 6.5 8 10l3.5-3.5";
const CHECK = "M3.5 8.5 6.5 11.5 12.5 4.5";
const CROSS = "M4.5 4.5l7 7M11.5 4.5l-7 7";

export function MicButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button data-command="voice.record" data-control="voice-start" type="button" className={styles.tool} aria-label="Start voice input" title="Voice input (hold ⌥Space)" disabled={disabled} onClick={onClick}>
      <Icon d={actionIcons.mic[0][1].d} />
    </button>
  );
}

/** The languages to choose from, and the chosen one: with an English-only
 * model nothing is detected, so automatic reads English. */
function languageChoice(s: LocalStt | undefined, language: VoiceLanguage) {
  if (!s || !englishOnly(s, s.voiceModel)) return { value: language, options: [...VOICE_LANGUAGES] };
  const options = VOICE_LANGUAGES.filter((l) => l.id !== "en").map((l) => (l.id === "auto" ? { id: l.id, label: "English" } : l));
  return { value: language === "en" ? "auto" : language, options };
}
const languageLabel = (id: VoiceLanguage) => VOICE_LANGUAGES.find((l) => l.id === id)?.label ?? id;

/** `onModelMissing`: the language just chosen needs a model not on this Mac. */
export function VoiceMenu({ onModelMissing }: { onModelMissing: () => void }) {
  const api = useAxe();
  const recorder = useRecorder();
  const prefs = useVoicePrefs();
  const stt = useLocalStt();
  const languages = languageChoice(stt.data, prefs.language);
  const installed = stt.data?.models.filter((m) => m.status === "installed") ?? [];
  const [mics, setMics] = useState<Microphone[]>([]);
  const refresh = useCallback(() => void recorder.devices().then(setMics, () => setMics([])), [recorder]);
  useEffect(() => recorder.onDevicesChange(refresh), [recorder, refresh]);
  // A remembered microphone that is not plugged in shows as the default.
  const device = prefs.deviceId && mics.some((m) => m.id === prefs.deviceId) ? prefs.deviceId : "";
  return (
    <Menu.Root onOpenChange={(open) => open && refresh()}>
      <Menu.Trigger data-control="voice-options" className={styles.chevron} aria-label="Voice input options" title="Voice input options">
        <Icon d={CHEVRON} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className={styles.positioner} align="end" side="top" sideOffset={6}>
          <Menu.Popup className={styles.menu} data-axe-layer="" data-hud-layer="">
            {stt.data && (
              <>
                <Menu.Group>
                  <Menu.GroupLabel className={styles.label}>Model</Menu.GroupLabel>
                  {installed.length > 0 && (
                    <Menu.RadioGroup data-command="voice.model" value={modelFor(stt.data, prefs.language)} onValueChange={(v: string) => void pickVoiceModel(api, stt.data!, v).catch(() => {})}>
                      {installed.map((m) => (
                        <Menu.RadioItem key={m.id} className={styles.item} value={m.id} closeOnClick>
                          <Menu.RadioItemIndicator className={styles.check} keepMounted>
                            <Icon d={CHECK} />
                          </Menu.RadioItemIndicator>
                          {m.label}
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  )}
                  <Menu.Item data-command="settings.open" className={styles.item} onClick={requestVoiceSettings}>
                    <span className={styles.check} />
                    Manage models…
                  </Menu.Item>
                </Menu.Group>
                <Menu.Separator className={styles.separator} />
              </>
            )}
            <Menu.Group>
              <Menu.GroupLabel className={styles.label}>Microphone</Menu.GroupLabel>
              <Menu.RadioGroup data-command="voice.microphone" value={device} onValueChange={(v: string) => setVoicePrefs({ deviceId: v || null })}>
                <Menu.RadioItem className={styles.item} value="" closeOnClick>
                  <Menu.RadioItemIndicator className={styles.check} keepMounted>
                    <Icon d={CHECK} />
                  </Menu.RadioItemIndicator>
                  System default
                </Menu.RadioItem>
                {mics.length > 0 && <Menu.Separator className={styles.separator} />}
                {micLabels(mics).map((m) => (
                  <Menu.RadioItem key={m.id} className={styles.item} value={m.id} closeOnClick>
                    <Menu.RadioItemIndicator className={styles.check} keepMounted>
                      <Icon d={CHECK} />
                    </Menu.RadioItemIndicator>
                    {m.label}
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator className={styles.separator} />
            <Menu.Group>
              <Menu.GroupLabel className={styles.label}>Language</Menu.GroupLabel>
              <Menu.RadioGroup
                data-command="voice.language"
                value={languages.value}
                onValueChange={(v: VoiceLanguage) => {
                  setVoicePrefs({ language: v });
                  if (stt.data && modelFor(stt.data, v) !== stt.data.voiceModel && voiceReady(stt.data) === false) onModelMissing();
                }}
              >
                {languages.options.map((l) => (
                  <Menu.RadioItem key={l.id} className={styles.item} value={l.id} closeOnClick>
                    <Menu.RadioItemIndicator className={styles.check} keepMounted>
                      <Icon d={CHECK} />
                    </Menu.RadioItemIndicator>
                    {l.label}
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            <p className={styles.foot}>Transcribed on this Mac. Nothing is sent until you send it.</p>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** The live level as bars, newest on the right. */
function Meter({ level }: { level: () => number }) {
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const bars = [...el.children] as HTMLElement[];
    const history: number[] = Array(BARS).fill(0);
    const tick = () => {
      history.shift();
      history.push(level());
      bars.forEach((b, i) => b.style.setProperty("--level", history[i].toFixed(3)));
    };
    tick();
    const t = setInterval(tick, METER_MS);
    return () => clearInterval(t);
  }, [level]);
  return (
    <span ref={box} className={styles.meter} aria-hidden="true" data-testid="voice-meter">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} className={styles.bar} />
      ))}
    </span>
  );
}

export type VoicePhase = { phase: "starting" } | { phase: "recording"; started: number; level: () => number } | { phase: "transcribing"; since: number };

/** The strip in place of the text field while voice input is busy. */
export function VoiceStrip({ voice, onCancel, onDone, now }: { voice: VoicePhase; onCancel: () => void; onDone: () => void; now: () => number }) {
  const [, tick] = useState(0);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, []);
  // Keyboard users land on Done: Enter stops, Esc cancels.
  useEffect(() => {
    if (voice.phase === "recording") done.current?.focus({ preventScroll: true });
  }, [voice.phase]);
  const recording = voice.phase === "recording";
  const elapsed = recording ? elapsedText(now() - voice.started) : "";
  return (
    <div className={styles.strip} data-voice={voice.phase} data-axe-layer="" data-hud-layer="" data-testid="voice-strip">
      <button data-command="voice.record" data-control="voice-cancel" type="button" className={styles.tool} aria-label={recording ? "Cancel voice input" : "Cancel transcription"} title="Cancel (Esc)" onClick={onCancel}>
        <Icon d={CROSS} />
      </button>
      {voice.phase === "transcribing" ? (
        <span className={styles.status} role="status">
          <Spinner />
          Transcribing…
        </span>
      ) : (
        <>
          <span className={styles.dot} data-live={recording || undefined} aria-hidden="true" />
          <span className={styles.status} role="status" aria-label={recording ? `Recording ${elapsed}` : "Starting the microphone"}>
            {recording ? "Recording" : "Starting…"}
          </span>
          {recording && <Meter level={voice.level} />}
          <span className={styles.time}>{elapsed}</span>
          <button data-command="voice.record" data-control="voice-done" ref={done} type="button" className={styles.done} aria-label="Stop and transcribe" title="Stop and transcribe (Enter)" disabled={!recording} onClick={onDone}>
            <Icon d={CHECK} />
          </button>
        </>
      )}
    </div>
  );
}

/** Settings → Voice: the microphone and language voice input starts with (the voice menu's, remembered). */
export function VoiceDefaults() {
  const recorder = useRecorder();
  const prefs = useVoicePrefs();
  const stt = useLocalStt().data;
  const languages = languageChoice(stt, prefs.language);
  const [mics, setMics] = useState<Microphone[]>([]);
  useEffect(() => {
    const refresh = () => void recorder.devices().then(setMics, () => setMics([]));
    refresh();
    return recorder.onDevicesChange(refresh);
  }, [recorder]);
  const device = prefs.deviceId && mics.some((m) => m.id === prefs.deviceId) ? prefs.deviceId : "";
  let hint = "Detect automatically works for most speech";
  if (stt && englishOnly(stt, stt.voiceModel)) {
    const [model, other] = [modelLabel(stt, stt.voiceModel), modelLabel(stt, modelFor(stt, "zh"))];
    if (languages.value === "auto") hint = `${model} understands English only; the other languages use ${other}`;
    else hint = `${other} transcribes ${languageLabel(prefs.language)}${voiceReady(stt) ? "" : ": download it above"}. English uses ${model} again`;
  }
  return (
    <Panel aria-label="Voice input">
      <PanelHead label="Voice input" />
      <Row label="Microphone">
        <Select data-command="voice.microphone"
          ariaLabel="Microphone"
          value={device}
          options={[{ value: "", label: "System default" }, ...micLabels(mics).map((m) => ({ value: m.id, label: m.label }))]}
          onChange={(v) => setVoicePrefs({ deviceId: v || null })}
        />
      </Row>
      <Row label="Language" hint={hint}>
        <Select data-command="voice.language"
          ariaLabel="Language"
          value={languages.value}
          options={languages.options.map((l) => ({ value: l.id, label: l.label }))}
          onChange={(v) => setVoicePrefs({ language: v as VoiceLanguage })}
        />
      </Row>
    </Panel>
  );
}

/** Whether the model for the chosen language is ready on this Mac (`null`: unknown, e.g. no bundled axe: record and let Main answer). */
export const voiceReady = (s: LocalStt | undefined | null) => {
  if (!s) return null;
  const id = modelFor(s, voicePrefs().language);
  return s.models.some((m) => m.id === id && m.status === "installed");
};

/**
 * Offers the default model, once, to a user who picked none and dictates with
 * another one. Yes downloads it in the background; voice input keeps its
 * model until then, and Settings → Voice shows the progress.
 */
export function ModelOffer({ from, model, onAnswer }: { from: string; model: { label: string; sizeBytes: number }; onAnswer: (yes: boolean) => void }) {
  const no = useRef<HTMLButtonElement>(null);
  const answer = useRef(onAnswer);
  useEffect(() => {
    answer.current = onAnswer;
  }, [onAnswer]);
  useEffect(() => {
    no.current?.focus({ preventScroll: true });
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      answer.current(false);
    };
    window.addEventListener("keydown", esc, true);
    return () => window.removeEventListener("keydown", esc, true);
  }, []);
  const title = `Use ${model.label} for English?`;
  return (
    <div className={styles.picker} role="dialog" aria-label={title} data-axe-layer="" data-hud-layer="" data-testid="stt-offer">
      <p className={styles.pickerTitle}>{title}</p>
      <p className={styles.foot}>
        Accurate and fast for English, on this Mac. English only: for another language, choose it in the voice options. {from} stays in use until the
        download is ready.
      </p>
      <div className={styles.pickerActions}>
        <Button ref={no} data-command="voice.download" variant="ghost" onClick={() => onAnswer(false)}>
          Not now
        </Button>
        <Button data-command="voice.download" variant="primary" onClick={() => onAnswer(true)}>
          Download ({megabytes(model.sizeBytes)})
        </Button>
      </div>
    </div>
  );
}

/**
 * The first-use picker: voice input's model is not on this Mac yet. One
 * pick downloads it (progress, Cancel); nothing downloads unasked.
 */
export function FirstUsePicker({ onClose }: { onClose: (ready: boolean) => void }) {
  const api = useAxe();
  const stt = useLocalStt();
  const [choice, setChoice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const v = stt.data;
  const { language } = useVoicePrefs();
  const needed = v ? modelFor(v, language) : null;
  const picked = choice ?? needed;
  const m = v?.models.find((x) => x.id === picked);
  // Downloaded: done (the setting already names it, or it is the automatic pick).
  const done = m?.status === "installed";
  useEffect(() => {
    if (done && busy) onClose(true);
  }, [done, busy, onClose]);
  useEffect(() => {
    box.current?.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true });
  }, [v !== undefined]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = async () => {
    if (!v || !picked) return;
    setError(null);
    setBusy(true);
    try {
      // Picking the model it would use anyway changes no setting.
      if (picked !== needed) await pickVoiceModel(api, v, picked);
      await unwrap(api.installLocalStt(picked));
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      void refreshLocalStt(api);
    }
  };
  const cancel = async () => {
    if (m?.status === "downloading") await api.cancelLocalStt(m.id);
    void refreshLocalStt(api);
    onClose(false);
  };
  const failed = m?.status === "error" ? (m.error ?? "The download failed") : null;
  return (
    <div ref={box} className={styles.picker} role="dialog" aria-label="Choose a speech model" data-axe-layer="" data-hud-layer="" data-testid="stt-picker">
      <p className={styles.pickerTitle}>Choose a speech model</p>
      <p className={styles.foot}>Voice input transcribes on this Mac. The model downloads once; nothing is sent until you send it.</p>
      {v && needed !== v.voiceModel && (
        <p className={styles.foot}>
          {languageLabel(language)} needs {modelLabel(v, needed!)}: {modelLabel(v, v.voiceModel)} understands English only.
        </p>
      )}
      {v ? (
        <ul className={styles.choices} role="radiogroup" aria-label="Speech model">
          {v.models.map((x) => (
            <li key={x.id}>
              <label className={styles.choice}>
                <input data-command="voice.model" type="radio" name="stt-first-use" value={x.id} checked={x.id === picked} disabled={busy} onChange={() => setChoice(x.id)} />
                <span className={styles.choiceText}>
                  <span>
                    {x.label}
                    {x.id === v.default && <span className={styles.muted}> · default</span>}
                  </span>
                  <span className={styles.muted}>{x.blurb}</span>
                </span>
                <span className={styles.time}>{x.status === "installed" ? "Installed" : megabytes(x.sizeBytes)}</span>
              </label>
            </li>
          ))}
        </ul>
      ) : stt.isError ? (
        <Alert>{stt.error instanceof Error ? stt.error.message : "Could not list speech models"}</Alert>
      ) : (
        <Spinner />
      )}
      {(error ?? failed) && <Alert>{error ?? failed}</Alert>}
      <div className={styles.pickerActions}>
        {m?.status === "downloading" && <Progress model={m} />}
        <Button data-command="voice.download" variant="ghost" onClick={() => void cancel()}>
          Cancel
        </Button>
        <Button data-command="voice.download" variant="primary" onClick={() => void start()} disabled={!m || busy || m.status === "downloading"} busy={busy && m?.status !== "downloading" && m?.status !== "error"}>
          {m?.status === "downloading" ? "Downloading…" : "Download & use"}
        </Button>
      </div>
    </div>
  );
}
