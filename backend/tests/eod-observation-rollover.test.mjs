import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import evidenceWorker from '../ops/eod-evidence-worker.mjs';
import {productionEvidenceSource} from '../ops/eod-production-sources.mjs';
import {observerCollector} from '../ops/observer-evidence.mjs';
import {runtime} from './runtime.mjs';

const minute=60_000;
const migration=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')
  .split('\n').filter(line=>line.trim()&&!line.startsWith('--')).join(' ');

test('approved window rollover preserves a pending day and rejects mixed evidence across the autumn time change',async context=>{
  const instance=await runtime();
  context.after(()=>instance.close());
  const {db}=instance;
  for(const file of ['schema-us-eod.sql','schema-us-eod-observation.sql'])await db.exec(migration(file));
  const friday='2026-10-30',saturday='2026-10-31',monday='2026-11-02',prior='2026-10-29';
  const friOpen=Date.parse('2026-10-31T00:15:00Z'),monOpen=Date.parse('2026-11-03T01:15:00Z');
  await db.batch([
    db.prepare("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES('alice','synthetic','{}',1)"),
    db.prepare("INSERT INTO gt_us_eod_target(account,next_date) VALUES('alice',?)").bind(friday),
    db.prepare(`INSERT INTO gt_us_eod_calendar VALUES
      (?,'16:00',?),(?,NULL,NULL),('2026-11-01',NULL,NULL),(?,'16:00',?)`).bind(friday,friday,saturday,monday,monday),
  ]);
  const scoped=(startDate,endDate,previousDate)=>({
    EOD_OBSERVER_SCOPE:JSON.stringify({account:'alice',startDate,endDate,previousDate}),
    EOD_OBSERVER_EXPECTED_RUNNING:'1',EOD_LOG_ACCOUNT:'a'.repeat(32),EOD_LOG_WORKER:'synthetic-us-eod',
    EOD_LOG_READ_TOKEN:'synthetic-logs',GAINTRACE_EVIDENCE_SOURCE_TOKEN:'synthetic-source',OBSERVATION_DB:db,
  });
  const first=scoped(friday,friday,prior);
  const overlapping=scoped(friday,monday,prior);
  const next=scoped(saturday,monday,friday);
  let now=friOpen+5*minute;
  const windowsQueried=[];
  const source=productionEvidenceSource({clock:()=>now,async fetchLogs(_url,options){
    const parameters=JSON.parse(options.body);
    const {from,to}=parameters.timeframe;
    windowsQueried.push({from,to});
    return Response.json({success:true,result:{run:{status:'COMPLETED'},events:{count:1,events:[{
      timestamp:from+minute,$metadata:{requestId:'scheduled',service:'synthetic-us-eod'},
      $workers:{eventType:'scheduled',outcome:'ok'},
    }]}}});
  }});
  const sourceUrl='https://evidence-source.internal';
  const request=(env,path)=>source.fetch(new Request(sourceUrl+path,{headers:{authorization:'Bearer synthetic-source'}}),env);
  const initial=await (await request(first,'/window')).json();
  assert.equal(initial.windowOpenAt,friOpen);
  assert.deepEqual(initial.sessions.map(row=>row.date),[friday]);
  assert.equal((await request(first,'/deliveries?window='+initial.windowId)).status,200);
  const initialHealth=await (await request(first,'/health?window='+initial.windowId)).json();
  assert.equal(initialHealth.days[0].pending,true);

  now=monOpen+5*minute;
  assert.equal((await request(first,'/deliveries?window='+initial.windowId)).status,503,'Expired telemetry cannot look like zero deliveries');
  assert.equal((await request(next,'/window')).status,503,'Rotating past an unresolved checkpoint must stop');
  const overlap=await (await request(overlapping,'/window')).json();
  assert.deepEqual(overlap.sessions.map(row=>row.date),[friday,monday]);
  assert.equal(overlap.windowOpenAt,monOpen);
  const carried=await (await request(overlapping,'/health?window='+overlap.windowId)).json();
  assert.deepEqual(carried.days.map(row=>row.pending),[true,true]);

  await db.batch([
    db.prepare("INSERT INTO gt_daily VALUES('alice',?,1,'confirmed',?)").bind(friday,JSON.stringify({date:friday})),
    db.prepare("UPDATE gt_us_eod_target SET next_date=? WHERE account='alice'").bind(monday),
  ]);
  const rotated=await (await request(next,'/window')).json();
  assert.notEqual(rotated.windowId,initial.windowId);
  assert.notEqual(rotated.windowId,overlap.windowId);
  assert.equal(rotated.windowOpenAt,monOpen);
  assert.deepEqual(rotated.sessions.map(row=>row.date),[monday]);
  for(const route of ['/deliveries','/readiness','/health']){
    assert.equal((await request(next,route+'?window='+initial.windowId)).status,409);
  }
  assert.equal((await request(next,'/deliveries?window='+rotated.windowId)).status,200);
  assert.deepEqual(windowsQueried,[
    {from:friOpen,to:friOpen+4*minute},{from:monOpen,to:monOpen+4*minute},
  ]);
  const rotatedHealth=await (await request(next,'/health?window='+rotated.windowId)).json();
  assert.deepEqual(rotatedHealth.previous,{date:friday,readable:true});
  assert.deepEqual(rotatedHealth.days,[{date:monday,pending:true,readable:false,publicationCount:0}]);

  const service=env=>({fetch:(url,options)=>source.fetch(new Request(url,options),env)});
  const privateEnv=env=>({GAINTRACE_OBSERVER_READ_TOKEN:'synthetic-observer',GAINTRACE_EVIDENCE_SOURCE_TOKEN:'synthetic-source',
    WINDOW_SOURCE:service(env),CRON_SOURCE:service(env),MARKET_SOURCE:service(env),LEDGER_SOURCE:service(env)});
  let mixWindows=true;
  const evidence='https://observer-evidence.internal';
  const collect=observerCollector({deliveryLogUrl:evidence+'/cron',marketReadinessUrl:evidence+'/market',
    ledgerHealthUrl:evidence+'/ledger',maxEvidenceAgeMs:120_000},'synthetic-observer',{
    clock:()=>now,fetcher:(url,options)=>evidenceWorker.fetch(new Request(url,options),
      privateEnv(mixWindows&&url.endsWith('/market')?overlapping:next)),
  });
  await assert.rejects(collect,/stale or inconsistent/);
  mixWindows=false;
  assert.equal((await collect()).backlogDays,1);
});

