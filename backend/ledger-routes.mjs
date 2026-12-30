// Shared mock ledger routes. The caller supplies an already verified owner;
// request fields and test credentials can never select that owner here.
import {migrationRoute} from './migration.mjs';
import {operation} from './operations.mjs';
import {read} from './storage.mjs';
import {validDate} from './validation.mjs';
const response=(data,status=200)=>Response.json(data,{status});
const jsonText=text=>new Response(text,{headers:{'content-type':'application/json'}});
export async function ledgerRoute(request,env,account) {
  if(env.VALIDATION_MODE!=='mock-only')return response({error:'Mock validation disabled'},503);
  const url=new URL(request.url),path=url.pathname,db=env.DB;
  if(!['GET','POST'].includes(request.method))return response({error:'Method not allowed'},405);
  let b={};
  if(request.method==='POST'){
    const text=await request.text();if(new TextEncoder().encode(text).length>32000)return response({error:'Request too large'},413);
    try{b=JSON.parse(text);if(!b||typeof b!=='object'||Array.isArray(b))throw Error();}catch{return response({error:'Invalid JSON'},400);}
  }else if(path==='/import/part')b={id:url.searchParams.get('id'),number:Number(url.searchParams.get('number'))};
  if(path.startsWith('/import/')){
    if((path!=='/import/part' || request.method!=='GET') && request.method!=='POST')return response({error:'POST required'},405);
    return migrationRoute(request,db,account,path,b);
  }
  if(path==='/meta' && request.method==='GET'){
    const row=await read(db,"SELECT json_object('revision',revision,'generation',generation,'state',json(metadata)) payload FROM gt_accounts WHERE id=? AND generation IS NOT NULL",account);
    return row?jsonText(row.payload):response({revision:0,generation:null,state:null});
  }
  if(path==='/history' && request.method==='GET'){
    const after=url.searchParams.get('after')||'';
    if(after && !validDate(after))return response({error:'Invalid history cursor'},422);
    const migratedOnly=url.searchParams.get('source')==='migrated';
    // Version and points come from one query, so a concurrent retroactive
    // edit cannot pair an old revision with newly invalidated history.
    const row=await read(db,`WITH owner AS (SELECT id,generation,revision FROM gt_accounts WHERE id=?),
      migrated AS (
        SELECT json_extract(p.payload,'$.value.date') date,json_extract(p.payload,'$.value') payload
        FROM owner a JOIN gt_parts p ON p.generation=a.generation AND p.kind='legacy-snapshot'
        WHERE json_extract(p.payload,'$.value.date')>?
      ), page AS (
        SELECT d.date,d.payload,d.status FROM owner a JOIN gt_daily d ON d.account=a.id
        WHERE NOT ? AND d.date>?
        UNION ALL
        SELECT m.date,m.payload,'legacy' FROM migrated m
        WHERE ? OR NOT EXISTS(SELECT 1 FROM gt_daily d WHERE d.account=? AND d.date=m.date)
        ORDER BY date LIMIT 20
      ) SELECT json_object('revision',a.revision,'next',COALESCE((SELECT max(date) FROM page),?),
        'points',json((SELECT json_group_array(json_set(payload,'$.status',status)) FROM page))) payload FROM owner a`,
    account,after,+migratedOnly,after,+migratedOnly,account,after);
    if (migratedOnly && !after && row) {
      const original=await read(db,`SELECT p.payload FROM gt_accounts a JOIN gt_parts p ON p.generation=a.generation
        WHERE a.id=? AND p.kind='legacy-header'`,account);
      const ledger=original ? await read(db,`SELECT json_group_array(json(value)) payload FROM (
        SELECT j.value FROM gt_accounts a JOIN gt_parts p ON p.generation=a.generation AND p.kind='legacy-ledger',json_each(p.payload,'$.rows') j
        WHERE a.id=? ORDER BY p.number,CAST(j.key AS INTEGER))`,account) : null;
      return response({...JSON.parse(row.payload),original:original ? {
        anchor:JSON.parse(original.payload).value.anchor??null,ledger:JSON.parse(ledger.payload)
      } : null});
    }
    return row?jsonText(row.payload):response({revision:0,next:after,points:[]});
  }
  if(path==='/state' && request.method==='GET'){
    const a=await read(db,'SELECT generation,revision FROM gt_accounts WHERE id=?',account);
    if(!a?.generation)return response({revision:0,state:null,legacyHistory:null,confirmedHistory:[]});
    const row=await read(db,`SELECT json_object('revision',a.revision,'generation',a.generation,'state',json_patch(json(a.metadata),json_object('trades',json((SELECT json_group_array(json(payload)) FROM (SELECT payload FROM gt_trades WHERE account=a.id AND generation=a.generation ORDER BY ordinal))))),'confirmedHistory',json((SELECT COALESCE(json_group_array(json_set(payload,'$.status',status)),'[]') FROM (SELECT payload,status FROM gt_daily WHERE account=a.id ORDER BY date)))) payload FROM gt_accounts a WHERE a.id=?`,account);
    return jsonText(row.payload);
  }
  if(path==='/trades' && request.method==='GET'){
    const after=Number(url.searchParams.get('after')||-1);
    if(!Number.isInteger(after)||after< -1)return response({error:'Invalid cursor'},422);
    const row=await read(db,`SELECT json_object('revision',a.revision,'next',COALESCE((SELECT max(ordinal) FROM (SELECT ordinal FROM gt_trades WHERE account=a.id AND generation=a.generation AND ordinal>? ORDER BY ordinal LIMIT 20)),?),'trades',json((SELECT COALESCE(json_group_array(json(payload)),'[]') FROM (SELECT payload FROM gt_trades WHERE account=a.id AND generation=a.generation AND ordinal>? ORDER BY ordinal LIMIT 20)))) payload FROM gt_accounts a WHERE a.id=?`,after,after,after,account);
    return row?jsonText(row.payload):response({revision:0,next:after,trades:[]});
  }
  if(path==='/operation' && request.method==='POST'){const r=await operation(db,account,b);return response(r.body,r.status);}
  if(path==='/operation' && request.method==='GET'){
    const id=url.searchParams.get('id');
    if(!id || id.length>200)return response({error:'Invalid operation ID'},422);
    const receipt=await read(db,'SELECT revision,hash FROM gt_operations WHERE account=? AND id=?',account,id);
    return response({receipt:receipt??null});
  }
  return response({error:'Unknown route'},404);
}
