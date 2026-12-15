import { getJson } from "./store";

/**
 * A portal write (`portal_write` in server.rs): JSON with the session cookie,
 * from this server's own pages. Errors carry the server's message
 * (`HTTP 409: …`) and `status`.
 */
export function portalWrite<T>(base: string, method: string, path: string, body: unknown = {}) {
  return getJson<T>(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// What fetch rejects with when no reply arrives (Chrome, Firefox, Safari).
const NETWORK = /^(Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed)$/;

const sentence = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * Why a read or write failed, as a person reads it, with what to do next:
 * never a raw `TypeError: Failed to fetch` or JSON parse error. A server
 * reply keeps its own message and its status code (the precise part for a
 * report).
 */
export function failure(e: unknown): { cause: string; advice: string } {
  if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError"))
    return { cause: "No answer from the server in time", advice: "Check the connection, then try again." };
  if (e instanceof TypeError && NETWORK.test(e.message))
    return { cause: "Could not reach the server", advice: "Check the connection, then try again." };
  if (e instanceof SyntaxError)
    return { cause: "The server's reply could not be read", advice: "Reload to see whether the change applied." };
  const status = (e as { status?: unknown } | null)?.status;
  const raw = String(e).replace(/^Error: /, "").replace(/\.$/, "");
  if (typeof status !== "number") return { cause: sentence(raw), advice: "" };
  const msg = raw.replace(/^HTTP \d+:?\s*/, "");
  const said = sentence(msg);
  const code = ` (HTTP ${status})`;
  const reload = "Reload to see the current state.";
  if (status === 401) return { cause: `Your sign-in has ended${code}`, advice: "Reload the page to sign in again." };
  if (status === 403) return { cause: `Not allowed${msg ? `: ${msg}` : " for this sign-in"}${code}`, advice: "" };
  if (status === 404) return { cause: `${said || "Not found: it may have been removed"}${code}`, advice: reload };
  if (status === 409) return { cause: `${said || "It changed meanwhile"}${code}`, advice: reload };
  if (status >= 500)
    return { cause: `The server failed${msg ? `: ${msg}` : ""}${code}`, advice: "Try again in a moment." };
  return { cause: `${said || "The server refused the request"}${code}`, advice: "" };
}

/** A failed write's text: its cause and what to do (dialogs, toasts, notes). */
export function errorText(e: unknown): string {
  const { cause, advice } = failure(e);
  return advice ? `${cause}. ${advice}` : `${cause}.`;
}

/** A failed read's cause, for alerts that already say they retry. */
export const readError = (e: unknown) => failure(e).cause;
