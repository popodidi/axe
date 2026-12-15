/**
 * Push-to-talk recording: a voice note as WebM/Opus (what Chromium's
 * MediaRecorder writes; the server transcribes it). A context, so tests
 * and the browser lab use a fake microphone.
 */
import { createContext, useContext } from "react";

export type Recording = {
  stop(): Promise<{ bytes: Uint8Array; mime: string }>;
  cancel(): void;
};
export type StartRecording = () => Promise<Recording>;

export const VOICE_MIME = "audio/webm;codecs=opus";

export const startMicrophone: StartRecording = async () => {
  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia)
    throw new Error("No microphone is available");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const rec = new MediaRecorder(stream, MediaRecorder.isTypeSupported(VOICE_MIME) ? { mimeType: VOICE_MIME } : undefined);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.start();
  const end = () => stream.getTracks().forEach((t) => t.stop());
  return {
    stop: () =>
      new Promise((resolve) => {
        rec.onstop = async () => {
          end();
          const blob = new Blob(chunks, { type: rec.mimeType || VOICE_MIME });
          resolve({ bytes: new Uint8Array(await blob.arrayBuffer()), mime: rec.mimeType || VOICE_MIME });
        };
        rec.stop();
      }),
    cancel: () => {
      rec.onstop = null;
      if (rec.state !== "inactive") rec.stop();
      end();
    },
  };
};

export const RecorderContext = createContext<StartRecording>(startMicrophone);
export const useRecorder = () => useContext(RecorderContext);
