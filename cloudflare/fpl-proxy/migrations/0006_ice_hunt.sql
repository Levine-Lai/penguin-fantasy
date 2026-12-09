CREATE TABLE ice_hunt_choices (
  gw INTEGER NOT NULL,
  entry_id INTEGER NOT NULL,
  position TEXT NOT NULL CHECK (position IN ('gk', 'def', 'mid', 'fwd')),
  PRIMARY KEY (gw, entry_id)
);
