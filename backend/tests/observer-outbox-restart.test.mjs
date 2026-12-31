import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const minute=60_000, opened=100*minute;
const script=fileURLToPath(new URL('../ops/local-eod-observer.mjs',import.meta.url));

async function until(condition,message){
  for(let n=0;n<180;n++){
    if(condition())return;
    await delay(15);
  }
  assert.fail(message);
}

test('a killed observer resends the original ID after a lost acknowledgement without duplicating the receipt',
  {timeout:15_000},async context=>{
  const dir=await mkdtemp(join(tmpdir(),'gaintrace-observer-restart-'));
  const state=join(dir,'observer.sqlite');
  let child,exited,server;
  async function stop(signal='SIGTERM'){
    if(!child)return;
    child.kill(signal);
    const result=await exited;
    child=null;
    return result;
  }
  context.after(async()=>{
    await stop();
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });

  let now=opened+3*minute,lastTickAt=opened,acknowledge=false,samples=0;
  const receipts=new Map(),attempts=[];
  const serverErrors=[];
  server=createServer(async (request,response)=>{
    const json=(status,value)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
    try{
      if(request.method==='GET'&&request.url==='/sample'){
        samples++;
        return json(200,{now,expectedRunning:true,windowOpenAt:opened,lastTickAt,symbols:5,backlogDays:1,
          publicationCounts:[0],previousReadable:true,newSnapshotReadable:false});
      }
      if(request.method==='POST'&&request.url==='/receipt'){
        let body='';for await(const chunk of request)body+=chunk;
        const event=JSON.parse(body);
        assert.equal(request.headers['idempotency-key'],event.id);
        attempts.push(event);
        if(receipts.has(event.id))assert.deepEqual(receipts.get(event.id),event);
        else receipts.set(event.id,event);
        if(!acknowledge){response.destroy();return;}
        return json(200,{id:event.id});
      }
      return json(404,{});
    }catch(error){serverErrors.push(error);return json(500,{});}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`;
  function start(){
    child=spawn(process.execPath,[script,origin+'/sample',origin+'/receipt','175',state],{stdio:'ignore'});
    exited=once(child,'exit');
    return child.pid;
  }
  function persisted(){
    const db=new DatabaseSync(state,{readOnly:true});
    try{return {
      pending:db.prepare('SELECT payload FROM pending_alerts ORDER BY sequence').all().map(row=>JSON.parse(row.payload)),
      incidents:db.prepare('SELECT incident FROM active_incidents ORDER BY code').all().map(row=>row.incident),
    };}finally{db.close();}
  }

  const firstPid=start();
  await until(()=>receipts.size===1,'First process did not reach the receipt endpoint');
  const [original]=receipts.values();
  assert.equal(original.code,'cron-delivery-missing');
  assert.equal(original.status,'open');
  assert.deepEqual(persisted(),{pending:[original],incidents:[original.incident]});
  assert.deepEqual(await stop('SIGKILL'),[null,'SIGKILL']);
  assert.deepEqual(persisted().pending,[original]);

  const beforeRestart=attempts.length;
  acknowledge=true;
  assert.notEqual(start(),firstPid);
  await until(()=>attempts.length>beforeRestart&&persisted().pending.length===0,'Restart did not acknowledge the original event');
  assert.deepEqual(attempts[beforeRestart],original);
  assert.deepEqual([...receipts.keys()],[original.id]);
  assert.deepEqual(persisted().incidents,[original.incident]);
  await stop();

  const observed=samples, delivered=attempts.length;
  start();
  await until(()=>samples>=observed+3,'Observer did not poll after restarting with an acknowledged event');
  assert.equal(attempts.length,delivered,'An acknowledged incident must not be reopened on restart');
  now+=minute;lastTickAt=now;
  await until(()=>receipts.size===2&&persisted().pending.length===0,'Original incident did not clear on recovery');
  const clear=receipts.get(original.incident+':clear');
  assert.equal(clear?.status,'clear');
  assert.equal(clear.observedAt,now);
  assert.deepEqual(persisted(),{pending:[],incidents:[]});
  assert.deepEqual(serverErrors,[]);
});
