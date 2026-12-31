export function parseEndpoint(value,local){
  try{
    const url=new URL(value);
    if(url.username||url.password||url.hash)return null;
    if(local)return url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port?url:null;
    return url.protocol==='https:'&&url.hostname!=='localhost'&&url.hostname!=='127.0.0.1'?url:null;
  }catch{return null;}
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
    !isCount(ledger.symbols)||!isCount(ledger.backlogDays)||
    (ledger.catchUpDays!==undefined&&(!isCount(ledger.catchUpDays)||ledger.catchUpDays<ledger.backlogDays))||
    typeof ledger.previousReadable!=='boolean'||
    typeof ledger.newSnapshotReadable!=='boolean'||!Array.isArray(ledger.publicationCounts)||!ledger.publicationCounts.every(isCount))
    throw Error('Observation evidence is incomplete');
  if([runtime.lastTickAt,runtime.cronResumedAt,market.inputsReadyAt].some(value=>value!==null&&value>now))
    throw Error('Observation event time is in the future');
  return {now,expectedRunning:runtime.expectedRunning,windowOpenAt:runtime.windowOpenAt,lastTickAt:runtime.lastTickAt,
    cronResumedAt:runtime.cronResumedAt,consecutiveFailures:runtime.consecutiveFailures,inputsReadyAt:market.inputsReadyAt,
    symbols:ledger.symbols,backlogDays:ledger.backlogDays,catchUpDays:ledger.catchUpDays,previousReadable:ledger.previousReadable,
    newSnapshotReadable:ledger.newSnapshotReadable,publicationCounts:ledger.publicationCounts};
}

export async function requestObserverJson(url,token,{method,headers,body,signal,fetcher=fetch}){
  const timeout=AbortSignal.timeout(2500);
  const reply=await fetcher(url,{method,body,headers:{...headers,authorization:'Bearer '+token},redirect:'manual',
    signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!reply.ok)throw Error('Observer endpoint failed');
  return reply.json();
}

export function observerCollector(collection,readToken,{signal,fetcher,clock=Date.now}={}){
  if(!readToken)throw Error('A read-only observer credential is required');
  return async ()=>{
    const [runtime,market,ledger]=await Promise.all([
      collection.deliveryLogUrl,collection.marketReadinessUrl,collection.ledgerHealthUrl,
    ].map(url=>requestObserverJson(url,readToken,{method:'GET',signal,fetcher})));
    return makeSample(runtime,market,ledger,clock(),collection.maxEvidenceAgeMs);
  };
}

export function observerAdapters({collection,receiptUrl,readToken,deliveryToken},options={}){
  if(!deliveryToken||readToken===deliveryToken)throw Error('Separate read and delivery credentials are required');
  return {
    collect:observerCollector(collection,readToken,{...options,fetcher:options.collectFetcher??options.fetcher}),
    async deliver(event){
      const receipt=await requestObserverJson(receiptUrl,deliveryToken,{method:'POST',
        headers:{'content-type':'application/json','idempotency-key':event.id},body:JSON.stringify(event),
        signal:options.signal,fetcher:options.deliveryFetcher??options.fetcher});
      if(receipt?.id!==event.id)throw Error('Wrong alert acknowledgement');
    },
  };
}
