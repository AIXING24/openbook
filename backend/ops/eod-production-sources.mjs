import {readLedgerHistoryPage} from '../ledger-history.mjs';
import {usQuotesOpenAt} from '../us-eod-calendar.mjs';
import {all,read} from '../storage.mjs';
import {validDate} from '../validation.mjs';
import {readWorkerDeliveries} from './worker-delivery-log.mjs';

const dayMs=86_400_000;
const paths=new Set(['/window','/deliveries','/readiness','/health']);
const reply=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
const epoch=date=>Date.parse(date+'T00:00:00Z');
const dayBefore=date=>new Date(epoch(date)-dayMs).toISOString().slice(0,10);
const verifiedTime=(time,now)=>Number.isSafeInteger(time)&&time>0&&time<=now;

function approvedScope(env){
  const {account,startDate,endDate,previousDate}=JSON.parse(env.EOD_OBSERVER_SCOPE);
  if(typeof account!=='string'||!/^[\w:-]{1,128}$/.test(account)||
    ![startDate,endDate,previousDate].every(validDate)||previousDate>=startDate||
    startDate>endDate||epoch(endDate)-epoch(startDate)>=14*dayMs||
    !['0','1'].includes(env.EOD_OBSERVER_EXPECTED_RUNNING))throw Error('Invalid observation scope');
  return {account,startDate,endDate,previousDate};
}

async function observationWindow(db,scope,expectedRunning){
  const {account,startDate,endDate,previousDate}=scope;
  const [target,calendar,jobs]=await Promise.all([
    read(db,`SELECT t.next_date,a.generation,a.revision FROM gt_us_eod_target t
      JOIN gt_accounts a ON a.id=t.account WHERE a.id=? AND a.generation IS NOT NULL`,account),
    all(db,'SELECT date,close_et,fx_date FROM gt_us_eod_calendar WHERE date BETWEEN ? AND ? ORDER BY date',startDate,endDate),
    all(db,`SELECT j.id,j.date,p.tc FROM gt_jobs j JOIN gt_accounts a ON a.id=j.account AND a.generation=j.generation
      LEFT JOIN gt_daily d ON d.account=j.account AND d.date=j.date AND d.revision=j.revision AND d.status='confirmed'
      LEFT JOIN gt_positions p ON p.job=j.id AND json_extract(p.payload,'$.shares')<>0
      WHERE j.account=? AND j.date BETWEEN ? AND ? AND j.phase IN ('value','finalize','done')
      AND (j.revision=a.revision OR (j.phase='done' AND d.account IS NOT NULL))
      ORDER BY j.date,p.tc LIMIT 154`,account,startDate,endDate),
  ]);
  const sessions=calendar.filter(row=>row.close_et!==null).map(row=>({
    date:row.date,fxDate:row.fx_date,symbols:jobs.filter(job=>job.date===row.date&&job.tc!==null).map(job=>job.tc),
  }));
  if(!validDate(target?.next_date)||calendar.length!==1+(epoch(endDate)-epoch(startDate))/dayMs||
    !calendar.every((row,index)=>epoch(row.date)===epoch(startDate)+index*dayMs)||
    jobs.length===154||sessions.length>3||sessions.at(-1)?.date!==endDate||sessions.some(s=>s.symbols.length>50))
    throw Error('Observation calendar or checkpoint unavailable');
  if(target.next_date<startDate)throw Error('Observation window excludes the pending checkpoint');

  const knownDates=new Set(jobs.map(job=>job.date));
  const windowOpenAt=usQuotesOpenAt(endDate);
  const revision=target.revision,generation=target.generation;
  const encoded=new TextEncoder().encode(JSON.stringify([scope,generation,revision,expectedRunning,sessions,[...knownDates]]));
  const digest=await crypto.subtle.digest('SHA-256',encoded);
  const windowId=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
  return {windowId,expectedRunning,windowOpenAt,previousDate,sessions,knownDates,revision,generation,nextDate:target.next_date};
}

