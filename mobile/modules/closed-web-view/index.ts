/** A web view for a page that must not get out (android/, ios/): what the app gives it is all it has. */
import { requireNativeModule, requireNativeView } from "expo";
import type { ComponentType, Ref } from "react";
import type { ViewProps } from "react-native";

/** All a page is made of, set once. */
export type Page = {
  html: string;
  css: string;
  script: string;
  /** Runs first, in the page and in every frame it makes. */
  before: string;
  /** Sent with everything the page loads. */
  csp: string;
};

/** Why a page is gone: it sent too much, went elsewhere, its process ended, or this phone's web view cannot hold one. */
export type Closed = "flood" | "left" | "crashed" | "too_old";

export type ClosedWebViewRef = {
  post(message: string): Promise<void>;
  /** Android only: raises the lower stop of the sheet it is in to this height. */
  raiseSheet?(height: number): Promise<void>;
};

/** `at`: milliseconds, on one clock no page can set. */
type At<T = object> = { nativeEvent: T & { at: number } };

export const ClosedWebView: ComponentType<
  ViewProps & {
    ref?: Ref<ClosedWebViewRef>;
    page: Page;
    paused: boolean;
    onMessage: (e: At<{ data: string }>) => void;
    /** A tap, seen by the phone itself. */
    onTap: (e: At) => void;
    onClosed: (e: { nativeEvent: { why: Closed } }) => void;
    /** Once: something of the page is on the screen, in pixels. */
    onDrawn: () => void;
    /** How high the whole page is, each time that changes, and the view then: a page is never lower than its view. */
    onHeight: (e: { nativeEvent: { height: number; view: number } }) => void;
  }
> = requireNativeView("ClosedWebView");

/** SHA-256 in hex. */
export const sha256 = (bytes: Uint8Array): string => requireNativeModule("ClosedWebView").sha256(bytes);
