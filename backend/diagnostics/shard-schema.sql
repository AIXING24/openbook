CREATE TABLE diag_contexts(account TEXT NOT NULL,date TEXT NOT NULL,version TEXT NOT NULL,job TEXT NOT NULL,PRIMARY KEY(account,date));
CREATE TABLE diag_jobs(id TEXT PRIMARY KEY,account TEXT NOT NULL,date TEXT NOT NULL,version TEXT NOT NULL,metadata TEXT NOT NULL,expected INTEGER NOT NULL,expires_at REAL NOT NULL,phase TEXT NOT NULL DEFAULT 'closes',cursor INTEGER NOT NULL DEFAULT 0,token TEXT,result TEXT);
CREATE TABLE diag_closes(job TEXT NOT NULL,ordinal INTEGER NOT NULL,close_key TEXT NOT NULL,date TEXT,market TEXT,time TEXT,state TEXT NOT NULL DEFAULT 'new',timestamp REAL,PRIMARY KEY(job,ordinal),UNIQUE(job,close_key));
CREATE TABLE diag_inputs(job TEXT NOT NULL,ordinal INTEGER NOT NULL,payload TEXT NOT NULL,seen_tc TEXT,result TEXT,PRIMARY KEY(job,ordinal));
CREATE INDEX diag_seen ON diag_inputs(job,seen_tc,ordinal);
CREATE TABLE diag_uploads(job TEXT PRIMARY KEY,upload_key TEXT NOT NULL,header TEXT NOT NULL,sessions INTEGER NOT NULL,prices INTEGER NOT NULL,actions INTEGER NOT NULL,instruments INTEGER NOT NULL,accepted INTEGER NOT NULL DEFAULT 0,root TEXT NOT NULL DEFAULT '',expected_root TEXT NOT NULL);
CREATE UNIQUE INDEX diag_upload_key ON diag_uploads(upload_key);
CREATE TABLE diag_records(job TEXT NOT NULL,sequence INTEGER NOT NULL,kind TEXT NOT NULL,ordinal INTEGER NOT NULL,payload TEXT NOT NULL,tc TEXT,market TEXT,date TEXT,generic INTEGER NOT NULL,PRIMARY KEY(job,sequence),UNIQUE(job,kind,ordinal));
CREATE INDEX diag_record_match ON diag_records(job,kind,tc,market,date,ordinal);
