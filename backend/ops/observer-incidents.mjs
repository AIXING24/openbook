export const observerSchema=`CREATE TABLE IF NOT EXISTS active_incidents (
  code TEXT PRIMARY KEY, incident TEXT NOT NULL, severity TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_alerts (
  sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL
);`;

export function recordObserverIssues(issues,observedAt,{active,addActive,removeActive,enqueue}){
  const previous=new Map(active.map(row=>[row.code,row]));
  for(const {code,severity} of issues){
    if(previous.delete(code))continue;
    const incident=crypto.randomUUID();
    addActive(code,incident,severity);
    enqueue({id:incident+':open',incident,code,severity,status:'open',observedAt});
  }
  for(const [code,{incident,severity}] of previous){
    removeActive(code);
    enqueue({id:incident+':clear',incident,code,severity,status:'clear',observedAt});
  }
}
