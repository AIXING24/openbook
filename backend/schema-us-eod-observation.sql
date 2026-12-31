-- Install before the first observed publication. Counts start at installation.
CREATE TABLE IF NOT EXISTS gt_us_eod_publications (
  account TEXT NOT NULL,
  date TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(account,date)
);

CREATE TRIGGER IF NOT EXISTS gt_us_eod_audit_insert AFTER INSERT ON gt_daily
WHEN NEW.status='confirmed'
BEGIN
  INSERT INTO gt_us_eod_publications VALUES(NEW.account,NEW.date,1)
    ON CONFLICT(account,date) DO UPDATE SET count=count+1;
END;

CREATE TRIGGER IF NOT EXISTS gt_us_eod_audit_update AFTER UPDATE ON gt_daily
WHEN NEW.status='confirmed'
BEGIN
  INSERT INTO gt_us_eod_publications VALUES(NEW.account,NEW.date,1)
    ON CONFLICT(account,date) DO UPDATE SET count=count+1;
END;
