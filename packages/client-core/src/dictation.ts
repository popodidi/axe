/** Dictated words in a message box, the same in every client: where they go, and what the box says meanwhile. */

/** `transcribing`: the microphone is off and the final text on its way. */
export type VoiceState = "starting" | "recording" | "transcribing";
/** The state in words: in an empty field, and to screen readers. */
export const VOICE_STATE: Record<VoiceState, string> = { starting: "Starting…", recording: "Listening…", transcribing: "Transcribing…" };
export const NO_SPEECH = "No speech heard: nothing was added";

/** Written without spaces between words: Chinese and Japanese, with their punctuation. */
const UNSPACED = "[\\u3000-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef]";
const NO_GAP_BEFORE = /^[\s.,;:!?)\]}…]/;
const startsUnspaced = new RegExp(`^${UNSPACED}`, "u");
const endsUnspaced = new RegExp(`${UNSPACED}$`, "u");

/** What stands between two pieces of text put together: a space, unless there is one or none belongs there. */
export function gapBetween(left: string, right: string): "" | " " {
  if (!left || !right || /\s$/.test(left) || NO_GAP_BEFORE.test(right)) return "";
  return endsUnspaced.test(left) && startsUnspaced.test(right) ? "" : " ";
}

/** `heard` between what was typed before and after it, and where it stands then. */
export function insertHeard(before: string, heard: string, after = ""): { text: string; start: number; end: number } {
  if (!heard) return { text: before + after, start: before.length, end: before.length };
  const start = before.length + gapBetween(before, heard).length;
  const end = start + heard.length;
  return { text: before + gapBetween(before, heard) + heard + gapBetween(heard, after) + after, start, end };
}
