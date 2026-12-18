import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {runtime} from './runtime.mjs';

const oldDate = '2026-11-25';
const missedDate = '2026-11-27';
const nextDate = '2026-11-30';
const missedFxDate = '2026-11-26';
const tc = 'us100002';
const prior = {date: oldDate, source: 'LEGACY_TEST', positions: [{tc, shares: 2, px: 110}]};
const csv = date => [
  'KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS',
  ...Object.entries({USD: 1.25, CNY: date === missedFxDate ? 8.75 : 9, HKD: 9.75})
    .map(([currency, rate]) => `EXR.D.${currency}.EUR.SP00.A,D,${currency},EUR,SP00,A,${date},${rate},A`)
].join('\n');

test('personal US Cron catches up a missed session before the next one and publishes each snapshot once', async context => {
  const requests = [];
  let missingFx = true;
  let mismatchedClose = true;
  const instance = await runtime({
    scriptPath: fileURLToPath(new URL('./fixtures/us-eod-worker.mjs', import.meta.url)),
    bindings: {US_EOD_ACCOUNT: 'alice', US_EOD_ENABLED: '1', MASSIVE_API_KEY: 'synthetic-source-key'},
    outboundService: request => {
      const url = new URL(request.url);
      if (url.hostname === 'data-api.ecb.europa.eu') {
        const date = url.searchParams.get('startPeriod');
        assert.equal(url.searchParams.get('endPeriod'), date);
        requests.push({date, source: 'fx'});
        if (date === missedFxDate && missingFx) return new Response(null, {status: 503});
        return new Response(csv(date));
      }
      assert.equal(url.hostname, 'api.massive.com');
      assert.equal(request.headers.get('authorization'), 'Bearer synthetic-source-key');
      assert.equal(url.searchParams.get('adjusted'), 'false');
      const path = url.pathname.split('/');
      const summary = path[2] === 'open-close';
      const ticker = path[summary ? 3 : 4];
      const date = path.at(-1);
      assert.equal(ticker, 'NVDA');
      assert.ok([missedDate, nextDate].includes(date));
      requests.push({date, source: summary ? 'summary' : 'history'});
      const close = date === missedDate ? 120 : 130;
      const dailyClose = date === missedDate && mismatchedClose ? 121 : close;
      return Response.json(summary
        ? {status: 'OK', symbol: ticker, from: date, open: 115, low: 100, high: 140, close}
        : {status: 'OK', ticker, adjusted: false, resultsCount: 1,
          results: [{t: Date.parse(date + 'T05:00:00Z'), o: 115, l: 100, h: 140, c: dailyClose}]});
    }
  });
  context.after(() => instance.close());
  const db = instance.db;
  await db.exec(readFileSync(new URL('../schema-us-eod.sql', import.meta.url), 'utf8').split('\n').filter(line => !line.startsWith('--')).join(' ').trim().split(';').filter(sql => sql.trim()).map(sql => sql.trim() + ';').join('\n'));
  const insert = (sql, ...values) => db.prepare(sql).bind(...values);
  await db.batch([
    insert("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES('alice','local-fixture','{}',1)"),
    insert("INSERT INTO gt_jobs(id,account,generation,date,revision,phase) VALUES('prior-job','alice','local-fixture',?,1,'done')", oldDate),
    insert("INSERT INTO gt_positions(job,tc,cur,payload) VALUES('prior-job',?,'USD',?)", tc,
      JSON.stringify({cur: 'USD', shares: 2, cost: 200, avg: 100, realized: 0, dividend: 0, purchases: 200})),
    insert("INSERT INTO gt_daily VALUES('alice',?,1,'confirmed',?)", oldDate, JSON.stringify(prior)),
    insert("INSERT INTO gt_us_eod_target(account,next_date) VALUES('alice','2026-11-26')"),
    insert("INSERT INTO gt_us_eod_instruments VALUES(?,'NVDA')", tc),
    insert("INSERT INTO gt_us_eod_calendar VALUES('2026-11-26',NULL,NULL),(?,'13:00',?),('2026-11-29',NULL,NULL),(?,'16:00',?)",
      missedDate, missedFxDate, nextDate, nextDate)
  ]);
  // D1 records insert/update events so an overwrite of identical data still fails the test.
  await db.prepare('CREATE TABLE publication_audit(date TEXT)').run();
  await db.prepare('CREATE TRIGGER audit_insert AFTER INSERT ON gt_daily BEGIN INSERT INTO publication_audit VALUES(NEW.date); END').run();
  await db.prepare('CREATE TRIGGER audit_update AFTER UPDATE ON gt_daily BEGIN INSERT INTO publication_audit VALUES(NEW.date); END').run();

  const worker = await instance.mf.getWorker();
  const tick = timestamp => worker.scheduled({scheduledTime: timestamp, cron: '* * * * *'});
  const history = async () => {
    const response = await instance.call('alice', '/history');
    assert.equal(response.status, 200);
    return response.body.points;
  };
  const oldPoint = {...prior, status: 'confirmed'};
  for (let minute = 55; minute < 60; minute++) {
    await tick(Date.parse(`2026-11-27T17:${minute}:00Z`));
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await history(), [oldPoint]);

  // No scheduled event arrives throughout the missed session.
  let time = Date.parse('2026-11-30T21:15:00Z');
  const tickMany = async count => {
    for (let index = 0; index < count; index++, time += 60000) await tick(time);
  };
  await tickMany(9);
  assert.ok(requests.some(request => request.source === 'fx' && request.date === missedFxDate));
  assert.ok(requests.every(request => request.date === missedDate || request.date === missedFxDate));
  assert.deepEqual(await history(), [oldPoint]);

  missingFx = false;
  await tickMany(6);
  assert.ok(requests.some(request => request.source === 'history' && request.date === missedDate));
  assert.deepEqual(await history(), [oldPoint]);

  mismatchedClose = false;
  await tickMany(15);
  assert.deepEqual((await history()).map(point => point.date), [oldDate, missedDate]);
  assert.ok(requests.every(request => request.date !== nextDate));

  // The absence of a Saturday calendar row paused the cursor until the closure was supplied.
  await insert("INSERT INTO gt_us_eod_calendar VALUES('2026-11-28',NULL,NULL)").run();
  await tickMany(25);
  const after = await history();
  assert.deepEqual(after.map(point => point.date), [oldDate, missedDate, nextDate]);
  assert.deepEqual(after[0], oldPoint);
  assert.equal(after[1].rates.USD, 7);
  assert.equal(after[2].rates.USD, 7.2);
  assert.equal(after[1].positions[0].px, 120);
  assert.equal(after[2].positions[0].px, 130);
  assert.equal(after[1].positions[0].quoteAt, Date.parse('2026-11-27T18:00:00Z'));
  assert.equal(after[2].positions[0].quoteAt, Date.parse('2026-11-30T21:00:00Z'));
  assert.equal(after[1].source, 'MASSIVE_ECB_CONFIRMED_CLOSE');
  assert.equal(after[1].fxAsOfDate, missedFxDate);

  await tick(time);
  await tick(time);
  await tickMany(4);
  assert.deepEqual(await history(), after);
  assert.deepEqual((await db.prepare('SELECT date FROM publication_audit ORDER BY rowid').all()).results,
    [{date: missedDate}, {date: nextDate}]);
});
