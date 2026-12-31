import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Miniflare,createFetchMock} from 'miniflare';
import {IDBFactory} from 'fake-indexeddb';
import {JSDOM} from 'jsdom';
import {emailSession} from '../../client/email-session.mjs';
import {indexedDbStore} from '../../client/indexeddb-store.mjs';
import {ledgerApi} from '../../client/ledger-api.mjs';
import {cloudSync} from '../../client/sync.mjs';
import {fixture,old,packImport,upload} from './runtime.mjs';
import {tradeSignature} from '../import-format.mjs';
import {buildLocalFrontendSync} from '../scripts/build-local-frontend-sync.mjs';
import {productionEvidenceSource} from '../ops/eod-production-sources.mjs';
import {runUsEodTick} from '../us-eod-worker.mjs';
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
  await t.test('the test Pages wrapper only supports its own origin and its test return page',async()=>{
    const frontend='https://frontend.example.test';
    const foreignPreflight=await mf.dispatchFetch(origin+'/api/session/exchange',{method:'OPTIONS',headers:{
      origin:frontend,'access-control-request-method':'POST','access-control-request-headers':'content-type',
    }});
    assert.equal(foreignPreflight.status,403);
    assert.equal(foreignPreflight.headers.get('access-control-allow-origin'),null);
    const localPreflight=await mf.dispatchFetch(origin+'/api/session/exchange',{method:'OPTIONS',headers:{origin}});
    assert.equal(localPreflight.status,204);
    assert.equal(localPreflight.headers.get('access-control-allow-origin'),origin);
    const ledgerPreflight=await mf.dispatchFetch(origin+'/api/ledger/meta',{method:'OPTIONS',headers:{
      origin:frontend,'access-control-request-method':'GET','access-control-request-headers':'authorization',
    }});
    assert.equal(ledgerPreflight.status,401);
    assert.equal(ledgerPreflight.headers.get('access-control-allow-origin'),null);
    const login=await mf.dispatchFetch(origin+'/auth/complete?'+new URLSearchParams({state,challenge}),{redirect:'manual'});
    assert.equal(login.status,303);
    const authorize=new URL(login.headers.get('location'));
    assert.equal(authorize.searchParams.get('redirect_uri'),origin+'/auth/kinde/callback');
    const flow={state:authorize.searchParams.get('state'),nonce:authorize.searchParams.get('nonce'),
      cookie:login.headers.get('set-cookie').split(';')[0]};
    await mockProvider(flow,'alice');
    const result=await callback(flow);
    assert.equal(result.status,303);
    const target=new URL(result.headers.get('location'));
    assert.equal(target.origin+target.pathname,origin+'/auth/test');
    assert.ok(new URLSearchParams(target.hash.slice(1)).get('gt_code'));
  });
  await t.test('released frontend stages a mixed backup, recovers offline edits and rolls back to the local ledger',async()=>{
    const html=await buildLocalFrontendSync(),database=new IDBFactory();
    const shared=new Map(),tabs=new Set(),held=new Map();
    const locks={async request(name,options,work){
      if(typeof options==='function'){work=options;options={};}
      while(held.has(name)){
        if(options.ifAvailable)return work(null);
        await held.get(name);
      }
      let release;
      held.set(name,new Promise(resolve=>{release=resolve;}));
      try{return await work({name});}finally{held.delete(name);release();}
    }};
    const copy=value=>JSON.parse(JSON.stringify(value));
    const initial={v:1,base:'CNY',upRed:true,theme:'auto',brokers:[],lastBroker:'',lastBackup:0,demoVersion:0,seeded:true,positionOrder:[],trades:[]};
    const trade=(id,tc,mkt,cur,name,px,qty)=>({id,date:'2026-11-10',tc,mkt,code:tc.slice(2),name,cur,
      side:'B',px,qty,fee:0,broker:'Mock HSBC',note:'模拟数据',ts:1});
    const trades=[trade('mixed-cn','sh100001','sh','CNY','Mock stock 1',10,20),
      trade('mixed-us','us100002','us','USD','Mock stock 2',90,5)];
    const captureAt=Date.parse('2026-11-11T16:00:00+08:00');
    const quotes=Object.fromEntries(trades.map(t=>[t.tc,{px:t.px+1,ts:captureAt}]));
    const point=copy(old.PnlHistory.buildSnapshot(trades,quotes,{USDCNY:7,HKDCNY:.9,ts:captureAt},{now:captureAt}).snapshot);
    const backup={...initial,trades,pnlHistory:{schema:1,complete:true,snapshots:[point],anchor:point,
      ledger:trades.map(t=>({id:t.id,date:t.date,signature:tradeSignature(t)}))}};
    let offline=false,lose=false,cloudRequests=[];
    const network=async(url,options={})=>{
      const target=new URL(url,origin);
      if(target.origin!==origin)throw Error('Only synthetic network fixtures allowed');
      if(target.pathname==='/api/ledger/operation'&&options.method==='POST'){
        cloudRequests.push(JSON.parse(options.body));
        if(offline)throw Error('Offline');
      }
      const response=await mf.dispatchFetch(target.href,{...options,headers:{...options.headers,...(options.method==='POST'?{origin}:{})}});
      if(lose&&target.pathname==='/api/ledger/operation'&&options.method==='POST'){
        lose=false;await response.text();throw Error('Committed acknowledgement lost');
      }
      return response;
    };
    async function until(check,label){
      for(let i=0;i<180;i++){
        if(await check())return;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail(label);
    }
    async function open(saved){
      if(saved)shared.set('cj.v1',JSON.stringify(saved));
      const dom=new JSDOM(html,{url:origin+'/',runScripts:'dangerously',pretendToBeVisual:true,beforeParse(window){
        window.indexedDB=database;window.structuredClone=structuredClone;window.TextDecoder=TextDecoder;window.TextEncoder=TextEncoder;window.AbortSignal=AbortSignal;
        Object.defineProperty(window,'crypto',{value:globalThis.crypto});
        Object.defineProperty(window.navigator,'locks',{value:locks});
        window.fetch=network;window.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
        function update(key,newValue){
          const oldValue=shared.get(key)??null;
          if(newValue===null)shared.delete(key);else shared.set(key,newValue);
          if(oldValue!==newValue)for(const tab of tabs)if(tab!==window){
            tab.dispatchEvent(new tab.StorageEvent('storage',{key,oldValue,newValue}));
          }
        }
        Object.defineProperty(window,'localStorage',{value:{getItem:key=>shared.get(key)??null,
          setItem:(key,value)=>update(key,String(value)),removeItem:key=>update(key,null)}});
      }});
      tabs.add(dom.window);
      t.after(()=>close(dom.window));
      await until(()=>!!dom.window.__cj,'Released frontend boot');
      return dom.window;
    }
    function close(tab){
      if(!tabs.delete(tab))return;
      tab.dispatchEvent(new tab.Event('pagehide'));
      tab.close();
    }
    let window=await open(initial);
    const get=selector=>window.document.querySelector(selector);
    const read=()=>JSON.parse(window.localStorage.getItem('cj.v1'));
    const status=()=>get('#local-cloud-acceptance [role="status"]')?.textContent;
    async function login(){
      const flow=await begin(await window.eval('localFrontendSync.beginLogin()'));
      await mockProvider(flow,'bob');
      const response=await callback(flow);assert.equal(response.status,303);
      await window.eval('localFrontendSync.connect('+JSON.stringify(response.headers.get('location'))+')');
      get('#tabs [data-view="set"]').click();
      assert.match(status(),/登录成功/);
    }
    await login();
    const file=get('[data-cloud="file"]');
    Object.defineProperty(file,'files',{value:[{size:1000,text:async()=>JSON.stringify(backup)}]});
    file.dispatchEvent(new window.Event('change'));
    await until(()=>!get('[data-cloud="activate"]').hidden,'Backup review');
    assert.match(get('[data-cloud="review"]').textContent,/2 笔交易、1 份快照.*sh100001.*us100002/);
    assert.equal(read().trades.length,0);
    get('[data-cloud="activate"]').click();
    await until(()=>!get('[data-cloud="sync"]').hidden,'Activate reviewed backup');
    assert.deepEqual(read().trades,trades);
    assert.deepEqual(copy((await window.eval('PnlHistory.exportData()')).snapshots),[point]);
    const accountRow=await db.prepare("SELECT a.id,a.generation FROM gt_accounts a JOIN gt_auth_users u ON a.id='email:'||u.id WHERE u.email='bob@example.test'").first();
    assert.ok(accountRow.generation);
    for(const name of ['schema-us-eod.sql','schema-us-eod-observation.sql']){
      await db.exec(readFileSync(new URL('../'+name,import.meta.url),'utf8').split('\n')
        .filter(line=>line.trim()&&!line.startsWith('--')).join(' '));
    }
    const firstEodDay='2026-11-12',preflightTime=Date.parse('2026-11-13T01:20:00Z');
    await db.batch([
      db.prepare('INSERT INTO gt_us_eod_target(account,next_date) VALUES(?,?)').bind(accountRow.id,firstEodDay),
      db.prepare("INSERT INTO gt_us_eod_calendar VALUES(?,'16:00',?)").bind(firstEodDay,firstEodDay),
    ]);
    const stopped=JSON.parse(readFileSync(new URL('../wrangler.us-eod.example.json',import.meta.url),'utf8'));
    assert.deepEqual(stopped.triggers.crons,[]);
    assert.deepEqual(await runUsEodTick({scheduledTime:preflightTime},
      {...stopped.vars,US_EOD_ACCOUNT:accountRow.id,DB:db,MASSIVE_API_KEY:'synthetic-source-key'},
      {now:preflightTime,fetchSource:()=>assert.fail('Preflight must not request a quote')}),{status:'disabled'});
    const sourceDraft=JSON.parse(readFileSync(new URL('../wrangler.eod-sources.example.json',import.meta.url),'utf8'));
    const sources=productionEvidenceSource({clock:()=>preflightTime,fetchLogs:()=>assert.fail('Preflight must not query Cloudflare logs')});
    const scope={account:accountRow.id,startDate:firstEodDay,endDate:firstEodDay,previousDate:point.date};
    const readSource=async path=>{
      const response=await sources.fetch(new Request('https://evidence-source.internal'+path,{
        headers:{authorization:'Bearer synthetic-evidence-token'},
      }),{...sourceDraft.vars,EOD_OBSERVER_SCOPE:JSON.stringify(scope),OBSERVATION_DB:db,
        GAINTRACE_EVIDENCE_SOURCE_TOKEN:'synthetic-evidence-token'});
      assert.equal(response.status,200);
      return response.json();
    };
    const evidenceWindow=await readSource('/window');
    assert.equal(evidenceWindow.expectedRunning,false);
    const health=await readSource('/health?window='+evidenceWindow.windowId);
    assert.deepEqual(health.previous,{date:point.date,readable:true});
    assert.deepEqual(health.days,[{date:firstEodDay,pending:true,readable:false,publicationCount:0}]);
    assert.deepEqual(await db.prepare('SELECT next_date,last_tick,lease_until FROM gt_us_eod_target WHERE account=?')
      .bind(accountRow.id).first(),{next_date:firstEodDay,last_tick:null,lease_until:0});
    const cloudTrades=async()=> (await db.prepare('SELECT payload FROM gt_trades WHERE generation=? ORDER BY ordinal').bind(accountRow.generation).all()).results.map(row=>JSON.parse(row.payload));
    async function add(picked,qty){
      get('#tabs [data-view="add"]').click();
      window.eval('setPicked('+JSON.stringify(picked)+')');
      for(const [name,value] of Object.entries({date:'2026-11-20',px:picked.px,qty,broker:'Mock HSBC',note:'模拟数据'}))get('#f-'+name).value=value;
      get('#f-save').click();
      return read().trades.at(-1);
    }
    const queued=await add(trades[0],3);
    assert.notEqual(queued.id,trades[0].id);
    offline=true;
    get('#tabs [data-view="set"]').click();
    get('[data-cloud="sync"]').click();
    await until(()=>/待同步编辑/.test(status()),'Offline queue persisted');
    assert.equal((await cloudTrades()).length,2);
    const saved=read();close(window);
    await until(()=>!held.has('gaintrace-local-ledger-writer'),'Closing releases editor lock');
    window=await open(saved);
    await login();offline=false;lose=true;
    get('[data-cloud="sync"]').click();
    await until(()=>/待同步编辑/.test(status()),'Acknowledgement lost');
    assert.equal((await cloudTrades()).filter(t=>t.id===queued.id).length,1);
    get('[data-cloud="sync"]').click();
    await until(()=>status()==='已同步。','Ack retry deduplicated');
    assert.deepEqual(cloudRequests[0],cloudRequests[1]);assert.deepEqual(cloudRequests[1],cloudRequests[2]);
    const primary=window;
    const secondary=await open();window=secondary;
    get('#tabs [data-view="set"]').click();
    assert.match(status(),/只读/);
    const beforeSecondary=read();
    await add(trades[1],4);
    assert.deepEqual(read(),beforeSecondary,'Second tab cannot overwrite the primary ledger');
    window=primary;
    const pending=await add(trades[1],2);
    get('#tabs [data-view="set"]').click();
    const oldSync=get('[data-cloud="sync"]');
    primary.dispatchEvent(new primary.Event('pagehide'));
    await until(()=>!held.has('gaintrace-local-ledger-writer'),'Hidden page relinquishes editor lock');
    window=secondary;get('#tabs [data-view="set"]').click();
    get('[data-cloud="take-over"]').click();
    await until(()=>/已成为编辑标签页/.test(status()),'Second tab takes the writer lock');
    await login();
    get('[data-cloud="rollback"]').click();
    await until(()=>/已切回本地/.test(status()),'Rollback completed');
    assert.deepEqual(read().trades.map(t=>t.id),[...trades.map(t=>t.id),queued.id,pending.id]);
    assert.equal(read().__gaintraceLocalSync,undefined);
    assert.equal((await cloudTrades()).filter(t=>t.id===pending.id).length,0);
    assert.deepEqual(copy((await window.eval('PnlHistory.exportData()')).snapshots),[point]);
    const local=read(),countBeforeOldTab=cloudRequests.length;
    primary.dispatchEvent(new primary.Event('pageshow'));
    primary.dispatchEvent(new primary.Event('online'));
    await oldSync.onclick();
    assert.equal(cloudRequests.length,countBeforeOldTab,'Previous tab cannot submit after rollback');
    assert.match(primary.document.querySelector('#local-cloud-acceptance [role="status"]').textContent,/只读/);
    close(primary);close(secondary);
    await until(()=>!held.has('gaintrace-local-ledger-writer'),'Rollback editor closes');
    window=await open(local);
    assert.deepEqual(read(),local);
    assert.equal(new Set(read().trades.map(t=>t.id)).size,4);
    assert.deepEqual(copy((await window.eval('PnlHistory.exportData()')).snapshots),[point]);
  });
});
