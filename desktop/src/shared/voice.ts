/**
 * Voice input across the IPC boundary: the renderer records, Main runs the
 * bundled `axe transcribe` on the audio (the speech engine a node uses for
 * voice messages, on this Mac), or the Parakeet helper, and the text lands in
 * the composer for review.
 * Nothing is sent until the user sends it.
 */

/** The languages the engine takes (`axe transcribe --language`); `auto` detects. */
export const VOICE_LANGUAGES = [
  { id: "auto", label: "Detect automatically" },
  { id: "en", label: "English" },
  { id: "zh", label: "中文 (Mandarin)" },
  { id: "yue", label: "粵語 (Cantonese)" },
  { id: "ja", label: "日本語" },
  { id: "ko", label: "한국어" },
] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number]["id"];

/** Recordings shorter than this are dropped before transcription (ChatGPT's
 * dictation refuses under one second too). */
export const MIN_VOICE_MS = 1000;
/** The engine's limit (crates/axe-core/src/transcribe.rs MAX_AUDIO_SECS). */
export const MAX_VOICE_MS = 300_000;
/** Recording stops by itself this early, so the audio (which starts a
 * little before the clock) stays under the engine's limit. */
export const AUTO_STOP_MS = MAX_VOICE_MS - 3_000;
/** `transcribe::MAX_AUDIO_BYTES`. */
export const MAX_VOICE_BYTES = 20 << 20;

/** Raw audio, what the Parakeet helper takes: 16 kHz mono, 16-bit little-endian. */
export const PCM_MIME = "audio/pcm;rate=16000";

/** Text while the user speaks: `fixed` stays (but for the final pass over the
 * whole recording), `text` is the sentence being spoken. With `error` there
 * is no more of it. */
export type LiveText = { id: string; fixed: string; text: string; error?: string };
/** A live recording's id, made by the renderer. */
export const LIVE_ID = /^[A-Za-z0-9-]{8,64}$/;
/** More than a chunk of raw audio ever is (ten seconds). */
export const MAX_LIVE_CHUNK = 320_000;

/** `model`: the one to run (absent: `axe transcribe`'s default). */
export type VoiceAudio = { bytes: Uint8Array; mime: string; language: VoiceLanguage; model?: string };
/** What `axe transcribe` heard: the text (empty: no speech), and the detected language. */
export type Transcribed = { text: string; lang?: string; audioSecs?: number };
