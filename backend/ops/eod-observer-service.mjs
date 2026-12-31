import {readFileSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runEodObserver} from './local-eod-observer.mjs';

import {observerAdapters,parseEndpoint} from './observer-evidence.mjs';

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

export function localObserverAdapters(config,{signal,env=process.env,fetcher=fetch,clock=Date.now}){
  const report=checkObserverConfig(config,{local:true});
  if(!report.configured)throw Error(report.defects.join(', '));
  const {collection,delivery}=config;
  const readToken=env[collection.tokenEnv],deliveryToken=env[delivery.tokenEnv];
  return observerAdapters({collection,receiptUrl:delivery.receiptUrl,readToken,deliveryToken},{signal,fetcher,clock});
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
