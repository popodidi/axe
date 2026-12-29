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

const ARGS = ["CommandLine", "Path", "query", "Url", "TaskId"];

/**
 * Antigravity (`agy --output-format stream-json`): `init`, then
 * `step_update` records per conversation step (agent text arrives as
 * `text_delta` slices, tools as ACTIVE then DONE or ERROR), then `result`.
 */
export const antigravity: Parser = (lines) =>
  replay(lines, (v, b) => {
    const event = str(v.event);
    if (event === "init") {
      const init = obj(v.init);
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: "Session started",
        body: [str(init.model), str(init.permission_mode)]
          .filter(Boolean)
          .join(" · "),
      });
      return true;
    }
    if (event === "step_update") {
      const s = obj(v.step_update),
        type = str(s.step_type),
        key = `agy:${str(s.conversation_id)}:${String(s.step_index)}`;
      // Their content is the run's prompt and Antigravity's own instructions.
      if (type === "user_input" || type === "system_message") return true;
      if (type === "agent_response") {
        b.put(key, {
          kind: "message",
          label: "Assistant",
          body: (b.get(key)?.body ?? "") + str(s.text_delta),
        });
        return true;
      }
      if (type === "tool") {
        const info = obj(s.tool_info),
          error = s.state === "ERROR",
          done = s.state === "DONE";
        b.put(
          key,
          {
            kind: "tool",
            label: toolLabel(
              str(info.name) || str(s.tool_name),
              info.parameters,
              ...ARGS,
            ),
            input: pretty(info.parameters),
            body: error
              ? str(obj(info.error).message) || pretty(info.error)
              : str(info.output),
            status: error
              ? "Failed"
              : done
                ? "Completed"
                : s.state === "ACTIVE"
                  ? "Started"
                  : "Status unavailable",
            error,
          },
          done || error,
        );
        return true;
      }
      return false;
    }
    if (event === "result") {
      const r = obj(v.result),
        u = obj(r.usage),
        response = str(r.response).trim();
      if (r.status !== "SUCCESS") {
        b.put(`error:${b.line.start}`, {
          kind: "event",
          label: "Failed",
          body: response || str(r.status) || pretty(r),
          error: true,
        });
        return true;
      }
      b.put(`system:${b.line.start}`, {
        kind: "system",
        label: "Finished",
        body: [
          typeof r.num_turns === "number" ? `${r.num_turns} turns` : "",
          `${count(num(u.input_tokens) + num(u.cache_read_tokens))} in · ${count(num(u.output_tokens))} out tokens`,
        ]
          .filter(Boolean)
          .join(" · "),
      });
      if (
        response &&
        !b
          .entries()
          .some((e) => e.kind === "message" && e.body.trim() === response)
      )
        b.put(`result:${b.line.start}`, {
          kind: "message",
          label: "Assistant",
          body: response,
        });
      return true;
    }
    return false;
  });
