import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as nextTask} from 'node:timers/promises';
import {beginSpans,finishSpans,elapsedUs,span} from './us-eod-cpu-spans.mjs';
import {ledgerRoute} from '../ledger-routes.mjs';
import {meteredDatabase} from './upload-cloud.mjs';

const root = new URL('../', import.meta.url);
const worker = new URL('us-eod-worker.mjs', root);
const spanModule = new URL('us-eod-cpu-spans.mjs', import.meta.url);
const rewrites = [
  ['return boundedSourceText(response, limit);', "return asyncSpan('body', () => boundedSourceText(response, limit));"],
  ["payload = JSON.parse(await sourceText(fetchSource, 'https://api.massive.com' + path, 16_384, {authorization: 'Bearer ' + key}));",
   "const body = await sourceText(fetchSource, 'https://api.massive.com' + path, 16_384, {authorization: 'Bearer ' + key});\n    payload = span('json', () => JSON.parse(body));"],
  ["assessMassiveSummary(payload, context).status", "span('evidence', () => assessMassiveSummary(payload, context)).status"],
  ["const candidate = JSON.parse(summary);", "const candidate = span('json', () => JSON.parse(summary));"],
  ["const evidence = assessMassiveClose(candidate, payload, context);", "const evidence = span('evidence', () => assessMassiveClose(candidate, payload, context));"]
];
const hooks=registerHooks({load(url,context,next){
  const result=next(url,context);
  if(url!==worker.href)return result;
  let source=String(result.source);
  for(const [from,to] of rewrites){
    assert.equal(source.split(from).length,2,'Expected instrumentation seam changed');
    source=source.replace(from,to);
  }
  return {...result,source:`import {span,asyncSpan} from '${spanModule.href}';\n`+source};
}});
const {runStageFaultTick,stageFaultSchema}=await import(new URL('diagnostics/us-eod-stage-faults.mjs',root));
hooks.deregister();

