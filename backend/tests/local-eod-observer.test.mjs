import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {runUsEodTick} from '../us-eod-worker.mjs';
import {verifyEodStopped} from '../ops/production-release.mjs';
import {runtime} from './runtime.mjs';

const minute=60_000;
const date='2026-11-30',previous='2026-11-27';
const opens=Date.parse('2026-12-01T01:15:00Z');
const oldPoint={date:previous,source:'SYNTHETIC_PUBLISHED',positions:[{tc:'us100002',shares:2,px:110}],status:'confirmed'};

async function until(predicate){
  for(let attempt=0;attempt<150;attempt++){
    if(await predicate())return;
    await delay(20);
  }
  assert.fail('Local observer did not reach expected state');
}

test('independent observer receives and clears a missed-Cron alert, and reads history after the writer stops',
  {timeout:20_000},async context=>{
  const instance=await runtime({outboundService:()=>assert.fail('Fixture cannot request external services')});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let child,exited,server;
  const state=await mkdtemp(join(tmpdir(),'gaintrace-observer-stop-'));
  context.after(async()=>{
    release.resolve();
    if(child){if(child.exitCode===null&&child.signalCode===null)child.kill();await exited;}
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
    await instance.close();
    await rm(state,{recursive:true,force:true});
  });
  const {db}=instance;
  const sql=(query,...params)=>db.prepare(query).bind(...params);
  const schema=readFileSync(new URL('../schema-us-eod.sql',import.meta.url),'utf8').split('\n')
    .filter(line=>!line.startsWith('--')).join('\n');
  await db.batch(schema.split(';').map(statement=>statement.trim()).filter(Boolean).map(statement=>sql(statement)));
  await db.batch([
    sql("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES('alice','observer-fixture','{}',1)"),
    sql("INSERT INTO gt_jobs(id,account,generation,date,revision,phase) VALUES('next','alice','observer-fixture',?,1,'value')",date),
    sql("INSERT INTO gt_positions(job,tc,cur,payload) VALUES('next','us100002','USD',?)",JSON.stringify({shares:2,cost:200})),
    sql("INSERT INTO gt_daily VALUES('alice',?,1,'confirmed',?)",previous,JSON.stringify(oldPoint)),
    sql("INSERT INTO gt_us_eod_target(account,next_date) VALUES('alice',?)",date),
    sql("INSERT INTO gt_us_eod_instruments VALUES('us100002','NVDA')"),
    sql("INSERT INTO gt_us_eod_calendar VALUES(?,'16:00',?)",date,date)
  ]);
  await db.prepare('CREATE TABLE observer_writes (table_name TEXT NOT NULL)').run();
  const watch=['gt_us_eod_target','gt_jobs','gt_positions','gt_daily','gt_archive','gt_us_eod_quotes','gt_rates','gt_prices'];
  await db.batch(watch.flatMap(table=>['INSERT','UPDATE','DELETE'].map(operation=>db.prepare(
    `CREATE TRIGGER audit_${table}_${operation} AFTER ${operation} ON ${table} BEGIN INSERT INTO observer_writes VALUES('${table}'); END`))));

  let now=opens,enabled='1',crons=['* * * * *'],lastTickAt=null,inFlight=0,reads=0;
  let observedAt=null,sourceRequests=0;
  const env={DB:db,US_EOD_ACCOUNT:'alice',MASSIVE_API_KEY:'synthetic-source-key'};
  async function tick({failSlowly=false,queued=false}={}){
    if(!queued)lastTickAt=now;
    inFlight++;
    try{
      return await runUsEodTick({scheduledTime:now},{...env,US_EOD_ENABLED:enabled},{now,fetchSource:async input=>{
        sourceRequests++;
        assert.equal(new URL(input).hostname,'data-api.ecb.europa.eu');
        if(failSlowly){entered.resolve();await release.promise;}
        return new Response(null,{status:503});
      }});
    }finally{inFlight--;}
  }
  async function history(){
    const result=await instance.call('alice','/history');
    assert.equal(result.status,200);
    assert.deepEqual(result.body.points,[oldPoint]);
    reads++;
    return true;
  }
  async function witness(){
    const target=await db.prepare("SELECT last_tick,lease_until FROM gt_us_eod_target WHERE account='alice'").first();
    const writes=await db.prepare('SELECT table_name,count(*) n FROM observer_writes GROUP BY table_name ORDER BY table_name').all();
    return {at:now,lastTick:target.last_tick,leaseUntil:target.lease_until,
      publications:writes.results.find(row=>row.table_name==='gt_daily')?.n??0,writes:writes.results};
  }

  const received=new Map(),deliveries=[];
  let rejectedAcknowledgement=false;
  server=createServer(async (request,response)=>{
    const json=(status,value)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
    try{
      if(request.method==='GET'&&request.url==='/sample'){
        const sampleAt=now;
        const previousReadable=await history();
        const {publications}=await witness();
        observedAt=sampleAt;
        return json(200,{now:sampleAt,expectedRunning:enabled==='1',windowOpenAt:opens,lastTickAt,
          inputsReadyAt:null,cronResumedAt:null,symbols:1,backlogDays:1,publicationCounts:[publications],
          previousReadable,newSnapshotReadable:false,consecutiveFailures:0});
      }
      if(request.method==='POST'&&request.url==='/receipt'){
        let body='';for await(const chunk of request)body+=chunk;
        const alert=JSON.parse(body);
        assert.equal(request.headers['idempotency-key'],alert.id);
        deliveries.push(alert);
        if(received.has(alert.id))assert.deepEqual(received.get(alert.id),alert);
        else received.set(alert.id,alert);
        if(!rejectedAcknowledgement){rejectedAcknowledgement=true;return json(503,{retry:true});}
        return json(200,{id:alert.id});
      }
      return json(404,{});
    }catch(error){return json(500,{fixtureError:error.message});}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`;
  assert.equal((await tick()).reason,'fx');
  child=spawn(process.execPath,[fileURLToPath(new URL('../ops/local-eod-observer.mjs',import.meta.url)),
    origin+'/sample',origin+'/receipt','20',join(state,'observer.sqlite')],{stdio:['ignore','ignore','pipe']});
  child.stderr.resume();
  exited=once(child,'exit');
  assert.notEqual(child.pid,process.pid);
  await until(()=>observedAt===opens);
  assert.equal(received.size,0);
  now=opens+3*minute;
  await until(()=>deliveries.length>=2);
  assert.equal(received.size,1);
  const [notice]=received.values();
  assert.equal(notice.code,'cron-delivery-missing');
  assert.equal(notice.observedAt,opens+3*minute);
  assert.equal(notice.status,'open');
  assert.ok(deliveries.every(({id})=>id===notice.id));
  assert.equal(lastTickAt,opens);

  now=opens+4*minute;
  const running=tick({failSlowly:true});
  await entered.promise;
  assert.equal(inFlight,1);
  await until(()=>received.size===2);
  const clear=[...received.values()].find(event=>event.status==='clear');
  assert.equal(clear.incident,notice.incident);
  assert.equal(clear.observedAt,now);
  const disabledAt=now;
  enabled='0';crons=[];
  const during=await witness();
  assert.equal(verifyEodStopped({now,disabledAt,enabled,crons,inFlight,before:during,after:during,
    leaseUntil:during.leaseUntil,previousReadable:true}).stopped,false);
  release.resolve();
  assert.equal((await running).reason,'fx');
  assert.equal(inFlight,0);

  now=disabledAt+2*minute;
  const before=await witness();
  const drainedSourceRequests=sourceRequests;
  const earlierReads=reads;
  now=disabledAt+3*minute;
  for(let index=0;index<3;index++)assert.deepEqual(await tick({queued:true}),{status:'disabled'});
  const after=await witness();
  assert.deepEqual(after.writes,before.writes);
  assert.equal(after.publications,0);
  assert.equal(sourceRequests,drainedSourceRequests);
  await until(()=>observedAt===now&&reads>earlierReads);
  assert.equal(received.size,2);
  assert.equal(verifyEodStopped({now,disabledAt,enabled,crons,inFlight,before,after,
    leaseUntil:after.leaseUntil,previousReadable:await history()}).stopped,true);
});
