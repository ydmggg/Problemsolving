-- Diagnostic sessions created by the mobile app
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  status      TEXT NOT NULL DEFAULT 'pending',   -- pending | processing | done | failed
  vehicle     TEXT NOT NULL DEFAULT '{}',        -- JSON: plate, vin, model, year, mileage ...
  data        TEXT NOT NULL DEFAULT '{}',        -- JSON: any sensor / OBD / user-entered data
  device_id   TEXT,                              -- app device identifier (optional)
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_status_created ON sessions(status, created_at);

-- Photos uploaded by the app, stored in R2
CREATE TABLE IF NOT EXISTS photos (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  r2_key       TEXT NOT NULL,
  filename     TEXT,
  content_type TEXT,
  size         INTEGER,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_photos_session ON photos(session_id);

-- AI diagnosis result uploaded by the PC
CREATE TABLE IF NOT EXISTS results (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  result      TEXT NOT NULL,                     -- JSON: diagnosis report body
  worker_id   TEXT,                              -- which PC produced it (optional)
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
