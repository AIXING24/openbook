import {all,read,run} from '../storage.mjs';
import {rehearsalDeliveries} from './observer-rehearsal-logs.mjs';

const reply=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
const sourcePaths=['/window','/deliveries','/readiness','/health'];

async function sessions(db){
  return (await all(db,'SELECT date,fx_date,symbols FROM rehearsal_sessions ORDER BY date'))
    .map(row=>({date:row.date,fxDate:row.fx_date,symbols:JSON.parse(row.symbols)}));
}

async function readiness(db){
  const [dates,quotes,fx]=await Promise.all([sessions(db),
    all(db,'SELECT date,symbol,verified_at FROM rehearsal_quotes ORDER BY date,symbol'),
    all(db,'SELECT date,reference_date,verified_at FROM rehearsal_fx')]);
  return dates.map(({date})=>{
    const reference=fx.find(row=>row.date===date);
    return {date,fx:reference?{date:reference.reference_date,verifiedAt:reference.verified_at}:null,
      quotes:quotes.filter(row=>row.date===date).map(row=>({date,symbol:row.symbol,verifiedAt:row.verified_at}))};
  });
}

async function ledgerHealth(db,previousDate){
  const result=await all(db,`SELECT s.date, EXISTS(SELECT 1 FROM rehearsal_checkpoint c WHERE c.date=s.date) pending,
    EXISTS(SELECT 1 FROM rehearsal_snapshots p WHERE p.date=s.date AND json_valid(p.payload)) readable,
    (SELECT count(*) FROM rehearsal_publications a WHERE a.date=s.date) publication_count
    FROM rehearsal_sessions s ORDER BY s.date`);
  const previous=await read(db,'SELECT json_valid(payload) readable FROM rehearsal_snapshots WHERE date=?',previousDate);
  return {previous:{date:previousDate,readable:Boolean(previous?.readable)},
    days:result.map(row=>({date:row.date,pending:Boolean(row.pending),readable:Boolean(row.readable),publicationCount:row.publication_count}))};
}

async function mockReceipt(request,env,now){
  if(request.method!=='POST')return reply({error:'method-not-allowed'},405);
  if(!env.GAINTRACE_OBSERVER_DELIVERY_TOKEN||
    request.headers.get('authorization')!=='Bearer '+env.GAINTRACE_OBSERVER_DELIVERY_TOKEN)return reply({error:'unauthorized'},401);
  const payload=await request.text(),id=request.headers.get('idempotency-key');
  if(payload.length>2048||!/^[a-f0-9-]{36}:(open|clear)$/.test(id??'')||JSON.parse(payload)?.id!==id)
    return reply({error:'invalid-event'},400);
  const {meta}=await run(env.SYNTHETIC_DB,'INSERT OR IGNORE INTO rehearsal_receipts VALUES(?,?,?)',id,payload,now);
  const receipt=await read(env.SYNTHETIC_DB,'SELECT payload FROM rehearsal_receipts WHERE id=?',id);
  if(receipt?.payload!==payload)return reply({error:'receipt-conflict'},409);
  if(meta.changes&&env.REHEARSAL_DROP_FIRST_RECEIPT==='1')return reply({error:'simulated-receipt-loss'},503);
  return reply({id});
}

export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(!sourcePaths.includes(url.pathname)&&url.pathname!=='/receipt')return reply({error:'not-found'},404);
    if(!/^gaintrace-observer-rehearsal-[a-z0-9]{8,16}$/.test(env.REHEARSAL_ID??''))
      return reply({error:'isolated-scope-required'},503);
    const now=Date.now(),db=env.SYNTHETIC_DB;
    try{
      const window=await read(db,'SELECT * FROM rehearsal_window WHERE id=? AND expires_at>?',env.REHEARSAL_ID,now);
      if(!window)return reply({error:'isolated-window-unavailable'},503);
      if(url.pathname==='/receipt')return mockReceipt(request,env,now).catch(()=>reply({error:'receipt-unavailable'},503));
      if(request.method!=='GET')return reply({error:'method-not-allowed'},405);
      if(url.pathname!=='/window'&&url.searchParams.get('window')!==window.id)return reply({error:'wrong-window'},409);
      const shared={windowId:window.id,observedAt:now};
      if(url.pathname==='/window')return reply({...shared,expectedRunning:Boolean(window.expected_running),
        windowOpenAt:window.opens_at,previousDate:window.previous_date,sessions:await sessions(db)});
      if(url.pathname==='/readiness')return reply({...shared,days:await readiness(db)});
      if(url.pathname==='/health')return reply({...shared,...await ledgerHealth(db,window.previous_date)});
      return reply({...shared,...await rehearsalDeliveries({account:env.REHEARSAL_ACCOUNT,token:env.REHEARSAL_LOG_TOKEN,
        pulse:window.id+'-pulse',openedAt:window.opens_at,now})});
    }catch{
      return reply({error:'isolated-evidence-unavailable'},503);
    }
  },
};
