import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Miniflare,Response} from 'miniflare';

const minute=60_000,readToken='synthetic-reader',receiptToken='synthetic-sender';
const observerOrigin='https://observer-evidence.internal';
const runtimeOptions={modules:true,compatibilityDate:'2026-08-06',cf:false,host:'127.0.0.1',port:0};
const script=name=>fileURLToPath(new URL('../ops/'+name+'.mjs',import.meta.url));
const auth={authorization:'Bearer '+readToken};

test('the observer reads three private sources and closes the same incidents once after catch-up',
  {timeout:20_000},async context=>{
  const folder=await mkdtemp(join(tmpdir(),'gaintrace-three-evidence-'));
  const file=join(folder,'synthetic.sqlite');
  const fixture=new DatabaseSync(file);
  const ledger=new DatabaseSync(file,{readOnly:true});
  let runtime;
  context.after(async ()=>{
    try{await runtime?.dispose();}
    finally{
      ledger.close();
      fixture.close();
      await rm(folder,{recursive:true,force:true});
    }
  });
  fixture.exec(`
    CREATE TABLE snapshots(date TEXT PRIMARY KEY,payload TEXT);
    CREATE TABLE checkpoint(date TEXT PRIMARY KEY);
    CREATE TABLE publications(date TEXT NOT NULL);
    CREATE TRIGGER publish AFTER INSERT ON snapshots BEGIN INSERT INTO publications VALUES(NEW.date); END;
    CREATE TRIGGER republish AFTER UPDATE ON snapshots BEGIN INSERT INTO publications VALUES(NEW.date); END;
  `);
  const previousDate='2026-12-23',date='2026-12-24',fxDate=previousDate,windowId='synthetic-close';
  const previous=JSON.stringify({date:previousDate,marker:'private-synthetic-content'});
  const insertSnapshot=fixture.prepare('INSERT INTO snapshots VALUES(?,?)');
  insertSnapshot.run(previousDate,previous);
  fixture.prepare('INSERT INTO checkpoint VALUES(?)').run(date);
  const snapshot=ledger.prepare('SELECT payload FROM snapshots WHERE date=?');
  const readable=day=>snapshot.get(day)?.payload!==undefined;
  const isPending=ledger.prepare('SELECT 1 FROM checkpoint WHERE date=?');
  const publications=ledger.prepare('SELECT count(*) AS count FROM publications WHERE date=?');
  const base=Date.now()-500,opened=base-55*minute,recovered=base-40*minute;
  const quoteAt=base-39*minute,fxAt=base-38*minute;
  const sourceCalls=[],sent=[],errors=[];
  let deliveries=[],days=[],wrongWindow=false,staleMarket=false;
  function source(path,build){
    return request=>{
      try{
        const url=new URL(request.url);
        assert.equal(request.method,'GET');
        assert.equal(url.pathname,path);
        assert.equal(url.searchParams.get('window'),path==='/window'?null:windowId);
        sourceCalls.push(path);
        return Response.json({windowId,observedAt:base,...build()});
      }catch(error){errors.push(error);return new Response(null,{status:500});}
    };
  }
  const evidenceConfig={name:'evidence',scriptPath:script('eod-evidence-worker'),
    bindings:{GAINTRACE_OBSERVER_READ_TOKEN:readToken},
    serviceBindings:{
      WINDOW_SOURCE:source('/window',()=>({expectedRunning:true,windowOpenAt:opened,previousDate,
        sessions:[{date,fxDate,symbols:['SYNTH_A','SYNTH_B']}]})),
      CRON_SOURCE:source('/deliveries',()=>({deliveries})),
      MARKET_SOURCE:source('/readiness',()=>({windowId:wrongWindow?'wrong-window':windowId,
        observedAt:staleMarket?base-3*minute:base,days})),
      LEDGER_SOURCE:source('/health',()=>({previous:{date:previousDate,readable:readable(previousDate)},days:[
        {date,pending:Boolean(isPending.get(date)),readable:readable(date),publicationCount:publications.get(date).count},
      ]})),
    },
  };
  const observerConfig={name:'observer',scriptPath:script('eod-observer-worker'),
    durableObjects:{OBSERVER_OUTBOX:{className:'ObserverOutbox',useSQLite:true}},
    bindings:{OBSERVER_ENABLED:'1',OBSERVER_DELIVERY:'webhook',GAINTRACE_OBSERVER_READ_TOKEN:readToken,
      GAINTRACE_OBSERVER_DELIVERY_TOKEN:receiptToken},
    serviceBindings:{
      OBSERVER_EVIDENCE:'evidence',
      async OBSERVER_RECEIPTS(request){
        try{
          assert.equal(request.url,'https://observer-receipts.internal/receipt');
          assert.equal(request.method,'POST');
          assert.equal(request.headers.get('authorization'),'Bearer '+receiptToken);
          const key=request.headers.get('idempotency-key');
          const event=await request.json();
          assert.equal(key,event.id);
          assert.deepEqual(Object.keys(event).sort(),['code','id','incident','observedAt','severity','status']);
          assert.ok(!sent.some(previous=>previous.key===key));
          sent.push({key,label:event.status==='clear'?'恢复':'告警',code:event.code});
          return Response.json({id:key});
        }catch(error){errors.push(error);return new Response(null,{status:500});}
      },
    },
  };
  const rejectEgress=request=>{
    errors.push(Error('Public outbound request attempted: '+new URL(request.url).origin));
    return new Response(null,{status:500});
  };
  runtime=new Miniflare({...runtimeOptions,workers:[evidenceConfig,observerConfig].map(config=>({
    ...runtimeOptions,...config,outboundService:rejectEgress,
  }))});
  const evidenceWorker=await runtime.getWorker('evidence');
  const collect=(path,init={})=>evidenceWorker.fetch(observerOrigin+path,init);
  assert.equal((await collect('/ledger')).status,401);
  assert.equal((await collect('/cron',{method:'POST',headers:auth})).status,405);
  assert.equal((await collect('/history',{headers:auth})).status,404);
  assert.deepEqual(sourceCalls,[]);
  const initialLedger=await collect('/ledger',{headers:auth});
  assert.deepEqual(await initialLedger.json(),{windowId,observedAt:base,symbols:2,backlogDays:1,catchUpDays:1,
    previousReadable:true,newSnapshotReadable:false,publicationCounts:[0]});

  const worker=await runtime.getWorker('observer');
  const tick=()=>worker.scheduled({cron:'* * * * *'});
  const subjects=()=>sent.map(event=>event.label+" · "+event.code);
  await tick();
  assert.deepEqual(subjects(),['告警 · cron-delivery-missing','告警 · quote-or-fx-late']);
  await tick();
  assert.equal(sent.length,2);
  assert.equal(snapshot.get(previousDate).payload,previous);
  assert.equal(publications.get(date).count,0);

  deliveries=Array.from({length:41},(_,index)=>({deliveredAt:recovered+index*minute,outcome:'ok'})).reverse();
  const quotes=['SYNTH_A','SYNTH_B'].map(symbol=>({symbol,date,verifiedAt:quoteAt}));
  days=[{date,fx:{date,verifiedAt:fxAt},quotes}];
  assert.equal((await (await collect('/market',{headers:auth})).json()).inputsReadyAt,null,'Wrong FX reference date is pending');
  days=[{date,fx:{date:fxDate,verifiedAt:fxAt},quotes:quotes.slice(0,1)}];
  assert.equal((await (await collect('/market',{headers:auth})).json()).inputsReadyAt,null,'Missing quote is pending');
  days=[{date,fx:{date:fxDate,verifiedAt:fxAt},quotes}];
  assert.equal((await (await collect('/market',{headers:auth})).json()).inputsReadyAt,fxAt);
  assert.equal((await (await collect('/cron',{headers:auth})).json()).cronResumedAt,recovered);

  wrongWindow=true;
  assert.equal((await collect('/market',{headers:auth})).status,503);
  await tick();
  assert.equal(sent.length,2,'Mismatched evidence cannot clear an alert');
  wrongWindow=false;
  staleMarket=true;
  await tick();
  assert.equal(sent.length,2,'Stale evidence cannot clear an alert');
  staleMarket=false;
  await tick();
  assert.deepEqual(subjects().slice(2).sort(),['告警 · snapshot-catch-up-overdue',
    '恢复 · cron-delivery-missing','恢复 · quote-or-fx-late'].sort());

  fixture.exec('BEGIN');
  insertSnapshot.run(date,JSON.stringify({date,marker:'new synthetic snapshot'}));
  fixture.prepare('DELETE FROM checkpoint WHERE date=?').run(date);
  fixture.exec('COMMIT');
  await tick();
  await tick();
  assert.equal(subjects().at(-1),'恢复 · snapshot-catch-up-overdue');
  assert.equal(sent.length,6);
  for(const {key} of sent.filter(event=>event.key.endsWith(':open')))
    assert.ok(sent.some(event=>event.key===key.replace(/:open$/,':clear')));
  assert.equal(snapshot.get(previousDate).payload,previous);
  assert.equal(publications.get(previousDate).count,1);
  assert.equal(publications.get(date).count,1);
  assert.deepEqual([...new Set(sourceCalls)].sort(),['/deliveries','/health','/readiness','/window']);
  assert.deepEqual(errors,[]);
});
