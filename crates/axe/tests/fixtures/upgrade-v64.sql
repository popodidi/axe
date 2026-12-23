-- A schema v64 database as that release wrote it (without its search index).
CREATE TABLE board_items (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 text TEXT NOT NULL DEFAULT '', ref TEXT, section TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','dropped')),
 source TEXT, pos INTEGER, until TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
);
INSERT INTO "board_items" VALUES(1,1,'Decide the vendor — Pick the vendor','task:2','Decide','open','bot',NULL,NULL,'2026-11-01T02:00:00Z','2026-12-23T04:54:34Z',NULL);
CREATE TABLE board_views (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id), channel TEXT NOT NULL,
 chat_id INTEGER NOT NULL, thread_id INTEGER NOT NULL DEFAULT 0,
 pin INTEGER NOT NULL DEFAULT 1, keyboard INTEGER NOT NULL DEFAULT 1, repost TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE (bot_id, channel, chat_id, thread_id)
);
INSERT INTO "board_views" VALUES(1,1,'telegram',42,0,1,0,'0 10 * * 1-5','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z');
CREATE TABLE bot_contexts (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 context_key TEXT NOT NULL,
 channel TEXT NOT NULL CHECK (channel IN ('axe_chat','telegram','background')),
 chat_id INTEGER, tg_chat_id INTEGER,
 session_agent TEXT, session_id TEXT, resume_count INTEGER NOT NULL DEFAULT 0,
 token_count INTEGER, live_run_id INTEGER REFERENCES bot_runs(id),
 failures INTEGER NOT NULL DEFAULT 0, last_run_at TEXT, created_at TEXT NOT NULL, session_node TEXT,
 UNIQUE (bot_id, context_key)
);
INSERT INTO "bot_contexts" VALUES(1,1,'background','background',NULL,NULL,NULL,NULL,0,NULL,NULL,0,'2026-11-01T04:00:00Z','2026-12-23T04:54:34Z',NULL);
INSERT INTO "bot_contexts" VALUES(2,2,'background','background',NULL,NULL,NULL,NULL,0,NULL,NULL,0,NULL,'2026-12-23T04:54:34Z',NULL);
CREATE TABLE bot_events (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 at TEXT NOT NULL, actor TEXT NOT NULL, session TEXT, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT ''
);
INSERT INTO "bot_events" VALUES(1,2,'2026-12-23T04:54:34Z','migration',NULL,'service','{"action":"rename","from":"feed","service":"ops-feed","why":"service names are unique on a server: another bot''s service had this name"}');
INSERT INTO "bot_events" VALUES(2,1,'2026-12-23T04:54:34Z','server',NULL,'board_convert','{"decide":1,"merged":1,"ticked":0,"titled":0}');
INSERT INTO "bot_events" VALUES(3,2,'2026-12-23T04:54:34Z','server',NULL,'board_convert','{"decide":0,"merged":0,"ticked":0,"titled":0}');
INSERT INTO "bot_events" VALUES(4,1,'2026-12-23T04:54:35Z','goals',NULL,'goal_idle','{"goal":"cut-cost","wake":1}');
CREATE TABLE "bot_feed" (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id), event_id INTEGER NOT NULL,
 source_kind TEXT NOT NULL CHECK (source_kind IN ('task','service','routine')),
 source_id TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '[]',
 task_id INTEGER NOT NULL, event TEXT NOT NULL, title TEXT NOT NULL,
 mode TEXT NOT NULL CHECK (mode IN ('wake','ride')), wake_id INTEGER REFERENCES bot_wakes(id),
 run_id INTEGER REFERENCES bot_runs(id), at TEXT NOT NULL,
 UNIQUE (bot_id, event_id)
);
INSERT INTO "bot_feed" VALUES(1,1,6,'task','2','["acme"]',2,'escalated','Decide the vendor','ride',NULL,NULL,'2026-11-01T02:00:00Z');
INSERT INTO "bot_feed" VALUES(2,1,-4,'service','feed','[]',0,'failed','feed: exit 1','ride',NULL,NULL,'2026-11-01T05:00:00Z');
INSERT INTO "bot_feed" VALUES(3,1,-3,'routine','1','[]',4,'fired','#1 nightly: created task #4','ride',NULL,NULL,'2026-11-02T09:00:00Z');
CREATE TABLE bot_messages (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 channel TEXT NOT NULL DEFAULT 'telegram', direction TEXT NOT NULL CHECK (direction IN ('in','out')),
 chat_id INTEGER NOT NULL, thread_id INTEGER, message_id INTEGER NOT NULL,
 reply_to INTEGER, edit_of INTEGER, from_id INTEGER, kind TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
 attachments TEXT NOT NULL DEFAULT '[]', media_group_id TEXT, flags TEXT NOT NULL DEFAULT '{}',
 at TEXT NOT NULL,
 UNIQUE (bot_id, channel, chat_id, message_id, kind)
);
CREATE TABLE bot_nodes (
 bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
 node TEXT NOT NULL,
 position INTEGER NOT NULL,
 PRIMARY KEY (bot_id, node)
);
INSERT INTO "bot_nodes" VALUES(1,'node:n1',0);
INSERT INTO "bot_nodes" VALUES(2,'node:n1',0);
CREATE TABLE bot_runs (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id), agent TEXT NOT NULL,
 mode TEXT NOT NULL, session_id TEXT, claim TEXT NOT NULL, dispatcher TEXT NOT NULL,
 generation TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER,
 stop_reason TEXT, stop_requested INTEGER NOT NULL DEFAULT 0, nudged_at TEXT,
 log_path TEXT NOT NULL DEFAULT '', current_activity TEXT, last_activity_at TEXT
