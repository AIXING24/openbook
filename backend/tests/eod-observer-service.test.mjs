import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {checkObserverConfig,localObserverAdapters} from '../ops/eod-observer-service.mjs';

const script=fileURLToPath(new URL('../ops/eod-observer-service.mjs',import.meta.url));
const example=fileURLToPath(new URL('../ops/eod-observer.production.example.json',import.meta.url));
const credentials={GAINTRACE_OBSERVER_READ_TOKEN:'synthetic-reader',GAINTRACE_OBSERVER_DELIVERY_TOKEN:'synthetic-sender'};

async function until(condition,message){
  for(let n=0;n<180;n++){
    if(condition())return;
    await delay(15);
  }
  assert.fail(message);
}

test('the unbound production example fails preflight and cannot be used to rehearse',async ()=>{
  const config=JSON.parse(await readFile(example,'utf8'));
  assert.equal(config.enabled,false);
  assert.deepEqual(checkObserverConfig(config).defects,[
    'deliveryLogUrl-unconfigured','marketReadinessUrl-unconfigured','ledgerHealthUrl-unconfigured',
    'receiptUrl-unconfigured','independent-schedule-or-state-unconfigured',
  ]);
  const command=spawnSync(process.execPath,[script,'check',example],{encoding:'utf8'});
  assert.equal(command.status,1,command.stderr);
  assert.equal(JSON.parse(command.stdout).configured,false);
  const addresses={deliveryLogUrl:'https://runtime.example',marketReadinessUrl:'https://market.example',
    ledgerHealthUrl:'https://ledger.example'};
  const bound={...config,collection:{...config.collection,...addresses},
    delivery:{...config.delivery,receiptUrl:'https://receiver.example'},schedule:{...config.schedule,statePath:'/var/lib/gaintrace/outbox.sqlite'}};
  assert.equal(checkObserverConfig(bound).configured,true);
  assert.equal(checkObserverConfig({...bound,enabled:true}).configured,false);
  assert.throws(()=>localObserverAdapters({...bound,enabled:true},{signal:new AbortController().signal,env:credentials}),
    /receiptUrl-unconfigured/);
});

