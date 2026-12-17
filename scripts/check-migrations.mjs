import { createClient } from "@libsql/client";
import { readFile, readdir } from "node:fs/promises";

const client = createClient({ url: "file::memory:" });
const must = (condition, message) => { if (!condition) throw new Error(message); };

try {
  await client.execute("PRAGMA foreign_keys = ON");
  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort();

  must(files.length >= 2, "Expected the core and government SQL migrations.");
  for (const file of files) {
    await client.executeMultiple(await readFile(new URL(file, directory), "utf8"));
    console.log("Applied in-memory test migration: " + file);
  }

  const tables = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'");
  const tableNames = new Set(tables.rows.map((row) => String(row.name)));
  const required = [
    "users", "auth_identities", "platform_roles", "user_platform_roles",
    "agencies", "agency_roles", "agency_memberships", "audit_logs",
    "government_documents", "government_document_versions",
    "government_document_comments", "government_document_approvals",
    "agency_application_forms", "agency_application_templates", "agency_application_template_panels",
    "agency_applications", "agency_application_panels", "agency_personnel_actions",
    "government_platform_role_permissions", "cad_ops_settings", "cad_ops_role_grants",
    "cad_ops_calls", "cad_ops_assignments", "cad_ops_call_notes", "cad_ops_clock", "cad_ops_bodycam_live",
    "cad_ops_templates", "cad_ops_records", "cad_ops_bodycams", "cad_ops_radio", "cad_ops_codes",
    "cad_ops_webhooks", "cad_ops_audit", "cad_ops_shouts", "cad_ops_sequences", "cad_ops_sync_state"
  ];
  const missing = required.filter((name) => !tableNames.has(name));
  must(missing.length === 0, "Missing migrated tables: " + missing.join(", "));

  const roleColumns = await client.execute("PRAGMA table_info(agency_roles)");
  must(roleColumns.rows.some((row) => String(row.name) === "permissions_json"),
    "agency_roles.permissions_json was not created.");

  const applicationColumns = await client.execute("PRAGMA table_info(agency_application_templates)");
  for (const name of ["manager_roles_json", "pending_roles_json", "accepted_roles_json", "denied_roles_json", "accepted_removal_roles_json", "denied_removal_roles_json", "remove_roles_on_submit_json", "restricted_roles_json", "required_roles_json", "ping_roles_json", "restricted_roles_match", "required_roles_match", "accepted_channel_id", "denied_channel_id", "join_department_on_accept", "cooldown_days"]) {
    must(applicationColumns.rows.some((row) => String(row.name) === name),
      "Missing application setting column: " + name);
  }

  const personnelColumns = await client.execute("PRAGMA table_info(agency_personnel_actions)");
  for (const name of ["appeal_note", "appealed_at", "appeal_reviewed_by", "appeal_review_note", "appeal_reviewed_at"]) {
    must(personnelColumns.rows.some((row) => String(row.name) === name),
      "Missing personnel appeal column: " + name);
  }

  const now = new Date().toISOString();
  const userId = "discord:100000000000000001";
  const agencyId = "migration-test-agency";
  const roleId = "migration-test-admin-role";
  const documentId = "migration-test-document";

  await client.execute({
    sql: "INSERT INTO users (id, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    args: [userId, "migration_test_user", "Migration Test User", now, now]
  });
  await client.execute({
    sql: "INSERT INTO auth_identities (id, user_id, provider, provider_subject, created_at) VALUES (?, ?, 'discord', ?, ?)",
    args: ["migration-test-identity", userId, "100000000000000001", now]
  });
  await client.execute({
    sql: "INSERT INTO agencies (id, code, name, agency_type, visibility, agency_status, created_at, updated_at) VALUES (?, 'test', 'Test Agency', 'government', 'private', 'active', ?, ?)",
    args: [agencyId, now, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_roles (id, agency_id, role_key, name, permission_level, permissions_json) VALUES (?, ?, 'agency_admin', 'Agency Administrator', 100, ?)",
    args: [roleId, agencyId, JSON.stringify(["*"])]
  });
  await client.execute({
    sql: "INSERT INTO agency_memberships (id, agency_id, user_id, agency_role_id, membership_status, joined_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)",
    args: ["migration-test-membership", agencyId, userId, roleId, now, now, now]
  });
  await client.execute({
    sql: "INSERT INTO government_documents (id, agency_id, document_type, title, summary, content_json, document_status, is_public, created_by_discord_id, updated_by_discord_id, created_at, updated_at) VALUES (?, ?, 'bill', 'Test Bill', 'Migration test', '{\"text\":\"Draft\"}', 'draft', 0, '100000000000000001', '100000000000000001', ?, ?)",
    args: [documentId, agencyId, now, now]
  });
  await client.execute({
    sql: "INSERT INTO government_document_versions (id, document_id, version_number, title, summary, content_json, changed_by_discord_id, created_at) VALUES (?, ?, 1, 'Test Bill', 'Migration test', '{\"text\":\"Draft\"}', '100000000000000001', ?)",
    args: ["migration-test-version", documentId, now]
  });
  await client.execute({
    sql: "INSERT INTO government_document_comments (id, document_id, author_discord_id, comment_text, created_at) VALUES (?, ?, '100000000000000001', 'Comment', ?)",
    args: ["migration-test-comment", documentId, now]
  });
  await client.execute({
    sql: "INSERT INTO government_document_approvals (id, document_id, approver_discord_id, decision, decided_at) VALUES (?, ?, '100000000000000002', 'approved', ?)",
    args: ["migration-test-approval", documentId, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_application_forms (id, agency_id, title, questions_json, is_open, updated_by_discord_id, updated_at) VALUES (?, ?, 'Application', '[]', 1, '100000000000000001', ?)",
    args: ["migration-test-form", agencyId, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_application_templates (id, agency_id, title, questions_json, is_open, updated_by_discord_id, updated_at) VALUES (?, ?, 'Recruitment', '[]', 1, '100000000000000001', ?)",
    args: ["migration-test-template", agencyId, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_applications (id, agency_id, applicant_discord_id, answers_json, application_status, submitted_at, updated_at) VALUES (?, ?, '100000000000000002', '{}', 'rejected', ?, ?)",
    args: ["migration-test-application-1", agencyId, now, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_applications (id, agency_id, applicant_discord_id, answers_json, application_status, submitted_at, updated_at) VALUES (?, ?, '100000000000000002', '{}', 'submitted', ?, ?)",
    args: ["migration-test-application-2", agencyId, now, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_applications (id, agency_id, form_id, applicant_discord_id, answers_json, application_status, submitted_at, updated_at) VALUES (?, ?, ?, '100000000000000003', '{}', 'submitted', ?, ?)",
    args: ["migration-test-application-3", agencyId, "migration-test-template", now, now]
  });
  await client.execute({
    sql: "INSERT INTO agency_personnel_actions (id, agency_id, target_discord_id, action_type, reason, created_by_discord_id, created_at, appeal_status, appeal_note, appealed_at, appeal_reviewed_by, appeal_review_note, appeal_reviewed_at) VALUES (?, ?, '100000000000000002', 'infraction', 'Test record', '100000000000000001', ?, 'pending', 'Appeal', ?, NULL, '', NULL)",
    args: ["migration-test-personnel", agencyId, now, now]
  });
  await client.execute({
    sql: "INSERT INTO audit_logs (id, actor_user_id, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, 'migration.test', 'agency', ?, '{}', ?)",
    args: ["migration-test-audit", userId, agencyId, now]
  });

  const applications = await client.execute({
    sql: "SELECT COUNT(*) AS count FROM agency_applications WHERE applicant_discord_id = '100000000000000002'",
  });
  must(Number(applications.rows[0]?.count) === 2, "Application re-submission after a final decision is not supported.");

  const foreignKeyCheck = await client.execute("PRAGMA foreign_key_check");
  must(foreignKeyCheck.rows.length === 0, "Migration smoke test found foreign-key violations.");

  console.log("Migration smoke test passed: " + required.length + " tables, required columns, inserts, repeat applications and foreign keys.");
} finally {
  client.close();
}
