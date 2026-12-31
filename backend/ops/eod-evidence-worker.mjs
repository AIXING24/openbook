import {validDate} from '../validation.mjs';

const sourceOrigin='https://evidence-source.internal';
const missedDeliveryMs=3*60_000;
const timestamp=value=>Number.isSafeInteger(value)&&value>=0;
const observedTime=(value,observedAt)=>timestamp(value)&&value<=observedAt;
const unique=values=>new Set(values).size===values.length;

async function readSource(binding,path,windowId,token){
  const url=new URL(path,sourceOrigin);
  if(windowId)url.searchParams.set('window',windowId);
  const result=await binding.fetch(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(1500),
    ...(token?{headers:{authorization:'Bearer '+token}}:{})});
  if(!result.ok)throw Error('Evidence source unavailable');
  const body=await result.json();
  if(!body||!timestamp(body.observedAt)||typeof body.windowId!=='string'||!body.windowId||
    (windowId&&body.windowId!==windowId))throw Error('Evidence source window mismatch');
  return body;
}

function validateWindow(window){
  const {expectedRunning,windowOpenAt,previousDate,sessions}=window;
  if(typeof expectedRunning!=='boolean'||(windowOpenAt!==null&&!timestamp(windowOpenAt))||!validDate(previousDate)||
    !Array.isArray(sessions)||sessions.length>30||
    !sessions.every(row=>validDate(row?.date)&&row.date>previousDate&&validDate(row.fxDate)&&row.fxDate<=row.date&&
      Array.isArray(row.symbols)&&row.symbols.length<=50&&row.symbols.every(symbol=>typeof symbol==='string'&&symbol.length>0)&&
      unique(row.symbols))||!unique(sessions.map(row=>row.date)))
    throw Error('Invalid observation window');
}

function cronEvidence(window,{observedAt,deliveries}){
  if(!Array.isArray(deliveries)||deliveries.length>240||!deliveries.every(row=>
    observedTime(row?.deliveredAt,observedAt)&&['ok','error','running'].includes(row.outcome))||
    !unique(deliveries.map(row=>row.deliveredAt)))throw Error('Incomplete Cron delivery evidence');
  const {expectedRunning,windowOpenAt}=window;
  let lastTickAt=null,cronResumedAt=null,consecutiveFailures=0;
  for(const {deliveredAt,outcome} of [...deliveries].sort((a,b)=>a.deliveredAt-b.deliveredAt)){
    if(windowOpenAt===null||deliveredAt<windowOpenAt)continue;
    if(deliveredAt-(lastTickAt??windowOpenAt)>=missedDeliveryMs)cronResumedAt=deliveredAt;
    lastTickAt=deliveredAt;
    if(outcome==='ok')consecutiveFailures=0;
    if(outcome==='error')consecutiveFailures++;
  }
  return {expectedRunning,windowOpenAt,lastTickAt,cronResumedAt,consecutiveFailures};
}

function marketEvidence(window,{observedAt,days}){
  if(!Array.isArray(days)||days.length>30||!days.every(day=>validDate(day?.date)&&Array.isArray(day.quotes)&&
    day.quotes.length<=50&&day.quotes.every(row=>typeof row?.symbol==='string'&&validDate(row.date)&&
      observedTime(row.verifiedAt,observedAt))&&unique(day.quotes.map(row=>row.symbol))&&
    (day.fx===null||(validDate(day.fx?.date)&&observedTime(day.fx.verifiedAt,observedAt))))||
    !unique(days.map(row=>row.date)))throw Error('Incomplete market evidence');
  let inputsReadyAt=null;
  for(const {date,fxDate,symbols} of window.sessions){
    const day=days.find(row=>row.date===date);
    if(day?.fx?.date!==fxDate)return {inputsReadyAt:null};
    inputsReadyAt=Math.max(inputsReadyAt??0,day.fx.verifiedAt);
    for(const symbol of symbols){
      const quote=day.quotes.find(row=>row.symbol===symbol&&row.date===date);
      if(!quote)return {inputsReadyAt:null};
      inputsReadyAt=Math.max(inputsReadyAt,quote.verifiedAt);
    }
  }
  return {inputsReadyAt};
}

function ledgerEvidence(window,{previous,days}){
  if(previous?.date!==window.previousDate||typeof previous.readable!=='boolean'||!Array.isArray(days)||days.length>30||
    !days.every(row=>validDate(row?.date)&&typeof row.pending==='boolean'&&typeof row.readable==='boolean'&&
      timestamp(row.publicationCount))||!unique(days.map(row=>row.date)))throw Error('Incomplete ledger health evidence');
  const tracked=window.sessions.map(({date})=>days.find(row=>row.date===date));
  if(tracked.some(row=>!row))throw Error('Missing ledger health evidence');
  return {
    symbols:Math.max(0,...window.sessions.map(row=>row.symbols.length)),
    backlogDays:tracked.filter(row=>row.pending||!row.readable).length,
    catchUpDays:tracked.length,
    previousReadable:previous.readable,newSnapshotReadable:tracked.length>0&&tracked.every(row=>row.readable),
    publicationCounts:tracked.map(row=>row.publicationCount),
  };
}

const collectors=new Map([
  ['/cron',{binding:'CRON_SOURCE',path:'/deliveries',project:cronEvidence}],
  ['/market',{binding:'MARKET_SOURCE',path:'/readiness',project:marketEvidence}],
  ['/ledger',{binding:'LEDGER_SOURCE',path:'/health',project:ledgerEvidence}],
]);
const reply=(payload,status=200)=>Response.json(payload,{status,headers:{'cache-control':'no-store'}});

export default {
  async fetch(request,env){
    const route=collectors.get(new URL(request.url).pathname);
    if(!route)return reply({error:'not-found'},404);
    if(request.method!=='GET')return reply({error:'method-not-allowed'},405);
    if(!env.GAINTRACE_OBSERVER_READ_TOKEN||
      request.headers.get('authorization')!=='Bearer '+env.GAINTRACE_OBSERVER_READ_TOKEN)return reply({error:'unauthorized'},401);
    try{
      const token=env.GAINTRACE_EVIDENCE_SOURCE_TOKEN;
      const window=await readSource(env.WINDOW_SOURCE,'/window',null,token);
      validateWindow(window);
      const source=await readSource(env[route.binding],route.path,window.windowId,token);
      return reply({...route.project(window,source),windowId:window.windowId,
        observedAt:Math.min(window.observedAt,source.observedAt)});
    }catch{
      return reply({error:'evidence-unavailable'},503);
    }
  },
};
