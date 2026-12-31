import {readWorkerDeliveries} from '../ops/worker-delivery-log.mjs';

export async function rehearsalDeliveries({account,token,pulse,openedAt,now},fetchLogs=fetch){
  if(!/^gaintrace-observer-rehearsal-[a-z0-9]{8,16}-pulse$/.test(pulse??'')||now-openedAt>180*60_000)
    throw Error('Isolated telemetry scope unavailable');
  return readWorkerDeliveries({account,token,worker:pulse,openedAt,now},fetchLogs);
}
