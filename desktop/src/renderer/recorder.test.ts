// @vitest-environment jsdom
/** The real microphone over stubbed browser APIs: a recorder that already
 * stopped by itself (input unplugged) still yields its audio and frees the
 * microphone, and a failed setup never leaves the microphone on. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { microphone } from "./recorder";

function stubs(o: { failRecorder?: boolean } = {}) {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  const made: { state: string }[] = [];
  class FakeRecorder {
    static isTypeSupported = () => true;
    state = "inactive";
    mimeType = "audio/webm;codecs=opus";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    stop = vi.fn();
    constructor() {
      if (o.failRecorder) throw new Error("no recorder");
      made.push(this);
    }
    start() {
      this.state = "recording";
      this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) });
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn(async () => stream) } });
  return { track, made };
}

afterEach(() => vi.unstubAllGlobals());

describe("microphone", () => {
  it("a recording that already stopped by itself still resolves with its audio and frees the microphone", async () => {
    const { track, made } = stubs();
    const r = await microphone.start({});
    // The device went away: Chromium ended the recorder, so stop() is a
    // no-op and onstop never fires.
    made[0].state = "inactive";
    const out = await Promise.race([r.stop(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("stop() hung")), 1000))]);
    expect([...out.bytes]).toEqual([1, 2, 3]);
    expect(track.stop).toHaveBeenCalled();
  });

  it("a failed setup stops the microphone before rethrowing", async () => {
    const { track } = stubs({ failRecorder: true });
    await expect(microphone.start({})).rejects.toThrow("no recorder");
    expect(track.stop).toHaveBeenCalled();
  });
});
