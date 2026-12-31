import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Miniflare,createFetchMock} from 'miniflare';
import {IDBFactory} from 'fake-indexeddb';
import worker from '../production-ledger-worker.mjs';
import {buildLocalFrontendSync} from '../scripts/build-local-frontend-sync.mjs';
import {emailSession} from '../../client/email-session.mjs';
import {ledgerApi} from '../../client/ledger-api.mjs';
import {stageBackup,activateBackup} from '../../client/backup-migration.mjs';
import {indexedDbStore} from '../../client/indexeddb-store.mjs';
import {cloudSync} from '../../client/sync.mjs';
import {fixture,old} from './runtime.mjs';

const frontend='https://frontend.example.test',apiOrigin='https://api.example.test';
const issuer='https://gaintrace-test.kinde.com',clientId='synthetic-public-client';
const b64=value=>Buffer.from(value).toString('base64url');
const draft=JSON.parse(readFileSync(new URL('../wrangler.ledger-production.example.json',import.meta.url),'utf8'));

test('production draft fails closed, and the local frontend bundle accepts an explicit HTTPS API origin',async()=>{
  assert.equal(draft.vars.AUTH_MODE,'disabled');
  assert.equal((await worker.fetch(new Request(apiOrigin+'/api/ledger/history'),draft.vars)).status,503);
  assert.equal((await worker.fetch(new Request(apiOrigin+'/validation/step'),draft.vars)).status,404);
  await assert.rejects(buildLocalFrontendSync({apiOrigin:'http://api.example.test'}),/Fixed HTTPS API origin/);
  assert.match(await buildLocalFrontendSync({apiOrigin}),/\{apiOrigin:"https:\/\/api\.example\.test"\}/);
});

