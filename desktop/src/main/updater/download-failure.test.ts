/** Every reason a download fails, as the screen says it: no codes, no paths. */
import { describe, expect, it } from "vitest";
import { downloadFailure } from "./download-failure";

const http = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode, code: `HTTP_ERROR_${statusCode}` });

describe("downloadFailure", () => {
  it.each([
    [new Error("net::ERR_CONNECTION_RESET"), "The connection was interrupted."],
    [new Error("net::ERR_NETWORK_CHANGED"), "The connection was interrupted."],
    [Object.assign(new Error("read"), { code: "ECONNRESET" }), "The connection was interrupted."],
    [new Error("Request has been aborted by the server"), "The connection was interrupted."],
    [new Error("net::ERR_INTERNET_DISCONNECTED"), "This Mac is offline."],
    [new Error("net::ERR_NAME_NOT_RESOLVED"), "The download server could not be reached."],
    [new Error("net::ERR_CONNECTION_TIMED_OUT"), "The connection timed out."],
    [new Error("Request timed out"), "The connection timed out."],
    [new Error("net::ERR_CERT_AUTHORITY_INVALID"), "A secure connection to the download server was not possible."],
    [http(503, "503 \nurl: https://example.test/a.zip?X-Amz-Signature=1"), "The download server had a problem."],
    [http(404, "404"), "This update was not found on the download server."],
    [new Error("the feed offers 0.22.0, not 0.21.0"), "This update was not found on the download server."],
    [Object.assign(new Error("sha512 checksum mismatch, expected a, got b"), { code: "ERR_CHECKSUM_MISMATCH" }), "The downloaded file did not pass its checksum check."],
    [new Error("Code signature at URL file:///x/Axe.app/ did not pass validation: code failed to satisfy specified code requirement(s)"), "The update did not pass its signature check."],
    [Object.assign(new Error("write"), { code: "ENOSPC" }), "There is not enough free space on this Mac."],
    [new Error("Cannot pipe \"/Users/a/update.zip\": EIO"), "Something went wrong during the download."],
    [undefined, "Something went wrong during the download."],
  ])("%s", (e, line) => expect(downloadFailure(e)).toBe(line));
});
