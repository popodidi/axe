/**
 * Every IPC handler, registered on one `ipcMain`: the sender frame must be
 * the app's renderer and every payload passes its validator
 * (`shared/ipc.ts`) before the bridge, the draft store or the shell sees it.
 * A refused call answers `{ok: false, status: 400|403}`; nothing throws
 * across the boundary.
 */
import { CH, InvalidPayload, validate, type Result } from "../shared/ipc";
import { portalPath } from "../shared/refs";
import type { ClientBridge } from "./client/client-bridge";
import type { DraftStore } from "./drafts";
import { draftKey } from "./drafts";
import { allowedExternal, validSender } from "./security";

type Frame = { url: string; parent?: unknown } | null | undefined;
type InvokeEvent = { senderFrame: Frame };
type IpcMainLike = {
  handle(channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => unknown): void;
  on(channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => void): void;
};

export type IpcDeps = {
  bridge: ClientBridge;
  drafts: DraftStore;
  profileId: string;
  app: { rendererFile: string; devServer?: string };
  openExternal: (url: string) => Promise<void>;
};

const refused = (status: number, error: string): Result<never> => ({ ok: false, status, error });

export function registerIpc(ipc: IpcMainLike, d: IpcDeps) {
  const guard =
    <A extends unknown[]>(fn: (...args: A) => unknown) =>
    async (e: InvokeEvent, ...args: unknown[]) => {
      if (!validSender(e.senderFrame, d.app)) return refused(403, "not the app's renderer");
      try {
        return await fn(...(args as A));
      } catch (err) {
        if (err instanceof InvalidPayload) return refused(400, err.message);
        return refused(500, err instanceof Error ? err.message : "failed");
      }
    };
  const key = (chat: number) => draftKey(d.profileId, d.bridge.state.principal, chat);
  const b = d.bridge;
  ipc.handle(CH.getState, guard(() => b.state));
  ipc.handle(CH.retry, guard(async () => (await b.retry(), { ok: true, value: null })));
  ipc.handle(CH.listChats, guard(() => b.listChats()));
  ipc.handle(CH.pairChat, guard((bot: unknown) => b.pairChat(...validate.pairChat(bot))));
  ipc.handle(CH.listMessages, guard((c: unknown, q: unknown) => b.listMessages(...validate.listMessages(c, q))));
  ipc.handle(CH.sendMessage, guard((m: unknown) => b.sendMessage(...validate.sendMessage(m))));
  ipc.handle(CH.editMessage, guard((c: unknown, m: unknown, body: unknown) => b.editMessage(...validate.editMessage(c, m, body))));
  ipc.handle(CH.openThread, guard((c: unknown, m: unknown) => b.openThread(...validate.chatMsg(c, m))));
  ipc.handle(CH.pressButton, guard((c: unknown, m: unknown, data: unknown, k: unknown) => b.pressButton(...validate.pressButton(c, m, data, k))));
  ipc.handle(CH.markRead, guard((c: unknown, s: unknown) => b.markRead(...validate.markRead(c, s))));
  ipc.handle(CH.uploadBlob, guard((f: unknown) => b.uploadBlob(...validate.uploadBlob(f, b.state.maxBlobBytes ?? 1 << 30))));
  ipc.handle(CH.getDraft, guard((c: unknown) => d.drafts.get(key(...validate.chatId(c)))));
  ipc.on(CH.setDraft, (e, c, t) => {
    if (!validSender(e.senderFrame, d.app)) return;
    try {
      const [chat, text] = validate.setDraft(c, t);
      d.drafts.set(key(chat), text);
    } catch {
      // An invalid draft is dropped.
    }
  });
  const open = async (url: string): Promise<Result<null>> => {
    if (!allowedExternal(url, b.serverUrl)) return refused(403, "that link may not open outside the app");
    await d.openExternal(url);
    return { ok: true, value: null };
  };
  ipc.handle(
    CH.openPortal,
    guard((ref: unknown) => {
      const [r] = validate.ref(ref);
      const path = r === undefined ? "/" : portalPath(r);
      if (path === null) return refused(400, `no Portal page for ${r}`);
      return open(b.serverUrl + path);
    }),
  );
  ipc.handle(CH.openExternal, guard((u: unknown) => open(...validate.url(u))));
}
