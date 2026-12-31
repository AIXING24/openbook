import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Miniflare,Response} from 'miniflare';
import {rehearsalConfigs} from '../diagnostics/observer-rehearsal-config.mjs';
import {rehearsalDeliveries} from '../diagnostics/observer-rehearsal-logs.mjs';

const runId='local1234';
const account='a'.repeat(32),databaseId='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const configs=rehearsalConfigs({runId,account,databaseId});
const base=Date.now()-500,minute=60_000,opened=base-55*minute,recovered=base-40*minute;
const prefix=configs.sources.vars.REHEARSAL_ID,pulse=configs.pulse.name;
const auth={GAINTRACE_OBSERVER_READ_TOKEN:'synthetic-read',GAINTRACE_OBSERVER_DELIVERY_TOKEN:'synthetic-receipts'};
const invalidToken='synthetic-log-token';
const telemetry=events=>Response.json({success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}});
const delivery=(timestamp,index)=>({timestamp,$metadata:{service:pulse,requestId:'synthetic-'+index},
  $workers:{eventType:'scheduled',outcome:'ok'}});

test('isolated telemetry refuses unauthorized, incomplete and foreign results',async ()=>{
  const options={account,token:invalidToken,pulse,openedAt:opened,now:base};
  for(const status of [403,429]){
    await assert.rejects(rehearsalDeliveries(options,()=>new Response(null,{status})),/query failed/);
  }
  await assert.rejects(rehearsalDeliveries(options,()=>Response.json({
    success:true,result:{run:{status:'COMPLETED'},events:{count:2,events:[delivery(recovered,0)]}},
  })),/incomplete/);
  const foreign=delivery(recovered,0);
  foreign.$metadata.service='production-worker';
  await assert.rejects(rehearsalDeliveries(options,()=>telemetry([foreign])),/Unexpected/);
  const event=delivery(recovered,0);
  assert.equal((await rehearsalDeliveries(options,()=>telemetry([event,event]))).deliveries.length,1);
});

