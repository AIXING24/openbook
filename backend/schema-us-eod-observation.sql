-- Install before the first observed publication. Counts start at installation.
CREATE TABLE IF NOT EXISTS gt_us_eod_publications (
  account TEXT NOT NULL,
  date TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count>=0),
  baseline_known INTEGER NOT NULL CHECK(baseline_known IN (0,1)),
  PRIMARY KEY(account,date)
);

CREATE TRIGGER IF NOT EXISTS gt_us_eod_audit_insert AFTER INSERT ON gt_daily
WHEN NEW.status='confirmed'
BEGIN
  INSERT INTO gt_us_eod_publications VALUES(NEW.account,NEW.date,1,1)
    ON CONFLICT(account,date) DO UPDATE SET count=count+1;
END;

CREATE TRIGGER IF NOT EXISTS gt_us_eod_audit_update AFTER UPDATE ON gt_daily
WHEN NEW.status='confirmed'
BEGIN
  INSERT INTO gt_us_eod_publications VALUES(NEW.account,NEW.date,1,0)
    ON CONFLICT(account,date) DO UPDATE SET count=count+1;
END;

CREATE TRIGGER IF NOT EXISTS gt_us_eod_audit_delete AFTER DELETE ON gt_daily
BEGIN
  INSERT OR IGNORE INTO gt_us_eod_publications VALUES(OLD.account,OLD.date,0,0);
END;
