import {assessMassiveClose, assessMassiveSummary, massiveProbeRequests} from '../massive-evidence.mjs';
import {boundedSourceText} from '../market-validation.mjs';
import {dailyStep} from '../daily.mjs';
import {ledgerRoute} from '../ledger-routes.mjs';

export const account = 'alice';
export const symbol = 'us100002';
export const target = '2026-12-17';
export const previous = '2026-12-16';
export const start = Date.parse('2026-12-18T01:11:00Z');
export const end = Date.parse('2026-12-18T01:33:00Z');
export const instruments = Object.freeze({
  NVDA: symbol, AAPL: 'us100003', MSFT: 'us100004'
});
const response = (body, status = 200) => Response.json(body, {status, headers: {'cache-control':'no-store'}});

async function readSnapshot(db) {
  const history = await ledgerRoute(new Request('https://fixture.invalid/history'), {DB:db, VALIDATION_MODE:'mock-only'}, account);
  if (!history.ok) return {historyReadable:false};
  const {points} = await history.json();
  const prior = points.find(point => point.date === previous && point.status === 'confirmed');
  const digest = prior ? await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(prior))) : null;
  return {historyReadable:Boolean(prior), dates:points.map(({date,status}) => ({date,status})),
    priorDigest:digest ? Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('') : null};
}

export function createPilot(fetchSource = fetch, now = Date.now) {
  return {
    async fetch(request, env) {
      if (request.method !== 'GET' || new URL(request.url).pathname !== '/status') return response({}, 404);
      if (!/^[a-f0-9]{64}$/.test(env.PILOT_TOKEN ?? '') ||
          request.headers.get('authorization') !== 'Bearer ' + env.PILOT_TOKEN) return response({}, 401);
      const snapshot = await readSnapshot(env.DB);
      return response(snapshot, snapshot.historyReadable ? 200 : 503);
    },
    async scheduled(controller, env) {
      const opens = Number(env.PILOT_START), expires = Number(env.PILOT_END);
      if (env.PILOT_MODE !== 'isolated-nvda-eod' || !Number.isFinite(opens) || !Number.isFinite(expires) ||
          controller.scheduledTime < opens || controller.scheduledTime >= expires || now() < opens || now() >= expires || !/^[A-Za-z0-9_-]{16,256}$/.test(env.MASSIVE_API_KEY ?? '')) return;
      const db = env.DB;
      const status = await db.prepare(`SELECT s.stopped,q.ticker,q.symbol,q.summary,(SELECT count(*) FROM pilot_ticks) AS prior_ticks
        FROM pilot_state s LEFT JOIN pilot_quotes q ON q.ordinal=(SELECT min(ordinal) FROM pilot_quotes WHERE ready=0)
        WHERE s.id=1`).first();
      if (!status || status.stopped) return;
      const tick = controller.scheduledTime;
      const claimed = await db.prepare("INSERT OR IGNORE INTO pilot_ticks VALUES(?,?,?,'started',NULL,?)")
        .bind(tick, status.ticker, !status.ticker ? 'valuation' : status.summary ? 'history' : 'summary', now()).run();
      if (!claimed.meta.changes) return;
      const finish = (state, http = null) => db.prepare('UPDATE pilot_ticks SET state=?,http=?,observed_at=? WHERE tick=?')
        .bind(state,http,now(),tick);
      try {
        if (env.PILOT_INJECT_FAILURE === '1' && status.prior_ticks === 0) {
          await finish('injected-source-failure').run();
          return;
        }
        await advance(db, env, status, finish);
      } finally {
        const snapshot = await readSnapshot(db).catch(() => ({historyReadable:false}));
        await db.prepare('INSERT INTO pilot_snapshot_checks VALUES(?,?,?,?,?)').bind(tick,now(),
          Number(snapshot.historyReadable),snapshot.priorDigest ?? null,
          Number(snapshot.dates?.some(point=>point.date===target && point.status==='confirmed') ?? false)).run();
      }
    }
  };

  async function advance(db, env, status, finish) {
    if (!status.ticker) {
      const result = await dailyStep(db, account, target);
      if (['confirmed','already-confirmed'].includes(result.status)) {
        await db.batch([finish(result.status), db.prepare('UPDATE pilot_state SET stopped=1 WHERE id=1')]);
      } else await finish(result.status).run();
      return;
    }
      const context = {ticker:status.ticker,from:target,through:target};
      const paths = massiveProbeRequests(context);
      const kind = status.summary ? 'history' : 'summary';
      let upstreamStatus, payload;
      try {
        const upstream = await fetchSource('https://api.massive.com' + paths.find(path => path.kind === kind).path, {
          headers: {authorization:'Bearer ' + env.MASSIVE_API_KEY}, redirect:'manual', signal:AbortSignal.timeout(8000)
        });
        upstreamStatus = upstream.status;
        if (upstream.ok) payload = JSON.parse(await boundedSourceText(upstream, 16384));
        else await upstream.body?.cancel();
      } catch {
        await finish('source-error', upstreamStatus ?? null).run();
        return;
      }
      if ([401,429].includes(upstreamStatus)) {
        await db.batch([finish('provider-stop',upstreamStatus),db.prepare('UPDATE pilot_state SET stopped=1 WHERE id=1')]);
      } else if (kind === 'summary') {
        if (assessMassiveSummary(payload,context).status !== 'valid-candidate') {
          await finish('pending',upstreamStatus).run();
          return;
        }
        await db.batch([finish('summary-readable',upstreamStatus), db.prepare('UPDATE pilot_quotes SET summary=? WHERE ticker=?')
          .bind(JSON.stringify({symbol:payload.symbol,from:payload.from,open:payload.open,high:payload.high,low:payload.low,close:payload.close,status:payload.status}), status.ticker)]);
      } else {
        const summary = JSON.parse(status.summary);
        const evidence = assessMassiveClose(summary,payload,context);
        if (evidence.status !== 'valid-candidate') {
          if (evidence.reason === 'close-summary-daily-bar-mismatch') {
            await db.batch([finish('pending-disagreement',upstreamStatus),db.prepare('UPDATE pilot_quotes SET summary=NULL WHERE ticker=?').bind(status.ticker)]);
          } else await finish('pending',upstreamStatus).run();
          return;
        }
        await db.batch([finish('close-agrees',upstreamStatus),
          db.prepare('INSERT INTO gt_prices VALUES(?,?,?,1)').bind(target,status.symbol,summary.close),
          db.prepare('UPDATE pilot_quotes SET ready=1,summary=NULL WHERE ticker=?').bind(status.ticker)]);
      }
  }
}

export default createPilot();
