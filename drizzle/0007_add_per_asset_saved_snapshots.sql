ALTER TABLE save_status ADD COLUMN saved_json text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE save_status ADD COLUMN pending_json text NOT NULL DEFAULT '[]';
