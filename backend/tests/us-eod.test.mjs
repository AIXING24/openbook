import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {runtime} from './runtime.mjs';
import {runStageFaultTick, stageFaultSchema} from '../diagnostics/us-eod-stage-faults.mjs';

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

async function openFixture(context, outboundService, {previous = prior, firstDate, calendar}) {
  const instance = await runtime({
    scriptPath: fileURLToPath(new URL('./fixtures/us-eod-worker.mjs', import.meta.url)),
    bindings: {US_EOD_ACCOUNT: 'alice', US_EOD_ENABLED: '1', MASSIVE_API_KEY: 'synthetic-source-key'},
    outboundService
  });
  context.after(() => instance.close());
  const {db} = instance;
  await db.exec(readFileSync(new URL('../schema-us-eod.sql', import.meta.url), 'utf8').split('\n').filter(line => !line.startsWith('--')).join(' ').trim().split(';').filter(sql => sql.trim()).map(sql => sql.trim() + ';').join('\n'));
  const insert = (sql, ...values) => db.prepare(sql).bind(...values);
  await db.batch([
    insert("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES('alice','local-fixture','{}',1)"),
    insert("INSERT INTO gt_jobs(id,account,generation,date,revision,phase) VALUES('prior-job','alice','local-fixture',?,1,'done')", previous.date),
    insert("INSERT INTO gt_positions(job,tc,cur,payload) VALUES('prior-job',?,'USD',?)", tc,
      JSON.stringify({cur: 'USD', shares: 2, cost: 200, avg: 100, realized: 0, dividend: 0, purchases: 200})),
    insert("INSERT INTO gt_daily VALUES('alice',?,1,'confirmed',?)", previous.date, JSON.stringify(previous)),
    insert("INSERT INTO gt_us_eod_target(account,next_date) VALUES('alice',?)", firstDate),
    insert("INSERT INTO gt_us_eod_instruments VALUES(?,'NVDA')", tc),
    ...calendar.map(row => insert('INSERT INTO gt_us_eod_calendar VALUES(?,?,?)', ...row))
  ]);
  // Count inserts and overwrites alike. Equal payloads must not conceal a duplicate publication.
  await db.prepare('CREATE TABLE publication_audit(date TEXT)').run();
  await db.prepare('CREATE TRIGGER audit_insert AFTER INSERT ON gt_daily BEGIN INSERT INTO publication_audit VALUES(NEW.date); END').run();
  await db.prepare('CREATE TRIGGER audit_update AFTER UPDATE ON gt_daily BEGIN INSERT INTO publication_audit VALUES(NEW.date); END').run();
  const worker = await instance.mf.getWorker();
  return {
    db,
    tick: timestamp => worker.scheduled({scheduledTime: timestamp, cron: '* * * * *'}),
    history: async () => {
      const response = await instance.call('alice', '/history');
      assert.equal(response.status, 200);
      return response.body.points;
    },
    publications: async () => (await db.prepare('SELECT date FROM publication_audit ORDER BY rowid').all()).results
  };
}

