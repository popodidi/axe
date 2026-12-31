// The timers that may stay (rule R3, docs/user/guides/development.md). Each
// names its file, the function that starts it and why no change topic or
// `poll()` can replace it. An entry that matches no timer fails
// no-api-timer.test.ts. Add one only with a reviewed reason: a read that a
// change topic covers must use the topic.
export const timerAllowlist = [
  {
    file: "packages/ui/src/lib/poll.ts",
    in: "poll",
    why: "the shared helper itself: 15 s at least, and only while the change feed is down",
  },
  {
    file: "web/lib/shared-stream.ts",
    in: "shareStream",
    why: "the leader's beat between the tabs of one browser; it reads nothing",
  },
  {
    file: "web/components/dashboard/run-log.tsx",
    in: "tick",
    why: "the tail of a run log the reader has open: no topic says a log grew; it stops when the run ends",
  },
  {
    file: "web/components/dashboard/services.tsx",
    in: "ServiceLogs",
    why: "the tail of a service log the reader has open: no topic says a log grew",
  },
  {
    file: "packages/data-hub/src/hub.ts",
    in: "touch",
    why: "gathers changes that come together into one read; the chat list is read once more only when a change came while it was read; a message that could not be read is tried again after 1, 2, 4 and at most 60 seconds",
  },
  {
    file: "packages/data-hub/src/hub.ts",
    in: "scheduleRunLogPoll",
    why: "the tail of a run log a view has open: no topic says a log grew; it stops when the run ends",
  },
  {
    file: "desktop/src/renderer/rc-targets.ts",
    in: "useTargetBox",
    why: "follows where a control lies in the window while a bot points at it; it reads no API",
  },
  {
    file: "desktop/src/main/index.ts",
    in: "readCli",
    why: "looks for the axe CLI on this machine; it asks no server",
  },
  {
    file: "desktop/src/main/index.ts",
    in: "refresh",
    why: "reads the state of this machine's own daemons; it asks no server",
  },
  {
    file: "packages/client-core/src/server-link.ts",
    in: "arm",
    why: "ends a chat socket that went silent; it reads nothing, and the feed itself runs on that socket",
  },
  {
    file: "desktop/src/main/terminal/node-transport.ts",
    in: "nodeTransport",
    why: "keeps a node's shell open and ends one that went silent; it reads nothing",
  },
  {
    file: "packages/client-core/src/server-link.ts",
    in: "schedule",
    why: "connects the change feed again after it dropped, ever more slowly; it stops once connected",
  },
  {
    file: "desktop/src/renderer/canvas/presets/generated-widget-pane.tsx",
    in: "sync",
    why: "keeps a native view over its pane on this screen; it asks no server",
  },
  {
    file: "desktop/src/renderer/components/composer.tsx",
    in: "Composer",
    why: "ends a voice recording at its longest length; it runs only while recording",
  },
  {
    file: "desktop/src/renderer/components/voice.tsx",
    in: "Meter",
    why: "draws the microphone's level; it asks no server",
  },
  {
    file: "desktop/src/renderer/components/privacy-notice.tsx",
    in: "useQuiet",
    why: "waits for a quiet moment in the window to ask one question; it reads only the window, and stops at the first",
  },
];
