import {read, run, statement} from '../storage.mjs';
import {runUsEodTick} from '../us-eod-worker.mjs';

const leaseDuration = 120_000;
export const stageFaultSchema = `CREATE TABLE eod_stage_faults(
  account TEXT NOT NULL,
  kind TEXT NOT NULL,
  tick INTEGER NOT NULL,
  PRIMARY KEY(account,kind,tick)
)`;

async function claimFault(db, account, kind, tick, limit = 1) {
  const result = await run(db, `INSERT OR IGNORE INTO eod_stage_faults(account,kind,tick)
    SELECT ?,?,? WHERE (SELECT count(*) FROM eod_stage_faults WHERE account=? AND kind=?) < ?`,
  account, kind, tick, account, kind, limit);
  return result.meta.changes > 0;
}

async function abandonLeaseAfterSummary(db, account, tick, now) {
  const until = now + leaseDuration;
  const [lease] = await db.batch([
    statement(db, `UPDATE gt_us_eod_target SET lease_until=?
      WHERE account=? AND last_tick=? AND lease_until=0
        AND NOT EXISTS(SELECT 1 FROM eod_stage_faults WHERE account=? AND kind='abandoned-lease')`,
    until, account, tick, account),
    statement(db, `INSERT OR IGNORE INTO eod_stage_faults
      SELECT ?,'abandoned-lease',? WHERE EXISTS(
        SELECT 1 FROM gt_us_eod_target WHERE account=? AND last_tick=? AND lease_until=?
      )`, account, tick, account, tick, until)
  ]);
  return lease.meta.changes > 0;
}

// Runs against an isolated synthetic account. The standard Worker never calls this entry.
export async function runStageFaultTick(controller, env, {clock, fetchFixture}) {
  if (env.VALIDATION_MODE !== 'mock-only' || env.PILOT_STAGE_FAULTS !== 'isolated-synthetic-only' ||
      env.US_EOD_ENABLED !== '1' || !env.US_EOD_ACCOUNT) {
    throw Error('Isolated US end-of-day fault rehearsal required');
  }
  const {DB: db, US_EOD_ACCOUNT: account} = env;
  const tick = controller.scheduledTime;
  const now = clock();
  if (!Number.isSafeInteger(tick) || tick < 0 || tick > now) return {result: {status: 'disabled'}, fault: null};
  if (await claimFault(db, account, 'skipped', tick) ||
      (await read(db, "SELECT tick FROM eod_stage_faults WHERE account=? AND kind='skipped'", account))?.tick === tick) {
    return {result: {status: 'injected'}, fault: 'skipped'};
  }

  let fault = null;
  const result = await runUsEodTick(controller, env, {now, fetchSource: async (input, options) => {
    const {hostname, pathname} = new URL(input);
    if (hostname === 'data-api.ecb.europa.eu' && await claimFault(db, account, 'fx-unavailable', tick)) {
      fault = 'fx-unavailable';
      return new Response(null, {status: 503});
    }
    if (hostname === 'api.massive.com' && pathname.startsWith('/v1/open-close/') &&
        await claimFault(db, account, 'source-unavailable', tick, 3)) {
      fault = 'source-unavailable';
      return new Response(null, {status: 503});
    }
    return fetchFixture(input, options);
  }});
  if (result.phase === 'quote-summary' && await abandonLeaseAfterSummary(db, account, tick, clock())) {
    fault = 'abandoned-lease';
  }
  return {result, fault};
}
