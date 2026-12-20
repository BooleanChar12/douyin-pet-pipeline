CREATE TABLE material_exports (
  project_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'image/png',
  data_base64 TEXT NOT NULL DEFAULT '',
  complete INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, code)
);
--> statement-breakpoint
CREATE TABLE save_status (
  project_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle',
  detail TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
