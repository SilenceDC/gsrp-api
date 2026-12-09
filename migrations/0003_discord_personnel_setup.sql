-- Discord guild setup is configuration only. Personnel actions are posted to Discord
-- as embeds so repeat promotion/infraction records do not consume Turso storage.
CREATE TABLE IF NOT EXISTS discord_guild_setups (
  guild_id TEXT PRIMARY KEY,
  guild_name TEXT NOT NULL DEFAULT '',
  setup_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (setup_status IN ('pending', 'active', 'disabled')),
  requested_by_discord_id TEXT NOT NULL,
  confirmed_by_discord_id TEXT,
  promotion_channel_id TEXT,
  infraction_channel_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discord_guild_role_permissions (
  guild_id TEXT NOT NULL REFERENCES discord_guild_setups(guild_id) ON DELETE CASCADE,
  role_id TEXT NOT NULL,
  permission TEXT NOT NULL
    CHECK (permission IN ('promotion.create', 'infraction.create')),
  PRIMARY KEY (guild_id, role_id, permission)
);

CREATE INDEX IF NOT EXISTS idx_discord_guild_role_permissions_lookup
  ON discord_guild_role_permissions(guild_id, permission, role_id);
