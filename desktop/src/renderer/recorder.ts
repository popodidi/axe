/**
 * The microphone behind voice input: a recording as WebM/Opus (what
 * Chromium's MediaRecorder writes; `axe transcribe` reads it) from the chosen
 * input device, the same audio raw as it is recorded (for live text), its live level for the meter, and the list of inputs for the
 * voice options menu. A context, so tests and the browser lab use a fake
 * microphone.
 */
import { createContext, useContext } from "react";
import workletUrl from "./pcm-worklet.js?url&no-inline";

export type Recording = {
  stop(): Promise<{ bytes: Uint8Array; mime: string }>;
  cancel(): void;
  /** The input level now, 0 (silence) to 1. */
  level(): number;
  /** The chosen microphone was missing: this records from the system default. */
  fellBack?: boolean;
};
export type Microphone = { id: string; label: string };
/** The microphones as the menu lists them: a missing label gets a number. */
export const micLabels = (list: Microphone[]) => list.map((m, i) => ({ id: m.id, label: m.label || `Microphone ${i + 1}` }));
export type Recorder = {
  /** Starts recording from `deviceId` (the system default when absent or gone).
   * `onPcm` gets the audio as it is recorded, as `PCM_MIME`, all of it before
   * `stop` resolves; `null`: there is none on this machine. */
  start(o: { deviceId?: string; onPcm?: (pcm: Uint8Array | null) => void }): Promise<Recording>;
  /** The audio inputs, system default excluded; labels are empty until access was allowed. */
  devices(): Promise<Microphone[]>;
  /** Calls `cb` when an input is plugged in or removed. */
  onDevicesChange(cb: () => void): () => void;
  /** A finished recording as `PCM_MIME` audio (what Parakeet takes). */
  pcm(bytes: Uint8Array): Promise<Uint8Array>;
};

export const VOICE_MIME = "audio/webm;codecs=opus";

const missing = (e: unknown) => e instanceof DOMException && (e.name === "OverconstrainedError" || e.name === "NotFoundError");

async function open(deviceId?: string): Promise<{ stream: MediaStream; fellBack: boolean }> {
  const md = navigator.mediaDevices;
  if (!deviceId) return { stream: await md.getUserMedia({ audio: true }), fellBack: false };
  try {
    return { stream: await md.getUserMedia({ audio: { deviceId: { exact: deviceId } } }), fellBack: false };
  } catch (e) {
    if (!missing(e)) throw e;
    return { stream: await md.getUserMedia({ audio: true }), fellBack: true };
  }
}

/** How long the last raw audio may take to arrive. */
const FLUSH_MS = 300;

/** The level (the RMS of the latest samples, scaled so speech reads near the
 * top), and the raw audio for `onPcm`. */
function listen(stream: MediaStream, onPcm?: (pcm: Uint8Array | null) => void): { level(): number; flush(): Promise<void>; close(): void } {
  const Ctx = globalThis.AudioContext;
  if (!Ctx) return onPcm?.(null), { level: () => 0, flush: async () => {}, close: () => {} };
  // Chromium resamples the microphone to the context's rate.
  const ctx = new Ctx(onPcm ? { sampleRate: 16_000 } : undefined);
  const src = ctx.createMediaStreamSource(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  src.connect(an);
  let node: AudioWorkletNode | null = null;
  let flushed = () => {};
  if (onPcm)
    ctx.audioWorklet.addModule(workletUrl).then(
      () => {
        if (ctx.state === "closed") return;
        node = new AudioWorkletNode(ctx, "pcm", { numberOfOutputs: 0 });
        node.port.onmessage = (e: MessageEvent<Int16Array | null>) => (e.data ? onPcm(new Uint8Array(e.data.buffer)) : flushed());
        src.connect(node);
      },
      () => onPcm(null),
    );
  const buf = new Float32Array(an.fftSize);
  return {
    level: () => {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      return Math.min(1, Math.sqrt(sum / buf.length) * 4);
    },
    flush: () =>
      new Promise((done) => {
        if (!node) return done();
        flushed = done;
        setTimeout(done, FLUSH_MS);
        node.port.postMessage(null);
      }),
    close: () => void ctx.close().catch(() => {}),
  };
}

export const microphone: Recorder = {
  async start({ deviceId, onPcm }) {
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) throw new Error("No microphone is available");
    const { stream, fellBack } = await open(deviceId);
    let rec: MediaRecorder;
    let ear: ReturnType<typeof listen>;
    try {
      rec = new MediaRecorder(stream, MediaRecorder.isTypeSupported(VOICE_MIME) ? { mimeType: VOICE_MIME } : undefined);
      ear = listen(stream, onPcm);
    } catch (e) {
      // Never leave the microphone on.
      stream.getTracks().forEach((t) => t.stop());
      throw e;
    }
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.start();
    const end = () => {
      ear.close();
      stream.getTracks().forEach((t) => t.stop());
    };
    const collect = async () => {
      const blob = new Blob(chunks, { type: rec.mimeType || VOICE_MIME });
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: rec.mimeType || VOICE_MIME };
    };
    return {
      fellBack,
      level: ear.level,
      stop: async () => {
        await ear.flush();
        return new Promise((resolve) => {
          // Already stopped by itself (the input was unplugged): stop() is
          // a no-op there and onstop never fires.
          if (rec.state === "inactive") return end(), void collect().then(resolve);
          rec.onstop = () => {
            end();
            void collect().then(resolve);
          };
          rec.stop();
        });
      },
      cancel: () => {
        rec.onstop = null;
        if (rec.state !== "inactive") rec.stop();
        end();
      },
    };
  },
  async devices() {
    const all = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
    return all
      .filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications")
      .map((d) => ({ id: d.deviceId, label: d.label }));
  },
  onDevicesChange(cb) {
    const md = navigator.mediaDevices;
    md?.addEventListener?.("devicechange", cb);
    return () => md?.removeEventListener?.("devicechange", cb);
  },
  async pcm(bytes) {
    // Decoding resamples to the context's rate.
    const audio = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(new Uint8Array(bytes).buffer);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const out = new DataView(new ArrayBuffer(audio.length * 2));
    for (let i = 0; i < audio.length; i++) {
      const v = channels.reduce((sum, c) => sum + c[i], 0) / channels.length;
      out.setInt16(i * 2, Math.max(-1, Math.min(1, v)) * 32767, true);
    }
    return new Uint8Array(out.buffer);
  },
};

export const RecorderContext = createContext<Recorder>(microphone);
export const useRecorder = () => useContext(RecorderContext);
