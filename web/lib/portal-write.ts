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

/** An error's text without the `Error: ` prefix the UI need not show. */
export const errorText = (e: unknown) => String(e).replace(/^Error: /, "");
