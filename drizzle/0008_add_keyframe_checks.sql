CREATE TABLE keyframe_checks (
  project_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle',
  present_json TEXT NOT NULL DEFAULT '[]',
  detail TEXT NOT NULL DEFAULT '',
  checked_at INTEGER,
  updated_at INTEGER NOT NULL
);
