import { router } from "expo-router";

/** One screen back; the chat list when this one was opened first. */
export const back = () => (router.canGoBack() ? router.back() : router.replace("/"));
