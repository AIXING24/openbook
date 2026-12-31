import {evaluateEodHealth} from './eod-health.mjs';

export async function observeOnce({collect,deliver,outbox,limit,signal,onError=console.error}){
  try{
    const sample=await collect();
    const {issues}=evaluateEodHealth(sample);
    outbox.record(issues,sample.now);
  }catch{
    if(!signal?.aborted)onError('Observer sample or queue update unavailable');
  }

  // Keep an opening event ahead of its clearance even if delivery is retried.
  const blocked=new Set();
  for(const event of outbox.pending(limit)){
    if(signal?.aborted)break;
    if(blocked.has(event.incident))continue;
    try{await deliver(event);outbox.acknowledge(event.id);}
    catch{blocked.add(event.incident);if(!signal?.aborted)onError('Alert delivery awaiting acknowledgement');}
  }
}
