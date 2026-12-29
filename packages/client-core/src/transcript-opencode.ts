import { count } from "./run-meta";
import {
  num,
  obj,
  pretty,
  replay,
  str,
  toolLabel,
  type Parser,
} from "./transcript-shared";

const ARGS = ["description", "command", "filePath", "path", "pattern", "id"];

/**
 * OpenCode `run --format json`: one record per finished part (`text`,
 * `reasoning`, `tool_use`), `step_start`/`step_finish` around each model call
 * with its tokens and cost, and `error`, `retry` and `background_wait`.
 */
export const opencode: Parser = (lines) => {
  // Usage since the last finished reply.
  let steps = 0,
    input = 0,
    output = 0,
    cost = 0;
  return replay(lines, (v, b) => {
    const type = str(v.type);
    const part = obj(v.part);
    const key = `opencode:${str(part.id) || b.line.start}`;
    if (type === "step_start") return true;
    if (type === "text" || type === "reasoning") {
      // A part's text can arrive in slices sharing its id.
      const thinking = type === "reasoning";
      b.put(key, {
        kind: thinking ? "thinking" : "message",
        label: thinking ? "Thinking" : "Assistant",
        body: (b.get(key)?.body ?? "") + str(part.text),
      });
      return true;
    }
    if (type === "tool_use") {
      const state = obj(part.state),
        time = obj(state.time),
        error = state.status === "error";
      // The record arrives when the tool ends; its state has both times.
      if (typeof time.start === "number") b.now = time.start;
      b.put(`tool:${str(part.id) || b.line.start}`, {
        kind: "tool",
        label: "",
        body: "",
      });
      if (typeof time.end === "number") b.now = time.end;
      b.put(
        `tool:${str(part.id) || b.line.start}`,
        {
          kind: "tool",
          label: toolLabel(str(part.tool), state.input, ...ARGS),
          input: pretty(state.input),
          body: error ? str(state.error) : pretty(state.output ?? ""),
          status: error
            ? "Failed"
            : state.status === "completed"
              ? "Completed"
              : "Status unavailable",
          error,
        },
        true,
      );
      return true;
    }
    if (type === "step_finish") {
      const t = obj(part.tokens);
      steps += 1;
      input += num(t.input) + num(obj(t.cache).read) + num(obj(t.cache).write);
      output += num(t.output) + num(t.reasoning);
      cost += num(part.cost);
      // Tool-call steps continue the reply; any other finish ends it.
      if (part.reason === "tool-calls") return true;
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: "Finished",
        body: [
          `${steps} steps`,
          `${count(input)} in · ${count(output)} out tokens`,
          cost ? "$" + cost.toFixed(2) : "",
        ]
          .filter(Boolean)
          .join(" · "),
      });
      steps = input = output = cost = 0;
      return true;
    }
    if (type === "error") {
      const e = obj(v.error);
      b.put(`error:${b.line.start}`, {
        kind: "event",
        label: "Error",
        body: str(e.message) || str(obj(e.data).message) || pretty(v.error),
        error: true,
      });
      return true;
    }
    if (type === "retry") {
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: `Retry ${String(v.attempt ?? "")}`.trim(),
        body: str(obj(v.error).message),
      });
      return true;
    }
    if (type === "background_wait") {
      const jobs = (Array.isArray(v.jobs) ? v.jobs : []).map(obj);
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: `Waiting for ${jobs.length} background job${jobs.length === 1 ? "" : "s"}`,
        body: jobs.map((j) => str(j.title) || str(j.kind)).join(" · "),
      });
      return true;
    }
    return false;
  });
};
