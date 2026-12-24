/** What is sent, for the window: the state Main has, and the two dialogs any part of the window can open. */
import { createContext, createElement, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { PrivacyState, ReportFrom } from "../shared/privacy";
import { useAxe } from "./api";

export type PrivacyActions = {
  /** Opens the report dialog: empty, or with what an agent wrote. */
  report: (from: ReportFrom) => void;
  /** Settings, on the Privacy page. */
  settings: () => void;
  /** Whether a report can be sent at all. Without an address an error offers no Report button. */
  canSend: boolean;
};

const NONE: PrivacyActions = { report: () => {}, settings: () => {}, canSend: false };
const ActionsContext = createContext<PrivacyActions>(NONE);
const RegisterContext = createContext<(a: PrivacyActions) => void>(() => {});
export const usePrivacyActions = () => useContext(ActionsContext);

/** Around everything, so that an error message can offer a report too. The window itself says how (`useProvidePrivacy`). */
export function PrivacyProvider({ children }: { children: ReactNode }) {
  const [actions, setActions] = useState(NONE);
  return createElement(RegisterContext.Provider, { value: setActions }, createElement(ActionsContext.Provider, { value: actions }, children));
}
export function useProvidePrivacy(actions: PrivacyActions) {
  const register = useContext(RegisterContext);
  useEffect(() => register(actions), [register, actions]);
}

/** Main's state, read once and again on `reload`. The command line can change it too, so nothing keeps it for long. */
export function usePrivacy(key: unknown = null): [PrivacyState | null, (s?: PrivacyState) => void] {
  const api = useAxe();
  const [state, setState] = useState<PrivacyState | null>(null);
  const reload = useCallback(
    (s?: PrivacyState) => {
      if (s) setState(s);
      else void api.privacy.state().then((v) => v && "basic" in v && setState(v), () => {});
    },
    [api],
  );
  useEffect(() => reload(), [reload, key]);
  return [state, reload];
}
