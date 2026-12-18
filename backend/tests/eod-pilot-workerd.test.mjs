import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runtime} from './runtime.mjs';
import {createPilot,start,end,target,previous} from '../diagnostics/eod-pilot-worker.mjs';
import {seedPilot} from '../diagnostics/eod-pilot-seed.mjs';

test('scheduled NVDA pilot retains the prior point through source failure and disagreement, then publishes once', async context => {
  const instance=await runtime();
  context.after(()=>instance.close());
  const DB=instance.db;
  await seedPilot((sql,params=[])=>DB.prepare(sql).bind(...params).run());
  let stamp=start;
  let calls=0;
  const summary={status:'OK',symbol:'NVDA',from:target,open:10,low:9,high:13,close:11};
  const history={status:'OK',ticker:'NVDA',adjusted:false,resultsCount:1,results:[{t:Date.parse('2026-12-17T02:00:00Z'),o:10,l:9,h:13,c:11}]};
  const source=async (_, options) => {
    assert.equal(options.redirect,'manual');
    calls++;
    if (calls===1) return new Response(null,{status:403});
    if (calls===2 || calls===4) return Response.json(summary);
    if (calls===3) return Response.json({...history,results:[{...history.results[0],c:12}]});
    assert.equal(calls,5);
    return Response.json(history);
  };
  const pilot=createPilot(source,()=>stamp);
  const env={DB,PILOT_START:String(start),PILOT_END:String(end),PILOT_INJECT_FAILURE:'1',PILOT_MODE:'isolated-nvda-eod',PILOT_TOKEN:'a'.repeat(64),MASSIVE_API_KEY:'mock-source-key-123'};
  const status=async () => {
    const response=await pilot.fetch(new Request('https://fixture.invalid/status',{headers:{authorization:'Bearer '+env.PILOT_TOKEN}}),env);
    assert.equal(response.status,200);
    return response.json();
  };
  const before=await status();
  assert.equal(before.dates[0].date,previous);
  assert.equal((await pilot.fetch(new Request('https://fixture.invalid/status'),env)).status,401);
  const tick=async () => {
    await pilot.scheduled({scheduledTime:stamp},env);
    stamp+=60000;
  };
  await pilot.scheduled({scheduledTime:start-60000},env);
  assert.equal(calls,0);
  await tick();
  await pilot.scheduled({scheduledTime:start},env);
  assert.equal(calls,0);
  for(let i=0;i<5;i++){
    await tick();
    assert.deepEqual(await status(),before);
  }
  for(let i=0;i<8;i++) await tick();
  assert.equal(calls,5);
  assert.deepEqual(await status(),{...before,dates:[...before.dates,{date:target,status:'confirmed'}]});
  assert.deepEqual((await DB.prepare('SELECT * FROM pilot_published').all()).results,[{date:target}]);
  const {results}=await DB.prepare("SELECT state FROM pilot_ticks WHERE kind<>'valuation' ORDER BY tick").all();
  assert.deepEqual(results.map(row=>row.state),['injected-source-failure','pending','summary-readable','pending-disagreement','summary-readable','close-agrees']);
  const checks=(await DB.prepare('SELECT readable,digest,target_confirmed FROM pilot_snapshot_checks ORDER BY tick').all()).results;
  assert.ok(checks.length>6);
  assert.ok(checks.every(check=>check.readable===1 && check.digest===before.priorDigest));
  assert.equal(checks.at(-1).target_confirmed,1);
  stamp=end;
  await tick();
  assert.equal(calls,5);
});

test('the US basket waits for the last ticker and publishes all three holdings once', async context => {
  const instance = await runtime();
  context.after(() => instance.close());
  const DB = instance.db;
  const tickers = ['NVDA', 'AAPL', 'MSFT'];
  await seedPilot((sql, params = []) => DB.prepare(sql).bind(...params).run(), tickers);
  let stamp = start;
  let failedMsft = false;
  const calls = [];
  const pilot = createPilot(async (url, options) => {
    assert.equal(options.redirect, 'manual');
    const segments = new URL(url).pathname.split('/');
    const summary = segments[2] === 'open-close';
    const ticker = segments[summary ? 3 : 4];
    calls.push(ticker + (summary ? ':summary' : ':history'));
    const close = 11 + tickers.indexOf(ticker);
    if (ticker === 'MSFT' && summary && !failedMsft) {
      failedMsft = true;
      return new Response(null, {status: 503});
    }
    return Response.json(summary
      ? {status: 'OK', symbol: ticker, from: target, open: 10, low: 9, high: 15, close}
      : {status: 'OK', ticker, adjusted: false, resultsCount: 1,
        results: [{t: Date.parse('2026-12-17T02:00:00Z'), o: 10, l: 9, h: 15, c: close}]});
  }, () => stamp);
  const env = {DB, PILOT_START: String(start), PILOT_END: String(end), PILOT_INJECT_FAILURE: '1',
    PILOT_MODE: 'isolated-nvda-eod', PILOT_TOKEN: 'a'.repeat(64), MASSIVE_API_KEY: 'mock-source-key-123'};
  const status = async () => {
    const response = await pilot.fetch(new Request('https://fixture.invalid/status', {
      headers: {authorization: 'Bearer ' + env.PILOT_TOKEN}
    }), env);
    assert.equal(response.status, 200);
    return response.json();
  };
  const prior = await status();
  const tick = async () => {
    await pilot.scheduled({scheduledTime: stamp}, env);
    stamp += 60000;
  };

  for (let index = 0; index < 8; index++) {
    await tick();
    assert.deepEqual(await status(), prior);
  }
  for (let index = 0; index < 9; index++) await tick();
  assert.deepEqual(calls, [
    'NVDA:summary', 'NVDA:history', 'AAPL:summary', 'AAPL:history',
    'MSFT:summary', 'MSFT:summary', 'MSFT:history'
  ]);
  assert.deepEqual(await status(), {...prior, dates: [...prior.dates, {date: target, status: 'confirmed'}]});
  assert.deepEqual((await DB.prepare('SELECT * FROM pilot_published').all()).results, [{date: target}]);
  const published = await DB.prepare("SELECT json_array_length(payload,'$.positions') AS positions FROM gt_daily WHERE date=?").bind(target).first();
  assert.equal(published.positions, tickers.length);
  const checks = (await DB.prepare('SELECT readable,digest,target_confirmed FROM pilot_snapshot_checks ORDER BY tick').all()).results;
  assert.ok(checks.every(check => check.readable === 1 && check.digest === prior.priorDigest));
  assert.deepEqual(checks.filter(check => check.target_confirmed), [checks.at(-1)]);
});
