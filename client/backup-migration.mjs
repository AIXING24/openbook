import {packImport} from '../backend/import-format.mjs';

export async function stageBackup(api, backup, prepared, positions) {
  const packed=await packImport(backup,prepared);
  const call=async(path,body)=>{
    const reply=await api.request(path,body);
    if(reply.status!==200)throw Error('Backup request failed: '+reply.status);
    return reply;
  };
  const started=(await call('/import/start',packed.manifest)).body;
  const id=started.id;
  for(let n=started.nextPart;n<packed.texts.length;n++)await call('/import/part',{id,number:n,text:packed.texts[n]});
  let verified=false;
  for(let n=0;n<=packed.texts.length;n++){
    if((await call('/import/verify',{id})).body.verified){verified=true;break;}
  }
  if(!verified)throw Error('Backup verification incomplete');
  for(let n=0;n<packed.texts.length;n++){
    const part=await call('/import/part?id='+encodeURIComponent(id)+'&number='+n);
    if(part.text!==packed.texts[n])throw Error('Staged backup differs');
  }
  const existing=await api.readSnapshot();
  if(existing.state&&existing.generation!==id)throw Error('Account already contains a different ledger');
  return {id,root:packed.manifest.root,trades:packed.manifest.trades,snapshots:packed.manifest.snapshots,positions};
}

export async function activateBackup(api, {id,root}) {
  const reply=await api.request('/import/activate',{id,root});
  if(reply.status!==200)throw Error('Activation failed: '+reply.status);
  const active=await api.readSnapshot();
  if(active.generation!==id)throw Error('Active ledger differs');
  return active;
}
