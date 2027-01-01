import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";
import type { Fold } from "../../src/columns";

export const FoldObserver = requireNativeView<ViewProps & { onFold: (event: { nativeEvent: Fold }) => void }>("Fold");
