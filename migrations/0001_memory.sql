-- D1 schema for mcp-plugin-memory (Notes, Free-Association Links, Version History)

CREATE TABLE IF NOT EXISTS memory_notes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'note',
  owner TEXT NOT NULL DEFAULT 'shared',
  tags TEXT NOT NULL DEFAULT '[]',
  review_days INTEGER NOT NULL DEFAULT 180,
  archived INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  verified_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_notes_cat_arch ON memory_notes(category, archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'related_to',
  target_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(source_id, relation, target_id)
);

CREATE INDEX IF NOT EXISTS idx_mem_links_src ON memory_links(source_id);
CREATE INDEX IF NOT EXISTS idx_mem_links_tgt ON memory_links(target_id);

CREATE TABLE IF NOT EXISTS memory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_hist_note ON memory_history(note_id, version DESC);
