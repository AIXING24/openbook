import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Miniflare,createFetchMock} from 'miniflare';
import {IDBFactory} from 'fake-indexeddb';
import {emailSession} from '../../client/email-session.mjs';
import {indexedDbStore} from '../../client/indexeddb-store.mjs';
import {ledgerApi} from '../../client/ledger-api.mjs';
import {cloudSync} from '../../client/sync.mjs';
import {fixture,old,packImport,upload} from './runtime.mjs';
const issuer='https://gaintrace-test.kinde.com',origin='https://api.example.test',clientId='test-public-client-id';
const b64=value=>Buffer.from(value).toString('base64url');
test('Native Workerd fetch exchanges Kinde codes and refuses provider redirects',async t=>{
  const fetchMock=createFetchMock();fetchMock.disableNetConnect();
  const mf=new Miniflare({modules:true,scriptPath:new URL('../kinde-pages.mjs',import.meta.url).pathname,compatibilityDate:'2026-08-06',cf:false,host:'127.0.0.1',port:0,fetchMock,d1Databases:{DB:'kinde-native-runtime-test'},d1Persist:false,bindings:{VALIDATION_MODE:'mock-only',AUTH_MODE:'kinde-test-only',AUTH_ALLOWED_EMAILS:'["alice@example.test","bob@example.test"]',AUTH_ISSUER:issuer,AUTH_CLIENT_ID:clientId,AUTH_API_ORIGIN:origin}});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const name of ['schema.sql','schema-auth.sql','schema-kinde.sql'])await db.exec(readFileSync(new URL('../'+name,import.meta.url),'utf8').split('\n').filter(s=>s&&!s.startsWith('--')).join('\n'));
  const pair=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const jwk={...await crypto.subtle.exportKey('jwk',pair.publicKey),kid:'native-runtime-key',alg:'RS256',use:'sig'};
  const verifier='v'.repeat(43),state='s'.repeat(43),challenge=b64(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)));
  const begin=async(url=origin+'/auth/complete?'+new URLSearchParams({state,challenge}))=>{
    const r=await mf.dispatchFetch(url,{redirect:'manual'});assert.equal(r.status,303);
    const location=new URL(r.headers.get('location'));
    return {state:location.searchParams.get('state'),nonce:location.searchParams.get('nonce'),cookie:r.headers.get('set-cookie').split(';')[0]};
  };
  const callback=flow=>mf.dispatchFetch(origin+'/auth/kinde/callback?'+new URLSearchParams({state:flow.state,code:'synthetic-provider-code'}),{headers:{cookie:flow.cookie},redirect:'manual'});
  async function mockProvider(flow,owner){
    const stamp=Math.floor(Date.now()/1000);
    const claims={iss:issuer,aud:[clientId],azp:clientId,nonce:flow.nonce,sub:'native-test-'+owner,email:owner+'@example.test',email_verified:true,iat:stamp,exp:stamp+3600};
    const content=b64(JSON.stringify({alg:'RS256',kid:jwk.kid}))+'.'+b64(JSON.stringify(claims));
    const idToken=content+'.'+b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(content)));
    fetchMock.get(issuer).intercept({path:'/oauth2/token',method:'POST'}).reply(200,{id_token:idToken},{headers:{'content-type':'application/json'}});
    fetchMock.get(issuer).intercept({path:'/.well-known/jwks',method:'GET'}).reply(200,{keys:[jwk]},{headers:{'content-type':'application/json'}});
  }
  await t.test('default native fetch reaches token and JWKS endpoints and issues an application session',async()=>{
    const flow=await begin();await mockProvider(flow,'alice');
    const response=await callback(flow);assert.equal(response.status,303);
    const fragment=new URLSearchParams(new URL(response.headers.get('location')).hash.slice(1));
    assert.ok(fragment.get('gt_code'),'Native runtime callback must complete, not return gt_error');
    const exchange=await mf.dispatchFetch(origin+'/api/session/exchange',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({code:fragment.get('gt_code'),state,verifier})});
    assert.equal(exchange.status,200);const session=await exchange.json();assert.ok(session.token);
    assert.equal((await mf.dispatchFetch(origin+'/api/session/me',{headers:{authorization:'Bearer '+session.token}})).status,200);
  });
  await t.test('client login can resume a frozen backup, isolate owners and retry committed activation',async()=>{
    const network=(url,options={})=>mf.dispatchFetch(url,{...options,headers:{...options.headers,...(options.method==='POST'?{origin}:{})}});
    async function login(owner){
      const pending=new Map();let stripped=false;
      const client=emailSession({endpoint:origin,fetch:network,stripFragment:()=>{stripped=true;},storage:{setItem:(k,v)=>pending.set(k,v),getItem:k=>pending.get(k),removeItem:k=>pending.delete(k)}});
      const flow=await begin(await client.begin());await mockProvider(flow,owner);
      const response=await callback(flow);assert.equal(response.status,303);
      const session=await client.complete(response.headers.get('location'));
      assert.equal(stripped,true);assert.equal(pending.size,0);
      return {client,session,api:ledgerApi({endpoint:origin,fetch:network,getSession:client.get,identityKey:session.identityKey})};
    }
    let alice=await login('alice');const bob=await login('bob');
    const frozen=JSON.stringify(await fixture(25,5)),backup=JSON.parse(frozen),prepared=old.prepareImport(backup);
    const packed=await packImport(backup,prepared);
    const start=await alice.api.request('/import/start',packed.manifest);assert.equal(start.status,200);
    const {id}=start.body,activation={id,root:packed.manifest.root};
    assert.equal((await alice.api.request('/import/part',{id,number:0,text:packed.texts[0]})).status,200);
    assert.equal((await alice.api.request('/import/verify',{id})).status,422);
    assert.equal((await alice.api.request('/import/activate',activation)).status,409);
    assert.equal((await alice.api.readSnapshot()).state,null);
    assert.equal((await bob.api.request('/import/part?id='+id+'&number=0')).status,404);
    assert.equal((await bob.api.request('/import/activate',activation)).status,404);
    const firstSession=alice.session;
    assert.deepEqual(await alice.client.logout(),{remoteRevoked:true});
    assert.equal((await network(origin+'/api/ledger/meta',{headers:{authorization:'Bearer '+firstSession.token}})).status,401);
    alice=await login('alice');assert.equal(alice.session.user.id,firstSession.user.id);
    assert.deepEqual((await alice.api.request('/import/start',packed.manifest)).body,{id,nextPart:1,status:'uploading'});
    const uploaded=await upload({call:(_role,path,body)=>alice.api.request(path,body)},'owner',backup,{activate:false});
    assert.equal(uploaded.id,id);assert.equal((await alice.api.readSnapshot()).state,null);
    assert.equal((await alice.api.request('/import/activate',{...activation,root:'0'.repeat(64)})).status,409);
    const interrupted=ledgerApi({endpoint:origin,identityKey:alice.session.identityKey,getSession:alice.client.get,
      fetch:async(url,options)=>{
        const response=await network(url,options);
        assert.equal(response.status,200);
        await response.text();
        throw new Error('Activation acknowledgement lost');
      }});
    await assert.rejects(interrupted.request('/import/activate',activation),/acknowledgement lost/);
    assert.deepEqual((await alice.api.request('/import/activate',activation)).body,{active:true,duplicate:true,revision:1});
    const migrated=await alice.api.readSnapshot();
    assert.equal(migrated.generation,id);assert.deepEqual(migrated.state,JSON.parse(JSON.stringify(prepared.state)));
    const historyParts=packed.texts.filter(text=>JSON.parse(text).kind==='legacy-snapshot');
    assert.equal(historyParts.length,2);
    const legacy=historyParts.map(text=>JSON.parse(text).value);
    assert.deepEqual(await alice.api.readHistory(migrated.revision),legacy.map(point=>({...point,status:'legacy'})));
    assert.deepEqual(await bob.api.readHistory(0),[]);
    const account='email:'+alice.session.user.id;
    const later=Array.from({length:20},(_,index)=>({date:'2026-12-'+String(index+1).padStart(2,'0')}));
    const daily=[{...legacy[1],source:'SYNTHETIC_DAILY'},...later];
    await db.batch(daily.map(point=>db.prepare("INSERT INTO gt_daily VALUES(?,?,1,'confirmed',?)")
      .bind(account,point.date,JSON.stringify(point))));
    assert.deepEqual(await alice.api.readHistory(1),[
      {...legacy[0],status:'legacy'},...daily.map(point=>({...point,status:'confirmed'}))
    ]);
    assert.deepEqual((await alice.api.readMigratedHistory(1)).snapshots,legacy);
    assert.equal((await bob.api.readSnapshot()).state,null);
    assert.equal(JSON.stringify(backup),frozen);

    const store=indexedDbStore({indexedDB:new IDBFactory()});
    try{
      const identityKey=alice.session.identityKey;
      const makeTrade=(id,qty)=>({...migrated.state.trades[0],id,date:'2026-12-23',qty});
      const sync=cloudSync({store,identityKey,api:alice.api});
      await sync.initialize(migrated);
      const synced=makeTrade('rollback-synced',3);
      await sync.enqueue({kind:'upsert-trade',trade:synced},{id:'op-synced'});
      assert.equal((await sync.flush()).mode,'synced');
      const uncertain=makeTrade('rollback-uncertain',4);
      const lost=cloudSync({store,identityKey,api:{...alice.api,async operation(body){
        assert.equal((await alice.api.operation(body)).status,200);throw Error('Lost response');
      }}});
      await lost.enqueue({kind:'upsert-trade',trade:uncertain},{id:'op-uncertain'});
      assert.equal((await lost.flush()).mode,'offline');
      assert.equal(await bob.api.readOperationReceipt('op-uncertain'),null);
      const amended={...uncertain,qty:6};
      const postCommit=await alice.api.readSnapshot();
      assert.equal((await alice.api.operation({kind:'upsert-trade',id:'op-other-device',trade:amended,expectedRevision:postCommit.revision})).status,200);
      const pending=makeTrade('rollback-pending',7);
      const removed=migrated.state.trades[0];
      await sync.enqueue({kind:'upsert-trade',trade:pending},{id:'op-pending'});
      await sync.enqueue({kind:'delete-trade',tradeId:removed.id},{id:'op-delete'});
      const cloudBefore=await alice.api.readSnapshot(),queueBefore=await sync.exportPending();
      const rollback=await sync.exportLocalBackup();
      assert.deepEqual(await sync.exportLocalBackup(),rollback);
      assert.deepEqual(rollback.trades,[...migrated.state.trades.slice(1),synced,amended,pending]);
      assert.equal(new Set(rollback.trades.map(trade=>trade.id)).size,rollback.trades.length);
      assert.deepEqual(rollback.pnlHistory.snapshots,legacy.map(point=>({...point,invalidatedAt:removed.date})));
      const parsed=old.prepareImport(JSON.parse(JSON.stringify(rollback)));
      assert.equal(await old.PnlHistory.replace(parsed.history,parsed.state.trades),true);
      assert.deepEqual(JSON.parse(JSON.stringify(await old.PnlHistory.exportData())),rollback.pnlHistory);
      assert.deepEqual(await alice.api.readSnapshot(),cloudBefore);
      assert.deepEqual(await sync.exportPending(),queueBefore);
      assert.deepEqual((await alice.api.readMigratedHistory(cloudBefore.revision)).snapshots,legacy);

      assert.equal((await alice.api.operation({kind:'upsert-trade',id:'op-divergent',trade:{...pending,qty:8},expectedRevision:cloudBefore.revision})).status,200);
      await assert.rejects(sync.exportLocalBackup(),/edits conflict/);
      assert.deepEqual(await sync.exportPending(),queueBefore);
    }finally{await store.close();}
  });
  await t.test('an unexpected token endpoint redirect is rejected without following it',async()=>{
    const before=(await db.prepare('SELECT count(*) n FROM gt_auth_users').first()).n;
    const flow=await begin();
    fetchMock.get(issuer).intercept({path:'/oauth2/token',method:'POST'}).reply(302,'',{headers:{location:'https://unexpected.example.test/token'}});
    const response=await callback(flow);assert.equal(response.status,303);
    assert.equal(new URL(response.headers.get('location')).hash,'#gt_error=login-rejected');
    assert.equal((await db.prepare('SELECT count(*) n FROM gt_auth_users').first()).n,before);
  });
});
