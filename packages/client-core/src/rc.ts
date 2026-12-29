/** Remote control's wire types: what the `rc_*` frames of the chat WebSocket carry. */

/** The caller the server verified, as `rc_req` carries it. */
export type RcActor = { principal: string; kind: "owner" | "bot" | "task" | "other"; run?: number | null };

/** `run`: a list of steps (`RcStep`); `ask`: a question with buttons
 * (`RcAsk`); `brief`: the window's summary for a bot's prompt, answered only
 * for a bot that is always allowed or gives the tour. */
export type RcVerb = "show" | "set" | "do" | "end" | "run" | "ask" | "brief";

export type RcRequest = {
  rid: number;
  actor: RcActor;
  verb: RcVerb;
  path?: string;
  body: unknown;
  if_rev?: number;
  reason?: string;
  /** Bounded consent wait in ms (`0` or omitted = no wait / immediate `rc_consent_pending`). */
  consent_timeout_ms?: number;
  /** Execution timeout in ms after consent is granted or not needed. */
  timeout_ms?: number;
};
export type RcWatchRequest = {
  sid: number;
  actor: RcActor;
  paths: string[];
  reason?: string;
  consent_timeout_ms?: number;
  timeout_ms?: number;
};
export type RcUnwatch = { sid: number };
export type RcCancel = { rid: number };
export type RcRunEnded = { run: number };
/** Whether the owner's answer to `rid` counts (`rc_claim`): not once the server gave the request up. */
export type RcClaimed = { rid: number; ok: boolean };
