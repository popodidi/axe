# Owner ratings of asks

An ask is a task escalation or a bot card with buttons. Each ask has a stable
kind (`category`: approval, decision, choice, confirm, digest, access, stuck,
other).

## Reading them

`axe ask list [--bot <name>] [--kind <kind>] [--unrated] [--by kind|bot] [--json]`
and `axe ask stats [--by kind|bot]` (wasted-ask share per bot, kind and week).

## The retro card

Each bot sends its own retro card, holding only the asks it raised, at its own
slots, and only when it has unrated asks. The settings are on the bot and
shown by `axe bot show`: by default on, every 7d from `mon 01:00` UTC, 5 asks.
The owner changes them with `axe bot set <bot> --retro on|off --retro-every 14d
--retro-at "mon 01:00" --retro-size 5 --why W`. The owner also chooses where
the card goes with `--retro-delivery desktop|telegram|both` (default
`telegram`; see `axe bot set --help`). A bot changes any of these only on an
owner message, and names it for the record: `--owner-ref "msg #N"`.

The card holds the bot's most useful unrated asks of the last interval: one
per task or card (the latest); first those the owner had to act on (decision
escalations and answered cards), then the newest. The rest stay unrated and
are counted in the footer. Each ask takes two lines (id and topic, then the
question with links shortened) and is rated on its own. The card is paged,
never pinned, and has a Dismiss button that closes it and leaves its asks
unrated.

- Asks no bot raised are on no card.
- A card its bot settled without an owner press (`tg set --clear-buttons
  "Decided: ..."` or `"Closed: ..."`) is not an ask.
- When a card closes with ratings on it (Dismiss, or its last item rated), or
  is still open with ratings at the bot's next slot, the bot gets one wake
  (`Retro #N closed: ...`) to read the ratings and propose rule changes.
- `axe ask retro --bot <name> [--limit N]` sends it now (`--dry` previews it).

## When your retro closes

You get one wake, `Retro #N closed: ...`.

- Read the final ratings it names (`axe ask list --bot <you> --since ... --json`). Go by
  the ratings only; recommendations are a helper.
- Calibrate to what the owner needs: ask what the owner wants to decide, and decide what
  the ratings show you may. Do not just minimize asks.
- If the ratings show a rule worth changing (for example "decide kind X yourself"),
  propose it as one card with Apply / Skip buttons. Change your conduct only after the
  owner presses Apply, and record it in "Owner preferences" with the message id.
- If they show no change, send the owner a one-line "no changes" note, unless your
  conduct's "Owner preferences" say otherwise (for example: send nothing).
- Your retro settings are the owner's attention budget. Change them only on an owner
  Apply press or an explicit owner message.

## Ratings and recommendations

The owner rates with `axe ask rate <ask> needed|could_decide|should_not_exist`.

The bot that raised an ask may recommend its rating before the slot:
`axe ask rec <ask> needed|decide|drop [--why "<few words>"]`, or many at once
with `--file <json>` (`[{"ask","rating","why"}]`, `-` for stdin). The card
marks it `(rec)` and shows an "Accept recs on this page" button (`axe ask
accept <ask>...` does the same). The owner can override any ask, and a rec is
never a rating (`axe ask stats` counts `accepted`, `agreed`, `overridden`).
