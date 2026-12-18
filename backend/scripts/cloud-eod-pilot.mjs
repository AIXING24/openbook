import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,writeFileSync,unlinkSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isIP} from 'node:net';
import {promisify} from 'node:util';
import {setTimeout as pause} from 'node:timers/promises';
import {buildWorkerUpload} from '../diagnostics/worker-upload-artifact.mjs';
import {target,previous,instruments} from '../diagnostics/eod-pilot-worker.mjs';
import {seedPilot} from '../diagnostics/eod-pilot-seed.mjs';

const execute = promisify(execFile);
const name = 'gaintrace-us3-eod-replay-1218', entry = 'diagnostics/eod-pilot-worker.mjs';
const logFile = 'us3-eod-replay-1218.local.json', privateFile = '.us3-eod-replay-1218-session.local.json';
const [mode, confirmation] = process.argv.slice(2);
assert.equal(process.argv.length,4);
assert.equal(confirmation,'--confirm-scope=' + name);
assert.ok(['run','cleanup','compile','preflight'].includes(mode));
const accountId = JSON.parse(readFileSync('wrangler.local.json','utf8')).account_id;
assert.match(accountId,/^[a-f0-9]{32}$/);
const base = '/accounts/' + accountId;
const worker = base + '/workers/scripts/' + name, d1 = base + '/d1/database';
const cron = '* * * * *';
const start = Date.now(), end = start+39*60000;
const tickers = Object.keys(instruments);
const config = id => ({name, account_id:accountId, main:entry, compatibility_date:'2026-08-06', workers_dev:true,
  preview_urls:false, vars:{PILOT_MODE:'isolated-nvda-eod',PILOT_SCOPE:name,PILOT_START:String(start),PILOT_END:String(end),PILOT_INJECT_FAILURE:'1'}, version_metadata:{binding:'AUTH_VERSION'},
  d1_databases:[{binding:'DB',database_name:name,database_id:id}], triggers:{crons:[]}});
if (mode === 'compile') {
  const artifact = await buildWorkerUpload(config('11111111-1111-4111-8111-111111111111'));
  console.log(JSON.stringify({compiled:true, bytes:artifact.byteLength}));
  process.exit(0);
}

function transfer(url, method='GET', body, headers={}, address) {
  assert.match(url,/^https:\/\/(?:api\.cloudflare\.com\/client\/v4\/|cloudflare-dns\.com\/dns-query\?name=gaintrace-us3-eod-replay-1218\.[a-z0-9-]+\.workers\.dev&type=A$|gaintrace-us3-eod-replay-1218\.[a-z0-9-]+\.workers\.dev\/status$)/);
  return new Promise((resolve,reject) => {
    if(address) assert.equal(isIP(address),4);
    const pin=address?['--resolve',new URL(url).hostname+':443:'+address]:[];
    const child = execFile('/usr/bin/curl',['--disable',...pin,'--config','-','--silent','--show-error','--proto','=https','--max-redirs','0',
      '--max-time','25','--write-out','\n%{http_code}'],{maxBuffer:2300000,timeout:30000},(err,out) => {
      if (err) return reject(new Error('HTTPS transfer unavailable',{cause:Number.isInteger(err.code)?err.code:null}));
      const i = out.lastIndexOf('\n');
      try { resolve({status:Number(out.slice(i+1)),json:JSON.parse(out.slice(0,i))}); }
      catch {resolve({status:Number(out.slice(i+1)),json:null});}
    });
    child.stdin.on('error',() => reject(new Error('HTTPS input unavailable')));
    const lines = [['url',url],['request',method],...Object.entries(headers).map(([k,v])=>['header',k+': '+v])];
    if (body !== undefined) lines.push(['data',typeof body==='string'?body:JSON.stringify(body)]);
    child.stdin.end(lines.map(([k,v])=>k+' = '+JSON.stringify(v)).join('\n')+'\n');
  });
}

async function credentials() {
  const {loadCloudflareAuthorities} = await import('./with-cloudflare-trust.mjs');
  const dir = mkdtempSync(join(tmpdir(),'gaintrace-eod-ca-'));
  try {
    const bundle = join(dir,'verified.pem');
    writeFileSync(bundle,(await loadCloudflareAuthorities()).join('\n')+'\n',{mode:0o600});
    const result = await execute('./node_modules/.bin/wrangler',['auth','token','--json','--config','wrangler.local.json'],
      {env:{...process.env,NODE_EXTRA_CA_CERTS:bundle},timeout:30000});
    return JSON.parse(result.stdout).token;
  } finally {rmSync(dir,{recursive:true,force:true});}
}

