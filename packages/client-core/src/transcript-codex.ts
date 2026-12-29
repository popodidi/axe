import { count } from "./run-meta";
import { obj, pretty, replay, str, type Parser } from "./transcript-shared";

const HOOK_TRUST_NOTICE =
  "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation.";

/** Codex `exec --json`: items merged by id, turn usage, errors. */
export const codex: Parser = (lines) =>
  replay(lines, (v, b) => {
    const type = str(v.type);
    const line = b.line;
    const item = obj(v.item);
    if (Object.keys(item).length) {
      const key = `codex:${str(item.id) || line.start}`;
      if (item.type === "error") {
        const message = str(item.message);
        if (message.trim() === HOOK_TRUST_NOTICE) {
          b.put(key, {
            kind: "system",
            label: "Notice",
            body: message,
          });
        } else {
          b.put(key, {
            kind: "event",
            label: "Error",
            body: message || pretty(item),
            error: true,
          });
        }
      } else if (item.type === "agent_message" || item.type === "reasoning") {
        if (str(item.text).trim())
          b.put(key, {
            kind: item.type === "reasoning" ? "thinking" : "message",
            label: item.type === "reasoning" ? "Thinking" : "Assistant",
            body: str(item.text),
          });
      } else if (
        item.type === "command_execution" ||
        item.type === "mcp_tool_call"
      ) {
        const command = item.type === "command_execution";
        const error =
          !!item.error ||
          (typeof item.exit_code === "number" && item.exit_code !== 0) ||
          item.status === "failed";
        const complete =
          type === "item.completed" || item.status === "completed";
        b.put(
          key,
          {
            kind: "tool",
            label: command
              ? `Command · ${str(item.command).slice(0, 160)}`
              : `Tool · ${str(item.server)}.${str(item.tool)}`,
            input: pretty(command ? item.command : item.arguments),
            body: pretty(
              command ? item.aggregated_output : (item.error ?? item.result),
            ),
            status: error
              ? "Failed"
              : complete
                ? "Completed"
                : item.status === "in_progress" || type === "item.started"
                  ? "Started"
                  : "Status unavailable",
            error,
          },
          complete || error,
        );
      } else return false;
      return true;
    }
    if (type === "error" || type === "turn.failed") {
      b.put(`error:${line.start}`, {
        kind: "event",
        label: "Error",
        body: str(obj(v.error).message) || str(v.message) || pretty(v),
        error: true,
      });
      return true;
    }
    if (v.error || v.is_error) return false;
    if (type === "thread.started") {
      b.put(`system:${line.start}`, {
        kind: "system",
        label: "Session started",
        body: str(v.thread_id) ? `thread ${str(v.thread_id)}` : "",
      });
      return true;
    }
    if (type === "turn.completed") {
      const u = obj(v.usage);
      const n = (k: string) =>
        typeof u[k] === "number" ? (u[k] as number) : undefined;
      const input = n("input_tokens"),
        output = n("output_tokens");
      b.put(`system:${line.start}`, {
        kind: "system",
        label: "Turn complete",
        body:
          input !== undefined || output !== undefined
            ? `${count(input ?? 0)} in · ${count(output ?? 0)} out tokens`
            : "",
      });
      return true;
    }
    return type === "turn.started" || type === "ping";
  });