, context_id INTEGER REFERENCES bot_contexts(id));
INSERT INTO "bot_runs" VALUES(1,1,'claude','fresh','b1','bot:1','d','g','2026-11-01T04:00:00Z','2026-11-01T04:05:00Z',0,NULL,0,NULL,'/logs/bots/cos/1.log',NULL,NULL,1);
CREATE TABLE bot_schedules (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id), name TEXT NOT NULL,
 cron TEXT NOT NULL, timezone TEXT NOT NULL, objective TEXT NOT NULL,
 enabled INTEGER NOT NULL, next_at TEXT NOT NULL, last_fired_at TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, goal_id INTEGER REFERENCES goals(id), uses TEXT, context_key TEXT,
 UNIQUE (bot_id, name)
);
CREATE TABLE bot_wakes (
 id INTEGER PRIMARY KEY, bot_id INTEGER NOT NULL REFERENCES bots(id),
 kind TEXT NOT NULL CHECK (kind IN ('wake','message','button')), key TEXT NOT NULL,
 message_ref INTEGER REFERENCES bot_messages(id), body TEXT NOT NULL DEFAULT '',
 due_at TEXT NOT NULL, created_at TEXT NOT NULL, actor TEXT NOT NULL,
 run_id INTEGER REFERENCES bot_runs(id),
 delivered_via TEXT CHECK (delivered_via IN ('prompt','hook')),
 redelivered INTEGER NOT NULL DEFAULT 0, uses TEXT, context_id INTEGER REFERENCES bot_contexts(id), chat_message_ref INTEGER REFERENCES chat_messages(id), client TEXT NOT NULL DEFAULT '', client_version TEXT NOT NULL DEFAULT '', node TEXT,
 UNIQUE (bot_id, key)
);
INSERT INTO "bot_wakes" VALUES(1,1,'wake','goal-idle:1:1798001675',NULL,'[goal cut-cost] idle 24h: no open task, wake or schedule. Set a next action (an H task, `axe bot wake --goal`, or a goal schedule).','2026-12-23T04:54:35Z','2026-12-23T04:54:35Z','goals',NULL,NULL,0,NULL,1,NULL,'','',NULL);
CREATE TABLE "bots" (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, identity TEXT NOT NULL DEFAULT '', conduct TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
 heartbeat_seconds INTEGER NOT NULL DEFAULT 14400, nudge_after_seconds INTEGER NOT NULL DEFAULT 600,
 state TEXT NOT NULL CHECK (state IN ('active','paused')),
 session_agent TEXT, session_id TEXT, resume_count INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 repos TEXT, retro TEXT, labels TEXT NOT NULL DEFAULT '[]',
 max_concurrent_runs INTEGER NOT NULL DEFAULT 3, notes_rev INTEGER NOT NULL DEFAULT 0,
 home_context TEXT, glossary TEXT NOT NULL DEFAULT '',
 node TEXT NOT NULL
);
INSERT INTO "bots" VALUES(1,'cos','Chief of staff','Be brief','notes',60,600,'active',NULL,NULL,0,0,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z','["axe"]',NULL,'["acme"]',3,0,NULL,'DeepSeek','node:n1');
INSERT INTO "bots" VALUES(2,'ops','','','',60,600,'paused',NULL,NULL,0,0,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z',NULL,NULL,'["axe-os"]',3,0,NULL,'DeepSeek','node:n1');
CREATE TABLE channel_chats (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL, title TEXT,
  added_at TEXT NOT NULL, PRIMARY KEY (channel_id, chat_id)
);
CREATE TABLE channel_events (
  id INTEGER PRIMARY KEY, channel_id INTEGER, kind TEXT NOT NULL,
  actor TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', at TEXT NOT NULL
);
CREATE TABLE channel_pairings (
  code_hash TEXT PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL, used_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE channel_secrets (
  channel_id INTEGER PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  sealed BLOB NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE channels (
  id INTEGER PRIMARY KEY,
  bot_id INTEGER NOT NULL REFERENCES bots(id),
  kind TEXT NOT NULL CHECK (kind IN ('telegram')),
  external_id TEXT,
  username TEXT,
  state TEXT NOT NULL CHECK (state IN ('pairing','active','disabled','error')),
  ops INTEGER NOT NULL DEFAULT 0,
  options TEXT NOT NULL DEFAULT '{}',
  last_ok_at TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (bot_id, kind), UNIQUE (kind, external_id)
);
CREATE TABLE chat_members (
 chat_id INTEGER NOT NULL REFERENCES chats(id), principal TEXT NOT NULL,
 role TEXT NOT NULL CHECK (role IN ('owner','member','observer')),
 joined_at TEXT NOT NULL, left_at TEXT, read_seq INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (chat_id, principal)
);
INSERT INTO "chat_members" VALUES(1,'bot:cos','owner','2026-11-01T00:00:00Z',NULL,0);
INSERT INTO "chat_members" VALUES(1,'owner','owner','2026-11-01T00:00:00Z','2026-12-23T04:54:36Z',0);
INSERT INTO "chat_members" VALUES(1,'bot:ops','member','2026-11-01T00:00:00Z',NULL,0);
CREATE TABLE chat_messages (
 id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id),
 sender TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('text','button','system','edit')),
 text TEXT NOT NULL DEFAULT '', refs TEXT NOT NULL DEFAULT '[]',
 attachments TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, edit_of INTEGER,
 cause INTEGER, hops INTEGER NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '{}',
 at TEXT NOT NULL
, client TEXT NOT NULL DEFAULT '', client_version TEXT NOT NULL DEFAULT '');
INSERT INTO "chat_messages" VALUES(1,1,'bot:cos','text','hi ops','[]','[]',NULL,NULL,NULL,0,'{}','2026-11-01T00:00:00Z','headless_cli','');
CREATE TABLE "chats" (
 id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL CHECK (kind IN ('direct','group','thread')),
 created_by TEXT NOT NULL, policy TEXT NOT NULL DEFAULT '{}',
 archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 parent_chat_id INTEGER REFERENCES chats(id),
 root_message_id INTEGER REFERENCES chat_messages(id)
);
INSERT INTO "chats" VALUES(1,'cos, ops','direct','bot:cos','{}',NULL,'2026-11-01T00:00:00Z','2026-11-01T00:00:00Z',NULL,NULL);
CREATE TABLE deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  prereq_id INTEGER NOT NULL REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, prereq_id),
  CHECK (task_id != prereq_id)
);
CREATE TABLE dispatch_claims (
 claim TEXT PRIMARY KEY, dispatcher TEXT NOT NULL, generation TEXT NOT NULL
);
CREATE TABLE dispatch_ops (
 id TEXT PRIMARY KEY, dispatcher TEXT NOT NULL, request TEXT NOT NULL, response TEXT NOT NULL
);
CREATE TABLE dispatch_runs (
 run_id INTEGER PRIMARY KEY REFERENCES runs(id), dispatcher TEXT NOT NULL,
 generation TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'prepared'
);
CREATE TABLE "dispatcher" (
 id TEXT PRIMARY KEY, generation TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE doc_comment_replies (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    comment_id INTEGER NOT NULL REFERENCES doc_comments(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL DEFAULT 'reply',
    author     TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL
);
INSERT INTO "doc_comment_replies" VALUES(1,1,'reply','bot:cos','thanks','2026-11-01T00:00:00Z');
CREATE TABLE doc_comments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    path        TEXT NOT NULL,
    version     TEXT NOT NULL,
    anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('line', 'section', 'general')),
    anchor      TEXT NOT NULL DEFAULT '{}',
    body        TEXT NOT NULL,
    author      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'stale')),
    updated_at  TEXT NOT NULL
);
INSERT INTO "doc_comments" VALUES(1,'a.md','v1','general','{}','looks good','owner','2026-11-01T00:00:00Z','open','2026-11-01T00:00:00Z');
CREATE TABLE events (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id),
  at TEXT NOT NULL, actor TEXT NOT NULL,
  session TEXT,
  kind TEXT NOT NULL,
  from_value TEXT, to_value TEXT, body TEXT
);
INSERT INTO "events" VALUES(1,1,'2026-11-01T00:00:00Z','bot:cos',NULL,'created',NULL,'Ship the signer','state=pending');
INSERT INTO "events" VALUES(2,1,'2026-11-01T00:00:00Z','bot:cos',NULL,'owner',NULL,'bot:cos',NULL);
INSERT INTO "events" VALUES(3,1,'2026-11-01T00:10:00Z','dispatcher',NULL,'claimed','pending','dispatch:a',NULL);
INSERT INTO "events" VALUES(4,1,'2026-11-01T01:00:00Z','agent',NULL,'state','in_progress','done',NULL);
INSERT INTO "events" VALUES(5,2,'2026-11-01T00:00:00Z','human',NULL,'created',NULL,'Decide the vendor','state=pending');
INSERT INTO "events" VALUES(6,2,'2026-11-01T02:00:00Z','agent',NULL,'state','pending','escalated',NULL);
INSERT INTO "events" VALUES(7,2,'2026-11-01T02:00:00Z','agent',NULL,'note',NULL,NULL,'blocked: vendor\nresolver: owner: pick one\nresume: set pending');
INSERT INTO "events" VALUES(8,3,'2026-11-01T00:00:00Z','bot:ops',NULL,'created',NULL,'Tidy the portal','state=pending');
INSERT INTO "events" VALUES(9,4,'2026-11-02T09:00:00Z','routine',NULL,'created',NULL,'Nightly report','state=pending routine=1 occurrence=2026-11-02');
INSERT INTO "events" VALUES(10,4,'2026-11-02T09:30:00Z','agent',NULL,'state','in_progress','done',NULL);
INSERT INTO "events" VALUES(11,2,'2026-12-23T04:54:34.944735Z','migrate',NULL,'owner',NULL,'human','backfill: every task has an owner');
CREATE TABLE goal_bots (
 goal_id INTEGER NOT NULL REFERENCES goals(id), bot_id INTEGER NOT NULL REFERENCES bots(id),
 joined_at TEXT NOT NULL,
 PRIMARY KEY (goal_id, bot_id)
);
INSERT INTO "goal_bots" VALUES(1,1,'2026-10-01T00:00:00Z');
CREATE TABLE goal_events (
 id INTEGER PRIMARY KEY, goal_id INTEGER NOT NULL REFERENCES goals(id),
 at TEXT NOT NULL, actor TEXT NOT NULL, session TEXT, kind TEXT NOT NULL,
 task_id INTEGER REFERENCES tasks(id), owner_ref TEXT, body TEXT NOT NULL DEFAULT ''
);
CREATE TABLE "goals" (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL CHECK (state IN ('proposed','active','paused','done','dropped')),
 intent TEXT NOT NULL DEFAULT '', deadline TEXT, budget_cost_week REAL,
 budget_attention_week INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 labels TEXT NOT NULL DEFAULT '[]', owner TEXT NOT NULL DEFAULT 'human'
);
INSERT INTO "goals" VALUES(1,'cut-cost','active','Spend less',NULL,50.0,NULL,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z','["acme"]','bot:cos');
CREATE TABLE iam_bindings (
 id INTEGER PRIMARY KEY, principal TEXT NOT NULL, grant_kind TEXT NOT NULL,
 grant_name TEXT NOT NULL, resource TEXT NOT NULL DEFAULT '*',
 created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(principal, grant_kind, grant_name, resource)
);
INSERT INTO "iam_bindings" VALUES(1,'owner','role','roles/owner','*','system',1793491200);
INSERT INTO "iam_bindings" VALUES(2,'ops','role','roles/ops.login_minter','*','system',1793491200);
CREATE TABLE iam_events (
 id INTEGER PRIMARY KEY, at INTEGER NOT NULL, token_id INTEGER, actor TEXT NOT NULL,
 kind TEXT NOT NULL, target TEXT, detail TEXT, why TEXT
);
CREATE TABLE node_join_codes (
 code_hash TEXT PRIMARY KEY,
 name TEXT,
 created_at TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 created_by TEXT NOT NULL,
 used_at TEXT,
 used_by TEXT
);
CREATE TABLE node_net_rollups (
 node TEXT NOT NULL, bucket INTEGER NOT NULL,
 rx_avg REAL, rx_max REAL, tx_avg REAL, tx_max REAL,
 PRIMARY KEY (node, bucket)
);
CREATE TABLE node_rollups (
 node TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
 cpu_avg REAL, cpu_max REAL, mem_used_avg REAL, mem_used_max REAL, mem_total REAL,
 load1_avg REAL, load1_max REAL, disk_free_min REAL,
 task_avg REAL NOT NULL, task_max REAL NOT NULL, bot_avg REAL NOT NULL, bot_max REAL NOT NULL,
 service_avg REAL NOT NULL, service_max REAL NOT NULL,
 scheduled_avg REAL NOT NULL, scheduled_max REAL NOT NULL,
 PRIMARY KEY (node, bucket)
);
CREATE TABLE node_samples (
 at INTEGER NOT NULL, node TEXT NOT NULL,
 cpu REAL, mem_used INTEGER, mem_total INTEGER,
 load1 REAL, load5 REAL, load15 REAL, disk_free INTEGER, disk_total INTEGER,
 runs_task INTEGER NOT NULL, runs_bot INTEGER NOT NULL,
 runs_service INTEGER NOT NULL, runs_scheduled INTEGER NOT NULL,
 sample TEXT NOT NULL, net_rx REAL, net_tx REAL,
 PRIMARY KEY (node, at)
);
CREATE TABLE nodes (
 name TEXT PRIMARY KEY,
 state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','draining','removed')),
 created_at TEXT NOT NULL,
 last_seen_at TEXT
, last_build TEXT, last_protocol INTEGER, os TEXT, arch TEXT, labels TEXT NOT NULL DEFAULT '[]', pubkey TEXT, machine_id TEXT, reconnect_epoch INTEGER NOT NULL DEFAULT 0, removed_at TEXT, drain_stop_services INTEGER NOT NULL DEFAULT 0, stt_model TEXT);
INSERT INTO "nodes" VALUES('n1','active','2026-11-01T00:00:00Z',NULL,NULL,NULL,NULL,NULL,'[]',NULL,NULL,0,NULL,0,NULL);
CREATE TABLE notification_deliveries (
 id INTEGER PRIMARY KEY, notification_id INTEGER NOT NULL REFERENCES notifications(id),
 sink TEXT NOT NULL, due_at TEXT NOT NULL, sent_at TEXT, outcome TEXT,
 UNIQUE (notification_id, sink)
);
CREATE TABLE notification_sinks (
 principal TEXT NOT NULL, sink TEXT NOT NULL CHECK (sink IN ('desktop','telegram')),
 enabled INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}',
 updated_at TEXT NOT NULL,
 PRIMARY KEY (principal, sink)
);
CREATE TABLE notifications (
 id INTEGER PRIMARY KEY, principal TEXT NOT NULL, kind TEXT NOT NULL,
 origin_channel TEXT NOT NULL DEFAULT '', source_ref TEXT NOT NULL,
 title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
 severity TEXT NOT NULL DEFAULT 'normal' CHECK (severity IN ('low','normal','high')),
 data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
 read_at TEXT, read_seq INTEGER, archived_at TEXT
);
CREATE TABLE owner_identities (
  kind TEXT PRIMARY KEY,
  external_user_id TEXT NOT NULL, display TEXT, verified_at TEXT NOT NULL
);
CREATE TABLE principals (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, display TEXT, created_at INTEGER NOT NULL
);
INSERT INTO "principals" VALUES('owner','owner',NULL,'owner',1793491200);
INSERT INTO "principals" VALUES('ops','ops',NULL,'ops',1793491200);
CREATE TABLE repos (
 name TEXT PRIMARY KEY, url TEXT NOT NULL, default_branch TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE routine_events (
 id INTEGER PRIMARY KEY, routine_id INTEGER NOT NULL REFERENCES routines(id),
 at TEXT NOT NULL, actor TEXT NOT NULL, session TEXT, kind TEXT NOT NULL, body TEXT NOT NULL
);
CREATE TABLE routine_occurrences (
 id INTEGER PRIMARY KEY, routine_id INTEGER NOT NULL REFERENCES routines(id),
 identity TEXT NOT NULL, scheduled_at INTEGER, task_id INTEGER NOT NULL UNIQUE REFERENCES tasks(id),
 snapshot TEXT NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(routine_id, identity)
);
INSERT INTO "routine_occurrences" VALUES(1,1,'2026-11-02',1793610000,4,'{"cron":"0 9 * * *","detail":"## Outcome\nreport","labels":["trading","acme"],"name":"nightly","owner":"bot:cos","timezone":"UTC","title":"Nightly report"}','2026-11-02T09:00:00Z');
CREATE TABLE routines (
 id INTEGER PRIMARY KEY, config TEXT NOT NULL, enabled INTEGER NOT NULL,
 archived INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
INSERT INTO "routines" VALUES(1,'{"cron":"0 9 * * *","detail":"## Outcome\nreport","labels":["trading","acme"],"name":"nightly","owner":"bot:cos","timezone":"UTC","title":"Nightly report"}',1,0,1893488400,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z');
INSERT INTO "routines" VALUES(2,'{"cron":"0 9 * * 1","detail":"d","labels":["axe-os"],"name":"weekly","timezone":"UTC","title":"Weekly"}',0,0,1893488400,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z');
CREATE TABLE rule_events (
 id INTEGER PRIMARY KEY, rule_id INTEGER, at TEXT NOT NULL, actor TEXT NOT NULL,
 session TEXT, kind TEXT NOT NULL, body TEXT NOT NULL
);
INSERT INTO "rule_events" VALUES(1,2,'2026-12-23T04:54:37.531766Z','server',NULL,'migrated','{"bot":"cos","match":{"bot":"cos"},"use":[{"harness":"claude"}],"why":"v63: bot primary and backup as tuples"}');
INSERT INTO "rule_events" VALUES(2,3,'2026-12-23T04:54:37.531824Z','server',NULL,'migrated','{"bot":"ops","match":{"bot":"ops"},"use":[{"harness":"codex"}],"why":"v63: bot primary and backup as tuples"}');
CREATE TABLE rules (
 id INTEGER PRIMARY KEY, matcher TEXT NOT NULL, uses TEXT NOT NULL,
 priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
, owner TEXT);
INSERT INTO "rules" VALUES(1,'{"label":"acme"}','[{"harness":"claude-code"}]',0,'2026-10-01T00:00:00Z',NULL);
INSERT INTO "rules" VALUES(2,'{"bot":"cos"}','[{"harness":"claude"}]',0,'2026-12-23T04:54:37.53173Z',NULL);
INSERT INTO "rules" VALUES(3,'{"bot":"ops"}','[{"harness":"codex"}]',0,'2026-12-23T04:54:37.531809Z',NULL);
CREATE TABLE run_usage (
 kind TEXT NOT NULL CHECK (kind IN ('task','bot')), run_id INTEGER NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('known','unknown','reset')), reason TEXT,
 session_id TEXT, turns INTEGER, context_tokens INTEGER,
 cache_start TEXT CHECK (cache_start IN ('cold','warm')),
 source TEXT NOT NULL, recorded_at TEXT NOT NULL,
 PRIMARY KEY (kind, run_id)
);
INSERT INTO "run_usage" VALUES('task',1,'known',NULL,'s1',3,NULL,NULL,'test','2026-11-01T00:50:00Z');
INSERT INTO "run_usage" VALUES('task',2,'known',NULL,'s3',2,NULL,NULL,'test','2026-11-01T03:20:00Z');
INSERT INTO "run_usage" VALUES('task',3,'known',NULL,'s4',2,NULL,NULL,'test','2026-11-02T09:25:00Z');
INSERT INTO "run_usage" VALUES('bot',1,'known',NULL,'b1',1,NULL,NULL,'test','2026-11-01T04:05:00Z');
CREATE TABLE run_usage_models (
 kind TEXT NOT NULL, run_id INTEGER NOT NULL, model TEXT NOT NULL,
 total_input INTEGER NOT NULL, total_output INTEGER NOT NULL, total_thinking INTEGER NOT NULL,
 total_cache_read INTEGER NOT NULL, total_cache_write INTEGER NOT NULL, total_cost REAL NOT NULL,
 input INTEGER, output INTEGER, thinking INTEGER, cache_read INTEGER, cache_write INTEGER,
 cost REAL,
 PRIMARY KEY (kind, run_id, model),
 FOREIGN KEY (kind, run_id) REFERENCES run_usage(kind, run_id)
);
INSERT INTO "run_usage_models" VALUES('task',1,'m1',100,10,0,0,0,8.0,100,10,0,0,0,8.0);
INSERT INTO "run_usage_models" VALUES('task',2,'m1',100,10,0,0,0,5.0,100,10,0,0,0,5.0);
INSERT INTO "run_usage_models" VALUES('task',3,'m1',100,10,0,0,0,2.0,100,10,0,0,0,2.0);
INSERT INTO "run_usage_models" VALUES('bot',1,'m1',100,10,0,0,0,1.0,100,10,0,0,0,1.0);
CREATE TABLE "runs" (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL, mode TEXT NOT NULL,
  session_id TEXT, claim TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER, log_path TEXT NOT NULL,
  current_activity TEXT, last_activity_at TEXT
, end_reason TEXT);
INSERT INTO "runs" VALUES(1,1,'claude','fresh','s1','dispatch:a','2026-11-01T00:10:00Z','2026-11-01T00:50:00Z',0,'/logs/1-1.log',NULL,NULL,NULL);
INSERT INTO "runs" VALUES(2,3,'codex','fresh','s3','dispatch:b','2026-11-01T03:00:00Z','2026-11-01T03:20:00Z',1,'/logs/3-1.log',NULL,NULL,NULL);
INSERT INTO "runs" VALUES(3,4,'claude','fresh','s4','dispatch:a','2026-11-02T09:05:00Z','2026-11-02T09:25:00Z',0,'/logs/4-1.log',NULL,NULL,NULL);
CREATE TABLE "services" (
 id INTEGER PRIMARY KEY, owner TEXT, name TEXT NOT NULL UNIQUE,
 command TEXT NOT NULL, cwd TEXT, env TEXT NOT NULL DEFAULT '{}',
 restart TEXT NOT NULL CHECK (restart IN ('always','on-failure','never')),
 enabled INTEGER NOT NULL, status TEXT NOT NULL DEFAULT '{}',
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, schedule TEXT, tunnel INTEGER, tunnel_id TEXT,
 labels TEXT NOT NULL DEFAULT '[]', api_token INTEGER NOT NULL DEFAULT 0,
 tunnel_public INTEGER NOT NULL DEFAULT 0, node TEXT NOT NULL
);
INSERT INTO "services" VALUES(1,'bot:cos','feed','cos-feed --watch',NULL,'{"MODE":"live"}','always',1,'{}','2026-10-01T00:00:00Z','2026-10-01T00:00:00Z',NULL,NULL,NULL,'[]',0,0,'node:n1');
INSERT INTO "services" VALUES(2,'bot:ops','ops-feed','ops-feed','feeds','{}','on-failure',0,'{}','2026-10-02T00:00:00Z','2026-10-02T00:00:00Z',NULL,NULL,NULL,'[]',0,0,'node:n1');
INSERT INTO "services" VALUES(3,'bot:ops','web','npm run dev',NULL,'{}','always',1,'{}','2026-10-03T00:00:00Z','2026-10-03T00:00:00Z',NULL,NULL,NULL,'[]',0,0,'node:n1');
CREATE TABLE sessions (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  agent TEXT NOT NULL, session_id TEXT NOT NULL, resume_count INTEGER NOT NULL
);
CREATE TABLE subscriptions (
 id INTEGER PRIMARY KEY, principal TEXT NOT NULL, bot_id INTEGER REFERENCES bots(id),
 target_kind TEXT NOT NULL
   CHECK (target_kind IN ('label','task','service','routine','all','chat','bot')),
 target_id TEXT NOT NULL,
 wake_events TEXT NOT NULL, ride_events TEXT NOT NULL, batch_seconds INTEGER NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, context_key TEXT,
 CHECK ((principal = 'owner') = (bot_id IS NULL)),
 UNIQUE (principal, target_kind, target_id),
 UNIQUE (bot_id, target_kind, target_id)
);
INSERT INTO "subscriptions" VALUES(1,'bot:cos',1,'all','*','["escalated"]','["new"]',300,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(2,'bot:cos',1,'task','2','["done","escalated"]','[]',60,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(3,'bot:cos',1,'service','feed','["failed","crash_loop"]','[]',60,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(4,'bot:cos',1,'routine','1','["failed"]','[]',60,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(5,'bot:cos',1,'label','acme','["escalated","owned:done"]','["new","done"]',300,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(6,'bot:ops',2,'label','axe-os','["escalated"]','["new","done"]',300,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(7,'bot:ops',2,'service','ops-feed','["failed"]','[]',60,'c','u',NULL);
INSERT INTO "subscriptions" VALUES(8,'bot:ops',2,'service','*','["crash_loop"]','[]',60,'c','u',NULL);
CREATE TABLE "tasks" (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('pending','in_progress','blocked','escalated','done')),
  claimed_by TEXT, runs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  not_before TEXT,
  agent TEXT,
  owner TEXT, repos TEXT, labels TEXT NOT NULL DEFAULT '[]'
, requested_node TEXT, pinned_node TEXT);
INSERT INTO "tasks" VALUES(1,'Ship the signer','## Outcome
signed','done','dispatch:a',1,'2026-11-01T00:00:00Z','2026-11-01T01:00:00Z',NULL,NULL,'bot:cos','["axe"]','["acme"]',NULL,'node:n1');
INSERT INTO "tasks" VALUES(2,'Decide the vendor','','escalated',NULL,0,'2026-11-01T00:00:00Z','2026-11-01T02:00:00Z',NULL,NULL,'human',NULL,'["acme","infra"]',NULL,NULL);
INSERT INTO "tasks" VALUES(3,'Tidy the portal','','pending',NULL,1,'2026-11-01T00:00:00Z','2026-11-01T03:00:00Z',NULL,NULL,'bot:ops','[]','["axe-os","web"]',NULL,'node:n1');
INSERT INTO "tasks" VALUES(4,'Nightly report','','done','dispatch:a',1,'2026-11-02T09:00:00Z','2026-11-02T09:30:00Z',NULL,NULL,'bot:cos',NULL,'["trading","acme"]',NULL,'node:n1');
CREATE TABLE tokens (
 id INTEGER PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id),
 kind TEXT NOT NULL, label TEXT, hash TEXT NOT NULL UNIQUE, role_override TEXT,
 run_id INTEGER, context_id TEXT, expires_at INTEGER, last_used_at INTEGER,
 revoked_at INTEGER, created_at INTEGER NOT NULL, created_by INTEGER, node TEXT
);
CREATE TABLE tunnel_events (
 id INTEGER PRIMARY KEY, tunnel_id TEXT NOT NULL REFERENCES tunnels(id),
 at TEXT NOT NULL, actor TEXT NOT NULL, session TEXT,
 kind TEXT NOT NULL CHECK (kind IN ('add','extend','close','expire')),
 from_value TEXT, to_value TEXT, body TEXT
);
CREATE TABLE tunnel_requests (
 id INTEGER PRIMARY KEY, tunnel_id TEXT NOT NULL REFERENCES tunnels(id),
 at TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL,
 bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
 who TEXT NOT NULL, client_ip TEXT NOT NULL, websocket INTEGER NOT NULL DEFAULT 0
);
INSERT INTO "tunnel_requests" VALUES(1,'ab12','2026-11-01T00:00:00Z','GET','/',200,1,2,3,'owner','127.0.0.1',0);
CREATE TABLE tunnels (
 id TEXT PRIMARY KEY, name TEXT, owner TEXT NOT NULL, node TEXT,
 target TEXT NOT NULL,
 host_header TEXT NOT NULL CHECK (host_header IN ('target','preserve')),
 expires_at TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
 closed_at TEXT,
 state TEXT NOT NULL CHECK (state IN ('open','closed','expired'))
, bytes_in INTEGER NOT NULL DEFAULT 0, bytes_out INTEGER NOT NULL DEFAULT 0, visibility TEXT NOT NULL DEFAULT 'private'
             CHECK (visibility IN ('private','public')));
INSERT INTO "tunnels" VALUES('ab12','web','bot:cos',NULL,'http://127.0.0.1:3000','target','2026-11-02T00:00:00Z','bot:cos','2026-11-01T00:00:00Z',NULL,'closed',0,0,'public');
CREATE TABLE work_fence (
  id   INTEGER PRIMARY KEY CHECK (id = 1),
  last INTEGER NOT NULL
);
INSERT INTO "work_fence" VALUES(1,0);
CREATE TABLE work_leases (
  work_kind   TEXT    NOT NULL,
  work_id     TEXT    NOT NULL,
  node_id     TEXT    NOT NULL,
  generation  TEXT    NOT NULL,
  fence_token INTEGER NOT NULL,
  state       TEXT    NOT NULL,
  leased_at   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  PRIMARY KEY (work_kind, work_id)
);
CREATE INDEX events_task ON events(task_id);
CREATE INDEX deps_prereq ON deps(prereq_id);
CREATE INDEX routine_history ON routine_occurrences(routine_id, id);
CREATE INDEX bot_schedules_due ON bot_schedules(enabled, next_at);
CREATE INDEX bot_runs_bot ON bot_runs(bot_id, id);
CREATE INDEX bot_wakes_pending ON bot_wakes(bot_id, run_id, due_at);
CREATE INDEX bot_events_bot ON bot_events(bot_id, id);
CREATE INDEX bot_messages_bot ON bot_messages(bot_id, id);
CREATE INDEX run_usage_session ON run_usage(session_id);
CREATE INDEX goal_bots_bot ON goal_bots(bot_id);
CREATE INDEX goal_events_goal ON goal_events(goal_id, id);
CREATE INDEX board_items_bot ON board_items (bot_id, state);
CREATE INDEX tunnels_by_state ON tunnels(state, expires_at);
CREATE INDEX tunnel_events_by_tunnel ON tunnel_events(tunnel_id, id);
CREATE INDEX tunnel_requests_by_tunnel ON tunnel_requests(tunnel_id, id);
CREATE INDEX channel_events_channel ON channel_events(channel_id);
CREATE INDEX events_kind ON events(kind, task_id);
CREATE INDEX bot_events_kind ON bot_events(bot_id, kind);
CREATE INDEX bot_feed_wake ON bot_feed(wake_id);
CREATE INDEX bot_feed_ride ON bot_feed(bot_id, mode, run_id);
CREATE INDEX bot_feed_run ON bot_feed(run_id);
CREATE INDEX bot_wakes_context ON bot_wakes(context_id, run_id, due_at);
CREATE INDEX bot_runs_context ON bot_runs(context_id, id);
CREATE INDEX runs_task ON runs(task_id);
CREATE INDEX runs_session ON runs(session_id);
CREATE INDEX tokens_run ON tokens(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX tokens_node ON tokens(node) WHERE node IS NOT NULL;
CREATE INDEX chat_messages_chat ON chat_messages(chat_id, id);
CREATE INDEX chat_members_principal ON chat_members(principal);
CREATE INDEX bot_wakes_chat_message ON bot_wakes(chat_message_ref);
CREATE INDEX doc_comments_path ON doc_comments(path, state);
CREATE INDEX doc_comment_replies_comment ON doc_comment_replies(comment_id);
CREATE UNIQUE INDEX chats_root_message ON chats(root_message_id)
 WHERE root_message_id IS NOT NULL;
CREATE INDEX chats_parent ON chats(parent_chat_id) WHERE parent_chat_id IS NOT NULL;
CREATE INDEX notifications_principal ON notifications(principal, id);
CREATE INDEX notifications_unread ON notifications(principal, id)
 WHERE read_at IS NULL;
CREATE UNIQUE INDEX notifications_read_seq ON notifications(read_seq)
 WHERE read_seq IS NOT NULL;
CREATE INDEX notification_deliveries_due ON notification_deliveries(due_at)
 WHERE sent_at IS NULL;
CREATE INDEX subscriptions_target ON subscriptions(target_kind, target_id);
CREATE INDEX bot_runs_end ON bot_runs(bot_id, ended_at);
CREATE INDEX bot_events_archive ON bot_events(bot_id, id)
 WHERE kind IN ('archive','unarchive');
CREATE INDEX work_leases_node ON work_leases(node_id);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('doc_comments',1);
INSERT INTO "sqlite_sequence" VALUES('doc_comment_replies',1);
PRAGMA user_version=64;
