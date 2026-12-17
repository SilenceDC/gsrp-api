import { createClient } from "@libsql/client";
import { readFile, readdir } from "node:fs/promises";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;

if (!url || !authToken) {
  throw new Error("TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are required.");
}

const client = createClient({ url, authToken });

try {
  await client.execute("PRAGMA foreign_keys = ON");
  await client.execute(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);

  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort();

  for (const file of files) {
    const version = file.slice(0, file.indexOf("_"));
    // Both initial migrations use prefix 0001. Keep their filename keys
    // distinct so a fresh database applies both, and existing databases can
    // safely backfill the verified-account table on their next migration run.
    const migrationKey = version === "0001" ? file.slice(0, -4) : version;
    const existing = await client.execute({
      sql: "SELECT version FROM schema_migrations WHERE version = ?",
      args: [migrationKey]
    });

    if (existing.rows.length > 0) {
      console.log(`Skipping already-applied migration ${version}`);
      continue;
    }

    let sql = await readFile(new URL(file, directory), "utf8");
    if (version === "0002") {
      // SQLite ALTER TABLE ADD COLUMN is not idempotent. A previous interrupted
      // run may have applied the column but not recorded this migration.
      const roleColumns = await client.execute("PRAGMA table_info(agency_roles)");
      if (roleColumns.rows.some((row) => String(row.name) === "permissions_json")) {
        sql = sql.replace(/ALTER TABLE agency_roles\s+ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '\[\]';?\s*/i, "");
      }
      const personnelTable = await client.execute({
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agency_personnel_actions'"
      });
      if (personnelTable.rows.length) {
        const personnelColumns = await client.execute("PRAGMA table_info(agency_personnel_actions)");
        const existingColumns = new Set(personnelColumns.rows.map((row) => String(row.name)));
        const additions = [
          ["appeal_note", "TEXT NOT NULL DEFAULT ''"],
          ["appealed_at", "TEXT"],
          ["appeal_reviewed_by", "TEXT"],
          ["appeal_review_note", "TEXT NOT NULL DEFAULT ''"],
          ["appeal_reviewed_at", "TEXT"]
        ];
        for (const [name, definition] of additions) {
          if (!existingColumns.has(name)) await client.execute(`ALTER TABLE agency_personnel_actions ADD COLUMN ${name} ${definition}`);
        }
      }
    }
    console.log(`Applying migration ${version}: ${file}`);

    // CREATE TABLE/INDEX statements use IF NOT EXISTS, and the one ALTER is
    // checked above, so an interrupted migration can safely be retried.
    await client.executeMultiple(sql);
    await client.execute({
      sql: "INSERT INTO schema_migrations (version) VALUES (?)",
      args: [migrationKey]
    });
  }

  const applied = await client.execute(
    "SELECT version, applied_at FROM schema_migrations ORDER BY version"
  );
  console.log(`Database migrations complete. Applied versions: ${applied.rows.map((row) => row.version).join(", ") || "none"}`);

  const requiredTables = [
    "users", "auth_identities", "platform_roles", "user_platform_roles",
    "agencies", "agency_roles", "agency_memberships", "units", "unit_members",
    "incidents", "incident_agencies", "incident_assignments", "audit_logs",
    "government_documents", "government_document_versions", "government_document_comments",
    "government_document_approvals", "agency_application_forms", "agency_applications",
    "agency_personnel_actions", "government_platform_role_permissions", "cad_ops_settings", "cad_ops_calls",
    "cad_ops_call_notes", "cad_ops_records", "cad_ops_bodycams", "cad_ops_role_grants", "cad_ops_audit"
  ];
  const tableResult = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  );
  const actualTables = new Set(tableResult.rows.map((row) => String(row.name)));
  const missingTables = requiredTables.filter((name) => !actualTables.has(name));
  if (missingTables.length > 0) {
    throw new Error(`Database schema verification failed. Missing tables: ${missingTables.join(", ")}`);
  }
  console.log(`Schema verified: all ${requiredTables.length} GSRP core tables exist.`);
} finally {
  client.close();
}