let token, state, stage = 'preflight';
const report = {worker:name,target,previous,tickers,historicalReplay:true,startedAt:new Date().toISOString(),observations:[],ticks:[],cleanup:false};
const save = () => writeFileSync(logFile,JSON.stringify(report,null,2)+'\n',{mode:0o600});
const checkpoint = () => writeFileSync(privateFile,JSON.stringify(state),{mode:0o600});
function checkedFile(path) {
  const f=lstatSync(path);
  assert.ok(f.isFile() && (f.mode & 0o777)===0o600);
  return JSON.parse(readFileSync(path,'utf8'));
}
async function api(path,method,body,contentType='application/json') {
  assert.ok(path===base+'/workers/scripts' || path===base+'/workers/subdomain' || [worker,worker+'/settings',worker+'/subdomain',worker+'/secrets',worker+'/schedules',d1,d1+'?per_page=100'].includes(path) ||
    (state?.id && [d1+'/'+state.id,d1+'/'+state.id+'/query'].includes(path)));
  const result = await transfer('https://api.cloudflare.com/client/v4'+path,method,body,
    {Authorization:'Bearer '+token,'Content-Type':contentType});
  if (result.status < 200 || result.status >= 300 || result.json?.success !== true) {
    report.lastApiStatus = result.status;
    throw new Error('Cloudflare API rejected the scoped operation');
  }
  return result.json;
}
async function inventory() {
  const {result:workers} = await api(base+'/workers/scripts');
  const {result:databases,result_info:paging} = await api(d1+'?per_page=100');
  assert.ok(Array.isArray(workers) && Array.isArray(databases) && (paging?.total_pages??1)<=1 && databases.length<100);
  return {worker:workers.find(item=>item.id===name),db:databases.find(item=>item.name===name)};
}
async function clean() {
  if (!state) return;
  const resources = await inventory();
  if (state.triedWorker && resources.worker) {
    const settings = (await api(worker+'/settings')).result;
    assert.ok(settings.bindings.some(binding=>binding.name==='PILOT_SCOPE'&&binding.text===name));
    await api(worker+'/schedules','PUT',[]);
    await api(worker,'DELETE');
  }
  if (state.triedDb && resources.db) {
    if (state.id) assert.equal(resources.db.uuid,state.id);
    assert.match(resources.db.uuid,/^[a-f0-9-]{36}$/);
    state.id=resources.db.uuid;
    await api(d1+'/'+state.id,'DELETE');
  }
  assert.deepEqual(await inventory(),{worker:undefined,db:undefined});
  unlinkSync(privateFile);
  report.cleanup=true;
}
async function sql(statement,params=[]) {
  const {result} = await api(d1+'/'+state.id+'/query','POST',{sql:statement,params});
  assert.ok(result.every(item=>item.success));
  return result.flatMap(item=>item.results);
}

