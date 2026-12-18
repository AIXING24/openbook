import {account,instruments,target,previous} from './eod-pilot-worker.mjs';

export async function seedPilot(sql, tickers=['NVDA']) {
  await sql('CREATE TABLE pilot_state(id INTEGER PRIMARY KEY, stopped INTEGER)');
  await sql('INSERT INTO pilot_state VALUES(1,0)');
  await sql('CREATE TABLE pilot_quotes(ordinal INTEGER PRIMARY KEY,ticker TEXT UNIQUE,symbol TEXT UNIQUE,summary TEXT,ready INTEGER DEFAULT 0)');
  await sql('CREATE TABLE pilot_ticks(tick INTEGER PRIMARY KEY,ticker TEXT,kind TEXT,state TEXT,http INTEGER,observed_at INTEGER)');
  await sql('CREATE TABLE pilot_snapshot_checks(tick INTEGER PRIMARY KEY, observed_at INTEGER, readable INTEGER, digest TEXT, target_confirmed INTEGER)');
  await sql('CREATE TABLE pilot_published(date TEXT)');
  await sql('INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES(?,?,?,1)',[account,'pilot-generation','{}']);
  await sql("INSERT INTO gt_jobs(id,account,generation,date,revision,phase) VALUES('prior-job',?,?,?,1,'done')",[account,'pilot-generation',previous]);
  for (const [index,ticker] of tickers.entries()) {
    if (!Object.hasOwn(instruments,ticker)) throw new Error('Unapproved public ticker');
    const symbol=instruments[ticker];
    await sql('INSERT INTO pilot_quotes(ordinal,ticker,symbol) VALUES(?,?,?)',[index,ticker,symbol]);
    await sql("INSERT INTO gt_positions(job,tc,cur,payload) VALUES('prior-job',?,'USD',?)",[symbol,JSON.stringify({cur:'USD',shares:1,cost:100,avg:100,realized:0,dividend:0,purchases:100})]);
  }
  await sql("INSERT INTO gt_daily VALUES(?,?,1,'confirmed',?)",[account,previous,JSON.stringify({date:previous,source:'SYNTHETIC_PRIOR',positions:[]})]);
  await sql('INSERT INTO gt_rates VALUES(?,?)',[target,JSON.stringify({USDCNY:7})]);
  await sql("CREATE TRIGGER pilot_publication AFTER INSERT ON gt_daily BEGIN INSERT INTO pilot_published VALUES(NEW.date); END;");
  await sql("CREATE TRIGGER pilot_republication AFTER UPDATE ON gt_daily BEGIN INSERT INTO pilot_published VALUES(NEW.date); END;");
}