test('audit migration preserves old rows, stays idempotent and keeps uncertain publication baselines visible as unknown',async context=>{
  const instance=await runtime();
  context.after(()=>instance.close());
  const {db}=instance;
  await db.exec(migration('schema-us-eod.sql'));
  const oldDate='2026-11-24',newDate='2026-11-25',reinserted='2026-11-23';
  const publish=(account,date)=>db.prepare(`INSERT INTO gt_daily VALUES(?,?,1,'confirmed',?)
    ON CONFLICT(account,date) DO UPDATE SET status='confirmed',payload=excluded.payload`)
    .bind(account,date,JSON.stringify({date,owner:account,synthetic:true}));
  const oldRows=()=>db.prepare('SELECT * FROM gt_daily ORDER BY account,date').all().then(result=>result.results);
  await db.batch([
    db.prepare("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES('alice','synthetic','{}',1)"),
    db.prepare("INSERT INTO gt_us_eod_target(account,next_date) VALUES('alice',?)").bind(newDate),
    db.prepare("INSERT INTO gt_us_eod_calendar VALUES(?,'16:00',?)").bind(oldDate,oldDate),
    publish('alice',oldDate),publish('alice',reinserted),publish('bob',oldDate),
  ]);
  const original=await oldRows();
  const apply=()=>db.exec(migration('schema-us-eod-observation.sql'));
  const audit=(account,date)=>db.prepare('SELECT count,baseline_known FROM gt_us_eod_publications WHERE account=? AND date=?')
    .bind(account,date).first();
  await apply();
  await apply();
  assert.deepEqual(await oldRows(),original);
  assert.equal(await audit('alice',oldDate),null);
  assert.equal(await audit('bob',oldDate),null);
  await publish('alice',newDate).run();
  assert.deepEqual(await audit('alice',newDate),{count:1,baseline_known:1});
  await apply();
  assert.deepEqual(await audit('alice',newDate),{count:1,baseline_known:1});
  await publish('alice',newDate).run();
  assert.deepEqual(await audit('alice',newDate),{count:2,baseline_known:1});
  await db.prepare("UPDATE gt_daily SET status='invalidated' WHERE account='alice' AND date=?").bind(newDate).run();
  assert.deepEqual(await audit('alice',newDate),{count:2,baseline_known:1});
  await assert.rejects(db.batch([publish('alice',newDate),db.prepare('UPDATE gt_daily SET status=NULL WHERE date=?').bind(newDate)]));
  assert.deepEqual(await audit('alice',newDate),{count:2,baseline_known:1});
  assert.equal((await db.prepare('SELECT status FROM gt_daily WHERE account=? AND date=?').bind('alice',newDate).first()).status,'invalidated');
  await publish('alice',oldDate).run();
  assert.deepEqual(await audit('alice',oldDate),{count:1,baseline_known:0});
  assert.equal(await audit('bob',oldDate),null);
  await db.prepare("DELETE FROM gt_daily WHERE account='alice' AND date=?").bind(reinserted).run();
  await publish('alice',reinserted).run();
  assert.deepEqual(await audit('alice',reinserted),{count:1,baseline_known:0});

  const oldWindow=productionEvidenceSource({clock:()=>Date.parse('2026-11-25T01:35:00Z')});
  const env={OBSERVATION_DB:db,GAINTRACE_EVIDENCE_SOURCE_TOKEN:'synthetic-source',EOD_OBSERVER_EXPECTED_RUNNING:'0',
    EOD_OBSERVER_SCOPE:JSON.stringify({account:'alice',startDate:oldDate,endDate:oldDate,previousDate:reinserted})};
  const get=path=>oldWindow.fetch(new Request('https://evidence-source.internal'+path,{
    headers:{authorization:'Bearer synthetic-source'},
  }),env);
  const window=await (await get('/window')).json();
  assert.equal((await get('/health?window='+window.windowId)).status,503,'A rewritten old snapshot cannot be claimed as a single publication');
  const history=await instance.call('alice','/history');
  assert.equal(history.status,200);
  assert.ok(history.body.points.some(point=>point.date===oldDate&&point.status==='confirmed'));
});
