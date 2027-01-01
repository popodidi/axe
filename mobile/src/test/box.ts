/** The message box by its name. An empty one is named by its placeholder where that says the same (ui/composer.tsx). */
import { screen, waitFor } from "@testing-library/react-native";

export const queryBox = (name: string | RegExp) =>
  screen.root?.queryAll((n) => {
    const own = n.type === "TextInput" && (n.props.accessibilityLabel ?? n.props.placeholder ?? "");
    return own !== false && (typeof name === "string" ? own === name : name.test(own));
  })[0] ?? null;
export function getBox(name: string | RegExp) {
  const box = queryBox(name);
  if (!box) throw new Error(`No text box is called ${name}`);
  return box;
}
export const findBox = (name: string, wait?: { timeout: number }) => waitFor(() => getBox(name), wait);

/** What VoiceOver says of a box of several lines: React Native adds the placeholder to the label of an empty one (RCTUITextView.mm). */
export const spoken = ({ props: p }: { props: Record<string, any> }) => [p.accessibilityLabel, p.value ? undefined : p.placeholder].filter(Boolean).join(" ");
