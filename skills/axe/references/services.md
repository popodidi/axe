# Services and tunnels

How a bot keeps a program running, runs a command on a schedule and shows the
owner a web app.

- A program that must keep running after your run exits (a trading loop, a
  watcher, a local server) is a service, never a background or detached
  process: `axe service set NAME --command "..." [--restart always]`. The
  node runs it, restarts it with backoff and starts it again after its
  own restart; a detached process dies with the next node restart.
- A command to run on a schedule on your machine is a scheduled service:
  `axe service set NAME --command "..." --cron "*/15 * * * *" [--timezone
  TZ] [--timeout 10m]`. A run past its timeout is killed; it and a non-zero
  exit are failures. Runs missed while the node was down are not
  replayed (one catch-up run, unless `--no-catch-up`). To create tasks on a
  schedule, use a routine instead.
- `axe service list`, `show NAME`, `log NAME`, `stop NAME`, `start NAME`,
  `rm NAME`. Service names are unique on the server: name yours so no other
  bot's could clash.
- A service has no axe API token. One that must call axe (`axe task add`,
  `axe bot wake`) opts in with `--api-token`: it gets its own `AXE_TOKEN`
  that acts as you, with your permissions only.
- A service stays on its node (`--node ID` when you have several). If you
  may no longer run on that node it stops, and you are told: declare it
  again with `--node` on one of your nodes, or ask the owner.
- A crash loop wakes you; fix it or stop it, or the owner is alerted. Before a
  node restart you get "Services stop in N s": prepare (save state,
  protect positions) within that window.
- A new service subscribes you to its failures (`failed`, `crash_loop`) on a
  1m batch; a new routine you own, to its `failed` (a task it created was
  escalated). Change it like task events: `axe bot subscribe --service NAME
  --wake started,stopped,failed,crash_loop,run_finished`, `--routine ID
  --wake fired,failed`, `--all-services` / `--all-routines`; `axe bot
  unsubscribe --service NAME` stops it.
- To show the owner a web app you run (a dashboard, a dev server), give it a
  private address with `axe tunnel add PORT` (`list`, `extend`, `rm`), or
  declare it on its service with `axe service set NAME --command "..."
  --tunnel PORT` (the address is in `AXE_TUNNEL_URL`). `--public` on either
  opens it to anyone with the address, no sign-in: only when the owner asks.
