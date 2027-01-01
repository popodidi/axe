# Axe telemetry

What Axe can send about itself, and when.

**From v0.18 on, Axe sends Basic unless you turn it off, and Usage only if you
say yes.** Both go to `https://telemetry.axe-os.io`, a server of our own, not to
an analytics company. Older versions send nothing, and neither does a
development build (`cargo run`, or Axe (macOS) run from its source).

- [`events.proto`](events.proto) is the whole list: every event and every
  field, with a comment on each. If it is not there, it is not sent.
- [`names.proto`](names.proto) has the fixed lists of names a field can hold.
- [`report.json`](report.json) is what the log in a
  [problem report](#problem-reports) can hold.

To see what one version can send, open this folder at that version's tag.

## Levels

| Level | What | Default | How often |
|---|---|---|---|
| **Off** | Nothing; [update checks](#update-checks) go on | | |
| **Basic** | Which version runs on which system, crashes, and how the question about Usage was answered | On, once Axe has shown you a notice about it | Once a day; the first within two minutes of the notice. A crash goes with the next one, or after the next start |
| **Usage** | Counts and timings of what Axe did: operations, requests, buttons, errors. For agent runs, by agent tool and model: how long they took, how long a bot took to answer, and how long its replies, its system prompt and the run's tokens were, [as ranges only](#agent-runs). Once a day, [how many](#how-much-there-is) bots, routines, services, nodes and tasks there are, as ranges | Off. Only after you said yes, in Axe (macOS) or with `axe telemetry ask` | Once an hour |

- Basic goes from each part of Axe (the app, the server, a node) straight to
  us. It has no id: two uploads cannot be told to come from the same place.
- Usage of the app and of nodes goes through your own axe server, which passes
  it on. It has a random id for your install that changes every Monday (UTC)
  and one for each run of Axe that changes every day.
- Nothing from before the notice (Basic) or your yes (Usage) is ever sent, nor
  what happened while either was off.
- Axe asks about Usage once, and once more after 7 days if you closed the
  question. A yes and a no are both final until you change them. With nobody to
  answer, Usage stays off.
- Durations, sizes and shares are rounded to about 3%.

**On Axe Cloud, Basic is always on** for the server and the node that we run for
you: that is how we see that a machine of ours is out of date or crashes. It is
the same Basic as anywhere else, without an id. Usage is off there too, until
you say yes. Axe on your Mac and nodes on your own machines follow your own
switches.

### Agent runs

`agent_run` in [`events.proto`](events.proto) counts the runs of an hour by
agent tool, model, what started them (a person's message, a schedule, another
wake, a task), new or resumed session, and how they ended. Everything else about
them is a count by range, such as "2 answers whose last reply came within 45
seconds" or "1 message with up to 300 characters". The exact time or length is
not kept, not even in the log on your machine. A model that is not on the list
in [`names.proto`](names.proto) is `other`, and what an agent tool does not
report is left out.

### How much there is

`scale` in [`events.proto`](events.proto) says once a day (UTC) how many bots,
routines, services, nodes and tasks your server has and, except for nodes, how
many of them were active in the 24 hours before. Both are ranges: 0, 1, 2, 3 to
5, 6 to 10 and so on, such as "3 to 5 bots, 2 of them active". The exact number
is not kept, not even in the log on your machine, and no name is ever in it. What
Axe could not count is left out.

## Never collected

Prompts, messages, titles, error text, file names and paths, URLs, commands,
the names of your bots, tasks, repos and machines, account names, email
addresses, keys and tokens.

This is not a promise to filter them out: no field could hold them. An event
holds numbers, yes or no, and names from the fixed lists. A name that is not on
its list is sent as `other`. CI refuses a field for text.

## Problem reports

**We get no problem report: it becomes a GitHub issue that you submit
yourself.** **Report a problem** in Axe (macOS), or `axe report`, opens a new
issue of this repository in your browser, with everything filled in. Axe has no
GitHub account and posts nothing. The issue is public, under your name, once
you submit it. What it can have:

- what you wrote;
- the version of Axe and the system, unless you untick it;
- only if you tick it:
  - the last hour of the [local log](../docs/user/guides/activity-log.md): the
    events and fields in [`report.json`](report.json), so numbers, yes or no,
    and names from its lists;
  - error messages, with paths, names, addresses and keys hidden. You see them
    first;
  - a screenshot.

What is too long for a link, and the screenshot, are saved to a folder on your
machine for you to drag into the issue.

An agent can prepare a report (`axe report draft`). Only you can open the
issue.

Your machine keeps every report for 90 days, with a code such as `AX-7K2M`:
**Settings → Privacy**, or `axe report list`.

**Report a security problem privately**, with
[this form](https://github.com/popodidi/axe/security/advisories/new).

## Look at it

```sh
axe telemetry status               # the switches, and when data was last sent
axe telemetry inspect              # what Axe recorded on this machine
axe telemetry inspect --outgoing   # the uploads that wait, as they will be sent
```

Both first say whether anything is sent, and where to. What is sent is made
from this local log: see
[Local activity log](../docs/user/guides/activity-log.md).

## Turn it off

In Axe (macOS): **Settings → Privacy**. On any machine:

```sh
axe telemetry set basic off     # nothing but update checks
axe telemetry set usage off     # never Usage
```

Any one of these is enough too, whatever else is set:

- `DO_NOT_TRACK=1` in the environment;
- in `~/.config/axe/config.toml`, on each machine:

  ```toml
  [telemetry]
  send = "off"       # "basic": never Usage
  ```

- `enabled = false` in the same place also stops the local log.

Restart Axe after a change of the last three. Uploads that still wait are then deleted, not sent.

### Update checks

**Update checks are separate, and go on when telemetry is off.** Axe (macOS)
has to ask for the newest version to update itself. It asks us first; the
request is the same with telemetry on, off or `DO_NOT_TRACK=1`:

- **What it says:** the version of Axe, its channel (release or edge) and the
  system (such as macOS on arm64). No id and no cookie.
- **What we count:** how many requests came in a day, by version, channel and
  system. A total cannot say who asked, or whether two requests came from the
  same Mac. The IP address is [dropped](#what-we-do-with-it) here too.
- **What our answer can do:** name the newest version. The update itself, its
  address and its checksums come from GitHub, and macOS checks its signature.
- **When we do not answer,** Axe asks GitHub alone, as before. It also asks
  GitHub at least once a day whatever we say, and each time you check for
  updates yourself.

To count nothing at all, block `telemetry.axe-os.io`: updates still work. The
code is
[`newest-version.ts`](../desktop/src/main/updater/newest-version.ts).

**On a shared server** its `send` is the most its users can allow: their apps
and agents send no more than that, whatever they chose.

## When it cannot be sent

Uploads wait on your disk for 7 days at most, in 10 MB at most for each part of
Axe. The oldest go first, and the next upload says how many were lost. Axe
tries again after a minute, then less and less often, up to once an hour. It
never waits for telemetry.

## What we do with it

These two happen on our private server. You cannot check them in this code, so
they are a promise:

- **IP addresses are dropped** where the upload arrives, and never stored or
  logged. They only pick a counter, in memory and for a minute at most, that
  keeps one sender from flooding us.
- **Uploads are deleted after 90 days.** Sums made from them, with no ids, are
  kept.

## For maintainers

The two `.proto` files are the source. `events.json` (the same list, for the
code) and `numbers.lock` (every number there ever was) are made from them:

```sh
AXE_BLESS=1 cargo test -p axe-os --test telemetry_spec   # twice after a new name
```

- **A new operation, route, button or source file** fails that test until its
  name is in `names.proto`; the command above adds it with the next free
  number. A new event or field is written by hand, with a comment a user
  understands.
- **Numbers are for good.** Never change, reuse or remove one: old versions
  keep sending them. CI compares `numbers.lock` with the base branch
  (`scripts/check_telemetry.py`).
- **`report.json`** has the lists of the local logs too, made by the same test.
- **No text or bytes in an event.** The random ids at the top of a batch are
  the only bytes; the test has the short list of them.
- **Dictionaries and samples never change either.** `dictionaries/` holds the
  zstd dictionaries; a frame names the one it was made with. A new one goes
  last in `DICTIONARIES` and is written with only once every reader has it.
  `samples/` has a batch of each version, and the tests read them all.

The Rust library here (`axe-telemetry`) writes, checks and reads batches; it
uses nothing else of Axe. Axe (macOS) writes the same bytes with
`desktop/src/main/telemetry/send`, tested against the samples. The sender of
the server and the node is `crates/axe-core/src/telemetry/send.rs`.
