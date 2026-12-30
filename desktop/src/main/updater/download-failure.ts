/**
 * Why an update did not download, as one plain sentence for the screen. The
 * raw error (`net::ERR_…`, a status code, a path) goes to the log only
 * (`onFailed`, index.ts). The errors are Chromium's and Node's network
 * codes, electron-updater's `HttpError` and checksum error, Squirrel.Mac's
 * code signature error and `signed-updater.ts`'s own.
 */
const OFFLINE = /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_ACCESS_DENIED/;
const TIMEOUT = /TIMED_?OUT|timed out/i;
const UNREACHABLE = /ERR_NAME_|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_REFUSED|ERR_PROXY|ERR_TUNNEL|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED/;
const INSECURE = /ERR_CERT_|ERR_SSL_|ERR_BAD_SSL/;
const NO_SPACE = /ENOSPC|ERR_FILE_NO_SPACE/;
const NETWORK = /net::ERR_|ECONNRESET|EPIPE|socket hang up|aborted by the server/;

export function downloadFailure(e: unknown): string {
  const { statusCode, code } = (e ?? {}) as { statusCode?: unknown; code?: unknown };
  const text = `${typeof code === "string" ? code : ""} ${e instanceof Error ? e.message : String(e)}`;
  // A status first: its message may quote the whole answer.
  if (statusCode === 404 || /ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|^\s*the feed (has no|offers)/.test(text)) return "This update was not found on the download server.";
  if (typeof statusCode === "number") return "The download server had a problem.";
  if (NO_SPACE.test(text)) return "There is not enough free space on this Mac.";
  if (OFFLINE.test(text)) return "This Mac is offline.";
  if (TIMEOUT.test(text)) return "The connection timed out.";
  if (UNREACHABLE.test(text)) return "The download server could not be reached.";
  if (INSECURE.test(text)) return "A secure connection to the download server was not possible.";
  if (NETWORK.test(text)) return "The connection was interrupted.";
  if (/checksum/i.test(text)) return "The downloaded file did not pass its checksum check.";
  if (/signature|code requirement/i.test(text)) return "The update did not pass its signature check.";
  return "Something went wrong during the download.";
}
