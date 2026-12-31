import {readFileSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runEodObserver} from './local-eod-observer.mjs';

function parseEndpoint(value,local){
  try{
    const url=new URL(value);
    if(url.username||url.password||url.hash)return null;
    if(local)return url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port?url:null;
    return url.protocol==='https:'&&url.hostname!=='localhost'&&url.hostname!=='127.0.0.1'?url:null;
  }catch{return null;}
}

export function checkObserverConfig(config,{local=false}={}){
  const {collection={},delivery={},schedule={}}=config;
  const defects=[];
  if(config.enabled!==local)defects.push(local?'rehearsal-not-enabled':'production-observer-must-start-disabled');
  for(const slot of ['deliveryLogUrl','marketReadinessUrl','ledgerHealthUrl']){
    if(!parseEndpoint(collection[slot],local))defects.push(slot+'-unconfigured');
  }
  if(!parseEndpoint(delivery.receiptUrl,local))defects.push('receiptUrl-unconfigured');
  const tokenName=/^[A-Z][A-Z0-9_]+$/;
  if(!tokenName.test(collection.tokenEnv??'')||!tokenName.test(delivery.tokenEnv??'')||collection.tokenEnv===delivery.tokenEnv)
    defects.push('read-and-delivery-bindings-unconfigured');
  if(schedule.runner!=='independent-process'||!Number.isSafeInteger(schedule.intervalMs)||schedule.intervalMs<=0||
    !isAbsolute(typeof schedule.statePath==='string'?schedule.statePath:''))defects.push('independent-schedule-or-state-unconfigured');
  if(!Number.isSafeInteger(collection.maxEvidenceAgeMs)||collection.maxEvidenceAgeMs<schedule.intervalMs)
    defects.push('evidence-age-unconfigured');
  return {configured:defects.length===0,defects};
}

const isTime=value=>Number.isSafeInteger(value)&&value>=0;
const isOptionalTime=value=>value===null||isTime(value);
const isCount=value=>Number.isSafeInteger(value)&&value>=0;

function makeSample(runtime,market,ledger,now,maxAge){
  const items=[runtime,market,ledger];
  if(!items.every(item=>item&&typeof item.windowId==='string'&&item.windowId&&item.windowId===runtime.windowId&&
    isTime(item.observedAt)&&item.observedAt<=now&&now-item.observedAt<=maxAge))
    throw Error('Observation window is stale or inconsistent');
  if(typeof runtime.expectedRunning!=='boolean'||!isOptionalTime(runtime.windowOpenAt)||!isOptionalTime(runtime.lastTickAt)||
    !isOptionalTime(runtime.cronResumedAt)||!isCount(runtime.consecutiveFailures)||!isOptionalTime(market.inputsReadyAt)||
    !isCount(ledger.symbols)||!isCount(ledger.backlogDays)||typeof ledger.previousReadable!=='boolean'||
    typeof ledger.newSnapshotReadable!=='boolean'||!Array.isArray(ledger.publicationCounts)||!ledger.publicationCounts.every(isCount))
    throw Error('Observation evidence is incomplete');
  if([runtime.lastTickAt,runtime.cronResumedAt,market.inputsReadyAt].some(value=>value!==null&&value>now))
    throw Error('Observation event time is in the future');
  return {now,expectedRunning:runtime.expectedRunning,windowOpenAt:runtime.windowOpenAt,lastTickAt:runtime.lastTickAt,
    cronResumedAt:runtime.cronResumedAt,consecutiveFailures:runtime.consecutiveFailures,inputsReadyAt:market.inputsReadyAt,
    symbols:ledger.symbols,backlogDays:ledger.backlogDays,previousReadable:ledger.previousReadable,
    newSnapshotReadable:ledger.newSnapshotReadable,publicationCounts:ledger.publicationCounts};
}

export function localObserverAdapters(config,{signal,env=process.env,fetcher=fetch,clock=Date.now}){
  const report=checkObserverConfig(config,{local:true});
  if(!report.configured)throw Error(report.defects.join(', '));
  const {collection,delivery}=config;
  const readToken=env[collection.tokenEnv],deliveryToken=env[delivery.tokenEnv];
  if(!readToken||!deliveryToken||readToken===deliveryToken)throw Error('Separate read and delivery credentials are required');
  async function request(url,token,{method,headers,body}){
    const reply=await fetcher(url,{method,body,headers:{...headers,authorization:'Bearer '+token},redirect:'error',
      signal:AbortSignal.any([signal,AbortSignal.timeout(2500)])});
    if(!reply.ok)throw Error('Observer endpoint failed');
    return reply.json();
  }
  return {
    async collect(){
      const [runtime,market,ledger]=await Promise.all([
        collection.deliveryLogUrl,collection.marketReadinessUrl,collection.ledgerHealthUrl,
      ].map(url=>request(url,readToken,{method:'GET'})));
      return makeSample(runtime,market,ledger,clock(),collection.maxEvidenceAgeMs);
    },
    async deliver(event){
      const receipt=await request(delivery.receiptUrl,deliveryToken,{method:'POST',
        headers:{'content-type':'application/json','idempotency-key':event.id},body:JSON.stringify(event)});
      if(receipt?.id!==event.id)throw Error('Wrong alert acknowledgement');
    },
  };
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [command,path]=process.argv.slice(2);
  const config=JSON.parse(readFileSync(path,'utf8'));
  if(command==='check'){
    const report=checkObserverConfig(config);
    console.log(JSON.stringify(report));
    if(!report.configured)process.exitCode=1;
  }else if(command==='rehearse'){
    const stop=new AbortController();
    for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>stop.abort());
    await runEodObserver({...localObserverAdapters(config,{signal:stop.signal}),signal:stop.signal,
      statePath:config.schedule.statePath,intervalMs:config.schedule.intervalMs});
  }else throw Error('Use eod-observer-service.mjs check|rehearse <config.json>');
}
