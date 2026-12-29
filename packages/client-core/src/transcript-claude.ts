import { duration } from "./run-meta";
import {
  contentText,
  obj,
  pretty,
  replay,
  str,
  toolLabel,
  type Builder,
  type Obj,
  type Parser,
  type TranscriptEntry,
} from "./transcript-shared";
/** One-line harness events worth a place in the timeline; others stay out. */
function systemEvent(
  v: Obj,
): Pick<TranscriptEntry, "label" | "body" | "error"> | undefined {
  const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
  switch (str(v.subtype)) {
    case "init":
      return {
        label: "Session started",
        body: join(
          str(v.model),
          v.claude_code_version
            ? `Claude Code ${str(v.claude_code_version)}`
            : "",
          str(v.permissionMode),
        ),
      };
    case "task_started":
      return { label: "Background task started", body: str(v.description) };
    case "task_notification":
      return {
        label: `Background task ${str(v.status) || "update"}`,
        body: str(v.summary),
      };
    case "code_change_published":
      return {
        label: `Change ${str(v.action) || "published"}`,
        body: join(str(v.url), str(v.branch)),
      };
    case "vcs_state_changed":
      return { label: `Git ${str(v.kind) || "change"}`, body: str(v.cwd) };
    case "permission_denied":
      return {
        label: `Permission denied${v.tool_name ? ` · ${str(v.tool_name)}` : ""}`,
        body: str(v.message) || str(v.decision_reason),
        error: true,
      };
    case "api_retry":
      return {
        label: `API retry ${String(v.attempt ?? "?")}/${String(v.max_retries ?? "?")}`,
        body: join(
          v.error_status ? `HTTP ${String(v.error_status)}` : "",
          str(v.error),
        ),
      };
    case "notification":
      return { label: "Notification", body: str(v.text) };
    case "compact_boundary":
      return {
        label: "Context compacted",
        body: str(obj(v.compact_metadata).trigger),
      };
  }
  return undefined;
}
// Coalesce only explicit protocol IDs, never identical message text.
export const claude: Parser = (lines) => {
  let streamId = "";
  const streams = new Map<string, Obj>();
  const finalized = new Set<string>();
  function block(b: Builder, c: Obj, role: string, key: string) {
    const type = str(c.type);
    if (type === "text") {
      b.put(key, {
        kind: "message",
        label: role === "user" ? "User" : "Assistant",
        body: str(c.text),
      });
    } else if (type === "thinking" || type === "redacted_thinking") {
      if (str(c.thinking).trim())
        b.put(key, {
          kind: "thinking",
          label: "Thinking",
          body: str(c.thinking),
        });
      // A signature-only final record must not erase text already streamed.
    } else if (type === "tool_use") {
      const toolKey = str(c.id) ? `tool:${c.id}` : key;
      const old = b.get(toolKey);
      b.put(toolKey, {
        kind: "tool",
        label: toolLabel(
          str(c.name),
          c.input,
          "description",
          "command",
          "file_path",
          "path",
        ),
        input: pretty(c.input),
        body: old?.body ?? "",
        status: old?.status ?? "Result not recorded",
        error: old?.error,
      });
    } else if (type === "tool_result") {
      const toolKey = str(c.tool_use_id) ? `tool:${c.tool_use_id}` : key;
      const old = b.get(toolKey);
      b.put(
        toolKey,
        {
          kind: "tool",
          label:
            old?.label ?? "Tool result · invocation outside loaded history",
          input: old?.input,
          body: contentText(c.content),
          status: c.is_error ? "Failed" : "Completed",
          error: !!c.is_error,
        },
        true,
      );
    } else
      b.put(key, {
        kind: "event",
        label: type || "Unknown content",
        body: pretty(c),
      });
  }
  return replay(lines, (v, b) => {
    const type = str(v.type);
    const line = b.line;
    if (!type) return false;
    if (type === "stream_event") {
      const event = obj(v.event),
        eventType = str(event.type);
      if (eventType === "message_start")
        streamId = str(obj(event.message).id) || `offset:${line.start}`;
      else if (eventType === "content_block_start") {
        const key = `claude:${streamId}:${event.index}`,
          c = { ...obj(event.content_block) };
        streams.set(key, c);
        block(b, c, "assistant", key);
      } else if (eventType === "content_block_delta") {
        const key = `claude:${streamId}:${event.index}`,
          delta = obj(event.delta),
          c = streams.get(key);
        if (!c) return false;
        if (delta.type === "text_delta") c.text = str(c.text) + str(delta.text);
        else if (delta.type === "thinking_delta")
          c.thinking = str(c.thinking) + str(delta.thinking);
        else if (delta.type === "input_json_delta") {
          c.partial = str(c.partial) + str(delta.partial_json);
          try {
            c.input = JSON.parse(str(c.partial));
          } catch {
            c.input = c.partial;
          }
        } else if (delta.type !== "signature_delta") return false;
        block(b, c, "assistant", key);
      } else if (
        ![
          "message_delta",
          "message_stop",
          "content_block_stop",
          "ping",
        ].includes(eventType)
      )
        return false;
      return true;
    }
    if (type === "assistant" || type === "user") {
      const message = obj(v.message),
        content = message.content;
      const id = str(v.uuid) || `offset:${line.start}`;
      function finalBlock(value: unknown, n: number) {
        const c = obj(value);
        // Claude emits individual finalized blocks sharing message.id. Match a
        // streamed block when available; message.id alone is not a block ID.
        const streamed = [...streams].find(
          ([key, partial]) =>
            key.startsWith(`claude:${str(message.id)}:`) &&
            !finalized.has(key) &&
            partial.type === c.type &&
            (c.type === "tool_use"
              ? partial.id === c.id
              : c.type === "text"
                ? str(c.text).startsWith(str(partial.text))
                : c.type === "thinking" &&
                  str(c.thinking).startsWith(str(partial.thinking))),
        );
        const key = streamed?.[0] ?? `claude:${id}:${n}`;
        if (streamed) finalized.add(key);
        block(b, c, type, key);
      }
      if (typeof content === "string")
        finalBlock({ type: "text", text: content }, 0);
      else if (Array.isArray(content) && content.length <= 100)
        content.forEach(finalBlock);
      else return false;
      return true;
    }
    if (type === "error") {
      b.put(`error:${line.start}`, {
        kind: "event",
        label: "Error",
        body: str(obj(v.error).message) || str(v.message) || pretty(v),
        error: true,
      });
      return true;
    }
    if (type === "result") {
      const body = str(v.result);
      const summary = [
        typeof v.num_turns === "number" ? `${v.num_turns} turns` : "",
        typeof v.duration_ms === "number" ? duration(v.duration_ms) : "",
        typeof v.total_cost_usd === "number"
          ? "$" + v.total_cost_usd.toFixed(2)
          : "",
      ].filter(Boolean);
      if (!v.is_error && summary.length)
        b.put(`system:${line.start}`, {
          kind: "system",
          label: "Finished",
          body: summary.join(" · "),
        });
      if (v.is_error)
        b.put(`error:${line.start}`, {
          kind: "event",
          label: "Failed",
          body: body || contentText(v.errors) || pretty(v),
          error: true,
        });
      else if (
        body &&
        !b
          .entries()
          .some(
            (e) =>
              e.kind === "message" &&
              e.label === "Assistant" &&
              e.body === body,
          )
      )
        b.put(`result:${line.start}`, {
          kind: "message",
          label: "Assistant",
          body,
        });
      return true;
    }
    // Heartbeats carry transport timing, not conversational content. Keep
    // unrecognized progress and explicit errors inspectable in the timeline.
    if (
      type === "tool_progress" &&
      v.heartbeat === true &&
      !v.error &&
      !v.is_error
    )
      return true;
    if (type === "rate_limit_event") {
      const info = obj(v.rate_limit_info);
      if (info.status === "rejected")
        b.put(`error:${line.start}`, {
          kind: "event",
          label: "Rate limit reached",
          body: pretty(info),
          error: true,
        });
      return true;
    }
    if (type === "system" && !v.error && !v.is_error) {
      const s = systemEvent(v);
      if (s) b.put(`system:${line.start}`, { kind: "system", ...s });
      return true;
    }
    return type === "ping" && !v.error && !v.is_error;
  });
};
