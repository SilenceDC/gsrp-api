-- CAD incidents (a map pin is optional: street and postal code can be typed instead),
-- plus map calibration control points and the applied calibration.
-- Idempotent. An existing production cad_incidents table that still has NOT NULL map columns
-- is upgraded in place (atomically, rows preserved) by ensureCadSchema() in src/cad-schema.ts
-- the first time the CAD API runs after deployment.

CREATE TABLE IF NOT EXISTS cad_incidents (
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
);

CREATE INDEX IF NOT EXISTS idx_cad_incidents_status_created ON cad_incidents(status, created_at DESC);

CREATE TABLE IF NOT EXISTS cad_calibration_points (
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
);

CREATE TABLE IF NOT EXISTS cad_calibration_state (
  map_id TEXT PRIMARY KEY,
  transform_json TEXT NOT NULL,
  point_count INTEGER NOT NULL,
  rms_px REAL NOT NULL,
  applied_by TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
