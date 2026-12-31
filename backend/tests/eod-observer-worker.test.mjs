import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Miniflare,Response} from 'miniflare';

const configUrl=new URL('../wrangler.eod-observer.example.json',import.meta.url);
const config=JSON.parse(await readFile(configUrl,'utf8'));
const scriptPath=fileURLToPath(new URL(config.main,configUrl));
const readToken='synthetic-read',deliveryToken='synthetic-delivery';

function openRuntime({enabled=config.vars.OBSERVER_ENABLED,outboundService,durableObjectsPersist,bindings={}}){
  const [binding]=config.durable_objects.bindings;
  return new Miniflare({
    modules:true,scriptPath,compatibilityDate:config.compatibility_date,cf:false,host:'127.0.0.1',port:0,
    durableObjects:{[binding.name]:{className:binding.class_name,useSQLite:true}},
    durableObjectsPersist,outboundService,
    bindings:{OBSERVER_ENABLED:enabled,OBSERVER_CRON_URL:'https://observer.test/cron',
      OBSERVER_MARKET_URL:'https://observer.test/market',OBSERVER_LEDGER_URL:'https://observer.test/ledger',
      OBSERVER_RECEIPT_URL:'https://observer.test/receipt',GAINTRACE_OBSERVER_READ_TOKEN:readToken,
      GAINTRACE_OBSERVER_DELIVERY_TOKEN:deliveryToken,...bindings},
  });
}

test('observer draft stays private and disabled with no Cron and a SQLite namespace',async context=>{
  assert.equal(config.vars.OBSERVER_ENABLED,'0');
  assert.equal(config.workers_dev,false);
  assert.equal(config.preview_urls,false);
  assert.deepEqual(config.triggers.crons,[]);
  assert.equal(config.routes,undefined);
  assert.equal(config.d1_databases,undefined);
  assert.deepEqual(config.migrations[0].new_sqlite_classes,[config.durable_objects.bindings[0].class_name]);
  const requests=[];
  const runtime=openRuntime({outboundService:request=>{requests.push(request.url);return new Response(null,{status:500});}});
  context.after(()=>runtime.dispose());
  const worker=await runtime.getWorker();
  assert.equal((await worker.fetch('https://observer.test/tick',{method:'POST'})).status,404);
  await worker.scheduled({cron:'* * * * *'});
  assert.deepEqual(requests,[]);
});

test('Resend reuses the stored request after restart and parks expired unconfirmed mail',
  {timeout:20_000},async context=>{
  const folder=await mkdtemp(join(tmpdir(),'gaintrace-observer-resend-'));
  let runtime;
  context.after(async ()=>{
    await runtime?.dispose();
    await rm(folder,{recursive:true,force:true});
  });
  const openedAt=Date.now()-4*60_000;
  let lastTickAt=openedAt,consecutiveFailures=0;
  const accepted=new Map(),requests=[],errors=[];
  async function outboundService(request){
    try{
      const url=new URL(request.url);
      if(url.origin==='https://api.resend.com'){
        assert.equal(url.pathname,'/emails');
        assert.equal(request.method,'POST');
        assert.equal(request.headers.get('authorization'),'Bearer mock-resend-only');
        const key=request.headers.get('idempotency-key'),body=await request.text();
        requests.push({key,body});
        const stored=accepted.get(key);
        if(stored){
          assert.equal(body,stored.body,'Restart must preserve bytes even if the configured recipient changes');
          return Response.json({id:stored.id});
        }
        accepted.set(key,{body,id:'mock-email-'+accepted.size});
        return key.endsWith(':clear')?Response.json({}):new Response(null,{status:503});
      }
      assert.equal(url.origin,'https://observer.test');
      assert.equal(request.method,'GET');
      assert.equal(request.headers.get('authorization'),'Bearer '+readToken);
      const evidence={windowId:'synthetic-day',observedAt:Date.now()-500};
      if(url.pathname==='/cron')return Response.json({...evidence,expectedRunning:true,windowOpenAt:openedAt,lastTickAt,
        cronResumedAt:null,consecutiveFailures});
      if(url.pathname==='/market')return Response.json({...evidence,inputsReadyAt:null});
      if(url.pathname==='/ledger')return Response.json({...evidence,symbols:5,backlogDays:1,previousReadable:true,
        newSnapshotReadable:false,publicationCounts:[0]});
      throw Error('Unexpected synthetic endpoint');
    }catch(error){errors.push(error);return new Response(null,{status:500});}
  }
  async function restart(to='first@example.test'){
    await runtime?.dispose();
    runtime=openRuntime({enabled:'1',durableObjectsPersist:folder,outboundService,
      bindings:{OBSERVER_DELIVERY:'resend',RESEND_API_KEY:'mock-resend-only',
        OBSERVER_RESEND_FROM:'onboarding@resend.dev',OBSERVER_RESEND_TO:to}});
    const worker=await runtime.getWorker();
    return ()=>worker.scheduled({cron:'* * * * *'});
  }

  let tick=await restart();
  await tick();
  const [opening]=requests;
  assert.match(opening.key,/:open$/);
  assert.match(JSON.parse(opening.body).subject,/日终告警/);
  assert.deepEqual(JSON.parse(opening.body).to,['first@example.test']);

  tick=await restart('changed@example.test');
  await tick();
  assert.deepEqual(requests,[opening,opening]);
  lastTickAt=Date.now()-500;
  await tick();
  const clearance=requests[2];
  assert.equal(clearance.key,opening.key.replace(/:open$/,':clear'));
  assert.match(JSON.parse(clearance.body).subject,/日终恢复/);

  tick=await restart();
  await tick();
  await tick();
  assert.deepEqual(requests,[opening,opening,clearance,clearance]);
  assert.equal(accepted.size,2);

  lastTickAt=openedAt;
  await tick();
  const parked=requests[4];
  assert.match(parked.key,/:open$/);
  assert.notEqual(parked.key,opening.key);
  await runtime.dispose();
  runtime=null;
  const [database]=(await readdir(folder,{recursive:true})).filter(name=>name.endsWith('.sqlite'));
  const path=join(folder,database);
  const db=new DatabaseSync(path);
  try{
    const changed=db.prepare('UPDATE resend_attempts SET first_attempt_at=? WHERE id=?')
      .run(Date.now()-24*60*60_000,parked.key);
    assert.equal(changed.changes,1);
  }finally{db.close();}
  tick=await restart();
  await tick();
  lastTickAt=Date.now()-500;
  await tick();
  assert.equal(requests.length,5,'Expired unconfirmed mail and its recovery must remain queued for review');
  consecutiveFailures=3;
  await tick();
  assert.equal(requests.length,6,'Held events must not block unrelated alerts');
  assert.match(JSON.parse(requests[5].body).subject,/worker-failed-repeatedly/);
  assert.deepEqual(errors,[]);
  await runtime.dispose();
  runtime=null;
  const state=new DatabaseSync(path,{readOnly:true});
  try{
    assert.equal(state.prepare('SELECT needs_review FROM resend_attempts WHERE id=?').get(parked.key).needs_review,1);
    assert.deepEqual(state.prepare('SELECT id FROM pending_alerts ORDER BY sequence').all().map(row=>row.id),
      [parked.key,parked.key.replace(/:open$/,':clear'),requests[5].key]);
  }finally{state.close();}
});

