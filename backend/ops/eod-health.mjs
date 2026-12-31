const minute=60_000;
const timestamp=value=>Number.isSafeInteger(value)&&value>=0;
function issue(code,severity){return {code,severity};}

export function evaluateEodHealth(sample){
  const {now,expectedRunning,windowOpenAt,lastTickAt,inputsReadyAt,cronResumedAt,consecutiveFailures,
    symbols,backlogDays,catchUpDays=backlogDays,publicationCounts,previousReadable,newSnapshotReadable}=sample;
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
  if(backlogDays!==0&&!timestamp(inputsReadyAt)&&now-windowOpenAt>=15*minute)issues.push(issue('quote-or-fx-late','warn'));

  let budget;
  if(backlogDays>0&&Number.isInteger(symbols)&&symbols>=0&&symbols<=15){
    if(catchUpDays===1)budget=symbols<=5?30:60;
    if(catchUpDays===2||catchUpDays===3)budget=150;
  }
  if(budget===undefined&&backlogDays!==0)issues.push(issue('workload-outside-acceptance','warn'));
  const deadlineAt=budget!==undefined&&timestamp(inputsReadyAt)&&timestamp(cronResumedAt)
    ? Math.max(windowOpenAt,inputsReadyAt,cronResumedAt)+budget*minute : null;
  if(deadlineAt!==null&&now>=deadlineAt&&newSnapshotReadable!==true)
    issues.push(issue('snapshot-catch-up-overdue','critical'));
  return {deadlineAt,issues};
}
