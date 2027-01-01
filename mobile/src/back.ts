import { router, type NavigationState } from "expo-router";

/** One screen back; the chat list when this one was opened first. */
export const back = () => (router.canGoBack() ? router.back() : router.replace("/"));

/** A thread pushed before unfolding may already have its chat just below it. */
export function previousChat(stack: NavigationState | undefined, id: number | null) {
  if (!id) return;
  const before = stack?.routes[stack.index - 1];
  const params = before?.params as { id?: string; inline?: string } | undefined;
  if ((before?.name === "chat/[id]" || (before?.name === "index" && params?.inline)) && Number(params?.id) === id) return before.key;
}
