import {emailSession} from './email-session.mjs';
import {ledgerApi} from './ledger-api.mjs';
import {indexedDbStore} from './indexeddb-store.mjs';
import {cloudSync} from './sync.mjs';
import {stageBackup,activateBackup} from './backup-migration.mjs';

const journalKey='__gaintraceLocalSync';
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function changes(previous,next){
  const {trades:before,...oldSettings}=previous;
  const {trades:after,...settings}=next;
  const old=new Map(before.map(trade=>[trade.id,trade]));
  const updated=new Set(after.map(trade=>trade.id));
  const edits=[];
  for(const trade of after)if(!equal(old.get(trade.id),trade))edits.push({kind:'upsert-trade',trade});
  for(const trade of before)if(!updated.has(trade.id))edits.push({kind:'delete-trade',tradeId:trade.id});
  if(!equal(oldSettings,settings))edits.push({kind:'preferences',preferences:settings});
  return edits.map(payload=>({id:crypto.randomUUID(),payload}));
}

// Included only by the local acceptance build. The original storage key keeps
// the displayed ledger and the unsent journal in a single synchronous write.
export function installLocalFrontendSync(host,{apiOrigin=location.origin,fetch:network=window.fetch.bind(window)}={}){
  const store=indexedDbStore({name:'gaintrace-frontend-acceptance'});
  const manager=emailSession({endpoint:apiOrigin,fetch:network,
    stripFragment:()=>window.history.replaceState(null,'',location.pathname)});
  const rawState=()=>host.read();
  const journal=()=>rawState()?.[journalKey];
  const state=()=>{const {[journalKey]:_,...value}=rawState()??host.current();return value;};
  let api,sync,review,busy=false,restoring=false,message='仍使用本地账本。';
  let writer=false,releaseWriter,claiming,leaving=false;
  const locks=window.navigator.locks;
  const claimWriter=()=>{
    if(writer||!locks)return Promise.resolve(writer);
    return claiming??=new Promise(resolve=>{
      void locks.request('gaintrace-local-ledger-writer',{ifAvailable:true},async lock=>{
        if(!lock||leaving){resolve(false);return;}
        writer=true;
        await new Promise(release=>{releaseWriter=release;resolve(true);});
        writer=false;
      }).catch(()=>resolve(false));
    }).finally(()=>{claiming=undefined;});
  };
  function relinquishWriter(){
    if(busy||!releaseWriter)return;
    writer=false;
    releaseWriter();
    releaseWriter=undefined;
  }
  const persist=(value,record)=>{
    if(!host.write({...value,[journalKey]:record}))throw Error('无法保存本机账本和队列');
  };
  const assertOwner=()=>{
    if(!writer||!sync||!manager.get()||journal()?.identityKey!==api.identityKey)throw Error('请在编辑标签页用原邮箱登录后重试');
  };
  async function transfer(){
    assertOwner();
    let record=journal();
    while(record.queue.length){
      const [first,...queue]=record.queue;
      await sync.enqueue(first.payload,{id:first.id});
      record={...record,queue};
      persist(state(),record);
    }
  }
  async function connect(url){
    const session=await manager.complete(url);
    if(!session)return;
    api=ledgerApi({endpoint:apiOrigin,identityKey:session.identityKey,getSession:manager.get,fetch:network});
    const active=journal();
    if(active){
      if(active.identityKey!==session.identityKey){
        await manager.logout();api=null;
        throw Error('此设备的同步账本属于另一个账户');
      }
      sync=cloudSync({store,api,identityKey:session.identityKey});
      const saved=await store.read(session.identityKey);
      if(saved?.confirmed.generation!==active.generation)throw Error('无法核对本机同步账本');
    }
    message=active?'登录成功。可继续同步本机队列。':'登录成功。可选择合成备份。';
  }
  async function stage(backup){
    if(!api || !manager.get() || journal())throw Error('请登录并确认当前处于本地模式');
    const prepared=host.prepare(backup), baseline=state();
    const positions=host.positions(prepared.state.trades).map(p=>({code:p.tc,shares:p.shares,cost:p.cost}));
    const checked=await stageBackup(api,backup,prepared,positions);
    review={checked,prepared,baseline,identityKey:api.identityKey};
    message='备份已核对。请确认笔数、持仓和快照后再启用同步。';
  }
  async function activate(){
    if(!review||api?.identityKey!==review.identityKey||!manager.get()||!equal(state(),review.baseline))
      throw Error('本地账本或账户有变动，请重新核对备份');
    const active=await activateBackup(api,review.checked);
    if(!equal(active.state.trades,review.prepared.state.trades))throw Error('云端交易与备份不一致');
    sync=cloudSync({store,api,identityKey:api.identityKey});
    await sync.initialize(active);
    if(!await host.restore(review.prepared.state,review.prepared.history))throw Error('本地备份恢复失败，仍保留本地模式');
    persist(review.prepared.state,{identityKey:api.identityKey,generation:active.generation,queue:[]});
    review=null;
    message='已启用同步。';
  }
  async function synchronize(){
    await transfer();
    const view=(await sync.snapshot()).pending ? await sync.flush() : await sync.refresh();
    persist(view.state,journal());
    host.display(view.state);
    message=view.mode==='synced'?'已同步。':`同步暂未完成，已保留 ${view.pending} 项待同步编辑。`;
  }
  async function rollback(){
    await transfer();
    const backup=await sync.exportLocalBackup();
    const restored=host.prepare(backup);
    restoring=true;
    try{
      if(!await host.restore(restored.state,restored.history))throw Error('本地恢复未完成，仍保留同步账本');
    }finally{restoring=false;}
    review=null;
    sync=null;
    await manager.logout();
    api=null;
    message='已切回本地，已同步交易和待同步编辑均已带回。';
  }
  async function run(action){
    if(busy||!writer||leaving)return;
    busy=true;render();
    try{await action();}catch(error){message=error.message||'操作未完成';}
    finally{busy=false;if(leaving)relinquishWriter();else {host.refresh();render();}}
  }
  function render(){
    const panel=document.getElementById('local-cloud-acceptance');
    if(!panel)return;
    panel.querySelector('[role="status"]').textContent=writer?message:locks?'此标签页只读。关闭其他编辑标签页后可接管。':'当前浏览器无法安全切换同步账本。';
    const loggedIn=!!manager.get(), active=!!journal();
    const controls={login:!loggedIn,file:loggedIn&&!active,activate:loggedIn&&!active&&!!review,sync:active&&loggedIn,rollback:active&&loggedIn};
    for(const [name,visible] of Object.entries(controls)){
      const element=panel.querySelector(`[data-cloud="${name}"]`);
      element.hidden=!writer||!visible;element.disabled=busy||!writer;
    }
    const take=panel.querySelector('[data-cloud="take-over"]');
    take.hidden=writer||!locks;
    take.onclick=async()=>{
      if(await claimWriter()){
        host.display(state());
        message=journal()?'已成为编辑标签页。请登录后继续同步。':'已成为编辑标签页。';
        host.refresh();
      }
      render();
    };
    const summary=panel.querySelector('[data-cloud="review"]');
    summary.textContent=review ? `${review.checked.trades} 笔交易、${review.checked.snapshots} 份快照。`+
      review.checked.positions.map(p=>`${p.code} ${p.shares} 股，成本 ${p.cost}`).join('；') : '';
    panel.querySelector('[data-cloud="login"]').onclick=()=>run(async()=>location.assign(await manager.begin()));
    panel.querySelector('[data-cloud="file"]').onchange=event=>{
      const file=event.target.files[0];
      if(file)run(async()=>{review=null;if(file.size>30_000_000)throw Error('备份文件过大');await stage(JSON.parse(await file.text()));});
    };
    panel.querySelector('[data-cloud="activate"]').onclick=()=>run(activate);
    panel.querySelector('[data-cloud="sync"]').onclick=()=>run(synchronize);
    panel.querySelector('[data-cloud="rollback"]').onclick=()=>run(rollback);
  }
  window.addEventListener('pagehide',()=>{leaving=true;relinquishWriter();});
  window.addEventListener('pageshow',()=>{leaving=false;render();});
  window.addEventListener('online',()=>{if(journal()&&manager.get())void run(synchronize);});
  return {
    journalKey,render,
    start:claimWriter,
    canWrite:()=>writer&&!leaving,
    beginLogin:()=>manager.begin(),
    connect:url=>run(()=>connect(url)),
    canRestore:()=>writer&&!leaving&&(!journal()||restoring),
    save(value){
      if(!writer||leaving||busy)return false;
      const record=journal();
      if(!record)return host.write(value);
      const queue=record.queue.concat(changes(state(),value));
      const ok=host.write({...value,[journalKey]:{...record,queue}});
      if(ok&&queue.length){message='交易已保存在本机，等待同步。';render();}
      return ok;
    },
  };
}
