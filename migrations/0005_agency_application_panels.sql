-- A department's public Discord application panel and its last published message.
CREATE TABLE IF NOT EXISTS agency_application_panels (
 agency_id TEXT PRIMARY KEY REFERENCES agencies(id) ON DELETE CASCADE,
 guild_id TEXT NOT NULL,
 channel_id TEXT NOT NULL,
 message_id TEXT,
 updated_by_discord_id TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agency_application_panels_channel ON agency_application_panels(guild_id,channel_id);
