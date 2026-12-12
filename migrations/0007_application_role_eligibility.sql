-- Match the application role gates and notifications shown in the setup guides.
ALTER TABLE agency_application_templates ADD COLUMN restricted_roles_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agency_application_templates ADD COLUMN required_roles_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agency_application_templates ADD COLUMN ping_roles_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agency_application_templates ADD COLUMN restricted_roles_match TEXT NOT NULL DEFAULT 'all' CHECK (restricted_roles_match IN ('all', 'any'));
ALTER TABLE agency_application_templates ADD COLUMN required_roles_match TEXT NOT NULL DEFAULT 'all' CHECK (required_roles_match IN ('all', 'any'));
ALTER TABLE agency_application_templates ADD COLUMN accepted_channel_id TEXT;
ALTER TABLE agency_application_templates ADD COLUMN denied_channel_id TEXT;
