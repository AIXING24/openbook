import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {checkRelease,evaluateEodHealth,verifyEodStopped} from '../ops/production-release.mjs';
import {runUsEodTick} from '../us-eod-worker.mjs';

const minute=60_000, opened=100*minute;
const read=path=>JSON.parse(readFileSync(new URL(path,import.meta.url),'utf8'));
const codes=report=>report.issues.map(item=>item.code);
const health={now:opened,expectedRunning:true,windowOpenAt:opened,lastTickAt:opened,
  inputsReadyAt:opened,cronResumedAt:opened,consecutiveFailures:0,symbols:5,backlogDays:1,
  publicationCounts:[0],previousReadable:true,newSnapshotReadable:false};

test('release draft is blocked and EOD configuration neither runs nor exposes a preview',async()=>{
  const draft=read('../ops/production-release.example.json'),worker=read('../wrangler.us-eod.example.json');
  const report=checkRelease(draft,worker);
  assert.equal(report.ready,false);
  assert.ok(report.problems.includes('production-ledger-api-unavailable'));
  assert.ok(!report.problems.includes('eod-deployment-must-start-disabled-and-private'));
  assert.ok(checkRelease(draft,{...worker,triggers:{crons:['* * * * *']}}).problems.includes('eod-deployment-must-start-disabled-and-private'));
  assert.ok(checkRelease(draft,{...worker,vars:{...worker.vars,MASSIVE_API_KEY:'synthetic'}}).problems.includes('secrets-must-be-bound-outside-the-config'));
  const db={get prepare(){assert.fail('Disabled worker must not access the database');}};
  assert.deepEqual(await runUsEodTick({scheduledTime:opened},{...worker.vars,DB:db},
    {now:opened,fetchSource:()=>assert.fail('Disabled worker requested a source')}),{status:'disabled'});
});

test('a reviewed configuration keeps one matching account and D1 binding',()=>{
  const worker=read('../wrangler.us-eod.example.json');
  const account='synthetic',databaseId='00000000-0000-4000-8000-000000000001';
  worker.vars.US_EOD_ACCOUNT=account;
  worker.d1_databases[0].database_id=databaseId;
  const example={releaseCommit:'1'.repeat(40),ledgerApi:{implementation:'production',entrypoint:'reviewed-worker.mjs',frontendOrigin:'https://ui.example.test',
    apiOrigin:'https://api.example.test',kindeIssuer:'https://test.kinde.com',kindeClientId:'test-client',
    kindeCallback:'https://api.example.test/auth/kinde/callback',account,databaseId},
  eodWorker:{account,databaseId,calendarVerified:true,symbolsVerified:true,backupAndRestoreVerified:true},
  observer:{independentOfEodCron:true,deliveryVerified:true,stopDrillVerified:true}};
  assert.deepEqual(checkRelease(example,worker),{ready:true,problems:[]});
  worker.d1_databases.push({binding:'DB',database_id:'different-database'});
  assert.ok(checkRelease(example,worker).problems.includes('ledger-and-worker-d1-not-verified'));
});

test('observer distinguishes parked Cron, unopened window, missing delivery and late source data',()=>{
  const delay={...health,now:opened+15*minute,lastTickAt:opened,inputsReadyAt:null,consecutiveFailures:3};
  assert.deepEqual(codes(evaluateEodHealth({...delay,expectedRunning:false})),[]);
  assert.deepEqual(codes(evaluateEodHealth({...delay,now:opened-minute})),[]);
  assert.deepEqual(codes(evaluateEodHealth(delay)),['cron-delivery-missing','worker-failed-repeatedly','quote-or-fx-late']);
  assert.equal(evaluateEodHealth(delay).deadlineAt,null);
});

test('catch-up alerts use verified recovery and 30, 60 and 150 minute budgets',()=>{
  const recovered=opened+10*minute;
  for(const [symbols,backlogDays,budget] of [[5,1,30],[15,1,60],[15,3,150]]){
    const sample={...health,symbols,backlogDays,inputsReadyAt:recovered-minute,cronResumedAt:recovered};
    const deadlineAt=recovered+budget*minute;
    const justBefore=evaluateEodHealth({...sample,now:deadlineAt-1,lastTickAt:deadlineAt-minute});
    assert.equal(justBefore.deadlineAt,deadlineAt);
    assert.deepEqual(codes(justBefore),[]);
    assert.deepEqual(codes(evaluateEodHealth({...sample,now:deadlineAt,lastTickAt:deadlineAt})),['snapshot-catch-up-overdue']);
    assert.deepEqual(codes(evaluateEodHealth({...sample,now:deadlineAt,lastTickAt:deadlineAt,newSnapshotReadable:true})),[]);
  }
  const partlyCaughtUp={...health,catchUpDays:3,now:opened+31*minute,lastTickAt:opened+31*minute};
  assert.equal(evaluateEodHealth(partlyCaughtUp).deadlineAt,opened+150*minute);
  assert.deepEqual(codes(evaluateEodHealth(partlyCaughtUp)),[]);
  assert.deepEqual(codes(evaluateEodHealth({...partlyCaughtUp,backlogDays:0,newSnapshotReadable:true,inputsReadyAt:null})),[]);
  assert.deepEqual(codes(evaluateEodHealth({...health,expectedRunning:false,previousReadable:false,publicationCounts:[2]})),
    ['old-snapshot-unreadable','duplicate-publication']);
});

test('stop requires both switches off, drained runs, stable writes and a readable old snapshot',()=>{
  const stable={now:opened+3*minute,disabledAt:opened,enabled:'0',crons:[],leaseUntil:0,inFlight:0,
    before:{at:opened+2*minute,lastTick:opened-minute,publications:1},
    after:{at:opened+3*minute,lastTick:opened-minute,publications:1},previousReadable:true};
  assert.equal(verifyEodStopped(stable).stopped,true);
  assert.ok(verifyEodStopped({...stable,crons:['* * * * *']}).problems.includes('worker-or-cron-still-enabled'));
  assert.ok(verifyEodStopped({...stable,inFlight:1}).problems.includes('drain-not-verified'));
  assert.ok(verifyEodStopped({...stable,after:{...stable.after,lastTick:opened}}).problems.includes('writes-not-stable'));
  assert.ok(verifyEodStopped({...stable,after:{...stable.after,at:stable.before.at}}).problems.includes('stop-observation-window-unverified'));
  assert.ok(verifyEodStopped({...stable,previousReadable:false}).problems.includes('old-snapshot-read-not-verified'));
});
