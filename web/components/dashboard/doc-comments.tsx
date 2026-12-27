"use client";
import { useMemo, type ComponentProps } from "react";
import { DocComments as Comments, type CommentClient } from "@axe-os/ui";
import { addComment, askBot, commentAction, listComments, removeComment } from "../../lib/doc-comments";
import { getJson } from "../../lib/store";
import { errorText } from "../../lib/portal-write";

export type RailTab = "info" | "comments";

export function DocComments({ base, ...props }: Omit<ComponentProps<typeof Comments>, "client"> & { base: string }) {
  const client = useMemo<CommentClient>(() => ({
    list: (path, version) => listComments(base, path, version),
    add: (path, version, kind, anchor, body) => addComment(base, path, version, kind, anchor, body),
    action: (id, verb, text) => commentAction(base, id, verb, text),
    remove: (id, reply) => removeComment(base, id, reply),
    bots: () => getJson(`${base}/api/bots`),
    ask: (bot, note) => askBot(base, bot, note),
    errorText,
  }), [base]);
  return <Comments {...props} client={client} />;
}
