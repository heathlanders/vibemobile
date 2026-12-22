// SQLite layer (PLAN §3). Opens the daemon DB and bootstraps the schema.
// M1 = auth tables (devices, pairing_codes, events) + the project/session
// catalog (projects, sessions); messages / prompts land with their milestones.
// WAL + foreign keys on. Pass ":memory:" for tests.

import { chmodSync, existsSync } from "node:fs";
import Database from "better-sqlite3";
import { FOUNDATIONS_FILES } from "./scaffold-seed.js";
import { migrateLedgerToDeltas } from "./spend.js";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,   -- sha256(opaque token); token itself never stored
  paired_at   TEXT NOT NULL,
  last_seen   TEXT,
  fcm_token   TEXT
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash   TEXT PRIMARY KEY,       -- sha256(code); plaintext shown once in server terminal
  expires_at  TEXT NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (    -- audit log (security #5)
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  device_id   TEXT,
  detail      TEXT,
  ts          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (  -- scanner catalog (scanner.ts, PLAN §3)
  id          TEXT PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,   -- absolute dir; upsert key
  name        TEXT,
  type        TEXT,                   -- flutter | laravel | node | unknown
  git_branch  TEXT,
  last_active TEXT
);

CREATE TABLE IF NOT EXISTS sessions (  -- terminal/claude sessions (M2+, PLAN §3)
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('terminal','claude')),
  claude_session_id TEXT,            -- null until first SDK init (kind=claude)
  title             TEXT,
  status            TEXT NOT NULL DEFAULT 'live',  -- live | dead | stale
  created_at        TEXT NOT NULL,
  initial_prompt    TEXT,            -- first turn to prime on attach, then cleared (proposal 15)
  tags              TEXT,            -- comma-separated grouping labels (proposal 12)
  total_cost_usd    REAL NOT NULL DEFAULT 0,  -- running spend, accumulated per result (proposal 03)
  title_auto        INTEGER NOT NULL DEFAULT 0 -- title came from the auto-titler (ADR 0009)
);

CREATE TABLE IF NOT EXISTS messages (  -- claude transcript cache (M3, PLAN §3)
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,         -- user | assistant | tool | result
  content     TEXT,                  -- rendered text
  tool_json   TEXT,                  -- tool_use / tool_result / result detail
  ts          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings ( -- daemon-wide settings (settings.ts, ADR 0026); value is JSON
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS schedules ( -- unattended prompts (schedule.ts, proposal 44)
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  mode            TEXT NOT NULL DEFAULT 'ask',   -- ask | auto | plan (session mode of the run)
  model           TEXT,
  kind            TEXT NOT NULL,                 -- once | daily
  time            TEXT,                          -- HH:MM, server local time (daily)
  days            TEXT,                          -- CSV of 0-6 (Sunday=0); null = every day
  run_at          TEXT,                          -- ISO instant (once)
  enabled         INTEGER NOT NULL DEFAULT 1,
  next_run_at     TEXT,                          -- ISO UTC; null once a 'once' schedule has run
  last_run_at     TEXT,
  last_status     TEXT,                          -- started | missed | waiting | skipped: … | failed: …
  last_session_id TEXT,
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dismissed_transcripts ( -- CLI transcripts deleted in the app; discover.ts skips them
  claude_session_id TEXT PRIMARY KEY,
  dismissed_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments ( -- image input for claude turns (proposal 16)
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  media_type  TEXT NOT NULL,          -- sniffed from magic bytes, not the client
  data        BLOB NOT NULL,          -- the image bytes (≤ VIBE_MAX_ATTACH_BYTES)
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prompts (   -- reusable prompt library (M4, PLAN §3)
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,          -- may contain {{var}} placeholders
  tags        TEXT,                   -- comma-separated
  project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,  -- null = global
  vars_json   TEXT,                   -- per-variable defaults/labels
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notes (     -- per-project notes / TODOs (proposal 31)
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text        TEXT NOT NULL,
  done        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_id);

CREATE TABLE IF NOT EXISTS tasks (     -- swarm tasks + file leases (proposal 65)
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',   -- goal + acceptance criteria (Markdown)
  scope       TEXT NOT NULL DEFAULT '[]', -- JSON array of repo-relative path prefixes
  deps        TEXT NOT NULL DEFAULT '[]', -- JSON array of task ids
  state       TEXT NOT NULL DEFAULT 'ready', -- ready | running | review | done
  session_id  TEXT,                       -- the session holding it (running|review)
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);

CREATE TABLE IF NOT EXISTS runs (      -- orchestration runs: a dependency graph of tasks (proposal 78, O2)
  id                      TEXT PRIMARY KEY,
  project_id              TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  orchestrator_session_id TEXT NOT NULL,
  title                   TEXT NOT NULL,
  state                   TEXT NOT NULL DEFAULT 'running', -- running | done | failed | cancelled
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id);

CREATE TABLE IF NOT EXISTS run_events ( -- append-only run log: never updated, only removed with its run
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id  TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts      TEXT NOT NULL,
  kind    TEXT NOT NULL,
  task_id TEXT,
  data    TEXT NOT NULL DEFAULT '{}'    -- small JSON: keys, titles, states, cost; never prompt text
);
CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, id);
CREATE INDEX IF NOT EXISTS idx_run_events_task ON run_events(task_id, id); -- inbox verify_failed context

CREATE TABLE IF NOT EXISTS project_settings ( -- per-project, phone-set only (ADR 0032 §5)
  project_id   TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  test_command TEXT,                  -- JSON argv array, or null; never read from the repo
  updated_at   TEXT NOT NULL,
  updated_by   TEXT
);

CREATE TABLE IF NOT EXISTS worker_ports ( -- one port block per live worktree session (worker-env.ts, proposal 78 O1b)
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, -- deleting the session frees its block
  base       INTEGER NOT NULL UNIQUE,
  size       INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_dbs ( -- databases the daemon created for workers; the ONLY ones it may drop (worker-db.ts)
  session_id TEXT PRIMARY KEY,        -- no FK: the row must outlive the session until the drop succeeds
  project_id TEXT,
  name       TEXT NOT NULL UNIQUE,    -- always 'vibe_w_...'
  state      TEXT NOT NULL,           -- creating | ready | failed
  error      TEXT,
  clone_ms   INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS governor_waits ( -- how long work waited for a slot or headroom (governor.ts, metrics)
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      TEXT NOT NULL,
  kind    TEXT NOT NULL,              -- heavy | admission
  ref     TEXT,
  wait_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_governor_waits_ts ON governor_waits(ts);

CREATE TABLE IF NOT EXISTS merge_queue ( -- swarm merge queue (merge-queue.ts, ADR 0032)
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  target      TEXT NOT NULL,          -- branch name, from sessions.target_branch
  source_sha  TEXT,                   -- the author's branch tip when the rebase started (CAS old value)
  target_sha  TEXT,                   -- what the rebase landed on
  tested_sha  TEXT,                   -- the rebased tip; what approval is pinned to
  state       TEXT NOT NULL DEFAULT 'queued', -- queued | rebasing | testing | awaiting_approval | merged | bounced
  attempt     INTEGER NOT NULL DEFAULT 1,
  result      TEXT,                   -- JSON: {untested, test_ok, output, diffstat, reason}
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_merge_queue_project ON merge_queue(project_id, state);

CREATE TABLE IF NOT EXISTS usage_events ( -- token spend per model per turn (spend.ts)
  id            TEXT PRIMARY KEY,
  session_id    TEXT,                 -- no FK: spend history outlives deleted sessions
  project_id    TEXT,
  provider      TEXT NOT NULL,
  model         TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,  -- uncached input
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read    INTEGER NOT NULL DEFAULT 0,
  cache_write   INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,     -- anthropic on Max: API-equivalent, not billed
  ts            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_events(ts);

-- The Agent SDK's result.modelUsage / total_cost_usd are CUMULATIVE for the whole conversation (even
-- across a resume in a new process — M16 spike). This is the last cumulative reading per session and
-- model, so each turn can be recorded as a DELTA (spend.ts recordCumulative). model='__total__' holds
-- the session's total cost.
CREATE TABLE IF NOT EXISTS usage_cumulative (
  session_id    TEXT NOT NULL,
  model         TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read    INTEGER NOT NULL DEFAULT 0,
  cache_write   INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, model)
);

CREATE TABLE IF NOT EXISTS scaffolds ( -- foundation templates (proposal 17)
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  files_json  TEXT NOT NULL,          -- JSON: [{ "path": "CLAUDE.md", "body": "..." }, ...]
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Tickets from the Discord front door (proposal 74, ADR 0034). Text in these tables is
-- hostile: stored as data, never an instruction.
CREATE TABLE IF NOT EXISTS discord_servers ( -- one Discord server per project, one project per server
  guild_id    TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discord_members ( -- roles keyed by Discord user id, edited from the app only (75 G10)
  guild_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('owner','collaborator')),
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS tickets (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number              INTEGER NOT NULL,   -- per project, assigned in a transaction
  type                TEXT NOT NULL CHECK (type IN ('bug','feature','update')),
  state               TEXT NOT NULL,      -- tickets.ts STATES
  title               TEXT NOT NULL,
  summary             TEXT NOT NULL,
  text                TEXT NOT NULL,
  slug                TEXT NOT NULL,
  guild_id            TEXT,
  channel_id          TEXT,
  origin_msg          TEXT,
  author              TEXT,
  related             INTEGER,
  regression_of       INTEGER,
  promoted_from_note  TEXT,
  task_id             TEXT,
  merged_into         INTEGER,
  still_broken        INTEGER NOT NULL DEFAULT 0, -- set by the still_broken transition, cleared on leaving in_progress
  built_at            TEXT,               -- set by resolve_ticket (step C2)
  built_note          TEXT,               -- resolve_ticket's evidence note (85); cleared with built_at
  approved_event_id   INTEGER,            -- the ticket_events id of the move to approved: the cutoff for what a Build prompt may include
  priority            TEXT NOT NULL DEFAULT 'none' CHECK (priority IN ('none','urgent','high','normal')), -- owner-set only (79 U1b)
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  state_changed_at    TEXT NOT NULL,
  UNIQUE (project_id, number)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_origin ON tickets(project_id, origin_msg) WHERE origin_msg IS NOT NULL;

CREATE TABLE IF NOT EXISTS ticket_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,              -- message | state | merge | note | outbox
  author      TEXT,
  text        TEXT,
  msg_id      TEXT,
  files       TEXT,                       -- JSON array of ticket_attachments ids
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket ON ticket_events(ticket_id, id);

CREATE TABLE IF NOT EXISTS ticket_attachments (
  id          TEXT PRIMARY KEY,           -- random; the opaque ref the socket hands out
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  event_id    INTEGER,
  name        TEXT NOT NULL,              -- sanitised; never used as a path
  size        INTEGER NOT NULL,
  mime        TEXT NOT NULL,
  path        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_sessions ( -- build sessions started from a ticket (79 U1b links); daemon-filled
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  session_id  TEXT NOT NULL,              -- no FK: the link outlives a deleted session
  created_at  TEXT NOT NULL,
  PRIMARY KEY (ticket_id, session_id)
);

CREATE TABLE IF NOT EXISTS ticket_outbox ( -- app replies waiting for the bot to post them (75 Q11)
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  text        TEXT NOT NULL,
  files       TEXT,
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','error')),
  msg_id      TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  sent_at     TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS tickets_fts USING fts5(title, summary, text);
CREATE TRIGGER IF NOT EXISTS tickets_fts_ai AFTER INSERT ON tickets BEGIN
  INSERT INTO tickets_fts (rowid, title, summary, text) VALUES (new.id, new.title, new.summary, new.text);
END;
CREATE TRIGGER IF NOT EXISTS tickets_fts_ad AFTER DELETE ON tickets BEGIN
  DELETE FROM tickets_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS tickets_fts_au AFTER UPDATE OF title, summary, text ON tickets BEGIN
  DELETE FROM tickets_fts WHERE rowid = old.id;
  INSERT INTO tickets_fts (rowid, title, summary, text) VALUES (new.id, new.title, new.summary, new.text);
END;
CREATE TABLE IF NOT EXISTS inbox ( -- things that need the owner (inbox.ts, ADR 0033); no message text, ever
  id            TEXT PRIMARY KEY,   -- ib_<random>
  kind          TEXT NOT NULL,      -- see InboxKind in inbox.ts
  project_id    TEXT REFERENCES projects(id) ON DELETE CASCADE, -- null for system rows
  target_kind   TEXT NOT NULL,      -- session | ticket | task | merge | system | run
  target_id     TEXT NOT NULL,
  count         INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  read_at       TEXT,
  done_at       TEXT,
  snoozed_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_inbox_target ON inbox(target_kind, target_id, kind, done_at);
CREATE INDEX IF NOT EXISTS idx_inbox_list ON inbox(updated_at);
`;

// Ship-seeded global prompt (PLAN §3): the 4 Karpathy guidelines from CLAUDE.md —
// the canonical cross-project prompt the library exists to manage. Fixed id →
// INSERT OR IGNORE seeds it exactly once.
const WORK_PROMPTS: [string, string, string][] = [
  [
    "seed-work-handoff",
    "Write a handoff",
    "Write a Handoff for this session to docs/handoffs/YYYY-MM-DD-<slug>.md (see docs/WORKFLOW.md). Sections: State (branch, last commit, tests passing?), Done, Not done, Next step (one concrete action), Gotchas, Commands to resume. Carry unfinished task-list items forward; put unfinished scope back into the Roadmap in PLAN.md as Milestones. Commit it.",
  ],
  [
    "seed-work-resume",
    "Resume from handoff",
    "Start by reading CLAUDE.md, the open Milestones in PLAN.md, and the newest file in docs/handoffs/. Then tell me in a few lines where we left off and propose the next step. Do not start building until I agree.",
  ],
  [
    "seed-work-proposal",
    "Write a proposal",
    "Write a Proposal in docs/proposals/NN-<title>.md (next free number; see docs/WORKFLOW.md) for: <feature>. Include problem, approach, what it touches, risks, and open questions, with Status: idea. Add its row to docs/proposals/README.md. Do not build it.",
  ],
  [
    "seed-work-close-milestone",
    "Close out a milestone",
    "The milestone <name> is done. Tick it in PLAN.md, set its Proposal's status to shipped, add the .claude/docs-map.md row for the new surface, and write a Handoff if work remains. Show me the diff before committing.",
  ],
];

const SEED_KARPATHY_BODY = `Behavioral guidelines (Andrej Karpathy's LLM-coding observations):

1. Think Before Coding — don't assume, don't hide confusion, surface tradeoffs.
   State assumptions; if multiple interpretations exist, present them; if a
   simpler approach exists, say so; if unclear, stop and ask.

2. Simplicity First — the minimum code that solves the problem, nothing
   speculative. No features beyond what was asked, no abstractions for single-use
   code, no unrequested flexibility, no error handling for impossible scenarios.

3. Surgical Changes — touch only what you must; clean up only your own mess.
   Don't refactor what isn't broken; match existing style; every changed line
   should trace directly to the request.

4. Goal-Driven Execution — define success criteria and loop until verified.
   Turn tasks into verifiable goals ("add validation" → "write tests for invalid
   inputs, then make them pass") so you can loop independently.`;

// Always-on pack (proposal 61): Felix Rieseberg's "How to be more ambitious", tuned
// so ambition means depth and verification, never extra scope.
const SEED_AMBITION_BODY = `Ambition guidelines (Felix Rieseberg, "How to be more ambitious"):

- Altitude: before starting, say in one line what the user likely wants to happen
  after this task, and serve that. When a choice is needed, surface it as a
  decision with the strongest argument for each option.
- Depth: use professional-grade methods (real tests, profilers, databases,
  statistics), not approximations. Work from the rawest source available (logs,
  data, code), not summaries.
- Evidence: don't grade your own work. Show something external that proves it: a
  test run, real output, a measurement. If the data contradicts an assumption
  (the user's included), say so.
- Hard targets: if a target looks ambitious, treat it as achievable; explain what
  it would take rather than quietly lowering it.
- Range: name which discipline's methods fit the problem and apply them.

Ambition applies to depth and verification, never to scope: still change only
what was asked.`;

function seedPrompts(db: DB): void {
  const now = new Date().toISOString();
  // always_apply=1 (proposal 61): fresh DBs start with both packs on. Existing DBs keep
  // their row (INSERT OR IGNORE); migrate() switched Karpathy on once for them.
  const pack = db.prepare(
    `INSERT OR IGNORE INTO prompts (id, title, body, tags, project_id, vars_json, created_at, updated_at, always_apply)
     VALUES (?,?,?,?,?,?,?,?,1)`,
  );
  pack.run("seed-karpathy", "Karpathy guidelines", SEED_KARPATHY_BODY, "guidelines,global", null, null, now, now);
  pack.run("seed-ambition", "Ambition (Rieseberg)", SEED_AMBITION_BODY, "guidelines,global", null, null, now, now);
  // Work-standard prompts (ADR 0028, docs/WORKFLOW.md): fixed ids → seeded once, editable after.
  const ins = db.prepare(
    `INSERT OR IGNORE INTO prompts (id, title, body, tags, project_id, vars_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  for (const [id, title, body] of WORK_PROMPTS) ins.run(id, title, body, "workflow,global", null, null, now, now);
}

// Ship-seeded scaffold (proposal 17): the generic foundations skeleton applied to
// new projects. Fixed id → INSERT OR IGNORE seeds it exactly once.
function seedScaffolds(db: DB): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO scaffolds (id, name, description, files_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    "seed-foundations",
    "Foundations (generic)",
    "Generic CLAUDE.md + docs skeleton — the conventions this server is set up with.",
    JSON.stringify(FOUNDATIONS_FILES),
    now,
    now,
  );
  // A seed row that was never edited (updated_at = created_at) follows the shipped content;
  // an edited one is the user's and is left alone. (ADR 0028)
  db.prepare("UPDATE scaffolds SET files_json = ?, description = ? WHERE id = 'seed-foundations' AND updated_at = created_at AND files_json != ?").run(
    JSON.stringify(FOUNDATIONS_FILES),
    "Generic CLAUDE.md + docs skeleton — the conventions this server is set up with.",
    JSON.stringify(FOUNDATIONS_FILES),
  );
}

// Schema is declared with CREATE TABLE IF NOT EXISTS (no migration runner), so new
// columns on existing tables need an idempotent ALTER. Guard each on table_info.
function migrate(db: DB): void {
  const has = (table: string, col: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  if (!has("tickets", "still_broken")) db.exec("ALTER TABLE tickets ADD COLUMN still_broken INTEGER NOT NULL DEFAULT 0");
  if (!has("tickets", "approved_event_id")) {
    db.exec("ALTER TABLE tickets ADD COLUMN approved_event_id INTEGER");
    db.exec("UPDATE tickets SET approved_event_id = (SELECT MAX(e.id) FROM ticket_events e WHERE e.ticket_id = tickets.id AND e.kind = 'state' AND e.text = 'approved')");
  }
  // Ticket priority (proposal 79 U1b): owner-set from the app; existing tickets start at 'none'.
  if (!has("tickets", "priority"))
    db.exec("ALTER TABLE tickets ADD COLUMN priority TEXT NOT NULL DEFAULT 'none' CHECK (priority IN ('none','urgent','high','normal'))");
  // resolve_ticket's evidence note (proposal 85): cleared wherever built_at is.
  if (!has("tickets", "built_note")) db.exec("ALTER TABLE tickets ADD COLUMN built_note TEXT");
  if (!has("sessions", "initial_prompt")) db.exec("ALTER TABLE sessions ADD COLUMN initial_prompt TEXT");
  if (!has("sessions", "tags")) db.exec("ALTER TABLE sessions ADD COLUMN tags TEXT");
  if (!has("sessions", "total_cost_usd")) db.exec("ALTER TABLE sessions ADD COLUMN total_cost_usd REAL NOT NULL DEFAULT 0");
  // Per-session model id (ADR 0007). null = the gateway/CLI default. The string is
  // an upstream model routed by the local Anthropic-compat gateway (src/gateway.ts).
  if (!has("sessions", "model")) db.exec("ALTER TABLE sessions ADD COLUMN model TEXT");
  // The title was written by the auto-titler (titler.ts, ADR 0009) and may still be
  // refined by it. A manual PATCH clears this, pinning the title for good. Existing
  // rows default to 0, so the titler never touches sessions that predate it.
  if (!has("sessions", "title_auto")) db.exec("ALTER TABLE sessions ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0");
  // Session mode (proposal 25): 'ask' | 'auto' | 'plan'. null = daemon default
  // (auto). Persisted so a reaped/restarted session resumes in the same mode.
  if (!has("sessions", "mode")) db.exec("ALTER TABLE sessions ADD COLUMN mode TEXT");
  // Where the session came from: 'ticket' = started by Build in chat (ticket text is its prompt), which
  // locks it to read-only tools while it is in plan mode (claude.ts, security.md #37). null = ordinary.
  if (!has("sessions", "origin")) db.exec("ALTER TABLE sessions ADD COLUMN origin TEXT");
  // SDK uuid of a user message (ADR 0023): the daemon mints it, sends it as
  // SDKUserMessage.uuid, and Query.rewindFiles() takes it. Null for older rows /
  // other engines — those turns can't be rewound.
  if (!has("messages", "sdk_uuid")) db.exec("ALTER TABLE messages ADD COLUMN sdk_uuid TEXT");
  // Worktree-per-session (ADR 0022): where the session's isolated checkout lives,
  // its branch, and the commit it forked from (to tell "no new work" at delete time).
  if (!has("sessions", "worktree_path")) db.exec("ALTER TABLE sessions ADD COLUMN worktree_path TEXT");
  if (!has("sessions", "worktree_branch")) db.exec("ALTER TABLE sessions ADD COLUMN worktree_branch TEXT");
  if (!has("sessions", "base_ref")) db.exec("ALTER TABLE sessions ADD COLUMN base_ref TEXT");
  // Branch the main checkout was on when the worktree was made: where the merge queue lands
  // the session's work (ADR 0032 §2). Daemon-set; null = detached HEAD, can't be queued.
  if (!has("sessions", "target_branch")) db.exec("ALTER TABLE sessions ADD COLUMN target_branch TEXT");
  // Reasoning effort (proposal 39): 'low'|'medium'|'high'|'xhigh'|'max', null = the model's default.
  if (!has("sessions", "effort")) db.exec("ALTER TABLE sessions ADD COLUMN effort TEXT");
  // origin URL the merge watch pinned on its first fetch (task-merge-watch.ts, security.md #44); later
  // fetches use it, not the agent-writable remote.origin.url. null = not pinned yet.
  if (!has("projects", "origin_url")) db.exec("ALTER TABLE projects ADD COLUMN origin_url TEXT");
  // Continue after the usage limit (proposal 67): opt-in, the stored wait, and the in-a-row count.
  if (!has("sessions", "continue_after_limit")) db.exec("ALTER TABLE sessions ADD COLUMN continue_after_limit INTEGER NOT NULL DEFAULT 0");
  if (!has("sessions", "continue_at")) db.exec("ALTER TABLE sessions ADD COLUMN continue_at TEXT");
  // Raised per-task spend cap (governor.ts, proposal 78 O1); null = the default VIBE_BUDGET_TASK_USD.
  if (!has("tasks", "budget_usd")) db.exec("ALTER TABLE tasks ADD COLUMN budget_usd REAL");
  if (!has("sessions", "continue_count")) db.exec("ALTER TABLE sessions ADD COLUMN continue_count INTEGER NOT NULL DEFAULT 0");
  // Which task a session works on (set at dispatch/claim), so a re-dispatched task's spend is the sum over
  // all its sessions (governor.ts, proposal 78 O1b). Backfilled once from the merge queue, then tasks.session_id.
  if (!has("sessions", "task_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN task_id TEXT");
    db.exec("UPDATE sessions SET task_id = (SELECT m.task_id FROM merge_queue m WHERE m.session_id = sessions.id ORDER BY m.created_at DESC LIMIT 1) WHERE task_id IS NULL");
    db.exec("UPDATE sessions SET task_id = (SELECT t.id FROM tasks t WHERE t.session_id = sessions.id ORDER BY t.updated_at DESC LIMIT 1) WHERE task_id IS NULL");
  }
  // When an item entered awaiting_approval: the owner's review time is merged - ready_at (GET /governor/metrics).
  if (!has("merge_queue", "ready_at")) db.exec("ALTER TABLE merge_queue ADD COLUMN ready_at TEXT");
  // Worker environment per project (worker-env.ts), set only from a paired device like the test command.
  for (const c of ["worker_ports", "worker_db", "heavy_patterns"]) {
    if (!has("project_settings", c)) db.exec(`ALTER TABLE project_settings ADD COLUMN ${c} TEXT`);
  }
  // Prompt library usage (ADR 0018): "most used" sort.
  if (!has("prompts", "use_count")) db.exec("ALTER TABLE prompts ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0");
  if (!has("prompts", "last_used_at")) db.exec("ALTER TABLE prompts ADD COLUMN last_used_at TEXT");
  // Always-apply prompts (proposal 61, ADR 0031). Switching Karpathy on happens only in the
  // branch that adds the column, so a user who later turns it off keeps it off.
  if (!has("prompts", "always_apply")) {
    db.exec("ALTER TABLE prompts ADD COLUMN always_apply INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE prompts SET always_apply = 1 WHERE id = 'seed-karpathy'");
  }
  // ADR 0029: which device minted a code (NULL = the server terminal).
  if (!has("pairing_codes", "issued_by")) db.exec("ALTER TABLE pairing_codes ADD COLUMN issued_by TEXT");
  // Idle token expiry (proposal 68 A2): set once, never cleared; the row stays so the Devices screen can say why.
  if (!has("devices", "expired_at")) db.exec("ALTER TABLE devices ADD COLUMN expired_at TEXT");
  // Orchestration runs (proposal 78, O2): the flag is set only by a paired device; run columns on tasks are null for ordinary tasks.
  if (!has("sessions", "orchestrator")) db.exec("ALTER TABLE sessions ADD COLUMN orchestrator INTEGER NOT NULL DEFAULT 0");
  if (!has("tasks", "run_id")) db.exec("ALTER TABLE tasks ADD COLUMN run_id TEXT");
  if (!has("tasks", "step_key")) db.exec("ALTER TABLE tasks ADD COLUMN step_key TEXT");
  if (!has("tasks", "step_state")) db.exec("ALTER TABLE tasks ADD COLUMN step_state TEXT"); // waiting | running | verifying | completed | failed | incomplete | skipped | cancelled
  if (!has("tasks", "brief_data")) db.exec("ALTER TABLE tasks ADD COLUMN brief_data TEXT");
  if (!has("tasks", "model")) db.exec("ALTER TABLE tasks ADD COLUMN model TEXT"); // a run step's worker model; null = default
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id)");
  // The audit-log viewer (GET /events) pages by ts descending.
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts)");
  // Every attach, search and tool-result lookup filters messages by session (proposal 69 R8).
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, ts)");
}

export function openDb(file = process.env.VIBE_DB ?? "vibe.db"): DB {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  // Transcripts, token hashes, FCM tokens: owner-only (proposal 68 A8). SQLite gives the
  // -wal/-shm files the main file's mode when it creates them.
  if (file !== ":memory:") for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  migrate(db);
  migrateLedgerToDeltas(db); // one-time: cumulative readings summed per turn → real per-turn deltas (spend.ts)
  seedPrompts(db);
  seedScaffolds(db);
  return db;
}