test('personal US Cron catches up a missed session before the next one and publishes each snapshot once', async context => {
  const requests = [];
  let fxResponse = 'unavailable';
  let mismatchedClose = true;
  const {db, tick, history, publications} = await openFixture(context, request => {
    const url = new URL(request.url);
    if (url.hostname === 'data-api.ecb.europa.eu') {
      const date = url.searchParams.get('startPeriod');
      assert.equal(url.searchParams.get('endPeriod'), date);
      requests.push({date, source: 'fx'});
      if (date === missedFxDate && fxResponse === 'unavailable') return new Response(null, {status: 503});
      if (date === missedFxDate && fxResponse === 'wrong-date') return new Response(csv(missedDate));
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
  }, {
    firstDate: '2026-11-26',
    calendar: [['2026-11-26', null, null], [missedDate, '13:00', missedFxDate],
      ['2026-11-29', null, null], [nextDate, '16:00', nextDate]]
  });
  const oldPoint = {...prior, status: 'confirmed'};
  await tick(Date.parse('2026-11-26T21:00:00Z'));
  assert.equal((await db.prepare('SELECT next_date FROM gt_us_eod_target').first()).next_date, missedDate);
  assert.deepEqual(requests, []);
  assert.deepEqual(await publications(), []);
  for (let minute = 55; minute < 60; minute++) {
    await tick(Date.parse(`2026-11-27T17:${minute}:00Z`));
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await history(), [oldPoint]);

  // No scheduled events arrive from the half-day close through that evening's quote window.
  let time = Date.parse('2026-11-30T21:15:00Z');
  const tickMany = async count => {
    for (let index = 0; index < count; index++, time += 60000) await tick(time);
  };
  await tickMany(9);
  assert.ok(requests.some(request => request.source === 'fx' && request.date === missedFxDate));
  assert.ok(requests.every(request => request.date === missedDate || request.date === missedFxDate));
  assert.deepEqual(await history(), [oldPoint]);

  fxResponse = 'wrong-date';
  await tickMany(2);
  assert.ok(requests.every(request => request.source === 'fx' && request.date === missedFxDate));
  assert.deepEqual(await history(), [oldPoint]);

  fxResponse = 'ready';
  await tickMany(6);
  assert.ok(requests.some(request => request.source === 'history' && request.date === missedDate));
  assert.deepEqual(await history(), [oldPoint]);

  mismatchedClose = false;
  await tickMany(15);
  assert.deepEqual((await history()).map(point => point.date), [oldDate, missedDate]);
  assert.ok(requests.every(request => request.date !== nextDate));

  // The absence of a Saturday calendar row paused the cursor until the closure was supplied.
  await db.prepare("INSERT INTO gt_us_eod_calendar VALUES('2026-11-28',NULL,NULL)").run();
  await tickMany(25);
  assert.ok(requests.some(request => request.date === nextDate && request.source === 'fx'));
  assert.ok(requests.every(request => request.date !== nextDate || request.source === 'fx'));
  assert.deepEqual((await history()).map(point => point.date), [oldDate, missedDate]);
  time = Date.parse('2026-12-01T01:15:00Z');
  await tickMany(10);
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
  assert.deepEqual(await publications(), [{date: missedDate}, {date: nextDate}]);
});

const quoteWindows = [
  ['before spring switch', '2026-03-06', '16:00', '2026-03-06T21:00:00Z', '2026-03-07T01:15:00Z'],
  ['after spring switch', '2026-03-09', '16:00', '2026-03-09T20:00:00Z', '2026-03-10T00:15:00Z'],
  ['before autumn switch', '2026-10-30', '16:00', '2026-10-30T20:00:00Z', '2026-10-31T00:15:00Z'],
  ['after autumn switch', '2026-11-02', '16:00', '2026-11-02T21:00:00Z', '2026-11-03T01:15:00Z'],
  ['early close', missedDate, '13:00', '2026-11-27T18:00:00Z', '2026-11-28T01:15:00Z']
];

for (const [scenario, date, closeEt, closeUtc, quoteOpenUtc] of quoteWindows) {
  test(`personal US Cron waits for 20:15 ET and values at calendar close: ${scenario}`, async context => {
    const calls = [];
    const previous = {...prior, date: new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10)};
    const {tick, history, publications} = await openFixture(context, request => {
      const url = new URL(request.url);
      if (url.hostname === 'data-api.ecb.europa.eu') {
        assert.equal(url.searchParams.get('startPeriod'), date);
        assert.equal(url.searchParams.get('endPeriod'), date);
        calls.push('fx');
        return new Response(csv(date));
      }
      assert.equal(url.hostname, 'api.massive.com');
      assert.equal(url.pathname.split('/').at(-1), date);
      if (url.pathname.startsWith('/v1/open-close/')) {
        calls.push('summary');
        return Response.json({status: 'OK', symbol: 'NVDA', from: date, open: 115, low: 100, high: 140, close: 120});
      }
      calls.push('history');
      return Response.json({status: 'OK', ticker: 'NVDA', adjusted: false, resultsCount: 1,
        results: [{t: Date.parse(date + 'T05:00:00Z'), o: 115, l: 100, h: 140, c: 120}]});
    }, {previous, firstDate: date, calendar: [[date, closeEt, date]]});
    const start = Date.parse(quoteOpenUtc);
    await tick(Date.parse(closeUtc) - 1);
    assert.deepEqual(calls, []);
    for (const minutes of [4, 3, 2, 1]) await tick(start - minutes * 60000);
    await tick(start - 1);
    assert.deepEqual(calls, ['fx']);
    const oldPoint = {...previous, status: 'confirmed'};
    assert.deepEqual(await history(), [oldPoint]);
    assert.deepEqual(await publications(), []);

    await tick(start);
    assert.deepEqual(calls, ['fx', 'summary']);
    assert.deepEqual(await history(), [oldPoint]);
    for (let minute = 1; minute <= 8; minute++) await tick(start + minute * 60000);
    assert.deepEqual(calls, ['fx', 'summary', 'history']);
    const [before, published] = await history();
    assert.deepEqual(before, oldPoint);
    assert.equal(published.date, date);
    assert.equal(published.capturedAt, Date.parse(closeUtc));
    assert.equal(published.positions[0].quoteAt, Date.parse(closeUtc));
    assert.equal(published.fxAsOfDate, date);
    assert.deepEqual(await publications(), [{date}]);
  });
}

