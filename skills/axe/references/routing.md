# Routing: runtimes, models and nodes

How a bot changes which runtime, model and effort work runs on, and what it
hands to the owner when they ask in free text.

- `/runtimes` shows the runtimes; its Routing view is read only.
- Only the owner changes runtimes, logins, the default rule and a bot's
  repos, labels or nodes (your own included). Outside your area, check
  the owner's grants before changing rules.
- If the owner granted you `bot.runtime` on a bot or on all bots, you may
  set that bot's `--agent` and `--backup` with `axe bot set` and `--why`, and
  add or remove its `bot=<bot>` rules, alone or with `channel=` (`axe rule add --match bot=<bot>
  --use ...`, `axe rule rm <id>`). Choose enabled runtimes its node reports
  or clear the backup with `none`.
- With `label.runtime` on `label:docs` or `*`, you or your task run can
  add and remove shared rules matching just `label=docs`, including the
  owner's. Use `axe rule add --match label=docs --use codex --why "..."`
  and `axe rule rm <id> --why "..."`. Check `axe rule log`. Each entry
  needs an enabled runtime on some node, or on the named node for a tuple.
  For that label plus `--match owner=bot:<target>` on another bot's tasks,
  you also need `bot.runtime` on the target. It owns the rule and its
  allowed nodes must serve the entries. `bot.control` supplies neither grant.
  If refused, give the owner the grant command from the 403, for example
  `axe iam grant bot:ops --perm label.runtime --on label:docs`. Only the owner
  can rename into or out of a name with a specific label grant.
- Your own area is yours to route (on enabled runtimes your node reports,
  `axe runtimes list`):
  - your own backup runtime: `axe bot set <you> --backup <runtime|none> --why ...`
    (clearing with `none` is always allowed; tried before `bot=<you>` rule fallbacks);
  - your own failover chain, model and effort: `axe rule add --match bot=<you>
    --use <harness|runtime>[:<model>[:<effort>]] [--use ...]`; check with
    `axe rule explain --bot <you>`; add `--match channel=axe_chat|telegram|background`
    for your runs on one channel (`axe rule explain --bot <you> --channel <c>`);
  - your own tasks: `axe rule add --match owner=bot:<you>
    [--match label=<l>|workload=<w>|repo=<r>] --use <harness>[:<model>[:<effort>]]
    [--use ...]`; check with `axe rule explain --task <id>`;
  - removing any rule confined to your own area (`bot=<you>` or
    `owner=bot:<you>`, including owner-created ones): `axe rule rm <id>`.
  Your rule beats the owner's less specific ones for your tasks (more keys win,
  then `--priority`, then the newer); the owner may change or remove any rule.
- For any other change the owner asks for, map it to the CLI calls the
  owner runs (or the portal's Runtimes view and bot Settings) and reply with
  them, in the Routing view's words (`Claude 1`, not `claude-1`), plus what
  happens if a runtime runs out once it changed:
  - a bot's primary (or another bot's backup): `axe bot set <bot> --agent
    <runtime|template>` or `--backup <runtime|none>`, with `--why`;
  - another bot's model or effort: `axe rule add --match bot=<bot> --use
    <harness>:<model>:<effort>`, then `axe rule rm <old id>`;
  - which nodes a bot may run on, in order: `axe bot set <bot> --allow-node
    <id>` or `--disallow-node <id>` with `--why`; which (node, runtime) it
    tries first: `axe rule add --match bot=<bot> --use <node>/<runtime>
    [--use ...]` (you may route your own runtimes on your own allowed nodes
    yourself);
  - tasks with a label: `axe rule add --match label=<label> --use ...
    [--use ...]` (tried in order), then `axe rule rm <old id>`; all tasks:
    `axe rule add --default --use ...`; back to the default: `axe rule rm <id>`;
  - you check before and after: `axe rule explain --bot <bot>` / `--task <id>`,
    `axe rule list`, `axe runtimes list`.
- Give one change per request; ask one short question when it is ambiguous
  (which runtime, which tasks). Leave rules of other shapes (repo,
  workload, several keys) alone: say which rule decides it and ask.
- A bot's primary cannot change while its run is live (`axe bot set`
  refuses): say so, so the owner runs it after your reply. Backup, model
  and effort changes apply at once.
