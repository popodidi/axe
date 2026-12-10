-- Rows of a v31 server (on `schema-v31.sql`) for the single-hop upgrade
-- test (`tests/upgrade_v31.rs`): tasks, runs and events in three projects,
-- two bots and their runs, a goal, routines with and without labels and an
-- occurrence, bot-scoped services (two named `feed`), every legacy
-- subscription key, feed rows, a rule, a board line and run usage.
INSERT INTO tasks (id, project, title, detail, state, claimed_by, runs, created_at, updated_at,
    not_before, agent, owner, repos, labels) VALUES
  (1, 'truenorth', 'Ship the signer', '## Outcome
signed', 'done', 'dispatch:a', 1, '2026-11-01T00:00:00Z', '2026-11-01T01:00:00Z', NULL, NULL,
   'bot:cos', '["axe"]', '[]'),
  (2, 'truenorth', 'Decide the vendor', '', 'escalated', NULL, 0, '2026-11-01T00:00:00Z',
   '2026-11-01T02:00:00Z', NULL, NULL, NULL, NULL, '["infra"]'),
  (3, 'axe-os', 'Tidy the portal', '', 'pending', NULL, 1, '2026-11-01T00:00:00Z',
   '2026-11-01T03:00:00Z', NULL, NULL, 'bot:ops', '[]', '["axe-os","web"]'),
  (4, 'trading', 'Nightly report', '', 'done', 'dispatch:a', 1, '2026-11-02T09:00:00Z',
   '2026-11-02T09:30:00Z', NULL, NULL, 'bot:cos', NULL, '["truenorth"]');

INSERT INTO events (id, task_id, at, actor, session, kind, from_value, to_value, body) VALUES
  (1, 1, '2026-11-01T00:00:00Z', 'bot:cos', NULL, 'created', NULL, 'Ship the signer', 'state=pending'),
  (2, 1, '2026-11-01T00:00:00Z', 'bot:cos', NULL, 'owner', NULL, 'bot:cos', NULL),
  (3, 1, '2026-11-01T00:10:00Z', 'dispatcher', NULL, 'claimed', 'pending', 'dispatch:a', NULL),
  (4, 1, '2026-11-01T01:00:00Z', 'agent', NULL, 'state', 'in_progress', 'done', NULL),
  (5, 2, '2026-11-01T00:00:00Z', 'human', NULL, 'created', NULL, 'Decide the vendor', 'state=pending'),
  (6, 2, '2026-11-01T02:00:00Z', 'agent', NULL, 'state', 'pending', 'escalated', NULL),
  (7, 2, '2026-11-01T02:00:00Z', 'agent', NULL, 'note', NULL, NULL,
   'blocked: vendor\nresolver: owner: pick one\nresume: set pending'),
  (8, 3, '2026-11-01T00:00:00Z', 'bot:ops', NULL, 'created', NULL, 'Tidy the portal', 'state=pending'),
  (9, 4, '2026-11-02T09:00:00Z', 'routine', NULL, 'created', NULL, 'Nightly report',
   'state=pending routine=1 occurrence=2026-11-02'),
  (10, 4, '2026-11-02T09:30:00Z', 'agent', NULL, 'state', 'in_progress', 'done', NULL);

INSERT INTO runs (id, task_id, project, agent, mode, session_id, claim, started_at, ended_at,
    exit_code, log_path) VALUES
  (1, 1, 'truenorth', 'claude', 'fresh', 's1', 'dispatch:a', '2026-11-01T00:10:00Z',
   '2026-11-01T00:50:00Z', 0, '/logs/1-1.log'),
  (2, 3, 'axe-os', 'codex', 'fresh', 's3', 'dispatch:b', '2026-11-01T03:00:00Z',
   '2026-11-01T03:20:00Z', 1, '/logs/3-1.log'),
  (3, 4, 'trading', 'claude', 'fresh', 's4', 'dispatch:a', '2026-11-02T09:05:00Z',
   '2026-11-02T09:25:00Z', 0, '/logs/4-1.log');

INSERT INTO bots (id, name, project, agent, identity, conduct, notes, state, created_at,
    updated_at, repos) VALUES
  (1, 'cos', 'truenorth', 'claude', 'Chief of staff', 'Be brief', 'notes', 'active',
   '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', '["axe"]'),
  (2, 'ops', 'axe-os', 'codex', '', '', '', 'paused', '2026-10-01T00:00:00Z',
   '2026-10-01T00:00:00Z', NULL);

INSERT INTO bot_runs (id, bot_id, agent, mode, session_id, claim, dispatcher, generation,
    started_at, ended_at, exit_code, log_path) VALUES
  (1, 1, 'claude', 'fresh', 'b1', 'bot:1', 'd', 'g', '2026-11-01T04:00:00Z',
   '2026-11-01T04:05:00Z', 0, '/logs/bots/cos/1.log');

