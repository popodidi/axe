import { count } from "./run-meta";
import { duration } from "./text";
import {
  contentText,
  num,
  obj,
  pretty,
  replay,
  str,
  toolLabel,
  type Builder,
  type Obj,
  type Parser,
} from "./transcript-shared";

const ARGS = ["description", "command", "path"];
/** Lifecycle records with nothing to show; their content arrives elsewhere. */
const QUIET = [
  "agent_start",
  "agent_settled",
  "turn_start",
  "turn_end",
  "tool_execution_update",
];

/**
 * Pi `--mode json`: `message_start`/`message_update` deltas/`message_end`
 * per message (the end is authoritative), `tool_execution_*` per tool call,
 * `agent_end` with the run's messages.
 */
export const pi: Parser = (lines) => {
  // The message `message_update` deltas belong to (its start timestamp).
  let current = "";
  function call(b: Builder, c: Obj) {
    const key = `tool:${str(c.id)}`,
      old = b.get(key);
    b.put(key, {
      kind: "tool",
      label: toolLabel(str(c.name), c.arguments, ...ARGS),
      input: pretty(c.arguments),
      body: old?.body ?? "",
      status: old?.status ?? "Result not recorded",
      error: old?.error,
    });
  }
  function result(b: Builder, id: string, content: unknown, error: boolean) {
    const old = b.get(`tool:${id}`);
    b.put(
      `tool:${id}`,
      {
        kind: "tool",
        label: old?.label ?? "Tool result · invocation outside loaded history",
        input: old?.input,
        body: contentText(content),
        status: error ? "Failed" : "Completed",
        error,
      },
      true,
    );
  }
  function message(b: Builder, m: Obj): boolean {
    const id = `pi:${String(m.timestamp ?? b.line.start)}`;
    const role = str(m.role);
    if (role === "toolResult") {
      result(b, str(m.toolCallId), m.content, !!m.isError);
      return true;
    }
    // The system prompt is shown with the run's prompt, not as a turn.
    if (role !== "user" && role !== "assistant") return role === "system";
    const content =
      typeof m.content === "string"
        ? [{ type: "text", text: m.content }]
        : Array.isArray(m.content)
          ? m.content
          : [];
    content.forEach((value, n) => {
      const c = obj(value);
      if (c.type === "text")
        b.put(`${id}:${n}`, {
          kind: "message",
          label: role === "user" ? "User" : "Assistant",
          body: str(c.text),
        });
      else if (c.type === "thinking") {
        if (str(c.thinking).trim())
          b.put(`${id}:${n}`, {
            kind: "thinking",
            label: "Thinking",
            body: str(c.thinking),
          });
      } else if (c.type === "toolCall") call(b, c);
      else
        b.put(`${id}:${n}`, {
          kind: "event",
          label: str(c.type) || "Unknown content",
          body: pretty(c),
        });
    });
    if (m.stopReason === "error" || m.stopReason === "aborted")
      b.put(`error:${b.line.start}`, {
        kind: "event",
        label: m.stopReason === "error" ? "Error" : "Aborted",
        body: str(m.errorMessage) || str(m.stopReason),
        error: true,
      });
    return true;
  }
  return replay(lines, (v, b) => {
    const type = str(v.type);
    const m = obj(v.message);
    if (typeof m.timestamp === "number") b.now = m.timestamp;
    if (QUIET.includes(type)) return true;
    if (type === "session") {
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: "Session started",
        body: str(v.id) ? `session ${str(v.id)}` : "",
      });
      return true;
    }
    if (type === "message_start" || type === "message_end") {
      if (m.role === "assistant") current = `pi:${String(m.timestamp)}`;
      // A streaming assistant message starts empty; its end has the content.
      return message(b, m);
    }
    if (type === "message_update") {
      const e = obj(v.assistantMessageEvent),
        key = `${current}:${String(e.contentIndex)}`,
        old = b.get(key);
      // Deltas outside the loaded window wait for the message's end.
      if (!current) return true;
      if (e.type === "text_delta" || e.type === "thinking_delta") {
        const thinking = e.type === "thinking_delta";
        b.put(key, {
          kind: thinking ? "thinking" : "message",
          label: thinking ? "Thinking" : "Assistant",
          body: (old?.body ?? "") + str(e.delta),
        });
      } else if (e.type === "toolcall_end") call(b, obj(e.toolCall));
      else if (e.type === "toolcall_start") {
        if (str(e.id)) call(b, { id: e.id, name: e.toolName });
      }
      // `*_start`, `*_end`, `error` and tool-argument deltas repeat what the
      // message's end records in full.
      return true;
    }
    if (type === "tool_execution_start") {
      if (!b.get(`tool:${str(v.toolCallId)}`))
        call(b, { id: v.toolCallId, name: v.toolName, arguments: v.args });
      return true;
    }
    if (type === "tool_execution_end") {
      result(b, str(v.toolCallId), obj(v.result).content, !!v.isError);
      return true;
    }
    if (type === "agent_end") {
      // The run's own messages: its turns and their summed usage.
      const replies = (Array.isArray(v.messages) ? v.messages : [])
        .map(obj)
        .filter((r) => r.role === "assistant");
      const usage = replies.map((r) => obj(r.usage));
      const sum = (k: string) => usage.reduce((n, u) => n + num(u[k]), 0);
      const cost = usage.reduce((n, u) => n + num(obj(u.cost).total), 0);
      // Wall time: the first message's start to the last reply's end.
      const times = (Array.isArray(v.messages) ? v.messages : [])
        .map(obj)
        .filter((r) => typeof r.timestamp === "number");
      const ms =
        Math.max(...times.map((r) => num(r.timestamp) + num(r.durationMs))) -
        Math.min(...times.map((r) => num(r.timestamp)));
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: "Finished",
        body: [
          `${replies.length} turns`,
          ms > 0 ? duration(ms) : "",
          `${count(sum("input") + sum("cacheRead"))} in · ${count(sum("output"))} out tokens`,
          cost ? "$" + cost.toFixed(2) : "",
        ]
          .filter(Boolean)
          .join(" · "),
      });
      return true;
    }
    return false;
  });
};
