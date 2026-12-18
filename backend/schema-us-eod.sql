-- Apply alongside schema.sql for the personal US end-of-day Worker.
CREATE TABLE IF NOT EXISTS gt_us_eod_target(
  account TEXT PRIMARY KEY,
  next_date TEXT NOT NULL,
  last_tick INTEGER,
  lease_until INTEGER NOT NULL DEFAULT 0
);

-- Keep an explicit row for every date, including closures. An absent row pauses catch-up.
-- fx_date is the same day or the explicitly selected prior ECB reference date.
CREATE TABLE IF NOT EXISTS gt_us_eod_calendar(
  date TEXT PRIMARY KEY,
  close_et TEXT CHECK(close_et IN ('13:00','16:00')),
  fx_date TEXT,
  CHECK((close_et IS NULL AND fx_date IS NULL) OR (close_et IS NOT NULL AND fx_date IS NOT NULL AND fx_date<=date))
);

CREATE TABLE IF NOT EXISTS gt_us_eod_instruments(
  tc TEXT PRIMARY KEY,
  ticker TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gt_us_eod_quotes(
  date TEXT NOT NULL,
  tc TEXT NOT NULL,
  ticker TEXT NOT NULL,
  summary TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(date,tc,ticker)
);