test('production HTTPS ledger logs in across origins, migrates, retries edits and isolates reads and writes',async context=>{
  const mock=createFetchMock();
  mock.disableNetConnect();
  const runtime=new Miniflare({modules:true,scriptPath:new URL('../production-ledger-worker.mjs',import.meta.url).pathname,
    compatibilityDate:'2026-08-06',cf:false,host:'127.0.0.1',port:0,fetchMock:mock,d1Databases:{DB:'synthetic-production-ledger'},
    d1Persist:false,bindings:{AUTH_MODE:'kinde-production',AUTH_API_ORIGIN:apiOrigin,AUTH_FRONTEND_ORIGIN:frontend,
      AUTH_RETURN_URL:frontend+'/openbook/',AUTH_ISSUER:issuer,AUTH_CLIENT_ID:clientId,
      AUTH_ALLOWED_EMAILS:'["alice@example.test","bob@example.test"]'}});
  context.after(()=>runtime.dispose());
  const db=await runtime.getD1Database('DB');
  for(const name of ['schema.sql','schema-auth.sql','schema-kinde.sql']){
    const schema=readFileSync(new URL('../'+name,import.meta.url),'utf8');
    await db.exec(schema.split('\n').filter(line=>line&&!line.startsWith('--')).join('\n'));
  }

  const rsa=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const jwk={...await crypto.subtle.exportKey('jwk',rsa.publicKey),kid:'synthetic-production-key',alg:'RS256',use:'sig'};
  mock.get(issuer).intercept({path:'/.well-known/jwks',method:'GET'}).reply(200,{keys:[jwk]});
  let dropReceipt=false;
  let offline=false;
  const operationRequests=[];
  const browserFetch=async(url,options={})=>{
    if(offline)throw Error('Synthetic browser offline');
    assert.equal(new URL(url).origin,apiOrigin);
    const method=options.method??'GET';
    const headers=new Headers(options.headers);
    const requested=[...headers.keys()].join(', ');
    const check=await runtime.dispatchFetch(url,{method:'OPTIONS',headers:{origin:frontend,
      'access-control-request-method':method,'access-control-request-headers':requested}});
    assert.equal(check.status,204,method+' '+new URL(url).pathname);
    assert.equal(check.headers.get('access-control-allow-origin'),frontend);
    assert.ok(check.headers.get('access-control-allow-methods').includes(method));
    const allowed=check.headers.get('access-control-allow-headers').toLowerCase();
    for(const name of headers.keys())assert.ok(allowed.includes(name));
    assert.equal(check.headers.get('access-control-allow-credentials'),null);
    headers.set('origin',frontend);
    const reply=await runtime.dispatchFetch(url,{...options,headers});
    assert.equal(reply.headers.get('access-control-allow-origin'),frontend);
    assert.equal(reply.headers.get('cache-control'),'no-store');
    if(method==='POST'&&url===apiOrigin+'/api/ledger/operation'){
      operationRequests.push(JSON.parse(options.body));
      if(dropReceipt){dropReceipt=false;await reply.text();throw Error('Synthetic receipt lost after commit');}
    }
    return reply;
  };

  async function login(owner){
    const values=new Map();
    let stripped=false;
    const manager=emailSession({endpoint:apiOrigin,fetch:browserFetch,stripFragment:()=>{stripped=true;},
      storage:{setItem:(k,v)=>values.set(k,v),getItem:k=>values.get(k),removeItem:k=>values.delete(k)}});
    const start=await runtime.dispatchFetch(await manager.begin(),{redirect:'manual'});
    assert.equal(start.status,303);
    assert.match(start.headers.get('set-cookie'),/Secure; HttpOnly; SameSite=Lax; Path=\//);
    const cookie=start.headers.get('set-cookie').split(';')[0];
    const authorize=new URL(start.headers.get('location'));
    assert.equal(authorize.origin,issuer);
    const callback=apiOrigin+'/auth/kinde/callback';
    assert.equal(authorize.searchParams.get('redirect_uri'),callback);
    assert.equal(authorize.searchParams.get('code_challenge_method'),'S256');
    const now=Math.floor(Date.now()/1000);
    const claims={iss:issuer,aud:clientId,nonce:authorize.searchParams.get('nonce'),
      sub:'synthetic-'+owner,email:owner+'@example.test',email_verified:true,iat:now,exp:now+3600};
    const content=b64(JSON.stringify({alg:'RS256',kid:jwk.kid}))+'.'+b64(JSON.stringify(claims));
    const token=content+'.'+b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',rsa.privateKey,new TextEncoder().encode(content)));
    mock.get(issuer).intercept({path:'/oauth2/token',method:'POST'}).reply(200,{id_token:token});
    const result=await runtime.dispatchFetch(callback+'?'+new URLSearchParams({state:authorize.searchParams.get('state'),
      code:'synthetic-'+owner}),{headers:{cookie},redirect:'manual'});
    assert.equal(result.status,303);
    const destination=new URL(result.headers.get('location'));
    assert.equal(destination.origin+destination.pathname,frontend+'/openbook/');
    assert.ok(new URLSearchParams(destination.hash.slice(1)).has('gt_code'),'Synthetic Kinde callback must issue a handoff');
    const session=await manager.complete(destination.href);
    assert.equal(stripped,true);
    assert.equal(values.size,0);
    return {manager,session,ledger:ledgerApi({endpoint:apiOrigin,getSession:manager.get,identityKey:session.identityKey,fetch:browserFetch})};
  }

  const wrongOrigin=await runtime.dispatchFetch(apiOrigin+'/api/ledger/history',{method:'OPTIONS',headers:{
    origin:'https://untrusted.example.test','access-control-request-method':'GET','access-control-request-headers':'authorization',
  }});
  assert.equal(wrongOrigin.status,403);
  assert.equal(wrongOrigin.headers.get('access-control-allow-origin'),null);
  const unsafeHeader=await runtime.dispatchFetch(apiOrigin+'/api/ledger/history',{method:'OPTIONS',headers:{
    origin:frontend,'access-control-request-method':'GET','access-control-request-headers':'authorization,x-owner',
  }});
  assert.equal(unsafeHeader.status,403);
  for(const path of ['/auth/test','/validation/step','/api/ledger/state']){
    assert.equal((await runtime.dispatchFetch(apiOrigin+path,{headers:{origin:frontend,authorization:'Bearer MOCK-ALICE'}})).status,404);
  }
  assert.equal((await browserFetch(apiOrigin+'/api/ledger/history',{headers:{authorization:'Bearer MOCK-ALICE'}})).status,401);

  const alice=await login('alice');
  const bob=await login('bob');
  assert.notEqual(alice.session.user.id,bob.session.user.id);
  assert.equal((await browserFetch(apiOrigin+'/api/session/me',{headers:{authorization:'Bearer '+alice.session.token}})).status,200);
  const oversized=await browserFetch(apiOrigin+'/api/ledger/operation',{method:'POST',headers:{
    authorization:'Bearer '+alice.session.token,'content-type':'application/json',
  },body:JSON.stringify({data:'X'.repeat(32100)})});
  assert.equal(oversized.status,413);
  operationRequests.length=0;
  const store=indexedDbStore({indexedDB:new IDBFactory()});
  context.after(()=>store.close());
  const backup=await fixture(15,3);
  backup.brokers=['合成券商'];
  backup.lastBroker=backup.brokers[0];
  for(const trade of backup.trades){
    trade.broker=backup.lastBroker;
    trade.name={sh:'示例沪市股票',hk:'示例港股',us:'Example US Equity'}[trade.mkt];
    trade.note=trade.mkt==='us'?'Monthly purchase':'定投记录';
  }
  const prepared=old.prepareImport(backup);
  const positions=old.Core.calcPositions(prepared.state.trades).map(p=>({code:p.tc,shares:p.shares,cost:p.cost}));
  const staged=await stageBackup(alice.ledger,backup,prepared,positions);
  assert.equal((await alice.ledger.readSnapshot()).state,null);
  const active=await activateBackup(alice.ledger,staged);
  assert.deepEqual(active.state.trades,backup.trades);
  assert.ok(active.state.trades.some(trade=>trade.mkt==='sh'&&trade.cur==='CNY'));
  assert.ok(active.state.trades.some(trade=>trade.mkt==='us'&&trade.cur==='USD'));
  const before=await alice.ledger.readHistory(active.revision);
  assert.deepEqual(before,backup.pnlHistory.snapshots.map(point=>({...point,status:'legacy'})));
  assert.ok(before.length>0);
  const sync=cloudSync({store,identityKey:alice.session.identityKey,api:alice.ledger});
  await sync.initialize(active);
  const added={...active.state.trades[0],id:'synthetic-cross-origin-edit',date:'2026-11-30'};
  await sync.enqueue({kind:'upsert-trade',trade:added},{id:'synthetic-operation'});
  offline=true;
  assert.equal((await sync.flush()).mode,'offline');
  assert.equal((await sync.snapshot()).pending,1);
  offline=false;
  dropReceipt=true;
  assert.equal((await sync.flush()).mode,'offline');
  assert.equal((await sync.flush()).mode,'synced');
  assert.deepEqual(operationRequests,[operationRequests[0],operationRequests[0]]);
  const withPurchase=await alice.ledger.readSnapshot();
  assert.equal(withPurchase.revision,active.revision+1);
  const amended={...added,fee:1.25,note:'补记手续费'};
  await sync.enqueue({kind:'upsert-trade',trade:amended},{id:'synthetic-amendment'});
  assert.equal((await sync.flush()).mode,'synced');
  const after=await alice.ledger.readSnapshot();
  assert.equal(after.revision,withPurchase.revision+1);
  assert.deepEqual(after.state.trades.filter(trade=>trade.id===amended.id),[amended]);
  assert.deepEqual(await alice.ledger.readHistory(after.revision),before);
  for(const [label,trade] of [['invalid',{...amended,qty:-1}],['demo',{...amended,demo:true}]]){
    const rejected=await alice.ledger.operation({
      id:'rejected-'+label,kind:'upsert-trade',expectedRevision:after.revision,trade,
    });
    assert.equal(rejected.status,422);
  }
  assert.deepEqual(await alice.ledger.readSnapshot(),after);

  const pending={...active.state.trades.find(trade=>trade.mkt==='us'),
    id:'pending-us-purchase',date:'2026-11-30',qty:1.5,note:'Pending USD purchase'};
  await sync.enqueue({kind:'upsert-trade',trade:pending},{id:'rollback-pending'});
  const rollback=await sync.exportLocalBackup();
  assert.deepEqual(await sync.exportLocalBackup(),rollback);
  const restored=old.prepareImport(JSON.parse(JSON.stringify(rollback)));
  assert.deepEqual(JSON.parse(JSON.stringify(restored.state.trades)),[...after.state.trades,pending]);
  assert.deepEqual(rollback.pnlHistory.snapshots,backup.pnlHistory.snapshots);
  assert.deepEqual(await alice.ledger.readSnapshot(),after);
  assert.deepEqual(await bob.ledger.readHistory(0),[]);
  const foreign=await bob.ledger.request('/history?account=email:'+alice.session.user.id);
  assert.equal(foreign.status,200);
  assert.deepEqual(foreign.body.points,[]);

  const bobBackup=await fixture(8,1);
  const bobPrepared=old.prepareImport(bobBackup);
  const bobStaged=await stageBackup(bob.ledger,bobBackup,bobPrepared,[]);
  const bobActive=await activateBackup(bob.ledger,bobStaged);
  assert.deepEqual(await bob.ledger.readHistory(bobActive.revision),
    bobBackup.pnlHistory.snapshots.map(point=>({...point,status:'legacy'})));
  const aliceAccount='email:'+alice.session.user.id;
  const bobAccount='email:'+bob.session.user.id;
  const owners=await db.prepare('SELECT id,generation FROM gt_accounts').all();
  assert.deepEqual(new Map(owners.results.map(row=>[row.id,row.generation])),
    new Map([[aliceAccount,after.generation],[bobAccount,bobActive.generation]]));

  const aliceQuery='?account='+encodeURIComponent(aliceAccount)+'&generation='+after.generation;
  for(const [path,field] of [['/meta','generation'],['/trades','trades'],['/history','points']]){
    const own=await bob.ledger.request(path);
    const withAliceSelector=await bob.ledger.request(path+aliceQuery);
    assert.equal(withAliceSelector.status,200);
    assert.deepEqual(withAliceSelector.body[field],own.body[field]);
  }
  assert.equal(await bob.ledger.readOperationReceipt('synthetic-operation'),null);
  assert.equal((await bob.ledger.request('/import/part?id='+staged.id+'&number=0')).status,404);
  for(const path of ['/import/part','/import/verify','/import/activate']){
    assert.equal((await bob.ledger.request(path,{...staged,number:0,text:'{}',account:aliceAccount})).status,404);
  }

  // The same operation and trade IDs are scoped to the session's ledger.
  const bobEdit={...bobActive.state.trades[0],id:added.id};
  const edit=await bob.ledger.request('/operation'+aliceQuery,{
    id:'synthetic-operation',kind:'upsert-trade',expectedRevision:bobActive.revision,
    trade:bobEdit,account:aliceAccount,generation:after.generation,
  });
  assert.equal(edit.status,200);
  const bobAfter=await bob.ledger.readSnapshot();
  assert.equal(bobAfter.revision,bobActive.revision+1);
  assert.deepEqual(bobAfter.state.trades.filter(trade=>trade.id===added.id),[bobEdit]);
  const removed=await bob.ledger.request('/operation'+aliceQuery,{
    id:'synthetic-delete',kind:'delete-trade',expectedRevision:bobAfter.revision,
    tradeId:added.id,account:aliceAccount,generation:after.generation,
  });
  assert.equal(removed.status,200);
  assert.ok(!(await bob.ledger.readSnapshot()).state.trades.some(trade=>trade.id===added.id));
  assert.deepEqual(await alice.ledger.readSnapshot(),after);
  assert.deepEqual(await alice.ledger.readHistory(after.revision),before);
  const aliceAgain=await login('alice');
  assert.equal(aliceAgain.session.user.id,alice.session.user.id);
  assert.deepEqual(await aliceAgain.ledger.readSnapshot(),after);

  await db.prepare('UPDATE gt_auth_users SET email=? WHERE id=?').bind('unlisted@example.test',bob.session.user.id).run();
  assert.equal((await bob.ledger.request('/history')).status,401);
  assert.deepEqual(await alice.manager.logout(),{remoteRevoked:true});
  assert.equal((await browserFetch(apiOrigin+'/api/ledger/history',{headers:{authorization:'Bearer '+alice.session.token}})).status,401);
});