test('SQLite outbox survives workerd restarts and sends one opening and one linked recovery',
  {timeout:20_000},async context=>{
  const folder=await mkdtemp(join(tmpdir(),'gaintrace-observer-do-'));
  let runtime;
  context.after(async ()=>{
    await runtime?.dispose();
    await rm(folder,{recursive:true,force:true});
  });
  const openedAt=Date.now()-4*60_000;
  let lastTickAt=openedAt,coherent=true,acknowledge=false,redirectMarket=false;
  const received=new Map(),attempts=[],reads=[],errors=[];
  async function outboundService(request){
    try{
      const url=new URL(request.url);
      assert.equal(url.origin,'https://observer.test');
      if(url.pathname==='/receipt'){
        assert.equal(request.method,'POST');
        assert.equal(request.headers.get('authorization'),'Bearer '+deliveryToken);
        const event=await request.json();
        assert.equal(request.headers.get('idempotency-key'),event.id);
        attempts.push(event);
        if(received.has(event.id))assert.deepEqual(received.get(event.id),event);
        else received.set(event.id,event);
        // Receipt is unavailable after the receiver has accepted the event.
        return acknowledge?Response.json({id:event.id}):new Response(null,{status:503});
      }
      assert.equal(request.method,'GET');
      assert.equal(request.headers.get('authorization'),'Bearer '+readToken);
      reads.push(url.pathname);
      const evidence={observedAt:Date.now()-500,windowId:'synthetic-trading-day'};
      if(url.pathname==='/cron')return Response.json({...evidence,expectedRunning:true,windowOpenAt:openedAt,lastTickAt,
        cronResumedAt:lastTickAt===openedAt?null:lastTickAt,consecutiveFailures:0});
      if(url.pathname==='/market'){
        if(redirectMarket)return Response.redirect('https://untrusted.test/market',302);
        return Response.json({...evidence,windowId:coherent?evidence.windowId:'different-day',inputsReadyAt:null});
      }
      if(url.pathname==='/ledger')return Response.json({...evidence,symbols:5,backlogDays:1,previousReadable:true,
        newSnapshotReadable:false,publicationCounts:[0]});
      throw Error('Unexpected synthetic path');
    }catch(error){errors.push(error);return new Response(null,{status:500});}
  }
  async function restart(){
    await runtime?.dispose();
    runtime=openRuntime({enabled:'1',durableObjectsPersist:folder,outboundService});
    const worker=await runtime.getWorker();
    return ()=>worker.scheduled({cron:'* * * * *'});
  }

  let tick=await restart();
  await tick();
  assert.deepEqual(errors,[]);
  const [opening]=attempts;
  assert.equal(opening?.code,'cron-delivery-missing');
  assert.equal(opening.status,'open');
  assert.equal(received.size,1);

  tick=await restart();
  acknowledge=true;
  lastTickAt=Date.now();
  coherent=false;
  await tick();
  assert.deepEqual(attempts,[opening,opening]);
  assert.equal(received.size,1,'Retry must be deduplicated and inconsistent evidence must not clear the incident');

  tick=await restart();
  await tick();
  assert.equal(attempts.length,2,'Restart after acknowledgement must not resend the opening');
  coherent=true;
  redirectMarket=true;
  await tick();
  assert.equal(attempts.length,2,'A redirect must not be followed or used to clear the incident');
  redirectMarket=false;
  await Promise.all([tick(),tick()]);
  const recovery=received.get(opening.incident+':clear');
  assert.equal(recovery?.status,'clear');
  assert.equal(recovery.code,opening.code);
  assert.deepEqual(attempts,[opening,opening,recovery]);

  tick=await restart();
  await tick();
  assert.equal(attempts.length,3);
  assert.equal(received.size,2);
  assert.deepEqual([...new Set(reads)].sort(),['/cron','/ledger','/market']);
  assert.deepEqual(errors,[]);
});
