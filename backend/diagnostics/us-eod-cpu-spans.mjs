let active = null;
export function beginSpans() {
  active = {body:0,json:0,evidence:0,d1Read:0,d1Write:0};
}
export function finishSpans() {
  const result = active;
  active = null;
  return result;
}
export function elapsedUs(start) {
  const cpu = process.cpuUsage(start);
  return cpu.user + cpu.system;
}
export function span(name, work) {
  if (!active) return work();
  const totals = active, start = process.cpuUsage();
  try { return work(); } finally { totals[name] += elapsedUs(start); }
}
export async function asyncSpan(name, work) {
  if (!active) return work();
  const totals = active, start = process.cpuUsage();
  try { return await work(); } finally { totals[name] += elapsedUs(start); }
}
