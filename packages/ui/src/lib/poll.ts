/** The least time between two reads of a poll. */
export const POLL_FLOOR_MS = 15_000;

/**
 * The one timer that may read the API (rule R3, docs/user/guides/development.md):
 * calls `read` every `every` ms, never more often than [`POLL_FLOOR_MS`], and
 * only while the change feed is down (`up` false): a feed that is up says when
 * to read. Returns the stop.
 */
export function poll({
  up,
  read,
  every = POLL_FLOOR_MS,
}: {
  up: () => boolean;
  read: () => void;
  every?: number;
}): () => void {
  const timer = setInterval(() => {
    if (!up()) read();
  }, Math.max(every, POLL_FLOOR_MS));
  return () => clearInterval(timer);
}
