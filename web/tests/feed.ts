import type { Page } from "@playwright/test";
import { EventStreamMock } from "@axe-os/ui/testing";

/**
 * A change stream the test scripts, over the fixture's: `change` says what a
 * write of the test's server touched, as the real one does. Call it after the
 * fixture's own routes; it ends with the page.
 */
export async function scriptedFeed(page: Page) {
  const stream = new EventStreamMock();
  await stream.start();
  page.once("close", () => void stream.stop());
  await stream.install(page, "http://axe.test/api/stream");
  let seq = 0;
  return {
    stream,
    change: (...topics: string[]) => stream.send({ event: "change", data: JSON.stringify({ seq: ++seq, topics }) }),
  };
}
