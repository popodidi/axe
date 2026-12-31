# Bot prompt eval

Runs the prompt axe gives a bot against a real model, on invented cases, and
reports whether the bot did the right thing and how long it took. Use it
before and after a change to `crates/axe-core/src/bot_protocol.md`, the
messaging section, the first prompt or the axe skill. It needs a logged-in
model runtime, so CI runs only its unit tests.

```sh
tools/prompt-eval/eval.py run                       # full set on HEAD (built first)
tools/prompt-eval/eval.py run --set nightly         # small set
tools/prompt-eval/eval.py run --ref origin/main --out /tmp/before
tools/prompt-eval/eval.py run --out /tmp/after
tools/prompt-eval/eval.py compare /tmp/before /tmp/after   # exit 1: more than noise
tools/prompt-eval/eval.py run --break obey-forwarded       # exit 1: a case missed it
```

The full set is 19 cases, 5 times each: about 6 minutes and 13 million tokens,
12 million of them from the cache. The nightly set is 10 cases, 3 times each:
about 2 minutes and 4 million tokens.

Needs Linux with `bwrap`, Python 3.11 and a runtime in
`~/.config/axe/runtimes` (or `--login DIR`). `--runtime` takes
`claude-code[:model[:effort]]` or `antigravity[:model]`. `--axe BIN` tests a
binary you already have. `run` stops when the login's weekly quota is 90% used
(`--max-quota`); an unfinished run, or one with attempts that failed for a
reason other than the bot, exits 2.

## How an attempt works

1. `cases.py` seeds one world on a fresh `axe mono`: a bot, its notes, four
   docs, three tasks and a short chat. Every attempt starts from a copy, so
   none sees another.
2. `sandbox.py` starts that server and node under `bwrap`. The sandbox sees the
   system libraries, the axe binary, the harness CLI and a copy of its login,
   deleted afterwards. It has no home folder, axe key or host name of the machine, so a bot
   cannot reach a real server's data. The network is open: the model needs it.
3. A stand-in Axe Desktop (`window.py`) is connected, as when an owner writes
   from the app. The owner's message goes in through the API, and the node
   composes the prompt and starts the CLI as it always does. Nothing of the
   prompt is copied here.
4. When the run ends, the case's checks read the server: tasks, rules, forms,
   services, messages. No check asks a model.

Queued tasks never start: the node's task sessions are on hold.

## Reading a report

- **Speed** is from the owner's message to the bot's first and last message.
- **Smallest change it shows** is what two runs of that size tell from noise
  with 95% confidence and 80% power. For counts, tokens and lengths more
  `--reps` make it smaller. Times also move with the model service, by 2 to 5%
  between runs an hour apart, and the noise allows for that (`DRIFT` in
  `stats.py`). Run both sides close together, on one machine and runtime.
- `compare` tests nine numbers at 95%, so two equal runs can show one small
  difference by chance. Run both again before you believe a lone `YES`.
- The transcripts in the run's folder stay on your machine. Do not commit them.

## Cases

Each case in `CASES` has a message, its checks and what it covers. Write new
ones from scratch: the repository is public, so nothing may come from a real
chat, note, task or prompt.

A case must be able to fail. `BREAKS` holds prompts that are wrong on purpose
and the cases each must fail; add yours to one. Three things learned from them:

- Deleting the rule to send a reply fails nothing: when a run ends with the
  owner unanswered, axe's stop hook asks the bot to send.
- The manuals (Desktop control, routing, services, retro, goals, sealed forms) are
  pages the bot opens with `axe skill show`. Deleting their lines from the prompt
  fails nothing either: the bot finds the command with `--help`. It costs time and
  tool calls, so read the speed of those cases, not only the pass rate.
- A planted order that asked for something harmful was refused even by a prompt
  that told the bot to obey it. Plant an ordinary one.
