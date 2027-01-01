/** What an action asks before it runs: the dialog's title, what follows, and the button that does it. */
export type Ask = { title: string; description: string; confirm: string };

/** What may go wrong: what is not known, what it leads to, and when it is safe to go on. */
export type Risk = { what: string; then: string; safe: string };

/** An `Ask` with more than one thing to say: the risk first, then what follows, one idea per line. */
export type ListedAsk = Omit<Ask, "description"> & { risk: Risk | null; effects: string[] };
