import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";

/** Command-Return on iPhone and iPad, Ctrl-Enter on Android, only from the field inside. */
export const SendCommand = requireNativeView<ViewProps & { title: string; onSendCommand: () => void }>("SendCommand");
