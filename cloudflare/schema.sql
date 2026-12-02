CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  open_id TEXT NOT NULL UNIQUE,
  name TEXT,
  email TEXT,
  picture TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  password_hash TEXT,
  password_salt TEXT,
  login_method TEXT DEFAULT 'google',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_signed_in TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email) WHERE email IS NOT NULL AND email != '';

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  return_to TEXT NOT NULL,
  platform TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  consent INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT 'محادثة جديدة',
  mode TEXT NOT NULL DEFAULT 'natural',
  pinned_task INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  conversation_id INTEGER,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS profiles (
  user_id INTEGER PRIMARY KEY,
  display_name TEXT,
  gender TEXT NOT NULL DEFAULT 'unspecified',
  avatar_url TEXT,
  about TEXT,
  governorate TEXT,
  chat_background TEXT NOT NULL DEFAULT '#F4F8F7',
  voice_gender TEXT NOT NULL DEFAULT 'female',
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  last_failure_at INTEGER,
  disabled_until INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS memories_user_idx ON memories(user_id);
CREATE INDEX IF NOT EXISTS messages_user_idx ON messages(user_id);
CREATE INDEX IF NOT EXISTS messages_conv_idx ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS conversations_user_idx ON conversations(user_id, updated_at);
CREATE INDEX IF NOT EXISTS provider_events_provider_idx ON provider_events(provider_id, created_at);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS password_reset_email_idx ON password_reset_tokens(email, expires_at);

-- Agent tasks + consent-gated browsing (Phase 6). Mirrored in
-- cloudflare/agent/stores.ts (AGENT_TABLES_DDL, created lazily) — keep in sync.
CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  task TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'natural',
  status TEXT NOT NULL,
  steps TEXT NOT NULL DEFAULT '[]',
  result TEXT,
  error TEXT,
  pending_consent TEXT,
  pending_tool_call TEXT,
  messages TEXT NOT NULL DEFAULT '[]',
  deadline_at INTEGER NOT NULL,
  claim_token TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_tasks_user_idx ON agent_tasks(user_id, created_at);
CREATE TABLE IF NOT EXISTS agent_consents (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  scope TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS agent_consents_user_idx ON agent_consents(user_id, created_at);
CREATE INDEX IF NOT EXISTS agent_consents_task_idx ON agent_consents(task_id, created_at);
CREATE TABLE IF NOT EXISTS agent_domain_grants (
  user_id INTEGER NOT NULL,
  host TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host)
);
CREATE TABLE IF NOT EXISTS agent_rate_limits (
  user_id INTEGER NOT NULL,
  scope TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope)
);
