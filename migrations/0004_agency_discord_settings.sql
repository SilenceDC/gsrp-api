-- Agency invite links, Discord role grants and Discord event routing.
-- CAD retains records needed for reviews and membership state; Discord is the
-- primary event log, with database audit entries kept only when delivery fails.
CREATE TABLE IF NOT EXISTS agency_department_settings (
 agency_id TEXT PRIMARY KEY REFERENCES agencies(id) ON DELETE CASCADE,
 discord_invite_url TEXT, updated_by_discord_id TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agency_discord_channels (
 agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
 guild_id TEXT NOT NULL,
 event_type TEXT NOT NULL CHECK (event_type IN ('application','promotion','demotion','infraction','strike','suspension','commendation','termination','note','resignation','leave_of_absence','appeal','transfer')),
 channel_id TEXT NOT NULL, updated_by_discord_id TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY (agency_id,guild_id,event_type)
);
CREATE TABLE IF NOT EXISTS agency_discord_role_permissions (
 agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
 guild_id TEXT NOT NULL, role_id TEXT NOT NULL,
 permission TEXT NOT NULL CHECK (permission IN (
 'agency.members.read','agency.members.manage','agency.roles.manage',
 'applications.manage','applications.review','documents.read','documents.create','documents.edit',
 'documents.submit','documents.approve','documents.publish','documents.delete',
 'personnel.read','personnel.read_self','personnel.write','personnel.promote','personnel.demote','personnel.infraction','personnel.strike','personnel.suspension','personnel.commendation','personnel.terminate','personnel.resignation','personnel.leave_of_absence','personnel.transfer','personnel.appeals.review'
 )),
 PRIMARY KEY (agency_id,role_id,permission)
);
CREATE TABLE IF NOT EXISTS agency_personnel_action_labels (
 action_id TEXT PRIMARY KEY REFERENCES agency_personnel_actions(id) ON DELETE CASCADE,
 label TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agency_discord_role_permissions ON agency_discord_role_permissions(agency_id,permission,guild_id,role_id);
CREATE INDEX IF NOT EXISTS idx_agency_discord_channels ON agency_discord_channels(agency_id,event_type,guild_id);

CREATE TABLE IF NOT EXISTS agency_discord_rank_roles (
 agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
 guild_id TEXT NOT NULL, role_id TEXT NOT NULL,
 agency_role_id TEXT NOT NULL REFERENCES agency_roles(id) ON DELETE CASCADE,
 PRIMARY KEY (agency_id,guild_id,role_id)
);
CREATE INDEX IF NOT EXISTS idx_agency_discord_rank_roles ON agency_discord_rank_roles(guild_id,role_id,agency_id);
