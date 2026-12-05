CREATE TABLE IF NOT EXISTS verified_accounts (
  discord_id TEXT PRIMARY KEY NOT NULL,
  roblox_user_id TEXT NOT NULL UNIQUE,
  roblox_username TEXT NOT NULL,
  verified_at TEXT NOT NULL
);
