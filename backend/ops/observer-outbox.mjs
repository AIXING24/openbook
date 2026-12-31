import {closeSync,openSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {observerSchema,recordObserverIssues} from './observer-incidents.mjs';

export function openObserverOutbox(path){
  if(typeof path!=='string'||!path||path===':memory:')throw Error('A durable observer state file is required');
  closeSync(openSync(path,'a',0o600));
  const db=new DatabaseSync(path);
  try{
    db.exec('PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL;');
    db.exec(observerSchema);
  }catch(error){db.close();throw error;}
  const readActive=db.prepare('SELECT code,incident,severity FROM active_incidents');
  const addActive=db.prepare('INSERT INTO active_incidents VALUES(?,?,?)');
  const removeActive=db.prepare('DELETE FROM active_incidents WHERE code=?');
  const addPending=db.prepare('INSERT INTO pending_alerts(id,payload) VALUES(?,?)');
  const readPending=db.prepare('SELECT payload FROM pending_alerts ORDER BY sequence');
  const removePending=db.prepare('DELETE FROM pending_alerts WHERE id=?');
  function enqueue(event){addPending.run(event.id,JSON.stringify(event));}

  return {
    record(issues,observedAt){
      db.exec('BEGIN IMMEDIATE');
      try{
        recordObserverIssues(issues,observedAt,{active:readActive.all(),
          addActive:(...args)=>addActive.run(...args),removeActive:code=>removeActive.run(code),enqueue});
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    pending:()=>readPending.all().map(row=>JSON.parse(row.payload)),
    acknowledge:id=>removePending.run(id),
    close:()=>db.close(),
  };
}
