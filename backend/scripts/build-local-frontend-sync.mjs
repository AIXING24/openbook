import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const root=fileURLToPath(new URL('../../',import.meta.url));
function replaceOnce(source,from,to){
  if(source.split(from).length!==2)throw Error('Released frontend integration point changed: '+from);
  return source.replace(from,()=>to);
}
const panel=`<div class="sec-t">本机云同步验收</div>
   <div class="card" id="local-cloud-acceptance">
     <p role="status"></p><p data-cloud="review"></p>
     <button class="btn" data-cloud="login">邮箱登录</button>
     <button class="btn" data-cloud="take-over" hidden>接管编辑</button>
     <input data-cloud="file" type="file" accept=".json,application/json" aria-label="选择合成备份" hidden>
     <button class="btn" data-cloud="activate" hidden>确认核对并启用同步</button>
     <button class="btn" data-cloud="sync" hidden>同步待处理编辑</button>
     <button class="btn" data-cloud="rollback" hidden>切回本地</button>
   </div>`;

export async function buildLocalFrontendSync({apiOrigin}={}){
  if(apiOrigin!==undefined){
    const endpoint=new URL(apiOrigin);
    if(endpoint.protocol!=='https:'||endpoint.origin!==apiOrigin)throw Error('Fixed HTTPS API origin required');
  }
  const buildResult=await build({absWorkingDir:root,entryPoints:['client/local-frontend-sync.mjs'],
    bundle:true,write:false,format:'iife',globalName:'GainTraceLocalAcceptance',target:'es2022'});
  let html=execFileSync('git',['show','67df5cc:index.html'],{cwd:root,encoding:'utf8'});
  html=replaceOnce(html,'<script src="https://cdnjs.cloudflare.com/ajax/libs/echarts/5.5.0/echarts.min.js"></script>',
    '<script>'+buildResult.outputFiles[0].text+'</script>');
  html=replaceOnce(html,'function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }',
    `function lsGet(k) { try {
      const data = JSON.parse(localStorage.getItem(k));
      if (k === LS_STATE && data) delete data.__gaintraceLocalSync;
      return data;
    } catch (e) { return null; } }`);
  html=replaceOnce(html,'if (datasetRestoring || restorePending || !lsSet(LS_STATE, S)) {',
    'if (datasetRestoring || restorePending || !localFrontendSync.save(S)) {');
  html=replaceOnce(html,'async function restoreDataset(nextState, history, recovering = false) {',
    `async function restoreDataset(nextState, history, recovering = false) {
      if (!(recovering ? localFrontendSync.canWrite() : localFrontendSync.canRestore())) {
        showToast('请在编辑标签页切回本地后再替换账本'); return false;
      }`);
  html=replaceOnce(html,'if (!restorePending) { PnlHistory.init(S.trades); historyStarted = true; }',
    'if (localFrontendSync.canWrite() && !restorePending) { PnlHistory.init(S.trades); historyStarted = true; }');
  html=replaceOnce(html,'if (historyStarted && !datasetRestoring && !restorePending) PnlHistory.capture',
    'if (localFrontendSync.canWrite() && historyStarted && !datasetRestoring && !restorePending) PnlHistory.capture');
  html=replaceOnce(html,'PnlHistory.ledgerChanged(S.trades); applyTheme(); rerender(); refreshQuotes();',
    'if (localFrontendSync.canWrite()) PnlHistory.ledgerChanged(S.trades); applyTheme(); rerender(); refreshQuotes();');
  html=replaceOnce(html,'   <div class="sec-t">临时布局诊断</div>',`   ${panel}
   <div class="sec-t">临时布局诊断</div>`);
  html=replaceOnce(html,'  bindClear();\n}', '  bindClear();\n  localFrontendSync.render();\n}');
  return replaceOnce(html,'\nboot();',`
const localFrontendSync=GainTraceLocalAcceptance.installLocalFrontendSync({
  current:()=>S,
  read:()=>JSON.parse(localStorage.getItem(LS_STATE)),
  write:state=>lsSet(LS_STATE,state),
  prepare:prepareImport,
  positions:Core.calcPositions,
  restore:restoreDataset,
  display:state=>{
    S=state;
    if (!historyStarted && !restorePending) { PnlHistory.init(state.trades); historyStarted=true; }
    else if (!restorePending) PnlHistory.ledgerChanged(state.trades);
    applyTheme();
  },
  refresh:rerender,
}${apiOrigin===undefined?'':', {apiOrigin:'+JSON.stringify(apiOrigin)+'}'});
localFrontendSync.start().then(boot).then(()=>localFrontendSync.connect(location.href));`);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(!process.argv[2])throw Error('Provide an output file for the isolated acceptance build');
  await writeFile(process.argv[2],await buildLocalFrontendSync({apiOrigin:process.argv[3]}));
}
