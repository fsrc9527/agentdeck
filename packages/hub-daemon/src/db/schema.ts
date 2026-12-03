export const schema = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS agent_instances (
  instance_id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  is_open INTEGER NOT NULL DEFAULT 0,
  hub_role TEXT NOT NULL DEFAULT 'off',
  workspace_cwd TEXT,
  history_cwd TEXT,
  active_session_id TEXT,
  default_model TEXT,
  default_effort TEXT,
  auth_token_hash TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES agent_instances(instance_id) ON DELETE CASCADE,
  external_session_id TEXT,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  origin TEXT NOT NULL,
  parent_task_id TEXT,
  is_tab_open INTEGER NOT NULL DEFAULT 1,
  current_model TEXT,
  current_effort TEXT,
  edit_enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  source TEXT NOT NULL,
  dispatched_by TEXT,
  task_id TEXT,
  external_turn_id TEXT,
  model TEXT,
  effort TEXT,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL DEFAULT '',
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE(session_id, turn_index)
);
CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id, turn_index);
CREATE TABLE IF NOT EXISTS tool_steps (
  step_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
  step_order INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT,
  status TEXT NOT NULL,
  output_preview TEXT,
  output_full TEXT,
  error TEXT,
  content_hash TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS steps_turn ON tool_steps(turn_id, step_order);
CREATE TABLE IF NOT EXISTS native_history_files (
  cache_key TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  source_revision TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  payload BLOB NOT NULL,
  canonical_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS native_history_receipts (
  instance_id TEXT NOT NULL REFERENCES agent_instances(instance_id) ON DELETE CASCADE,
  cache_key TEXT NOT NULL REFERENCES native_history_files(cache_key) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  source_revision TEXT NOT NULL,
  metadata_fingerprint TEXT NOT NULL,
  PRIMARY KEY(instance_id,cache_key)
);
CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(
  entity_type, entity_id UNINDEXED, instance_id UNINDEXED,
  session_id UNINDEXED, title, body, tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS context_fts_keys (
  fts_id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  session_id TEXT,
  UNIQUE(entity_type,entity_id)
);
CREATE INDEX IF NOT EXISTS context_keys_session ON context_fts_keys(session_id);
CREATE TABLE IF NOT EXISTS dispatch_tasks (
  task_id TEXT PRIMARY KEY,
  caller_instance_id TEXT NOT NULL,
  target_instance_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  call_chain_json TEXT NOT NULL,
  depth INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL,
  requested_model TEXT,
  resolved_model TEXT,
  requested_effort TEXT,
  resolved_effort TEXT,
  edit_requested INTEGER NOT NULL DEFAULT 0,
  approval_status TEXT NOT NULL DEFAULT 'not_required',
  execution_profile TEXT NOT NULL,
  native_overrides_json TEXT NOT NULL,
  status TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  error TEXT,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  timeout_seconds INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON dispatch_tasks(status, created_at);
CREATE TABLE IF NOT EXISTS worktrees (
  worktree_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES sessions(session_id),
  instance_id TEXT NOT NULL REFERENCES agent_instances(instance_id),
  status TEXT NOT NULL,
  state_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS worktrees_instance ON worktrees(instance_id);
CREATE TABLE IF NOT EXISTS worktree_reviews (
  review_id TEXT PRIMARY KEY,
  worktree_id TEXT NOT NULL REFERENCES worktrees(worktree_id),
  status TEXT NOT NULL,
  state_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS blackboard_entries (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  author_instance_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  UNIQUE(channel, entry_key)
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  actor_instance_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_instance_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
`;
