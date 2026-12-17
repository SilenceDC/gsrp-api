-- CAD operations are separate from the existing ER:LC incident feed.
CREATE TABLE IF NOT EXISTS cad_ops_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO cad_ops_settings (id, value_json, updated_at) VALUES (1, '{}', '2026-01-01T00:00:00Z');
CREATE TABLE IF NOT EXISTS cad_ops_role_grants (
  guild_id TEXT NOT NULL, role_id TEXT NOT NULL, permission TEXT NOT NULL, agency_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (guild_id, role_id, permission, agency_id)
);
CREATE TABLE IF NOT EXISTS cad_ops_calls (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, number TEXT NOT NULL DEFAULT '', title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  team TEXT NOT NULL DEFAULT '', x REAL, z REAL, location TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cad_ops_calls_status ON cad_ops_calls(status, priority, created_at);
CREATE TABLE IF NOT EXISTS cad_ops_assignments (
  call_id TEXT NOT NULL REFERENCES cad_ops_calls(id) ON DELETE CASCADE,
  unit_id TEXT NOT NULL, callsign TEXT NOT NULL, assigned_by TEXT NOT NULL,
  assigned_at TEXT NOT NULL, released_at TEXT,
  PRIMARY KEY (call_id, unit_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cad_ops_one_active_call_per_unit
  ON cad_ops_assignments(unit_id) WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS cad_ops_call_notes (
  id TEXT PRIMARY KEY, call_id TEXT NOT NULL REFERENCES cad_ops_calls(id) ON DELETE CASCADE,
  author TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cad_ops_call_notes ON cad_ops_call_notes(call_id, created_at);
CREATE TABLE IF NOT EXISTS cad_ops_clock (
  discord_id TEXT PRIMARY KEY, started_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cad_ops_bodycam_live (
  discord_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cad_ops_templates (
  id TEXT PRIMARY KEY, agency_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL,
  fields_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cad_ops_records (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, agency_id TEXT, owner_id TEXT NOT NULL,
  title TEXT NOT NULL, status TEXT NOT NULL, data_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cad_ops_records_search ON cad_ops_records(kind, agency_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_cad_ops_records_owner ON cad_ops_records(owner_id, kind);
CREATE TABLE IF NOT EXISTS cad_ops_bodycams (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, object_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL,
  shared INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cad_ops_radio (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, frequency TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '', permission TEXT NOT NULL DEFAULT 'radio.use'
);
INSERT OR IGNORE INTO cad_ops_radio (id, name, frequency, group_name) VALUES ('general', 'General', '', 'Operations');
CREATE TABLE IF NOT EXISTS cad_ops_codes (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT 'none' CHECK (tone IN ('none','single','double'))
);
CREATE TABLE IF NOT EXISTS cad_ops_webhooks (
  id TEXT PRIMARY KEY, url TEXT NOT NULL, events_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS cad_ops_audit (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, entity TEXT NOT NULL,
  details_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cad_ops_audit_time ON cad_ops_audit(created_at DESC);
CREATE TABLE IF NOT EXISTS cad_ops_shouts (
  id TEXT PRIMARY KEY, agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  author TEXT NOT NULL, markdown TEXT NOT NULL, created_at TEXT NOT NULL, discord_status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cad_ops_sequences (
  name TEXT PRIMARY KEY, value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cad_ops_sync_state (
  name TEXT PRIMARY KEY, timestamp INTEGER NOT NULL
);
