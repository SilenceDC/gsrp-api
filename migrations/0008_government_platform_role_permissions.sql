-- Government-wide Discord role grants. Only the configured platform owner can edit these mappings.
CREATE TABLE IF NOT EXISTS government_platform_role_permissions (
  guild_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  updated_by_discord_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_government_platform_role_permissions_guild
  ON government_platform_role_permissions (guild_id);
