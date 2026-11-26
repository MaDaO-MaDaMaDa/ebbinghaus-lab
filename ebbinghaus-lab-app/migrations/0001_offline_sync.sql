-- Migration: Add differential sync & soft-delete support for Ebbinghaus Memory Lab

ALTER TABLE items ADD COLUMN updated_at TEXT;
ALTER TABLE items ADD COLUMN deleted_at TEXT;

UPDATE items
SET updated_at = COALESCE(last_reviewed_at, created_at, CURRENT_TIMESTAMP)
WHERE updated_at IS NULL;

CREATE TABLE IF NOT EXISTS sync_ops (
  op_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT,
  op_type TEXT NOT NULL,
  status TEXT NOT NULL,
  applied_at TEXT DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_sync_ops_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_items_user_updated ON items (user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_items_user_active ON items (user_id, deleted_at, is_completed, next_review_due);
CREATE INDEX IF NOT EXISTS idx_sync_ops_user_applied ON sync_ops (user_id, applied_at);