INSERT INTO run_usage (kind, run_id, status, session_id, turns, source, recorded_at) VALUES
  ('task', 1, 'known', 's1', 3, 'test', '2026-11-01T00:50:00Z'),
  ('task', 2, 'known', 's3', 2, 'test', '2026-11-01T03:20:00Z'),
  ('task', 3, 'known', 's4', 2, 'test', '2026-11-02T09:25:00Z'),
  ('bot', 1, 'known', 'b1', 1, 'test', '2026-11-01T04:05:00Z');
INSERT INTO run_usage_models (kind, run_id, model, total_input, total_output, total_thinking,
    total_cache_read, total_cache_write, total_cost, input, output, thinking, cache_read,
    cache_write, cost) VALUES
  ('task', 1, 'm1', 100, 10, 0, 0, 0, 8.0, 100, 10, 0, 0, 0, 8.0),
  ('task', 2, 'm1', 100, 10, 0, 0, 0, 5.0, 100, 10, 0, 0, 0, 5.0),
  ('task', 3, 'm1', 100, 10, 0, 0, 0, 2.0, 100, 10, 0, 0, 0, 2.0),
  ('bot', 1, 'm1', 100, 10, 0, 0, 0, 1.0, 100, 10, 0, 0, 0, 1.0);

INSERT INTO goals (id, name, project, state, intent, budget_cost_week, created_at, updated_at)
  VALUES (1, 'cut-cost', 'truenorth', 'active', 'Spend less', 50.0, '2026-10-01T00:00:00Z',
   '2026-10-01T00:00:00Z');
INSERT INTO goal_bots (goal_id, bot_id, joined_at) VALUES (1, 1, '2026-10-01T00:00:00Z');

INSERT INTO routines (id, config, enabled, archived, next_at, created_at, updated_at) VALUES
  (1, '{"name":"nightly","project":"trading","cron":"0 9 * * *","timezone":"UTC","title":"Nightly report","detail":"## Outcome\nreport","owner":"bot:cos","labels":["truenorth"]}',
   1, 0, 1893488400, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
  (2, '{"name":"weekly","project":"axe-os","cron":"0 9 * * 1","timezone":"UTC","title":"Weekly","detail":"d"}',
   0, 0, 1893488400, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
INSERT INTO routine_occurrences (id, routine_id, identity, scheduled_at, task_id, snapshot,
    created_at) VALUES
  (1, 1, '2026-11-02', 1793610000, 4,
   '{"name":"nightly","project":"trading","cron":"0 9 * * *","timezone":"UTC","title":"Nightly report","detail":"## Outcome\nreport","owner":"bot:cos","labels":["truenorth"]}',
   '2026-11-02T09:00:00Z');

INSERT INTO services (id, bot_id, name, command, cwd, env, restart, enabled, status, created_at,
    updated_at) VALUES
  (1, 1, 'feed', 'cos-feed --watch', NULL, '{"MODE":"live"}', 'always', 1, '{}',
   '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
  (2, 2, 'feed', 'ops-feed', 'feeds', '{}', 'on-failure', 0, '{}', '2026-10-02T00:00:00Z',
   '2026-10-02T00:00:00Z'),
  (3, 2, 'web', 'npm run dev', NULL, '{}', 'always', 1, '{}', '2026-10-03T00:00:00Z',
   '2026-10-03T00:00:00Z');

INSERT INTO bot_subscriptions (id, bot_id, project, wake_events, ride_events, batch_seconds,
    created_at, updated_at) VALUES
  (1, 1, '*', '["escalated"]', '["new"]', 300, 'c', 'u'),
  (2, 1, '#2', '["done","escalated"]', '[]', 60, 'c', 'u'),
  (3, 1, 'service:1', '["failed","crash_loop"]', '[]', 60, 'c', 'u'),
  (4, 1, 'routine:1', '["failed"]', '[]', 60, 'c', 'u'),
  (5, 1, 'truenorth', '["escalated","owned:done"]', '["new","done"]', 300, 'c', 'u'),
  (6, 2, 'axe-os', '["escalated"]', '["new","done"]', 300, 'c', 'u'),
  (7, 2, 'service:2', '["failed"]', '[]', 60, 'c', 'u'),
  (8, 2, 'service:*', '["crash_loop"]', '[]', 60, 'c', 'u');

INSERT INTO bot_feed (id, bot_id, event_id, project, task_id, event, title, mode, at) VALUES
  (1, 1, 6, 'truenorth', 2, 'escalated', 'Decide the vendor', 'ride', '2026-11-01T02:00:00Z'),
  (2, 1, -4, 'service:1', 0, 'failed', 'feed: exit 1', 'ride', '2026-11-01T05:00:00Z'),
  (3, 1, -3, 'routine:1', 4, 'fired', '#1 nightly: created task #4', 'ride',
   '2026-11-02T09:00:00Z');

INSERT INTO rules (id, matcher, uses, priority, created_at) VALUES
  (1, '{"label":"truenorth"}', '[{"harness":"claude-code"}]', 0, '2026-10-01T00:00:00Z');

INSERT INTO board_items (id, bot_id, text, ref, section, state, source, created_at, updated_at)
  VALUES (1, 1, 'Pick the vendor', 'task:2', 'Decide', 'open', 'bot', '2026-11-01T02:00:00Z',
   '2026-11-01T02:00:00Z');
