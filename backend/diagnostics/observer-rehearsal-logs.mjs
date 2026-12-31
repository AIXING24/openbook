const minute=60_000;
const maxDeliveries=240;
const outcomes=new Map([
  ['ok','ok'],['exception','error'],['exceededCpu','error'],
  ['exceededMemory','error'],['canceled','error'],['unknown','error'],
]);

export async function rehearsalDeliveries({account,token,pulse,openedAt,now},fetchLogs=fetch){
  if(!/^[a-f0-9]{32}$/.test(account??'')||!/^gaintrace-observer-rehearsal-[a-z0-9]{8,16}-pulse$/.test(pulse??'')||
    !token||!Number.isSafeInteger(openedAt)||!Number.isSafeInteger(now)||openedAt<0||now-openedAt>180*minute)
    throw Error('Isolated telemetry scope unavailable');
  const observedAt=now-minute;
  if(observedAt<=openedAt)return {observedAt,deliveries:[]};
  const reply=await fetchLogs('https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/observability/telemetry/query',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(1200),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({queryId:pulse,view:'events',limit:maxDeliveries+1,dry:true,
      timeframe:{from:openedAt,to:observedAt},
      parameters:{filterCombination:'and',filters:[
        {key:'$metadata.service',operation:'eq',type:'string',value:pulse},
        {key:'$workers.eventType',operation:'eq',type:'string',value:'scheduled'},
      ]}}),
  });
  if(!reply.ok)throw Error('Isolated telemetry query failed');
  const {success,result}=await reply.json();
  const page=result?.events;
  if(success!==true||result?.run?.status!=='COMPLETED'||!Array.isArray(page?.events)||
    !Number.isInteger(page.count)||page.count<0||page.count>page.events.length||page.events.length>maxDeliveries)
    throw Error('Isolated telemetry result is incomplete');
  const deliveries=new Map();
  for(const event of page.events){
    const meta=event?.$metadata, info=event?.$workers, deliveredAt=event?.timestamp;
    const outcome=outcomes.get(info?.outcome);
    if(meta?.service!==pulse||!meta.requestId||info?.eventType!=='scheduled'||!outcome||
      !Number.isSafeInteger(deliveredAt)||deliveredAt<openedAt||deliveredAt>observedAt)
      throw Error('Unexpected isolated Cron event');
    const previous=deliveries.get(meta.requestId);
    if(previous&&(previous.deliveredAt!==deliveredAt||previous.outcome!==outcome))throw Error('Conflicting isolated Cron event');
    if(!previous)deliveries.set(meta.requestId,{deliveredAt,outcome});
  }
  return {observedAt,deliveries:[...deliveries.values()]};
}
