/**
 * Voice input's pieces in the composer: the microphone button and its
 * options menu (microphone and language, remembered), and the recording
 * strip that replaces the text field while the microphone is live (a red
 * dot, a live level meter, the elapsed time, Cancel and Done) or while the
 * recording is being transcribed.
 */
import { Menu } from "@base-ui/react/menu";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Spinner } from "@axe-os/ui";
import { VOICE_LANGUAGES, type VoiceLanguage } from "../../shared/voice";
import { useRecorder, type Microphone } from "../recorder";
import { setVoicePrefs, useVoicePrefs } from "../voice-prefs";
import styles from "./voice.module.css";

const BARS = 48;
/** How often the meter samples the level. */
export const METER_MS = 60;
/** After this long, the transcribing line says why it may take a while. */
export const SLOW_MS = 4000;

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
const MIC = "M8 1.75a2.25 2.25 0 0 0-2.25 2.25v4a2.25 2.25 0 0 0 4.5 0V4A2.25 2.25 0 0 0 8 1.75ZM3.75 7.5v.5a4.25 4.25 0 0 0 8.5 0v-.5M8 12.25v2";
const CHEVRON = "M4.5 6.5 8 10l3.5-3.5";
const CHECK = "M3.5 8.5 6.5 11.5 12.5 4.5";
const CROSS = "M4.5 4.5l7 7M11.5 4.5l-7 7";

export function MicButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className={styles.tool} aria-label="Start voice input" title="Voice input (hold ⌥Space)" disabled={disabled} onClick={onClick}>
      <Icon d={MIC} />
    </button>
  );
}

/** The microphones as the menu lists them: a missing label gets a number. */
export const micLabels = (list: Microphone[]) => list.map((m, i) => ({ id: m.id, label: m.label || `Microphone ${i + 1}` }));

export function VoiceMenu() {
  const recorder = useRecorder();
  const prefs = useVoicePrefs();
  const [mics, setMics] = useState<Microphone[]>([]);
  const refresh = useCallback(() => void recorder.devices().then(setMics, () => setMics([])), [recorder]);
  useEffect(() => recorder.onDevicesChange(refresh), [recorder, refresh]);
  // A remembered microphone that is not plugged in shows as the default.
  const device = prefs.deviceId && mics.some((m) => m.id === prefs.deviceId) ? prefs.deviceId : "";
  return (
    <Menu.Root onOpenChange={(open) => open && refresh()}>
      <Menu.Trigger className={styles.chevron} aria-label="Voice input options" title="Voice input options">
        <Icon d={CHEVRON} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className={styles.positioner} align="end" side="top" sideOffset={6}>
          <Menu.Popup className={styles.menu} data-axe-layer="" data-hud-layer="">
            <Menu.Group>
              <Menu.GroupLabel className={styles.label}>Microphone</Menu.GroupLabel>
              <Menu.RadioGroup value={device} onValueChange={(v: string) => setVoicePrefs({ deviceId: v || null })}>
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
              <Menu.RadioGroup value={prefs.language} onValueChange={(v: VoiceLanguage) => setVoicePrefs({ language: v })}>
                {VOICE_LANGUAGES.map((l) => (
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
      <button type="button" className={styles.tool} aria-label={recording ? "Cancel voice input" : "Cancel transcription"} title="Cancel (Esc)" onClick={onCancel}>
        <Icon d={CROSS} />
      </button>
      {voice.phase === "transcribing" ? (
        <span className={styles.status} role="status">
          <Spinner />
          {now() - voice.since >= SLOW_MS ? "Transcribing… the first time also downloads the speech engine" : "Transcribing…"}
        </span>
      ) : (
        <>
          <span className={styles.dot} data-live={recording || undefined} aria-hidden="true" />
          <span className={styles.status} role="status" aria-label={recording ? `Recording ${elapsed}` : "Starting the microphone"}>
            {recording ? "Recording" : "Starting…"}
          </span>
          {recording && <Meter level={voice.level} />}
          <span className={styles.time}>{elapsed}</span>
          <button ref={done} type="button" className={styles.done} aria-label="Stop and transcribe" title="Stop and transcribe (Enter)" disabled={!recording} onClick={onDone}>
            <Icon d={CHECK} />
          </button>
        </>
      )}
    </div>
  );
}
