import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import evidenceWorker from '../ops/eod-evidence-worker.mjs';
import {evaluateEodHealth} from '../ops/eod-health.mjs';
import {productionEvidenceSource} from '../ops/eod-production-sources.mjs';
import {observerCollector} from '../ops/observer-evidence.mjs';
import {runUsEodTick} from '../us-eod-worker.mjs';
import {runtime} from './runtime.mjs';

test('production observation reads scoped account evidence through all three private bindings',async context=>{
  const instance=await runtime();
  context.after(()=>instance.close());
  const {db}=instance;
  for(const name of ['schema-us-eod.sql','schema-us-eod-observation.sql']){
    await db.exec(readFileSync(new URL('../'+name,import.meta.url),'utf8').split('\n')
      .filter(line=>line.trim()&&!line.startsWith('--')).join(' '));
  }
  const previous='2026-11-25',date='2026-11-27',fxDate='2026-11-26',tc='us100001';
  const old={date:previous,marker:'synthetic-private-history'};
  await db.batch([
    db.prepare("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES ('alice','owner-generation','{}',1),('bob','other-generation','{}',1)"),
    db.prepare("INSERT INTO gt_us_eod_target(account,next_date) VALUES('alice',?),('bob',?)").bind(date,date),
    db.prepare("INSERT INTO gt_us_eod_calendar VALUES (?,NULL,NULL),(?,'13:00',?)").bind('2026-11-26',date,fxDate),
    db.prepare("INSERT INTO gt_jobs(id,account,generation,date,revision,phase) VALUES('prior','alice','owner-generation',?,1,'done')").bind(previous),
    db.prepare("INSERT INTO gt_positions(job,tc,cur,payload) VALUES('prior',?,'USD',?)").bind(tc,
      JSON.stringify({cur:'USD',shares:2,cost:200,avg:100,realized:0,dividend:0,purchases:200})),
    db.prepare("INSERT INTO gt_daily VALUES('alice',?,1,'confirmed',?),('bob',?,1,'confirmed',?)")
      .bind(previous,JSON.stringify(old),date,JSON.stringify({date,marker:'other-owner'})),
    db.prepare("INSERT INTO gt_us_eod_instruments VALUES(?,'NVDA')").bind(tc),
  ]);
  const opened=Date.parse('2026-11-28T01:15:00Z'),minute=60_000;
  const cfAccount='a'.repeat(32),cfWorker='synthetic-eod-billing-free',sourceToken='synthetic-internal',observerToken='synthetic-observer';
  let now=opened+16*minute,deliveries=[],httpStatus=200;
  const source=productionEvidenceSource({clock:()=>now,async fetchLogs(url,options){
    assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+cfAccount+'/workers/observability/telemetry/query');
    assert.equal(options.redirect,'manual');
    assert.equal(options.headers.authorization,'Bearer synthetic-observability-read');
    const query=JSON.parse(options.body);
    assert.deepEqual(query.parameters.filters.map(x=>x.value),[cfWorker,'scheduled']);
    assert.deepEqual(query.timeframe,{from:opened,to:now-minute});
    assert.equal(query.dry,true);
    return Response.json({success:true,result:{run:{status:'COMPLETED'},events:{count:deliveries.length,events:deliveries}}},{status:httpStatus});
  }});
  const env={
    EOD_OBSERVER_SCOPE:JSON.stringify({account:'alice',startDate:'2026-11-26',endDate:date,previousDate:previous}),
    EOD_OBSERVER_EXPECTED_RUNNING:'1',EOD_LOG_ACCOUNT:cfAccount,EOD_LOG_WORKER:cfWorker,EOD_LOG_READ_TOKEN:'synthetic-observability-read',
    GAINTRACE_EVIDENCE_SOURCE_TOKEN:sourceToken,
    OBSERVATION_DB:{prepare(sql){assert.match(sql,/^\s*(?:SELECT|WITH)\b/);return db.prepare(sql);}},
  };
  const service={fetch:(url,options)=>source.fetch(new Request(url,options),env)};
  const bindings={GAINTRACE_OBSERVER_READ_TOKEN:observerToken,GAINTRACE_EVIDENCE_SOURCE_TOKEN:sourceToken,
    WINDOW_SOURCE:service,CRON_SOURCE:service,MARKET_SOURCE:service,LEDGER_SOURCE:service};
  const origin='https://observer-evidence.internal';
  const collect=observerCollector({deliveryLogUrl:origin+'/cron',marketReadinessUrl:origin+'/market',
    ledgerHealthUrl:origin+'/ledger',maxEvidenceAgeMs:120_000},observerToken,{
    clock:()=>now,fetcher:(url,options)=>evidenceWorker.fetch(new Request(url,options),bindings),
  });
  const sourceRequest=(path,method='GET',authorized=true)=>service.fetch('https://evidence-source.internal'+path,
    {method,headers:authorized?{authorization:'Bearer '+sourceToken}:{}});
  assert.equal((await sourceRequest('/window','GET',false)).status,401);
  assert.equal((await sourceRequest('/window','POST')).status,405);
  assert.equal((await sourceRequest('/window?account=bob')).status,400);
  assert.equal((await sourceRequest('/health?window=wrong')).status,409);
  assert.equal((await evidenceWorker.fetch(new Request(origin+'/ledger'),bindings)).status,401);

  const initial=await collect();
  assert.equal(initial.windowOpenAt,opened);
  assert.equal(initial.previousReadable,true);
  assert.equal(initial.newSnapshotReadable,false);
  assert.deepEqual(initial.publicationCounts,[0]);
  assert.deepEqual(evaluateEodHealth(initial).issues.map(x=>x.code),['cron-delivery-missing','quote-or-fx-late']);
  httpStatus=403;
  await assert.rejects(collect,/endpoint failed/);
  httpStatus=200;

  const fxCsv=['KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS',
    ...Object.entries({USD:1.25,CNY:8.75,HKD:9.75}).map(([cur,rate])=>
      `EXR.D.${cur}.EUR.SP00.A,D,${cur},EUR,SP00,A,${fxDate},${rate},A`)].join('\n');
  const business={DB:db,US_EOD_ACCOUNT:'alice',US_EOD_ENABLED:'1',MASSIVE_API_KEY:'synthetic-source-key'};
  const steps=new Map();
  let mismatched=true;
  const fetchSource=async input=>{
    const url=new URL(input);
    if(url.hostname==='data-api.ecb.europa.eu'){
      assert.equal(url.searchParams.get('startPeriod'),fxDate);
      return new Response(fxCsv);
    }
    assert.equal(url.hostname,'api.massive.com');
    assert.ok(url.pathname.endsWith(date));
    const summary=url.pathname.startsWith('/v1/open-close/');
    return Response.json(summary
      ? {status:'OK',symbol:'NVDA',from:date,open:115,low:100,high:140,close:120}
      : {status:'OK',ticker:'NVDA',adjusted:false,resultsCount:1,
        results:[{t:Date.parse(date+'T05:00:00Z'),o:115,l:100,h:140,c:mismatched?121:120}]});
  };
  let lastTick;
  const tick=async()=>{
    const scheduledTime=now;
    const result=await runUsEodTick({scheduledTime},business,{now,fetchSource,clock:()=>now+250});
    lastTick=now;
    now+=minute;
    if(result.phase)steps.set(result.phase,scheduledTime+250);
    return result;
  };
  for(let n=0;n<8;n++)await tick();
  assert.equal((await collect()).inputsReadyAt,null,'Mismatched summary and day bar must not be ready');
  const rate=await db.prepare("SELECT json_extract(payload,'$.verifiedAt') verifiedAt FROM gt_rates WHERE date=?").bind(date).first();
  assert.equal(rate.verifiedAt,steps.get('fx'));
  mismatched=false;
  const resumedAt=opened+8*minute;
  assert.ok(lastTick>resumedAt);
  deliveries=[resumedAt,lastTick].map((timestamp,index)=>({timestamp,
    $metadata:{service:cfWorker,requestId:String(index)},$workers:{eventType:'scheduled',outcome:'ok'}}));
  for(let n=0;n<12;n++)await tick();
  deliveries[1].timestamp=lastTick;
  const ready=await collect();
  assert.equal(ready.inputsReadyAt,steps.get('quote-confirmed'));
  assert.equal(ready.cronResumedAt,lastTick);
  assert.deepEqual(ready.publicationCounts,[1]);
  assert.equal(ready.previousReadable,true);
  assert.equal(ready.newSnapshotReadable,true);
  assert.equal(ready.backlogDays,0);
  assert.deepEqual(evaluateEodHealth(ready).issues,[]);
  assert.deepEqual((await instance.call('alice','/history')).body.points[0],{...old,status:'confirmed'});
  assert.deepEqual((await instance.call('bob','/history')).body.points,[{date,marker:'other-owner',status:'confirmed'}]);

  await db.prepare("UPDATE gt_rates SET payload=json_set(payload,'$.asOfDate',?) WHERE date=?").bind(previous,date).run();
  assert.equal((await collect()).inputsReadyAt,null);
  await db.prepare("UPDATE gt_rates SET payload=json_set(payload,'$.asOfDate',?) WHERE date=?").bind(fxDate,date).run();
  await db.prepare("UPDATE gt_daily SET payload=payload WHERE account='alice' AND date=?").bind(date).run();
  assert.deepEqual((await collect()).publicationCounts,[2]);
  assert.ok(evaluateEodHealth(await collect()).issues.some(issue=>issue.code==='duplicate-publication'));
  await db.prepare("DELETE FROM gt_us_eod_publications WHERE account='alice' AND date=?").bind(date).run();
  await assert.rejects(collect,/endpoint failed/,'Pre-audit history must not be counted as a single publication');
  await db.prepare("DELETE FROM gt_us_eod_calendar WHERE date='2026-11-26'").run();
  assert.equal((await sourceRequest('/window')).status,503);
});
