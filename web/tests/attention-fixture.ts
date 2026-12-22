/** `GET /api/stats/attention`: a week of owner interactions. Synthetic data only. */
export const tally = (
  interactions: number,
  kinds: Record<string, number>,
  asks: number,
  ratings: Record<string, number>,
) => ({ interactions, kinds, asks, ratings });
export const stats = {
  since: 1793404800,
  until: 1794009600,
  total: tally(
    40,
    { message: 30, voice: 4, press: 5, approval: 1 },
    10,
    { needed: 3, avoidable: 1, unrated: 6 },
  ),
  bots: {
    "axe-os": tally(25, { message: 20, press: 5 }, 6, { needed: 2, unrated: 4 }),
    "tn-cos": tally(15, { message: 10, voice: 4, approval: 1 }, 3, { needed: 1, avoidable: 1, unrated: 1 }),
    "no bot": tally(0, {}, 1, { unrated: 1 }),
  },
  needed_share: 0.75,
  series: {
    step_days: 1,
    buckets: Array.from({ length: 7 }, (_, i) => {
      const start = 1793404800 + i * 86400;
      return {
        start,
        end: start + 86400,
        ...(i === 3
          ? tally(0, {}, 0, {})
          : tally(i < 4 ? 6 : 8, { message: 5, press: 1 }, 1, { unrated: 1 })),
        bots: i === 3 ? {} : { "axe-os": 4, "tn-cos": 2 },
      };
    }),
  },
  goals: [{ name: "rake-funbet", labels: ["rake"], spent: 6, week: 10 }],
  bot_options: ["axe-os", "no bot", "tn-cos"],
  heatmap: {
    days: Array.from({ length: 14 }, (_, i) =>
      new Date(Date.UTC(2026, 10, 25 + i)).toISOString().slice(0, 10),
    ),
    // Owner: 22 at 2026-12-08 14:00, 1 at 2026-12-07 03:00.
    owner: grid({ 13: { 14: 22 }, 12: { 3: 1 } }),
    // Runs: 23 at 2026-12-08 00:00, 2 at 2026-11-25 23:00.
    runs: grid({ 13: { 0: 23 }, 0: { 23: 2 } }),
  },
};

/** 14 days of 24 hours, zero but for `set[day][hour]`. */
function grid(set: Record<number, Record<number, number>>) {
  return Array.from({ length: 14 }, (_, d) =>
    Array.from({ length: 24 }, (_, h) => set[d]?.[h] ?? 0),
  );
}
