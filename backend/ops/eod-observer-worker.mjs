import {DurableObject} from 'cloudflare:workers';
import {observeOnce} from './observer-cycle.mjs';
import {observerAdapters,parseEndpoint} from './observer-evidence.mjs';
import {observerSchema,recordObserverIssues} from './observer-incidents.mjs';

const tickUrl='https://observer.internal/tick';
const maxDeliveriesPerTick=8;

function sqliteOutbox(storage){
  const sql=storage.sql;
  sql.exec(observerSchema);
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
    pending:limit=>sql.exec('SELECT payload FROM pending_alerts ORDER BY sequence LIMIT ?',limit)
      .toArray().map(row=>JSON.parse(row.payload)),
    acknowledge:id=>sql.exec('DELETE FROM pending_alerts WHERE id=?',id),
  };
}

function workerAdapters(env){
  const endpoints=[env.OBSERVER_CRON_URL,env.OBSERVER_MARKET_URL,env.OBSERVER_LEDGER_URL,env.OBSERVER_RECEIPT_URL];
  if(!endpoints.every(value=>parseEndpoint(value,false)))throw Error('Observer HTTPS endpoints are not configured');
  const [deliveryLogUrl,marketReadinessUrl,ledgerHealthUrl,receiptUrl]=endpoints;
  return observerAdapters({collection:{deliveryLogUrl,marketReadinessUrl,ledgerHealthUrl,maxEvidenceAgeMs:120_000},
    receiptUrl,readToken:env.GAINTRACE_OBSERVER_READ_TOKEN,deliveryToken:env.GAINTRACE_OBSERVER_DELIVERY_TOKEN});
}

export class ObserverOutbox extends DurableObject{
  async fetch(request){
    if(request.method!=='POST'||request.url!==tickUrl)return new Response(null,{status:404});
    if(this.env.OBSERVER_ENABLED!=='1')return new Response(null,{status:204});
    // Outbound fetches can interleave in one object. Coalesce concurrent ticks
    // so they cannot submit the same pending event before the first receipt.
    if(!this.running){
      this.outbox??=sqliteOutbox(this.ctx.storage);
      this.running=observeOnce({...workerAdapters(this.env),outbox:this.outbox,limit:maxDeliveriesPerTick})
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
