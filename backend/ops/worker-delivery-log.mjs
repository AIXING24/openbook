const minute=60_000;
const maxDeliveries=240;
const outcomes=new Map([
  ['ok','ok'],['exception','error'],['exceededCpu','error'],
  ['exceededMemory','error'],['canceled','error'],['unknown','error'],
]);

export async function readWorkerDeliveries({account,token,worker,openedAt,now},fetchLogs=fetch){
  if(!/^[a-f0-9]{32}$/.test(account??'')||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker??'')||!token||
    !Number.isSafeInteger(openedAt)||openedAt<0||!Number.isSafeInteger(now)||now<minute||now-openedAt>240*minute)
    throw Error('Telemetry scope unavailable');
  const observedAt=now-minute;
  if(observedAt<=openedAt)return {observedAt,deliveries:[]};
  const reply=await fetchLogs('https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/observability/telemetry/query',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(1200),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({queryId:worker,view:'events',limit:maxDeliveries+1,dry:true,
      timeframe:{from:openedAt,to:observedAt},
      parameters:{filterCombination:'and',filters:[
        {key:'$metadata.service',operation:'eq',type:'string',value:worker},
        {key:'$workers.eventType',operation:'eq',type:'string',value:'scheduled'},
      ]}}),
  });
  if(!reply.ok)throw Error('Worker telemetry query failed');
  const {success,result}=await reply.json();
  const page=result?.events;
  if(success!==true||result?.run?.status!=='COMPLETED'||!Array.isArray(page?.events)||
    !Number.isInteger(page.count)||page.count<0||page.count>page.events.length||page.events.length>maxDeliveries)
    throw Error('Worker telemetry result is incomplete');
  const deliveries=new Map();
  for(const event of page.events){
    const meta=event?.$metadata, info=event?.$workers, deliveredAt=event?.timestamp;
    const outcome=outcomes.get(info?.outcome);
    if(meta?.service!==worker||typeof meta.requestId!=='string'||!meta.requestId||info?.eventType!=='scheduled'||!outcome||
      !Number.isSafeInteger(deliveredAt)||deliveredAt<openedAt||deliveredAt>observedAt)
      throw Error('Unexpected Worker Cron event');
    const previous=deliveries.get(meta.requestId);
    if(previous&&(previous.deliveredAt!==deliveredAt||previous.outcome!==outcome))throw Error('Conflicting Worker Cron event');
    if(!previous)deliveries.set(meta.requestId,{deliveredAt,outcome});
  }
  return {observedAt,deliveries:[...deliveries.values()]};
}
