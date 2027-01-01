import { router, type NavigationState } from "expo-router";

/** One screen back; the chat list when this one was opened first. */
export const back = () => (router.canGoBack() ? router.back() : router.replace("/"));

/** A thread pushed before unfolding may already have its chat just below it. */
export function previousChat(stack: NavigationState | undefined, id: number | null) {
  if (!id) return;
  const before = stack?.routes[stack.index - 1];
  if ((before?.name === "chat/[id]" || before?.name === "index") && Number((before.params as { id?: string } | undefined)?.id) === id) return before.key;
}
