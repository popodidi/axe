/** `GET /api/refs` entries per kind for the ref component tests. */
import type { ResolvedRef } from "../components/ref-view";

export const SHA = "914d6d909879d783c64a9530837ab8555fd1baf576115308c84ed116b17db907";

/** One entry per kind, as `GET /api/refs` answers. */
export const RESOLVED: Record<string, ResolvedRef> = {
  "task:3674": { ref: "task:3674", kind: "task", id: "3674", found: true, title: "Remove focus ring everywhere", state: "in_progress", owner: "bot:cos", labels: ["ui", "desktop"] },
  "task:3675": { ref: "task:3675", kind: "task", id: "3675", found: true, title: "Chat primitive components", state: "escalated", owner: "bot:cos", labels: [] },
  "routine:14": { ref: "routine:14", kind: "routine", id: "14", found: true, name: "oss-pr-intake", title: "OSS PR hourly intake", schedule: "0 * * * *", timezone: "UTC", enabled: true, archived: false, owner: "bot:cos", labels: ["oss"], next_at: "2026-12-16T10:18:00Z", latest_task: 9 },
  [`blob:${SHA}`]: { ref: `blob:${SHA}`, kind: "blob", id: SHA, found: true, name: "62-image.png", size: 18_841, content_type: "image/png", created_at: "x" },
  "doc:team/brand.md": { ref: "doc:team/brand.md", kind: "doc", id: "team/brand.md", found: true, title: "Brand Guide", description: "Quiet design language and tokens", version: "4c1e0a9bd", size: 12_400 },
  "doc:team/decisions": { ref: "doc:team/decisions", kind: "doc", id: "team/decisions", found: true, folder: true, files: 24, version: "a" },
  "bot:cos": { ref: "bot:cos", kind: "bot", id: "cos", found: true, state: "active", archived: false, live_runs: 2, contexts: 4, active_contexts: ["a", "b"] },
  "chat:3": { ref: "chat:3", kind: "chat", id: "3", found: true, title: "", chat_kind: "direct", members: ["owner", "bot:cos"], archived: false, status: "idle", last_message: 41 },
  "goal:grow": { ref: "goal:grow", kind: "goal", id: "grow", found: true, goal_id: 7, name: "grow", state: "active", objective: "Reach ten users.", deadline: "2026-12-20T00:00:00Z" },
  "service:feed": { ref: "service:feed", kind: "long-running", id: "feed", found: true, state: "failed", owner: "bot:cos", summary: "exit 1" },
  "tunnel:k3x9": { ref: "tunnel:k3x9", kind: "tunnel", id: "k3x9", found: true, name: "preview-ui", state: "open", owner: "bot:cos", expires_at: "2026-12-16T13:00:00Z", address: "https://t-k3x9.example.com" },
  "task:9999": { ref: "task:9999", kind: "task", id: "9999", found: false, error: "task 9999 not found" },
  "chat:91": { ref: "chat:91", kind: "chat", id: "91", found: false, error: "chat 91 not found" },
};