async function marketReadiness(db,window,now){
  return Promise.all(window.sessions.map(async ({date,symbols})=>{
    if(!window.knownDates.has(date))return {date,quotes:[],fx:null};
    const [rates,quotes]=await Promise.all([
      read(db,`SELECT json_extract(payload,'$.asOfDate') date,json_extract(payload,'$.verifiedAt') verifiedAt
        FROM gt_rates WHERE date=? AND json_extract(payload,'$.basis')='ECB_REFERENCE'
        AND json_type(payload,'$.USDCNY') IN ('integer','real') AND json_type(payload,'$.HKDCNY') IN ('integer','real')
        AND json_extract(payload,'$.USDCNY')>0 AND json_extract(payload,'$.HKDCNY')>0`,date),
      all(db,`SELECT q.tc symbol,json_extract(q.summary,'$.verifiedAt') verifiedAt
        FROM gt_us_eod_quotes q JOIN gt_us_eod_instruments i ON i.tc=q.tc AND i.ticker=q.ticker
        JOIN gt_prices p ON p.date=q.date AND p.tc=q.tc AND p.finalized=1 AND p.px=json_extract(q.summary,'$.close')
        WHERE q.date=? AND q.ready=1 AND q.tc IN (SELECT value FROM json_each(?))`,date,JSON.stringify(symbols)),
    ]);
    return {date,fx:validDate(rates?.date)&&verifiedTime(rates.verifiedAt,now)?rates:null,
      quotes:quotes.filter(row=>verifiedTime(row.verifiedAt,now)).map(row=>({...row,date}))};
  }));
}

async function visiblePoint(db,account,date,revision){
  const row=await readLedgerHistoryPage(db,account,dayBefore(date),false,1);
  const history=row&&JSON.parse(row.payload);
  if(history?.revision!==revision)throw Error('History revision changed');
  const point=history.points[0];
  return point?.date===date&&point;
}

async function ledgerHealth(db,account,window){
  const [previous,days]=await Promise.all([
    visiblePoint(db,account,window.previousDate,window.revision),
    Promise.all(window.sessions.map(async ({date})=>{
      const [point,audit]=await Promise.all([
        visiblePoint(db,account,date,window.revision),
        read(db,'SELECT count,baseline_known FROM gt_us_eod_publications WHERE account=? AND date=?',account,date),
      ]);
      // A pre-audit snapshot cannot establish single publication, even after a rewrite.
      if(point?.status==='confirmed'&&audit?.baseline_known!==1)throw Error('Publication evidence unavailable');
      return {date,pending:window.nextDate<=date,readable:point?.status==='confirmed',publicationCount:audit?.count??0};
    })),
  ]);
  return {previous:{date:window.previousDate,readable:Boolean(previous)},days};
}

export function productionEvidenceSource({clock=Date.now,fetchLogs=fetch}={}){
  return {
    async fetch(request,env){
      const url=new URL(request.url);
      if(!paths.has(url.pathname))return reply({error:'not-found'},404);
      if(request.method!=='GET')return reply({error:'method-not-allowed'},405);
      if(!env.GAINTRACE_EVIDENCE_SOURCE_TOKEN||
        request.headers.get('authorization')!=='Bearer '+env.GAINTRACE_EVIDENCE_SOURCE_TOKEN)
        return reply({error:'unauthorized'},401);
      const isWindow=url.pathname==='/window';
      const parameters=[...url.searchParams.keys()];
      if(isWindow?parameters.length!==0:parameters.length!==1||parameters[0]!=='window')
        return reply({error:'invalid-scope'},400);
      try{
        const scope=approvedScope(env),db=env.OBSERVATION_DB,now=clock();
        const window=await observationWindow(db,scope,env.EOD_OBSERVER_EXPECTED_RUNNING==='1');
        const {windowId,expectedRunning,windowOpenAt,previousDate,sessions}=window;
        const common={windowId,observedAt:now};
        if(isWindow)return reply({...common,expectedRunning,windowOpenAt,previousDate,sessions});
        if(url.searchParams.get('window')!==windowId)return reply({error:'wrong-window'},409);
        let result;
        if(url.pathname==='/deliveries'){
          result=expectedRunning?await readWorkerDeliveries({account:env.EOD_LOG_ACCOUNT,worker:env.EOD_LOG_WORKER,
            token:env.EOD_LOG_READ_TOKEN,openedAt:windowOpenAt,now},fetchLogs):{deliveries:[]};
        }else if(url.pathname==='/readiness'){
          result={days:await marketReadiness(db,window,now)};
        }else{
          result=await ledgerHealth(db,scope.account,window);
        }
        const active=await read(db,'SELECT revision,generation FROM gt_accounts WHERE id=?',scope.account);
        if(active?.revision!==window.revision||active.generation!==window.generation)throw Error('Observation revision changed');
        return reply({...common,...result});
      }catch{
        return reply({error:'evidence-source-unavailable'},503);
      }
    },
  };
}

export default productionEvidenceSource();