test('stage faults trigger with a 27-second Cron offset, resume from the summary, and publish once per day', async context => {
  const previous = {...prior, date: '2026-12-16'};
  const dates = ['2026-12-17', '2026-12-18', '2026-12-21'];
  const {db, history, publications} = await openFixture(context, () => {
    throw Error('Unexpected outbound request');
  }, {
    previous, firstDate: dates[0],
    calendar: [...dates.map(date => [date, '16:00', date]), ['2026-12-19', null, null], ['2026-12-20', null, null]]
  });
  await db.prepare(stageFaultSchema).run();
  const env = {DB: db, VALIDATION_MODE: 'mock-only', PILOT_STAGE_FAULTS: 'isolated-synthetic-only',
    US_EOD_ACCOUNT: 'alice', US_EOD_ENABLED: '1', MASSIVE_API_KEY: 'synthetic-source-key'};
  const fetchFixture = input => {
    const url = new URL(input);
    if (url.hostname === 'data-api.ecb.europa.eu') {
      return new Response(csv(url.searchParams.get('startPeriod')));
    }
    assert.equal(url.hostname, 'api.massive.com');
    const date = url.pathname.split('/').at(-1);
    assert.ok(dates.includes(date));
    return url.pathname.startsWith('/v1/open-close/')
      ? Response.json({status: 'OK', symbol: 'NVDA', from: date, open: 115, low: 100, high: 140, close: 120})
      : Response.json({status: 'OK', ticker: 'NVDA', adjusted: false, resultsCount: 1,
        results: [{t: Date.parse(date + 'T02:00:00Z'), o: 115, l: 100, h: 140, c: 120}]});
  };
  const minute = 60_000;
  // The first slot is absent. All delivered ticks have the observed platform offset.
  const first = Date.parse('2026-12-22T03:01:27Z');
  const controller = timestamp => ({scheduledTime: timestamp, cron: '* * * * *'});
  const dependencies = timestamp => ({clock: () => timestamp + 250, fetchFixture});
  const tick = timestamp => runStageFaultTick(controller(timestamp), env, dependencies(timestamp));
  await assert.rejects(runStageFaultTick(controller(first), {...env, PILOT_STAGE_FAULTS: undefined},
    dependencies(first)), /Isolated US end-of-day fault rehearsal required/);

  const oldPoint = {...previous, status: 'confirmed'};
  const skipped = {result: {status: 'injected'}, fault: 'skipped'};
  assert.deepEqual(await tick(first), skipped);
  assert.deepEqual(await tick(first), skipped);
  assert.equal((await db.prepare("SELECT last_tick FROM gt_us_eod_target WHERE account='alice'").first()).last_tick, null);
  assert.deepEqual(await history(), [oldPoint]);

  const runs = [];
  for (let n = 1; n <= 42; n++) {
    const timestamp = first + n * minute;
    runs.push({timestamp, ...await tick(timestamp)});
    assert.deepEqual((await history())[0], oldPoint);
  }
  const fxFailure = runs.findIndex(run => run.fault === 'fx-unavailable');
  assert.deepEqual(runs[fxFailure].result, {status: 'pending', reason: 'fx'});
  assert.equal(runs[fxFailure + 1].result.phase, 'fx');
  const abandoned = runs.findIndex(run => run.fault === 'abandoned-lease');
  assert.equal(runs[abandoned].result.phase, 'quote-summary');
  assert.deepEqual(runs[abandoned + 1].result, {status: 'idle'});
  assert.equal(runs[abandoned + 2].result.phase, 'quote-confirmed');
  assert.equal(runs[abandoned + 2].timestamp - runs[abandoned].timestamp, 2 * minute);

  const faultCounts = await db.prepare('SELECT kind,count(*) AS n FROM eod_stage_faults GROUP BY kind ORDER BY kind').all();
  assert.deepEqual(faultCounts.results, [
    {kind: 'abandoned-lease', n: 1}, {kind: 'fx-unavailable', n: 1},
    {kind: 'skipped', n: 1}, {kind: 'source-unavailable', n: 3}
  ]);
  const points = await history();
  assert.deepEqual(points.map(point => point.date), [previous.date, ...dates]);
  assert.ok(points.slice(1).every(point => point.positions[0].px === 120));
  assert.deepEqual(await tick(first), skipped);
  assert.deepEqual(await history(), points);
  assert.deepEqual(await publications(), dates.map(date => ({date})));
});