test('generated private Worker bindings run against isolated D1 and a persisted mock receipt',async context=>{
  const names=Object.values(configs).map(config=>config.name);
  for(const cfg of Object.values(configs)){
    assert.equal(cfg.workers_dev,false);
    assert.equal(cfg.preview_urls,false);
    assert.deepEqual(cfg.triggers.crons,[]);
    assert.ok((cfg.services??[]).every(({service})=>names.includes(service)));
  }
  assert.equal(configs.observer.vars.OBSERVER_ENABLED,'0');
  assert.equal(configs.observer.d1_databases,undefined);
  assert.equal(configs.evidence.d1_databases,undefined);
  assert.throws(()=>rehearsalConfigs({runId:'production',account,databaseId:'REPLACE_ME'}));
  let logged=[],telemetryStatus=200;
  const networkErrors=[];
  const expectedEndpoint='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/observability/telemetry/query';
  function toLocal(cfg,role){
    return {name:cfg.name,modules:true,compatibilityDate:cfg.compatibility_date,
      scriptPath:fileURLToPath(new URL('../'+cfg.main,import.meta.url)),
      serviceBindings:Object.fromEntries((cfg.services??[]).map(b=>[b.binding,b.service])),
      bindings:{...cfg.vars,...auth,...(role==='sources'?{REHEARSAL_LOG_TOKEN:invalidToken}:{}),
        ...(role==='observer'?{OBSERVER_ENABLED:'1'}:{})},
      ...(role==='sources'?{d1Databases:{SYNTHETIC_DB:'isolated-db'}}:{}),
      ...(role==='observer'?{durableObjects:{OBSERVER_OUTBOX:{className:'ObserverOutbox',useSQLite:true}}}:{}),
      async outboundService(request){
        try{
          assert.equal(role,'sources');
          assert.equal(request.url,expectedEndpoint);
          assert.equal(request.method,'POST');
          assert.equal(request.headers.get('authorization'),'Bearer '+invalidToken);
          const query=await request.json();
          assert.equal(query.dry,true);
          assert.deepEqual(query.parameters.filters.map(filter=>filter.value),[pulse,'scheduled']);
          return telemetryStatus===200?telemetry(logged):new Response(null,{status:telemetryStatus});
        }catch(error){networkErrors.push(error);return new Response(null,{status:500});}
      },
    };
  }
  const runtime=new Miniflare({cf:false,host:'127.0.0.1',port:0,
    workers:Object.entries(configs).map(([role,cfg])=>toLocal(cfg,role))});
  context.after(()=>runtime.dispose());
  const db=await runtime.getD1Database('SYNTHETIC_DB',configs.sources.name);
  for(const sql of readFileSync(new URL('../diagnostics/observer-rehearsal-schema.sql',import.meta.url),'utf8')
    .trim().split(/;\n(?=CREATE)/))await db.prepare(sql).run();
  const previousDate='2026-12-23',date='2026-12-24';
  const old=JSON.stringify({date:previousDate,synthetic:true});
  const stmt=(sql,...args)=>db.prepare(sql).bind(...args);
  await db.batch([
    stmt('INSERT INTO rehearsal_window VALUES(?,?,?,?,?)',prefix,opened,base+20*minute,1,previousDate),
    stmt('INSERT INTO rehearsal_sessions VALUES(?,?,?)',date,previousDate,'["SYNTH"]'),
    stmt('INSERT INTO rehearsal_checkpoint VALUES(?)',date),
    stmt('INSERT INTO rehearsal_snapshots VALUES(?,?)',previousDate,old),
  ]);
  const evidence=await runtime.getWorker(configs.evidence.name);
  const observer=await runtime.getWorker(configs.observer.name);
  const sources=await runtime.getWorker(configs.sources.name);
  assert.equal((await evidence.fetch('https://observer-evidence.internal/ledger')).status,401);
  assert.equal((await sources.fetch('https://evidence-source.internal/health?window=foreign')).status,409);
  const tick=()=>observer.scheduled({cron:'* * * * *'});
  const messages=async ()=> (await db.prepare('SELECT payload FROM rehearsal_receipts ORDER BY rowid').all()).results
    .map(row=>JSON.parse(row.payload));
  await tick();
  assert.deepEqual((await messages()).map(row=>row.code),['cron-delivery-missing','quote-or-fx-late']);
  await tick();
  assert.equal((await messages()).length,2);

  logged=Array.from({length:40},(_,i)=>delivery(recovered+i*minute,i));
  await db.batch([
    stmt('INSERT INTO rehearsal_quotes VALUES(?,?,?)',date,'SYNTH',base-39*minute),
    stmt('INSERT INTO rehearsal_fx VALUES(?,?,?)',date,previousDate,base-38*minute),
  ]);
  telemetryStatus=403;
  await tick();
  assert.equal((await messages()).length,2);
  telemetryStatus=200;
  await tick();
  assert.equal((await messages()).length,5);
  await db.batch([
    stmt('INSERT INTO rehearsal_snapshots VALUES(?,?)',date,JSON.stringify({date,synthetic:true})),
    stmt('DELETE FROM rehearsal_checkpoint WHERE date=?',date),
  ]);
  await tick();
  await tick();
  const result=await messages();
  assert.equal(result.length,6);
  assert.deepEqual(result.filter(row=>row.status==='clear').map(row=>row.code).sort(),
    ['cron-delivery-missing','quote-or-fx-late','snapshot-catch-up-overdue']);
  for(const row of result.filter(row=>row.status==='open'))assert.ok(result.find(clear=>clear.id===row.incident+':clear'));
  assert.equal(await stmt('SELECT payload FROM rehearsal_snapshots WHERE date=?',previousDate).first('payload'),old);
  assert.equal(await stmt('SELECT count(*) n FROM rehearsal_publications WHERE date=?',date).first('n'),1);
  assert.deepEqual(networkErrors,[]);
});