let failure=false;
try {
  if (mode==='run') {
    assert.ok(!existsSync(logFile) && !existsSync(privateFile),'Reserved pilot already used');
  }
  token=await credentials();
  if (mode==='preflight') {
    assert.deepEqual(await inventory(),{worker:undefined,db:undefined});
    console.log(JSON.stringify({preflight:true,isolatedNamesAvailable:true}));
  } else if (mode==='cleanup') {
    const saved=checkedFile(privateFile);
    assert.equal(saved.name,name);
    assert.ok(!saved.id || /^[a-f0-9-]{36}$/.test(saved.id));
    Object.assign(report,checkedFile(logFile));
    state=saved;
  } else {
    assert.deepEqual(await inventory(),{worker:undefined,db:undefined});
    const provider=checkedFile('.massive-secrets.local.json').MASSIVE_API_KEY;
    assert.match(provider,/^[A-Za-z0-9_-]{16,256}$/);
    const auth=randomBytes(32).toString('hex');
    state={name,triedDb:true,triedWorker:false,id:null};
    writeFileSync(privateFile,JSON.stringify(state),{flag:'wx',mode:0o600});
    save();
    stage='database';
    const created=(await api(d1,'POST',{name})).result;
    assert.equal(created.name,name);
    assert.match(created.uuid,/^[a-f0-9-]{36}$/);
    state.id=created.uuid;
    checkpoint();
    await sql(readFileSync('schema.sql','utf8'));
    await seedPilot(sql,tickers);
    stage='deploy';
    const artifact=await buildWorkerUpload(config(state.id));
    state.triedWorker=true;
    checkpoint();
    await api(worker,'PUT',artifact.text,artifact.contentType);
    await api(worker+'/subdomain','POST',{enabled:true,previews_enabled:false});
    await api(worker+'/secrets','PUT',{name:'PILOT_TOKEN',text:auth,type:'secret_text'});
    await api(worker+'/secrets','PUT',{name:'MASSIVE_API_KEY',text:provider,type:'secret_text'});
    const bindings=(await api(worker+'/settings')).result.bindings;
    assert.ok(bindings.some(x=>x.name==='DB'&&x.type==='d1'&&x.id===state.id));
    for (const key of ['PILOT_TOKEN','MASSIVE_API_KEY']) assert.ok(bindings.some(x=>x.name===key&&x.type==='secret_text'));
    const subdomain=(await api(base+'/workers/subdomain')).result.subdomain;
    assert.match(subdomain,/^[a-z0-9-]+$/);
    const host=name+'.'+subdomain+'.workers.dev';
    const url='https://'+host+'/status';
    stage='schedule';
    await api(worker+'/schedules','PUT',[{cron}]);
    const active = (await api(worker+'/schedules')).result;
    assert.deepEqual((active.schedules??active).map(x=>x.cron),[cron]);
    report.armedAt=new Date().toISOString();
    save();
    console.log(JSON.stringify({stage:'armed',target,expiresAt:new Date(end).toISOString()}));
    stage='observe';
    let priorDigest, confirmedAt, address;
    while (Date.now()<end) {
      let observed, outerStatus, curlCode;
      try {
        const {status,json}=await transfer(url,'GET',undefined,{Authorization:'Bearer '+auth},address);
        outerStatus=status;
        if (status===200 && json?.historyReadable && /^[a-f0-9]{64}$/.test(json.priorDigest)) observed=json;
      } catch (error) {curlCode=error.cause??null;}
      if (!observed && !address) {
        try {
          const {json}=await transfer('https://cloudflare-dns.com/dns-query?name='+host+'&type=A','GET',undefined,{Accept:'application/dns-json'});
          address=json?.Answer?.find(a=>a.type===1&&a.name.replace(/\.$/,'')===host&&isIP(a.data)===4)?.data;
        } catch {}
      }
      const item={at:new Date().toISOString(),readable:Boolean(observed),httpStatus:outerStatus??null,curlCode:curlCode??null};
      if (observed) {
        priorDigest??=observed.priorDigest;
        assert.equal(observed.priorDigest,priorDigest,'Prior snapshot changed at the status route');
        item.previousPreserved=true;
        item.targetConfirmed=observed.dates.some(d=>d.date===target&&d.status==='confirmed');
      }
      report.observations.push(item);
      report.ticks=await sql('SELECT * FROM pilot_ticks ORDER BY tick');
      const checks=await sql('SELECT * FROM pilot_snapshot_checks ORDER BY tick');
      priorDigest??=checks.find(row=>row.readable===1)?.digest;
      report.snapshotChecks=checks.map(({digest,...row})=>({...row,previousPreserved:Boolean(digest && digest===priorDigest)}));
      report.writes=await sql('SELECT date,count(*) AS writes FROM pilot_published GROUP BY date');
      report.points=await sql("SELECT date,status,json_array_length(payload,'$.positions') AS positions FROM gt_daily ORDER BY date");
      save();
      if (report.ticks.some(tick=>['confirmed','already-confirmed'].includes(tick.state))) {
        confirmedAt??=Date.now();
        if (Date.now()-confirmedAt>=65000) break;
      }
      if (report.ticks.some(tick=>tick.state==='provider-stop')) break;
      await pause(22000);
    }
    report.confirmed=report.points?.some(point=>point.date===target&&point.status==='confirmed')??false;
    report.completedAutomaticRecovery=report.confirmed && report.ticks.some(x=>x.state==='injected-source-failure');
    if (report.confirmed) {
      assert.deepEqual(report.writes,[{date:target,writes:1}]);
      assert.equal(report.points.find(point=>point.date===target).positions,tickers.length);
      assert.deepEqual(report.ticks.filter(tick=>tick.state==='close-agrees').map(tick=>tick.ticker),tickers);
    }

  }
} catch (error) {
  report.failureStage=stage;
  console.error('Pilot stopped in '+stage+'; sensitive response details withheld.');
  failure=true;
} finally {
  if (state) {
    try {await clean();}
    catch {report.cleanup=false;report.cleanupRecoveryRequired=true;failure=true;}
    report.finishedAt=new Date().toISOString();
    save();
    console.log(JSON.stringify({stage:'finished',confirmed:report.confirmed??false,cleanup:report.cleanup,ticks:report.ticks.length}));
  }
  if (failure) process.exitCode=1;
}
