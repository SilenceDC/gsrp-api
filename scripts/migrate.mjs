import { createClient } from "@libsql/client";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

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
    .filter((name) => /^\\d+_[a-z0-9_-]+\\.sql$/i.test(name))
    .sort();

  for (const file of files) {
    const version = file.slice(0, file.indexOf("_"));
    const existing = await client.execute({
      sql: "SELECT version FROM schema_migrations WHERE version = ?",
      args: [version]
    });

    if (existing.rows.length > 0) {
      console.log(`Skipping already-applied migration ${version}`);
      continue;
    }

    const sql = await readFile(new URL(file, directory), "utf8");
    console.log(`Applying migration ${version}: ${file}`);

    await client.execute("BEGIN IMMEDIATE");
    try {
      await client.executeMultiple(sql);
      await client.execute({
        sql: "INSERT INTO schema_migrations (version) VALUES (?)",
        args: [version]
      });
      await client.execute("COMMIT");
    } catch (error) {
      await client.execute("ROLLBACK");
      throw error;
    }
  }

  const applied = await client.execute(
    "SELECT version, applied_at FROM schema_migrations ORDER BY version"
  );
  console.log(`Database migrations complete. Applied versions: ${applied.rows.map((row) => row.version).join(", ") || "none"}`);
} finally {
  client.close();
}