test('independent schedule reads synthetic evidence and delivers one opening and one recovery',
  {timeout:15_000},async context=>{
  const folder=await mkdtemp(join(tmpdir(),'gaintrace-observer-service-'));
  const ledgerPath=join(folder,'ledger.sqlite'),statePath=join(folder,'outbox.sqlite');
  let ledger,server,child,exited;
  context.after(async ()=>{
    if(child){child.kill('SIGTERM');await exited;}
    if(server?.listening){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    ledger?.close();
    await rm(folder,{recursive:true,force:true});
  });

  const seed=new DatabaseSync(ledgerPath);
  seed.exec("CREATE TABLE evidence (old_snapshot TEXT, publications INTEGER); INSERT INTO evidence VALUES ('old synthetic snapshot',0)");
  seed.close();
  ledger=new DatabaseSync(ledgerPath,{readOnly:true});
  const query=ledger.prepare('SELECT old_snapshot, publications FROM evidence');
  const before=query.get();

  const windowOpenAt=Date.now()-4*60_000,windowId='synthetic-trading-day';
  let lastTickAt=windowOpenAt,cronResumedAt=null,marketEvidence='current';
  const reads=new Map(),attempts=[],received=new Map(),serverErrors=[];
  server=createServer(async (request,response)=>{
    const json=(status,body)=>{
      response.writeHead(status,{'content-type':'application/json'});
      response.end(JSON.stringify(body));
    };
    try{
      if(request.url==='/receipt'){
        assert.equal(request.method,'POST');
        assert.equal(request.headers.authorization,'Bearer '+credentials.GAINTRACE_OBSERVER_DELIVERY_TOKEN);
        let body='';
        for await(const chunk of request)body+=chunk;
        const event=JSON.parse(body);
        assert.equal(request.headers['idempotency-key'],event.id);
        attempts.push(event);
        if(received.has(event.id))assert.deepEqual(received.get(event.id),event);
        else received.set(event.id,event);
        return json(200,{id:attempts.length===1?'wrong-receipt-id':event.id});
      }
      assert.equal(request.method,'GET');
      assert.equal(request.headers.authorization,'Bearer '+credentials.GAINTRACE_OBSERVER_READ_TOKEN);
      reads.set(request.url,(reads.get(request.url)??0)+1);
      const evidence={windowId,observedAt:Date.now()};
      if(request.url==='/runtime')return json(200,{...evidence,windowOpenAt,lastTickAt,cronResumedAt,
        expectedRunning:true,consecutiveFailures:0});
      if(request.url==='/market'){
        if(marketEvidence==='different-window')evidence.windowId='another-day';
        if(marketEvidence==='stale')evidence.observedAt-=30_000;
        return json(200,{...evidence,inputsReadyAt:null});
      }
      if(request.url==='/ledger'){
        const row=query.get();
        return json(200,{...evidence,symbols:5,backlogDays:1,previousReadable:row.old_snapshot==='old synthetic snapshot',
          newSnapshotReadable:false,publicationCounts:[row.publications]});
      }
      throw Error('Unexpected synthetic endpoint');
    }catch(error){serverErrors.push(error);return json(500,{});}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const root='http://127.0.0.1:'+server.address().port;
  const config=JSON.parse(await readFile(example,'utf8'));
  config.enabled=true;
  Object.assign(config.collection,{deliveryLogUrl:root+'/runtime',marketReadinessUrl:root+'/market',
    ledgerHealthUrl:root+'/ledger',maxEvidenceAgeMs:2000});
  config.delivery.receiptUrl=root+'/receipt';
  Object.assign(config.schedule,{intervalMs:75,statePath});
  const configPath=join(folder,'rehearsal.json');
  await writeFile(configPath,JSON.stringify(config));
  child=spawn(process.execPath,[script,'rehearse',configPath],{env:credentials,stdio:'ignore'});
  exited=once(child,'exit');

  await until(()=>attempts.length>=2,'Wrong acknowledgement did not trigger a retry');
  const first=attempts[0];
  assert.equal(first.code,'cron-delivery-missing');
  assert.equal(first.status,'open');
  assert.deepEqual(attempts[1],first);
  assert.equal(received.size,1);

  marketEvidence='different-window';
  lastTickAt=cronResumedAt=Date.now();
  let polls=reads.get('/market');
  await until(()=>reads.get('/market')>=polls+3,'Independent process stopped polling');
  assert.equal(received.size,1,'An inconsistent sample must not clear an alert');
  marketEvidence='stale';
  polls=reads.get('/market');
  await until(()=>reads.get('/market')>=polls+3,'Independent process did not poll stale evidence');
  assert.equal(received.size,1,'A stale sample must not clear an alert');

  marketEvidence='current';
  await until(()=>received.size===2,'Recovery notification was not received');
  const recovery=received.get(first.incident+':clear');
  assert.equal(recovery?.status,'clear');
  assert.equal(recovery.incident,first.incident);
  polls=reads.get('/ledger');
  await until(()=>reads.get('/ledger')>=polls+3,'Independent process did not continue after recovery');
  assert.equal(attempts.length,3);
  assert.deepEqual([...reads.keys()].sort(),['/ledger','/market','/runtime']);
  assert.deepEqual(query.get(),before);
  assert.deepEqual(serverErrors,[]);
  child.kill('SIGTERM');
  assert.deepEqual(await exited,[0,null]);
  child=null;
  const outbox=new DatabaseSync(statePath,{readOnly:true});
  try{
    assert.equal(outbox.prepare('SELECT count(*) AS count FROM pending_alerts').get().count,0);
    assert.equal(outbox.prepare('SELECT count(*) AS count FROM active_incidents').get().count,0);
  }finally{outbox.close();}
});
