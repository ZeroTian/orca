export const DISPATCH_BRIEF_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dispatch_briefs (
  owner_kind  TEXT NOT NULL CHECK(owner_kind IN ('local', 'remote_attachment')),
  dispatch_id TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_kind, dispatch_id)
);

CREATE TABLE IF NOT EXISTS dispatch_terminal_deliveries (
  owner_kind      TEXT NOT NULL CHECK(owner_kind IN ('local', 'remote_attachment')),
  dispatch_id     TEXT NOT NULL,
  terminal_handle TEXT NOT NULL,
  delivery_state  TEXT NOT NULL CHECK(delivery_state IN ('accepted', 'unobserved')),
  delivered_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_kind, dispatch_id)
);

CREATE TABLE IF NOT EXISTS dispatch_stall_episodes (
  owner_kind                  TEXT NOT NULL CHECK(owner_kind IN ('local', 'remote_attachment')),
  dispatch_id                 TEXT NOT NULL,
  episode_seq                 INTEGER NOT NULL DEFAULT 1,
  last_any_output_at          INTEGER NOT NULL,
  last_meaningful_activity_at INTEGER NOT NULL,
  last_notified_at            INTEGER,
  last_advisory_kind          TEXT CHECK(last_advisory_kind IN ('worker_stalled_quota', 'worker_idle_stall')),
  last_message_id             TEXT,
  last_mailbox_handle         TEXT,
  wake_pending                INTEGER NOT NULL DEFAULT 0 CHECK(wake_pending IN (0, 1)),
  updated_at                  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_kind, dispatch_id)
);

CREATE TRIGGER IF NOT EXISTS trg_dispatches_delete_brief_and_stall
AFTER DELETE ON dispatch_contexts
BEGIN
  DELETE FROM dispatch_briefs WHERE owner_kind = 'local' AND dispatch_id = OLD.id;
  DELETE FROM dispatch_terminal_deliveries WHERE owner_kind = 'local' AND dispatch_id = OLD.id;
  DELETE FROM dispatch_stall_episodes WHERE owner_kind = 'local' AND dispatch_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_remote_attachments_delete_brief_and_stall
AFTER DELETE ON remote_dispatch_attachments
BEGIN
  DELETE FROM dispatch_briefs WHERE owner_kind = 'remote_attachment' AND dispatch_id = OLD.dispatch_id;
  DELETE FROM dispatch_terminal_deliveries WHERE owner_kind = 'remote_attachment' AND dispatch_id = OLD.dispatch_id;
  DELETE FROM dispatch_stall_episodes WHERE owner_kind = 'remote_attachment' AND dispatch_id = OLD.dispatch_id;
END;
`
