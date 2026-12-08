import type { Client } from "@libsql/client/web";

export const CAD_SCHEMA_VERSION_KEY = "cad-incidents-schema-v3";

const INCIDENT_COLUMNS = [
  "id", "title", "priority", "backup_required", "backup_type", "details", "map_x", "map_y",
  "postal_code", "street_name", "coordinate_x", "coordinate_z", "status", "created_by", "created_at", "updated_at"
];

const incidentTableSql = (name: string) => `CREATE TABLE ${name} (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high')),
  backup_required INTEGER NOT NULL DEFAULT 0,
  backup_type TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  map_x REAL,
  map_y REAL,
  postal_code TEXT,
  street_name TEXT,
  coordinate_x REAL,
  coordinate_z REAL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const CALIBRATION_SQL = [
  `CREATE TABLE IF NOT EXISTS cad_calibration_points (
    id TEXT PRIMARY KEY,
    map_id TEXT NOT NULL DEFAULT 'snow_postals',
    postal_code TEXT,
    label TEXT,
    world_x REAL NOT NULL,
    world_z REAL NOT NULL,
    image_x_pct REAL NOT NULL,
    image_y_pct REAL NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cad_calibration_state (
    map_id TEXT PRIMARY KEY,
    transform_json TEXT NOT NULL,
    point_count INTEGER NOT NULL,
    rms_px REAL NOT NULL,
    applied_by TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`
];

/**
 * Idempotent schema upgrade. Incidents may now exist without a map pin (typed street/postal only),
 * so map_x/map_y become nullable. SQLite cannot drop NOT NULL in place, so a legacy table is rebuilt
 * inside one write batch (a transaction): either every row is copied across or nothing changes.
 */
export async function ensureCadSchema(db: Client): Promise<{ rebuilt: boolean }> {
  await db.execute(`CREATE TABLE IF NOT EXISTS cad_incidents (${incidentTableSql("x").slice("CREATE TABLE x (".length, -1)})`);
  let info = await db.execute("PRAGMA table_info(cad_incidents)");
  const names = new Set(info.rows.map((row) => String(row.name)));
  for (const [name, type] of [["postal_code", "TEXT"], ["street_name", "TEXT"], ["coordinate_x", "REAL"], ["coordinate_z", "REAL"]] as const) {
    if (!names.has(name)) await db.execute(`ALTER TABLE cad_incidents ADD COLUMN ${name} ${type}`);
  }
  info = await db.execute("PRAGMA table_info(cad_incidents)");
  const mapX = info.rows.find((row) => String(row.name) === "map_x");
  const mapY = info.rows.find((row) => String(row.name) === "map_y");
  const legacyNotNull = Number(mapX?.notnull) === 1 || Number(mapY?.notnull) === 1;
  if (legacyNotNull) {
    const columns = INCIDENT_COLUMNS.join(", ");
    await db.batch([
      "DROP TABLE IF EXISTS cad_incidents_rebuild",
      incidentTableSql("cad_incidents_rebuild"),
      `INSERT INTO cad_incidents_rebuild (${columns}) SELECT ${columns} FROM cad_incidents`,
      "DROP TABLE cad_incidents",
      "ALTER TABLE cad_incidents_rebuild RENAME TO cad_incidents"
    ], "write");
  }
  await db.execute("CREATE INDEX IF NOT EXISTS idx_cad_incidents_status_created ON cad_incidents(status, created_at DESC)");
  for (const statement of CALIBRATION_SQL) await db.execute(statement);
  return { rebuilt: legacyNotNull };
}