const schema=['schema.sql','schema-us-eod.sql'].map(path=>readFileSync(new URL(path,root),'utf8')).join('\n');
const account='cpu-detached-fixture', prior='2026-12-16', dates=['2026-12-17','2026-12-18','2026-12-21'];
const minute=60_000, start=Date.parse('2026-12-22T03:01:27Z');
const request=new Request('https://fixture.invalid/history');
const price=date=>120+dates.indexOf(date);
const oldPoint={date:prior,source:'SYNTHETIC_BASELINE',positions:[],status:'confirmed'};
function source(input){
  const url=new URL(input);
  if (url.hostname==='data-api.ecb.europa.eu'){
    const date=url.searchParams.get('startPeriod');
    assert.ok(dates.includes(date));
    assert.equal(url.searchParams.get('endPeriod'),date);
    return new Response([
      'KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS',
      ...[['USD',1.25],['CNY',8.75],['HKD',9.75]].map(([cur,rate])=>['EXR.D.'+cur+'.EUR.SP00.A','D',cur,'EUR','SP00','A',date,rate,'A'].join(','))
    ].join('\n'));
  }
  assert.equal(url.hostname,'api.massive.com');
  const parts=url.pathname.split('/'), date=parts.at(-1), isSummary=parts[2]==='open-close';
  const symbol=parts[isSummary?3:4];
  assert.ok(dates.includes(date));
  assert.equal(url.searchParams.get('adjusted'),'false');
  return isSummary
    ? Response.json({status:'OK',symbol,from:date,open:101,low:95,high:160,close:price(date)})
    : Response.json({status:'OK',ticker:symbol,adjusted:false,resultsCount:1,results:[
      {t:Date.parse(date+'T02:00:00Z'),o:101,l:95,h:160,c:price(date)}
    ]});
}
function open(size){
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(schema+'\n'+stageFaultSchema+';');
  const sql=(query,...args)=>sqlite.prepare(query).run(...args);
  sql("INSERT INTO gt_accounts(id,generation,metadata,revision) VALUES(?,'synthetic','{}',1)",account);
  sql("INSERT INTO gt_jobs(id,account,generation,date,revision,phase) VALUES('prior',?,'synthetic',?,1,'done')",account,prior);
  sql("INSERT INTO gt_daily VALUES(?,?,1,'confirmed',?)",account,prior,JSON.stringify(oldPoint));
  sql('INSERT INTO gt_us_eod_target(account,next_date) VALUES(?,?)',account,dates[0]);
  for (const date of dates) sql("INSERT INTO gt_us_eod_calendar VALUES(?,'16:00',?)",date,date);
  for (const date of ['2026-12-19','2026-12-20']) sql('INSERT INTO gt_us_eod_calendar VALUES(?,NULL,NULL)',date);
  for (let i=0;i<size;i++){
    const symbol='TEST'+String(i+1).padStart(2,'0'),tc='us'+symbol,shares=i+1;
    sql('INSERT INTO gt_us_eod_instruments VALUES(?,?)',tc,symbol);
    sql("INSERT INTO gt_positions(job,tc,cur,payload) VALUES('prior',?,'USD',?)",tc,
      JSON.stringify({cur:'USD',shares,cost:100*shares,avg:100,realized:0,dividend:0,purchases:100*shares}));
  }
  sqlite.exec(`CREATE TABLE audit_publications(date TEXT);
    CREATE TRIGGER audit_created AFTER INSERT ON gt_daily BEGIN INSERT INTO audit_publications VALUES(NEW.date); END;
    CREATE TRIGGER audit_updated AFTER UPDATE ON gt_daily BEGIN INSERT INTO audit_publications VALUES(NEW.date); END;`);
  function prepare(query,params=[]){
    const classify=/^\s*SELECT\b/i.test(query)?'d1Read':'d1Write';
    return {
      bind(...values){return prepare(query,values);},
      first(){return span(classify,()=>sqlite.prepare(query).get(...params)??null);},
      all(){return span(classify,()=>{
        const results=sqlite.prepare(query).all(...params);
        return {results,meta:{rows_read:results.length,rows_written:0}};
      });},
      run(){return span(classify,()=>{
        const {changes}=sqlite.prepare(query).run(...params);
        return {meta:{changes,rows_read:0,rows_written:changes}};
      });}
    };
  }
  const db={prepare,batch(statements){
    span('d1Write',()=>sqlite.exec('BEGIN IMMEDIATE'));
    try{
      const results=statements.map(statement=>statement.run());
      span('d1Write',()=>sqlite.exec('COMMIT'));
      return results;
    }catch(error){span('d1Write',()=>sqlite.exec('ROLLBACK'));throw error;}
  }};
  return {db,sqlite};
}

