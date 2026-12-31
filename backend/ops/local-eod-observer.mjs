import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {evaluateEodHealth} from './production-release.mjs';
import {openObserverOutbox} from './observer-outbox.mjs';

export async function runEodObserver({collect,deliver,statePath,intervalMs,signal,onError=console.error}){
  if(!Number.isSafeInteger(intervalMs)||intervalMs<1)throw Error('Invalid observer interval');
  const outbox=openObserverOutbox(statePath);
  try{
    while(!signal.aborted){
      try{
        const sample=await collect();
        const {issues}=evaluateEodHealth(sample);
        outbox.record(issues,sample.now);
      }catch{
        if(!signal.aborted)onError('Observer sample or queue update unavailable');
      }

      // Keep an opening event ahead of its clearance even if delivery is retried.
      const blocked=new Set();
      for(const event of outbox.pending()){
        if(signal.aborted)break;
        if(blocked.has(event.incident))continue;
        try{await deliver(event);outbox.acknowledge(event.id);}
        catch{blocked.add(event.incident);if(!signal.aborted)onError('Alert delivery awaiting acknowledgement');}
      }
      try{await delay(intervalMs,undefined,{signal});}
      catch(error){if(!signal.aborted)throw error;}
    }
  }finally{
    outbox.close();
  }
}

function localUrl(value){
  const url=new URL(value);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password)
    throw Error('Local rehearsal requires an explicit loopback HTTP endpoint');
  return url;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [source,sink,interval,statePath]=process.argv.slice(2);
  if(!statePath)throw Error('Use local-eod-observer.mjs <sample-url> <receipt-url> <interval-ms> <state.sqlite>');
  const sampleUrl=localUrl(source),deliveryUrl=localUrl(sink);
  const stop=new AbortController();
  for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>stop.abort());
  async function request(url,options={}){
    const response=await fetch(url,{...options,redirect:'error',signal:AbortSignal.any([stop.signal,AbortSignal.timeout(2000)])});
    if(!response.ok)throw Error('Local observer request failed');
    return response.json();
  }
  await runEodObserver({statePath,intervalMs:Number(interval),signal:stop.signal,collect:()=>request(sampleUrl),async deliver(event){
    const receipt=await request(deliveryUrl,{method:'POST',headers:{'content-type':'application/json','idempotency-key':event.id},
      body:JSON.stringify(event)});
    if(receipt.id!==event.id)throw Error('Wrong alert acknowledgement');
  }});
}
