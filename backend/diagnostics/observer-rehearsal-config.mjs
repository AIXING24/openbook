const compatibility_date='2026-08-06';

export function rehearsalConfigs({runId,account,databaseId}){
  if(!/^[a-z0-9]{8,16}$/.test(runId??'')||!/^[a-f0-9]{32}$/.test(account??'')||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(databaseId??''))
    throw Error('Explicit isolated rehearsal identifiers are required');
  const prefix='gaintrace-observer-rehearsal-'+runId;
  const privateWorker=(role,main)=>({name:prefix+'-'+role,main,compatibility_date,
    account_id:account,workers_dev:false,preview_urls:false,triggers:{crons:[]},
    observability:{enabled:true,head_sampling_rate:1}});
  return {
    sources:{...privateWorker('sources','diagnostics/observer-rehearsal-sources.mjs'),
      vars:{REHEARSAL_ID:prefix,REHEARSAL_ACCOUNT:account,REHEARSAL_DROP_FIRST_RECEIPT:'1'},
      d1_databases:[{binding:'SYNTHETIC_DB',database_name:prefix+'-db',database_id:databaseId}]},
    evidence:{...privateWorker('evidence','ops/eod-evidence-worker.mjs'),
      services:['WINDOW_SOURCE','CRON_SOURCE','MARKET_SOURCE','LEDGER_SOURCE']
        .map(binding=>({binding,service:prefix+'-sources'}))},
    observer:{...privateWorker('observer','ops/eod-observer-worker.mjs'),
      vars:{OBSERVER_ENABLED:'0',OBSERVER_DELIVERY:'webhook'},
      services:[{binding:'OBSERVER_EVIDENCE',service:prefix+'-evidence'},{binding:'OBSERVER_RECEIPTS',service:prefix+'-sources'}],
      durable_objects:{bindings:[{name:'OBSERVER_OUTBOX',class_name:'ObserverOutbox'}]},
      migrations:[{tag:'v1',new_sqlite_classes:['ObserverOutbox']}]},
    pulse:privateWorker('pulse','diagnostics/observer-rehearsal-pulse.mjs'),
  };
}
