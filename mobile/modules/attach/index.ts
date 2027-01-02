/**
 * `PasteView` goes around a text field: a picture pasted into it, from the system's paste menu or
 * a keyboard, comes as a file, and a text from `longText` characters on as
 * itself. Neither goes into the field; every other paste does, as usual.
 */
import { requireNativeModule, requireNativeView } from "expo";
import type { ComponentType } from "react";
import type { ViewProps } from "react-native";

/** Copies in the app's cache folder, the app's to delete. */
export type Pasted = { files?: { uri: string; mime: string }[]; text?: string; /** There was a picture, and it could not be read. */ failed?: boolean };

export const PasteView: ComponentType<ViewProps & { longText: number; onPasted: (e: { nativeEvent: Pasted }) => void }> = requireNativeView("Attach");

type Phone = { hasCamera(): Promise<boolean>; /** Android only. */ nameOf?(uri: string): Promise<string | null> };
const phone = () => requireNativeModule<Phone>("Attach");

export const hasCamera = (): Promise<boolean> => phone().hasCamera();

/** The name of a picked file: Android's address of one may have a number instead. */
export const nameOf = async (file: { uri: string; name: string }): Promise<string> => (await phone().nameOf?.(file.uri).catch(() => null)) || file.name;
