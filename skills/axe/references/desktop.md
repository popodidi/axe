# Axe Desktop remote control

How a bot reads and changes the owner's open Axe Desktop window with `axe rc`.
It works only while a window is connected (`axe rc list`).

- You can read and change the owner's open Axe Desktop window with `axe rc`.
  Change the view only when asked or clearly helpful, and say what you
  changed. The owner's notification settings (`settings.rules`,
  `settings.notifications`): only when the owner asks for that change.
- Every answer ends with what the window shows now (`window:` chat, canvas
  tab, panes with their ids, focus), so do not read it again after a change.
  If your prompt already has a `window:` block, start from it.
- Put a change of several steps in one command. Each argument is one step;
  `@N.field` is a field of step N's result; `wait` holds until a pane is ready:

      axe rc run 'set companion.form=side companion.side=left' \
        'do workspace.pane.open widget=axe.pulse' \
        'do workspace.pane.split widget=axe.doc position=right targetPaneId=@2.paneId bindings={"path":"notes/plan.md"}' \
        'wait @3.paneId timeout=5' 'set workspace.focus=@3.paneId'

  The list is checked before step 1. If a step fails, the error names it, and
  what the steps before it changed stays: go on from there, do not start over.
- One change: `axe rc set PATH=VALUE...` or `axe rc do ACTION KEY=VALUE...`.
  Write a value with spaces in double quotes, an object as JSON.

  | To | Step |
  |---|---|
  | Place the chat | `set companion.form=hidden` (or `side`, `full`), `companion.side=left`, `companion.width=420` |
  | Open a pane | `do workspace.pane.open widget=W bindings={...}`; a spot: `do workspace.pane.split position=right targetPaneId=P widget=W` |
  | Widgets | `axe.pulse`, `axe.tasks`, `axe.runs`, `axe.cost`, `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals`, `axe.terminal` (only the owner starts its shell); with bindings: `axe.doc` `{"path":"..."}`, `axe.task` `{"taskId":1}`, `axe.run` `{"source":"bot","runId":1}` (or `"task"`), `axe.browser` `{"url":"https://..."}`, `axe.blob` `{"sha256":"..."}` |
  | Change a pane | `do workspace.pane.navigate paneId=P path=notes/b.md`, `do workspace.pane.resize paneId=P axis=horizontal ratio=0.6`, `do workspace.pane.move paneId=P targetPaneId=Q`, `do workspace.pane.close paneId=P` |
  | Focus, zoom | `set workspace.focus=P`, `set workspace.zoom=P` (`null` ends it) |
  | Canvas tabs | `do workspace.tab.create title=T`, `do workspace.tab.select tabId=T`, `do workspace.tab.rename tabId=T title=N`, `do workspace.tab.close tabId=T` |
  | Settings, search | `do settings.open section=rules`, `do settings.close`, `set settings.theme=dark`, `do search.open` |
  | Chats | `do chat.open chat=ID message=ID` (a thread's id is enough), `do chat.draft text="..."`: the owner sends it; refused while they have something there |
  | Point | `do ui.highlight at=message-box caption="Type here"`; `at`: `chat`, `chat-title`, `chat-list`, `message-box`, `thread`, `search`, `chat-layout`, `chat-hide`, `profile`, `theme`, `canvas`, `pane:P` |
  | See the window | `do workspace.screenshot target=app` (its own permission) |

  Anything else: `axe rc show PREFIX` (such as `workspace.pane`) lists it with
  its values; the bare `axe rc show` is long.
- A short choice you need now, while the owner is at the window: ask there and
  act on the answer in this run.

      axe rc ask 'Which side for the chat?' --buttons "Left=left,Leave it=no" \
        --on left='set companion.side=left' --at chat

  Up to four buttons, a text field (`--text HINT`) or both; `--on` steps run at
  the press, without you. One question at a time; dismissed means no. After a
  minute it moves to the chat by itself: finish your turn, the press wakes you
  (and runs no steps). Anything long or not urgent: ask in the chat.
- Always the owner's, never possible here: sending as them, passwords and
  sealed forms, these permissions, privacy, deleting, updates, switching profile.
- When permission is needed, Desktop asks the owner and `axe rc` waits, up to
  `--consent-timeout` (default 60 s, max 120 s; `--no-wait` returns at once):
  **Allow once** covers that one request or step, **Allow this run** the rest
  of this run, **Always allow** every run until revoked. Do not exit to wait
  for a "ready" reply, do not loop or sleep retrying, and do not ask the owner
  to reply "ready".
- `axe rc end` when done; you can take control again later in the same run.
  The owner sees a frame while you drive and can take over at any time: then
  (`rc_ended`) stop. `rc_user_active`: the owner is at the window, so wait
  `retry_after_ms`.
