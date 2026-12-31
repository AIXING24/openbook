import {DurableObject} from 'cloudflare:workers';
import {observeOnce} from './observer-cycle.mjs';
import {observerAdapters,observerCollector,parseEndpoint} from './observer-evidence.mjs';
import {observerSchema,recordObserverIssues} from './observer-incidents.mjs';
import {resendDelivery} from './observer-resend.mjs';

const tickUrl='https://observer.internal/tick';
const maxDeliveriesPerTick=8;

function sqliteOutbox(storage){
  const sql=storage.sql;
  sql.exec(observerSchema);
  sql.exec(`CREATE TABLE IF NOT EXISTS resend_attempts (
    id TEXT PRIMARY KEY, incident TEXT NOT NULL, first_attempt_at INTEGER NOT NULL,
    payload TEXT NOT NULL, needs_review INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS resend_review_incident ON resend_attempts(incident) WHERE needs_review=1;`);
  return {
    record(issues,observedAt){
      storage.transactionSync(()=>{
        recordObserverIssues(issues,observedAt,{
          active:sql.exec('SELECT code,incident,severity FROM active_incidents').toArray(),
          addActive:(code,incident,severity)=>sql.exec('INSERT INTO active_incidents VALUES(?,?,?)',code,incident,severity),
          removeActive:code=>sql.exec('DELETE FROM active_incidents WHERE code=?',code),
          enqueue:event=>sql.exec('INSERT INTO pending_alerts(id,payload) VALUES(?,?)',event.id,JSON.stringify(event)),
        });
      });
    },
    pending:limit=>sql.exec(`SELECT pending.payload FROM pending_alerts pending
      WHERE NOT EXISTS (SELECT 1 FROM resend_attempts held
        WHERE held.needs_review=1 AND held.incident=json_extract(pending.payload,'$.incident'))
      ORDER BY pending.sequence LIMIT ?`,limit)
      .toArray().map(row=>JSON.parse(row.payload)),
    acknowledge(id){
      storage.transactionSync(()=>{
        sql.exec('DELETE FROM pending_alerts WHERE id=?',id);
        sql.exec('DELETE FROM resend_attempts WHERE id=?',id);
      });
    },
    prepareResend(event,payload,now){
      return storage.transactionSync(()=>{
        sql.exec(`INSERT INTO resend_attempts(id,incident,first_attempt_at,payload)
          VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING`,event.id,event.incident,now,payload);
        return sql.exec('SELECT first_attempt_at,payload FROM resend_attempts WHERE id=?',event.id).one();
      });
    },
    holdResend:id=>sql.exec('UPDATE resend_attempts SET needs_review=1 WHERE id=?',id),
  };
}

function workerAdapters(env,outbox){
  const externalEndpoints=[env.OBSERVER_CRON_URL,env.OBSERVER_MARKET_URL,env.OBSERVER_LEDGER_URL];
  const evidence=env.OBSERVER_EVIDENCE;
  if(evidence&&externalEndpoints.some(Boolean))throw Error('Select one observer evidence transport');
  const endpoints=evidence?['cron','market','ledger'].map(route=>'https://observer-evidence.internal/'+route):externalEndpoints;
  if(!endpoints.every(value=>parseEndpoint(value,false)))throw Error('Observer HTTPS endpoints are not configured');
  const [deliveryLogUrl,marketReadinessUrl,ledgerHealthUrl]=endpoints;
  const collection={deliveryLogUrl,marketReadinessUrl,ledgerHealthUrl,maxEvidenceAgeMs:120_000};
  const readToken=env.GAINTRACE_OBSERVER_READ_TOKEN;
  const collectFetcher=evidence?(url,options)=>evidence.fetch(url,options):undefined;
  const receipt=env.OBSERVER_RECEIPTS;
  if(receipt&&(env.OBSERVER_RECEIPT_URL||env.OBSERVER_DELIVERY==='resend'))
    throw Error('Select one observer receipt transport');
  if(env.OBSERVER_DELIVERY==='resend'){
    const apiKey=env.RESEND_API_KEY;
    if(readToken===apiKey)throw Error('Separate read and delivery credentials are required');
    return {collect:observerCollector(collection,readToken,{fetcher:collectFetcher}),
      deliver:resendDelivery({apiKey,from:env.OBSERVER_RESEND_FROM,to:env.OBSERVER_RESEND_TO},outbox)};
  }
  const receiptUrl=receipt?'https://observer-receipts.internal/receipt':env.OBSERVER_RECEIPT_URL;
  if((env.OBSERVER_DELIVERY??'webhook')!=='webhook'||!parseEndpoint(receiptUrl,false))
    throw Error('Observer Webhook is not configured');
  const deliveryFetcher=receipt?(url,options)=>receipt.fetch(url,options):undefined;
  return observerAdapters({collection,receiptUrl,readToken,deliveryToken:env.GAINTRACE_OBSERVER_DELIVERY_TOKEN},
    {collectFetcher,deliveryFetcher});
}

export class ObserverOutbox extends DurableObject{
  async fetch(request){
    if(request.method!=='POST'||request.url!==tickUrl)return new Response(null,{status:404});
    if(this.env.OBSERVER_ENABLED!=='1')return new Response(null,{status:204});
    // Outbound fetches can interleave in one object. Coalesce concurrent ticks
    // so they cannot submit the same pending event before the first receipt.
    if(!this.running){
      this.outbox??=sqliteOutbox(this.ctx.storage);
      this.running=observeOnce({...workerAdapters(this.env,this.outbox),outbox:this.outbox,limit:maxDeliveriesPerTick})
        .finally(()=>{this.running=null;});
    }
    await this.running;
    return new Response(null,{status:204});
  }
}

export default {
  fetch(){return new Response(null,{status:404});},
  async scheduled(_controller,env){
    if(env.OBSERVER_ENABLED!=='1')return;
    const response=await env.OBSERVER_OUTBOX.getByName('gaintrace-eod').fetch(tickUrl,{method:'POST'});
    if(!response.ok)throw Error('Observer tick failed');
  },
};
