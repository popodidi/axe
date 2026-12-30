/**
 * One voice recording whose text comes while the user speaks (`hasLiveText`
 * models). It is an extra beside the recording itself: when it cannot start,
 * or its helper dies, `end` answers `null` and the caller transcribes the
 * recording it has.
 */
import type { AxeApi } from "../shared/ipc";
import type { Transcribed } from "../shared/voice";
import { newKey } from "./api";

export class LiveVoice {
  /** The text so far. */
  text = "";
  private id = newKey();
  private failed = false;
  private heard = false;
  private ready: Promise<unknown>;
  private off: () => void;

  constructor(
    private api: AxeApi,
    onText: (text: string) => void,
  ) {
    this.off = api.onLiveText((t) => {
      if (t.id !== this.id) return;
      if (t.error !== undefined) return void (this.failed = true);
      this.text = [t.fixed, t.text].filter(Boolean).join(" ");
      onText(this.text);
    });
    this.ready = api.startLive(this.id).then(
      (r) => r.ok || (this.failed = true),
      () => (this.failed = true),
    );
  }

  /** The recording's next audio (`null`: this machine gives none). */
  audio = (pcm: Uint8Array | null) => {
    if (!pcm) return void (this.failed = true);
    this.heard = true;
    void this.ready.then(() => !this.failed && this.api.liveAudio(this.id, pcm));
  };

  /** The final text, once all audio was given. */
  async end(): Promise<Transcribed | null> {
    await this.ready;
    const r = this.failed || !this.heard ? null : await this.api.endLive(this.id);
    this.off();
    return r?.ok ? r.value : null;
  }

  drop() {
    this.off();
    void this.api.cancelTranscribe();
  }
}
