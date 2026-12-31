import {randomUUID} from 'node:crypto';
import {closeSync,openSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

export function openObserverOutbox(path){
  if(typeof path!=='string'||!path||path===':memory:')throw Error('A durable observer state file is required');
  closeSync(openSync(path,'a',0o600));
  const db=new DatabaseSync(path);
  try{
    db.exec(`PRAGMA busy_timeout=2500;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS active_incidents (
        code TEXT PRIMARY KEY, incident TEXT NOT NULL, severity TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_alerts (
        sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL
      );`);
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
        const previous=new Map(readActive.all().map(row=>[row.code,row]));
        for(const {code,severity} of issues){
          if(previous.delete(code))continue;
          const incident=randomUUID();
          addActive.run(code,incident,severity);
          enqueue({id:incident+':open',incident,code,severity,status:'open',observedAt});
        }
        for(const [code,{incident,severity}] of previous){
          removeActive.run(code);
          enqueue({id:incident+':clear',incident,code,severity,status:'clear',observedAt});
        }
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    pending:()=>readPending.all().map(row=>JSON.parse(row.payload)),
    acknowledge:id=>removePending.run(id),
    close:()=>db.close(),
  };
}
