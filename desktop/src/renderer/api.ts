/**
 * The renderer's handle on `window.axe` (the preload's typed API): a React
 * context, so tests and the browser lab hand in a mock, and `unwrap`, which
 * turns a result envelope into a value or an `ApiError` with its status.
 */
import { createContext, useContext } from "react";
import type { AxeApi, Result } from "../shared/ipc";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function unwrap<T>(p: Promise<Result<T>>): Promise<T> {
  const r = await p;
  if (r.ok) return r.value;
  throw new ApiError(r.status, r.error);
}

export const AxeContext = createContext<AxeApi | null>(null);

export function useAxe(): AxeApi {
  const api = useContext(AxeContext);
  if (!api) throw new Error("no AxeContext");
  return api;
}

/** A fresh idempotency key: one per message, reused on its retries. */
export const newKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
