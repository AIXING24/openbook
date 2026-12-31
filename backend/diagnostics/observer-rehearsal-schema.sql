CREATE TABLE rehearsal_window (
  id TEXT PRIMARY KEY,
  opens_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  expected_running INTEGER NOT NULL CHECK(expected_running IN (0,1)),
  previous_date TEXT NOT NULL
);
CREATE TABLE rehearsal_sessions (
  date TEXT PRIMARY KEY,
  fx_date TEXT NOT NULL,
  symbols TEXT NOT NULL
);
CREATE TABLE rehearsal_quotes (
  date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  PRIMARY KEY(date,symbol)
);
CREATE TABLE rehearsal_fx (
  date TEXT PRIMARY KEY,
  reference_date TEXT NOT NULL,
  verified_at INTEGER NOT NULL
);
CREATE TABLE rehearsal_checkpoint (date TEXT PRIMARY KEY);
CREATE TABLE rehearsal_snapshots (date TEXT PRIMARY KEY,payload TEXT NOT NULL);
CREATE TABLE rehearsal_publications (date TEXT NOT NULL);
CREATE INDEX rehearsal_publication_date ON rehearsal_publications(date);
CREATE TRIGGER rehearsal_publish AFTER INSERT ON rehearsal_snapshots
BEGIN INSERT INTO rehearsal_publications VALUES(NEW.date); END;
CREATE TRIGGER rehearsal_republish AFTER UPDATE ON rehearsal_snapshots
BEGIN INSERT INTO rehearsal_publications VALUES(NEW.date); END;
CREATE TABLE rehearsal_receipts (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  accepted_at INTEGER NOT NULL
);
