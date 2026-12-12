-- Multiple configurable application forms per agency, with a review destination
-- for each form and a separate published panel message per form.
CREATE TABLE IF NOT EXISTS agency_application_templates (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Agency application',
  description TEXT NOT NULL DEFAULT '',
  questions_json TEXT NOT NULL DEFAULT '[]',
  is_open INTEGER NOT NULL DEFAULT 0 CHECK (is_open IN (0, 1)),
  review_guild_id TEXT,
  review_channel_id TEXT,
  panel_guild_id TEXT,
  panel_channel_id TEXT,
  manager_roles_json TEXT NOT NULL DEFAULT '[]',
  pending_roles_json TEXT NOT NULL DEFAULT '[]',
  accepted_roles_json TEXT NOT NULL DEFAULT '[]',
  denied_roles_json TEXT NOT NULL DEFAULT '[]',
  accepted_removal_roles_json TEXT NOT NULL DEFAULT '[]',
  denied_removal_roles_json TEXT NOT NULL DEFAULT '[]',
  remove_roles_on_submit_json TEXT NOT NULL DEFAULT '[]',
  join_department_on_accept INTEGER NOT NULL DEFAULT 0 CHECK (join_department_on_accept IN (0, 1)),
  cooldown_days INTEGER NOT NULL DEFAULT 0 CHECK (cooldown_days BETWEEN 0 AND 365),
  updated_by_discord_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO agency_application_templates
  (id, agency_id, title, description, questions_json, is_open, updated_by_discord_id, updated_at)
SELECT id, agency_id, title, description, questions_json, is_open, updated_by_discord_id, updated_at
FROM agency_application_forms;

-- Preserve the existing department-level application panel when upgrading.
UPDATE agency_application_templates
SET panel_guild_id = (SELECT guild_id FROM agency_application_panels WHERE agency_application_panels.agency_id = agency_application_templates.agency_id),
    panel_channel_id = (SELECT channel_id FROM agency_application_panels WHERE agency_application_panels.agency_id = agency_application_templates.agency_id)
WHERE panel_channel_id IS NULL
  AND EXISTS (SELECT 1 FROM agency_application_panels WHERE agency_application_panels.agency_id = agency_application_templates.agency_id);

ALTER TABLE agency_applications ADD COLUMN form_id TEXT REFERENCES agency_application_templates(id) ON DELETE SET NULL;
UPDATE agency_applications
SET form_id = (SELECT id FROM agency_application_templates WHERE agency_application_templates.agency_id = agency_applications.agency_id LIMIT 1)
WHERE form_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_agency_application_templates ON agency_application_templates(agency_id, is_open, updated_at);
CREATE INDEX IF NOT EXISTS idx_agency_applications_form ON agency_applications(form_id, application_status, submitted_at);

CREATE TABLE IF NOT EXISTS agency_application_template_panels (
  form_id TEXT PRIMARY KEY REFERENCES agency_application_templates(id) ON DELETE CASCADE,
  message_id TEXT,
  updated_by_discord_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO agency_application_template_panels (form_id, message_id, updated_by_discord_id, updated_at)
SELECT f.id, p.message_id, p.updated_by_discord_id, p.updated_at
FROM agency_application_panels p
JOIN agency_application_templates f ON f.agency_id = p.agency_id;
