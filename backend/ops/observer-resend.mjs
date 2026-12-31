import {requestObserverJson} from './observer-evidence.mjs';

// Leave one minute for transit before Resend can forget the original request.
const retryWindowMs=(24*60-1)*60_000;
const address=/^[^@\s,<>]+@[^@\s,<>]+\.[^@\s,<>]+$/;

export function resendDelivery({apiKey,from,to},outbox){
  if(!apiKey||!address.test(from??'')||!address.test(to??''))throw Error('Resend observer settings are incomplete');
  return async event=>{
    const label=event.status==='clear'?'恢复':'告警';
    const payload=JSON.stringify({
      from,to:[to],subject:`[GainTrace] 日终${label} · ${event.code}`,
      text:`日终${label}\n规则 ${event.code}\n级别 ${event.severity}\n时间 ${new Date(event.observedAt).toISOString()}\n事件 ${event.incident}\n通知 ${event.id}`,
    });
    const now=Date.now();
    const attempt=outbox.prepareResend(event,payload,now);
    if(now-attempt.first_attempt_at>=retryWindowMs){
      outbox.holdResend(event.id);
      throw Error('Resend retry requires delivery review');
    }
    const receipt=await requestObserverJson('https://api.resend.com/emails',apiKey,{method:'POST',
      headers:{'content-type':'application/json','idempotency-key':event.id},body:attempt.payload});
    if(typeof receipt?.id!=='string'||!receipt.id.trim())throw Error('Resend email ID missing');
  };
}
