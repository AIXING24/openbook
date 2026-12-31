import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const minute=60_000;
const shaUuid=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function httpsOrigin(value){
  try{return typeof value==='string'&&new URL(value).protocol==='https:'&&new URL(value).origin===value;}
  catch{return false;}
}

export function checkRelease(draft,worker){
  const problems=[];
  const {ledgerApi:api={},eodWorker:eod={},observer={}}=draft;
  if(!/^[\da-f]{40}$/i.test(draft.releaseCommit??''))problems.push('release-commit-unpinned');
  if(worker.vars?.US_EOD_ENABLED!=='0'||!Array.isArray(worker.triggers?.crons)||worker.triggers.crons.length!==0||
    worker.workers_dev!==false||worker.preview_urls!==false||
    (worker.routes!=null&&(!Array.isArray(worker.routes)||worker.routes.length))||worker.route)
    problems.push('eod-deployment-must-start-disabled-and-private');
  if(Object.hasOwn(worker.vars??{},'MASSIVE_API_KEY')||Object.hasOwn(worker.vars??{},'AUTH_ALLOWED_EMAILS'))
    problems.push('secrets-must-be-bound-outside-the-config');
  if(api.implementation!=='production' || !api.entrypoint)
    problems.push('production-ledger-api-unavailable');
  if(!httpsOrigin(api.frontendOrigin)||!httpsOrigin(api.apiOrigin)||!httpsOrigin(api.kindeIssuer)||!api.kindeClientId||
    api.kindeCallback!==api.apiOrigin+'/auth/kinde/callback')problems.push('origins-and-login-callback-unverified');
  if(!api.account||api.account!==eod.account||worker.vars?.US_EOD_ACCOUNT!==eod.account)
    problems.push('ledger-and-worker-account-do-not-match');
  const bindings=Array.isArray(worker.d1_databases)?worker.d1_databases.filter(binding=>binding.binding==='DB'):[];
  if(!shaUuid.test(api.databaseId??'')||api.databaseId!==eod.databaseId||bindings.length!==1||bindings[0].database_id!==eod.databaseId)
    problems.push('ledger-and-worker-d1-not-verified');
  if(!eod.calendarVerified||!eod.symbolsVerified||!eod.backupAndRestoreVerified)
    problems.push('calendar-symbols-or-backup-unverified');
  if(!observer.independentOfEodCron||!observer.deliveryVerified||!observer.stopDrillVerified)
    problems.push('alert-delivery-or-stop-drill-unverified');
  return {ready:problems.length===0,problems};
}

const timestamp=value=>Number.isSafeInteger(value)&&value>=0;
function issue(code,severity){return {code,severity};}

export function evaluateEodHealth(sample){
  const {now,expectedRunning,windowOpenAt,lastTickAt,inputsReadyAt,cronResumedAt,consecutiveFailures,
    symbols,backlogDays,publicationCounts,previousReadable,newSnapshotReadable}=sample;
  if(!timestamp(now)||typeof expectedRunning!=='boolean')throw Error('Invalid observer sample');
  const issues=[];
  if(previousReadable===false)issues.push(issue('old-snapshot-unreadable','critical'));
  if(Array.isArray(publicationCounts)&&publicationCounts.some(count=>count>1))issues.push(issue('duplicate-publication','critical'));
  if(typeof previousReadable!=='boolean'||!Array.isArray(publicationCounts))issues.push(issue('monitor-evidence-missing','warn'));
  if(!expectedRunning)return {deadlineAt:null,issues};

  // Window time comes from the trading calendar. Unknown input readiness must
  // surface as a delay, rather than starting the recovery clock with a guess.
  if(!timestamp(windowOpenAt)){
    issues.push(issue('monitor-window-missing','warn'));
    return {deadlineAt:null,issues};
  }
  if(now<windowOpenAt)return {deadlineAt:null,issues};
  if(now-Math.max(windowOpenAt,timestamp(lastTickAt)?lastTickAt:0)>=3*minute)
    issues.push(issue('cron-delivery-missing','warn'));
  if(consecutiveFailures>=3)issues.push(issue('worker-failed-repeatedly','warn'));
  if(!timestamp(inputsReadyAt)&&now-windowOpenAt>=15*minute)issues.push(issue('quote-or-fx-late','warn'));

  let budget;
  if(Number.isInteger(symbols)&&symbols>=0&&symbols<=15){
    if(backlogDays===1)budget=symbols<=5?30:60;
    if(backlogDays===2||backlogDays===3)budget=150;
  }
  if(budget===undefined)issues.push(issue('workload-outside-acceptance','warn'));
  const deadlineAt=budget!==undefined&&timestamp(inputsReadyAt)&&timestamp(cronResumedAt)
    ? Math.max(windowOpenAt,inputsReadyAt,cronResumedAt)+budget*minute : null;
  if(deadlineAt!==null&&now>=deadlineAt&&newSnapshotReadable!==true)
    issues.push(issue('snapshot-catch-up-overdue','critical'));
  return {deadlineAt,issues};
}

export function verifyEodStopped({now,disabledAt,enabled,crons,leaseUntil,inFlight,before,after,previousReadable}){
  const problems=[];
  if(enabled!=='0'||!Array.isArray(crons)||crons.length)problems.push('worker-or-cron-still-enabled');
  if(!timestamp(now)||!timestamp(disabledAt)||now-disabledAt<3*minute||!timestamp(leaseUntil)||leaseUntil>now||inFlight!==0)
    problems.push('drain-not-verified');
  if(!timestamp(before?.at)||!timestamp(after?.at)||before.at<Math.max(disabledAt+2*minute,leaseUntil)||
    after.at-before.at<minute||after.at>now)problems.push('stop-observation-window-unverified');
  if(!before||!after||!Object.hasOwn(before,'lastTick')||!Object.hasOwn(after,'lastTick')||
    !Number.isInteger(before.publications)||!Number.isInteger(after.publications)||
    before.lastTick!==after.lastTick||before.publications!==after.publications)problems.push('writes-not-stable');
  if(previousReadable!==true)problems.push('old-snapshot-read-not-verified');
  return {stopped:problems.length===0,problems};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [command,input,workerConfig]=process.argv.slice(2);
  const read=path=>JSON.parse(readFileSync(path,'utf8'));
  if(command==='preflight'){
    const report=checkRelease(read(input),read(workerConfig));
    console.log(JSON.stringify(report));
    if(!report.ready)process.exitCode=1;
  }else if(command==='observe')console.log(JSON.stringify(evaluateEodHealth(read(input))));
  else if(command==='verify-stop'){
    const report=verifyEodStopped(read(input));
    console.log(JSON.stringify(report));
    if(!report.stopped)process.exitCode=1;
  }else throw Error('Use preflight <release.json> <worker.json>, observe <sample.json>, or verify-stop <sample.json>');
}
