-- GSRP government administration, migration 0002.
-- Adds legislation, document workflow, applications and auditable personnel records.

ALTER TABLE agency_roles
  ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS government_documents (
  id TEXT PRIMARY KEY,
  agency_id TEXT REFERENCES agencies(id) ON DELETE RESTRICT,
  document_type TEXT NOT NULL
    CHECK (document_type IN ('bill', 'law', 'executive_order', 'policy', 'official_document')),
  document_number TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content_json TEXT NOT NULL DEFAULT '{}',
  document_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (document_status IN ('draft', 'under_review', 'approved', 'published', 'rejected', 'archived')),
  is_public INTEGER NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
  created_by_discord_id TEXT NOT NULL,
  updated_by_discord_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  UNIQUE (document_type, document_number)
);

CREATE TABLE IF NOT EXISTS government_document_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES government_documents(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  content_json TEXT NOT NULL,
  changed_by_discord_id TEXT NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (document_id, version_number)
);

CREATE TABLE IF NOT EXISTS government_document_comments (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES government_documents(id) ON DELETE CASCADE,
  author_discord_id TEXT NOT NULL,
  comment_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS government_document_approvals (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES government_documents(id) ON DELETE CASCADE,
  approver_discord_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  note TEXT NOT NULL DEFAULT '',
  decided_at TEXT NOT NULL,
  UNIQUE (document_id, approver_discord_id)
);

CREATE TABLE IF NOT EXISTS agency_application_forms (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL UNIQUE REFERENCES agencies(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Agency application',
  description TEXT NOT NULL DEFAULT '',
  questions_json TEXT NOT NULL DEFAULT '[]',
  is_open INTEGER NOT NULL DEFAULT 0 CHECK (is_open IN (0, 1)),
  updated_by_discord_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agency_applications (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  applicant_discord_id TEXT NOT NULL,
  applicant_roblox_username TEXT NOT NULL DEFAULT '',
  answers_json TEXT NOT NULL,
  application_status TEXT NOT NULL DEFAULT 'submitted'
    CHECK (application_status IN ('submitted', 'under_review', 'accepted', 'rejected', 'withdrawn')),
  reviewer_discord_id TEXT,
  review_note TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agency_id, applicant_discord_id, application_status)
);

CREATE TABLE IF NOT EXISTS agency_personnel_actions (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL REFERENCES agencies(id) ON DELETE RESTRICT,
  target_discord_id TEXT NOT NULL,
  action_type TEXT NOT NULL
    CHECK (action_type IN ('promotion', 'demotion', 'infraction', 'commendation', 'termination', 'note')),
  previous_rank TEXT,
  new_rank TEXT,
  reason TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  created_by_discord_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  appeal_status TEXT NOT NULL DEFAULT 'not_appealed'
    CHECK (appeal_status IN ('not_appealed', 'pending', 'upheld', 'overturned')),
  appeal_note TEXT NOT NULL DEFAULT '',
  appealed_at TEXT,
  appeal_reviewed_by TEXT,
  appeal_review_note TEXT NOT NULL DEFAULT '',
  appeal_reviewed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_gov_documents_agency_status
  ON government_documents(agency_id, document_status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_gov_documents_public
  ON government_documents(is_public, document_status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_gov_doc_versions_document
  ON government_document_versions(document_id, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_gov_doc_comments_document
  ON government_document_comments(document_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gov_applications_agency_status
  ON agency_applications(agency_id, application_status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_gov_applications_applicant
  ON agency_applications(applicant_discord_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_gov_personnel_agency_target
  ON agency_personnel_actions(agency_id, target_discord_id, created_at DESC);
