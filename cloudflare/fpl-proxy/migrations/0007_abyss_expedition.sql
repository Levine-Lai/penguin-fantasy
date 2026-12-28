CREATE TABLE abyss_registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL UNIQUE,
  chosen_group TEXT NOT NULL CHECK (chosen_group IN ('arctic','equator','antarctic')),
  created_at TEXT NOT NULL
);

CREATE TABLE abyss_selection (
  gw INTEGER PRIMARY KEY CHECK (gw=18),
  selection TEXT NOT NULL,
  closes_at TEXT NOT NULL
);