const totals=()=>({businessWindow:0,audit:0,quote:0,quoteCalls:0,body:0,json:0,evidence:0,d1Read:0,d1Write:0});
function accumulate(dst,src){for(const key in src)dst[key]+=src[key];}
async function inspectHistory(db){
  const began=process.cpuUsage();
  const witness=meteredDatabase(db);
  const response=await ledgerRoute(request,{DB:witness.database,VALIDATION_MODE:'mock-only'},account);
  assert.equal(response.status,200);
  const json=await response.json();
  assert.deepEqual(json.points[0],oldPoint);
  assert.ok(witness.metrics.complete);
  return elapsedUs(began);
}
export async function replay(size,mode){
  const {db,sqlite}=open(size), result=totals(), faults={}, sequence=[];
  let published=0;
  try {
    for(let n=0;n<170&&published<3;n++){
      const tick=start+n*minute;
      const began=process.cpuUsage();
      beginSpans();
      const meter=meteredDatabase(db);
      const step=await runStageFaultTick({scheduledTime:tick}, {
        DB:meter.database,US_EOD_ACCOUNT:account,US_EOD_ENABLED:'1',MASSIVE_API_KEY:'synthetic-source-key',
        VALIDATION_MODE:'mock-only',PILOT_STAGE_FAULTS:'isolated-synthetic-only'
      },{clock:()=>tick+250,fetchFixture:source});
      const parts=finishSpans();
      const business=elapsedUs(began);
      assert.ok(meter.metrics.complete);
      if (step.result.phase==='quote-summary'||step.result.phase==='quote-confirmed'||step.result.reason==='quotes'){
        result.quote+=business;
        result.quoteCalls++;
        accumulate(result,parts);
      }
      if(step.fault)faults[step.fault]=(faults[step.fault]??0)+1;
      if(step.result.status==='confirmed')published++;
      sequence.push([step.result.status,step.result.phase??step.result.reason??null,step.fault]);
      if(mode==='inline'){
        const audit=await inspectHistory(db);
        result.audit+=audit;
        result.businessWindow+=business+audit;
      }else{
        // Finish the business invocation before a separate local audit task reads the same state.
        result.businessWindow+=business;
        await nextTask();
        result.audit+=await inspectHistory(db);
      }
    }
    assert.equal(published,3);
    assert.deepEqual(faults,{skipped:1,'fx-unavailable':1,'source-unavailable':3,'abandoned-lease':1});
    const lease=sequence.findIndex(step=>step[2]==='abandoned-lease');
    assert.equal(sequence[lease][1],'quote-summary');
    assert.equal(sequence[lease+1][0],'idle');
    assert.equal(sequence[lease+2][1],'quote-confirmed');
    assert.deepEqual(sqlite.prepare('SELECT date FROM audit_publications ORDER BY rowid').all().map(row=>row.date),dates);
    const points=sqlite.prepare('SELECT payload FROM gt_daily WHERE account=? ORDER BY date').all(account).map(row=>JSON.parse(row.payload));
    assert.deepEqual(points[0],oldPoint);
    for(const point of points.slice(1)){
      delete point.generatedAt;
      assert.equal(point.positions.length,size);
      assert.ok(point.positions.every(row=>row.px===price(point.date)));
    }
    return {result,signature:JSON.stringify({points,sequence}),ticks:sequence.length};
  }finally{sqlite.close();}
}
const median=values=>{const sorted=values.toSorted((a,b)=>a-b),i=Math.floor(sorted.length/2);return sorted.length%2?sorted[i]:(sorted[i-1]+sorted[i])/2;};
const metric=values=>({medianUs:median(values),minUs:Math.min(...values),maxUs:Math.max(...values)});
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report={node:process.version,arch:process.arch,pairsPerSize:12,backlogDays:3,results:{}};
  for(const size of [5,15]){
    const pairs=[];
    for(let i=-2;i<12;i++){
      const pair={};
      for(const mode of i%2===0?['inline','detached']:['detached','inline'])pair[mode]=await replay(size,mode);
      assert.equal(pair.inline.signature,pair.detached.signature,'Different outputs or checkpoint sequence');
      assert.equal(pair.inline.ticks,pair.detached.ticks);
      if(i>=0)pairs.push(Object.fromEntries(Object.entries(pair).map(([mode,{result,ticks}])=>[mode,{...result,ticks}])));
    }
    const m=project=>metric(pairs.map(project));
    report.results[size]={
      ticks:pairs[0].inline.ticks,quoteCalls:pairs[0].inline.quoteCalls,
      inlineBusiness:m(p=>p.inline.businessWindow),detachedBusiness:m(p=>p.detached.businessWindow),
      pairedSaved:m(p=>p.inline.businessWindow-p.detached.businessWindow),
      pairedSavedShare:median(pairs.map(p=>(p.inline.businessWindow-p.detached.businessWindow)/p.inline.businessWindow)),
      detachedAudit:m(p=>p.detached.audit),detachedBoth:m(p=>p.detached.businessWindow+p.detached.audit),
      quote:Object.fromEntries(['quote','body','json','evidence','d1Read','d1Write'].map(field=>[field,m(p=>p.detached[field])])),
      quoteResidual:m(({detached:d})=>d.quote-d.body-d.json-d.evidence-d.d1Read-d.d1Write),
      quoteDatabaseShare:median(pairs.map(({detached:d})=>(d.d1Read+d.d1Write)/d.quote)),
      samples:pairs,
    };
  }
  console.log(JSON.stringify(report,null,2));
}
