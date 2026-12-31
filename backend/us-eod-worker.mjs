import {dailyStep, dailyValueBatchSize} from './daily.mjs';
import {ecbReferenceRates} from './ecb-fx.mjs';
import {assessMassiveClose, assessMassiveSummary, massiveProbeRequests} from './massive-evidence.mjs';
import {marketCloseAt} from './market-evidence.mjs';
import {usQuotesOpenAt} from './us-eod-calendar.mjs';
import {boundedSourceText} from './market-validation.mjs';
import {all, read, run, statement} from './storage.mjs';
import {validDate} from './validation.mjs';

const minute = 60_000;
const day = 86_400_000;
const ecb = 'https://data-api.ecb.europa.eu/service/data/EXR/D.USD+CNY+HKD.EUR.SP00.A';

async function sourceText(fetchSource, url, limit, headers) {
  const response = await fetchSource(url, {headers, redirect: 'manual', signal: AbortSignal.timeout(8_000)});
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('Daily input unavailable');
  }
  return boundedSourceText(response, limit);
}

async function loadFx(db, date, referenceDate, now, fetchSource, clock) {
  let reference;
  try {
    const url = ecb + '?startPeriod=' + referenceDate + '&endPeriod=' + referenceDate + '&format=csvdata';
    reference = ecbReferenceRates(await sourceText(fetchSource, url, 24_000), {date: referenceDate, observedAt: now});
  } catch {
    return {status: 'pending', reason: 'fx'};
  }
  await run(db, 'INSERT INTO gt_rates VALUES(?,?) ON CONFLICT(date) DO UPDATE SET payload=excluded.payload', date,
    JSON.stringify({USDCNY: reference.rates.USD, HKDCNY: reference.rates.HKD, asOfDate: reference.asOfDate, basis: reference.basis, verifiedAt: clock()}));
  return {status: 'progress', phase: 'fx'};
}

async function loadQuote(db, date, {tc, ticker, summary}, key, fetchSource, clock) {
  const context = {ticker, from: date, through: date};
  const kind = summary ? 'history' : 'summary';
  let payload;
  try {
    const {path} = massiveProbeRequests(context).find(request => request.kind === kind);
    payload = JSON.parse(await sourceText(fetchSource, 'https://api.massive.com' + path, 16_384, {authorization: 'Bearer ' + key}));
  } catch {
    return {status: 'pending', reason: 'quotes'};
  }
  if (!summary) {
    if (assessMassiveSummary(payload, context).status !== 'valid-candidate') return {status: 'pending', reason: 'quotes'};
    const {status, symbol, from, open, high, low, close} = payload;
    await run(db, 'INSERT OR IGNORE INTO gt_us_eod_quotes(date,tc,ticker,summary) VALUES(?,?,?,?)',
      date, tc, ticker, JSON.stringify({status, symbol, from, open, high, low, close}));
    return {status: 'progress', phase: 'quote-summary'};
  }

  const candidate = JSON.parse(summary);
  const evidence = assessMassiveClose(candidate, payload, context);
  if (evidence.status !== 'valid-candidate') {
    if (evidence.reason === 'close-summary-daily-bar-mismatch') {
      await run(db, 'DELETE FROM gt_us_eod_quotes WHERE date=? AND tc=? AND ticker=? AND ready=0', date, tc, ticker);
    }
    return {status: 'pending', reason: 'quotes'};
  }
  const [, verified] = await db.batch([
    statement(db, `INSERT INTO gt_prices VALUES(?,?,?,1)
      ON CONFLICT(date,tc) DO UPDATE SET px=excluded.px,finalized=1 WHERE gt_prices.finalized=0`, date, tc, candidate.close),
    statement(db, `UPDATE gt_us_eod_quotes SET ready=1,summary=json_set(summary,'$.verifiedAt',?) WHERE date=? AND tc=? AND ticker=? AND ready=0
      AND EXISTS(SELECT 1 FROM gt_prices WHERE date=? AND tc=? AND finalized=1 AND px=?)`,
    clock(), date, tc, ticker, date, tc, candidate.close)
  ]);
  return verified.meta.changes ? {status: 'progress', phase: 'quote-confirmed'} : {status: 'pending', reason: 'price-conflict'};
}

async function runDay(db, account, date, {closeAt, fxAsOfDate, quotesOpenAt}, tick, key, fetchSource, clock) {
  if (await read(db, "SELECT 1 FROM gt_daily WHERE account=? AND date=? AND status='confirmed'", account, date)) {
    return {status: 'already-confirmed'};
  }
  const job = await read(db, `SELECT j.id,j.phase,j.cursor FROM gt_jobs j JOIN gt_accounts a
    ON a.id=j.account AND a.generation=j.generation AND a.revision=j.revision WHERE j.account=? AND j.date=?`, account, date);
  if (job?.phase === 'value') {
    const positions = await all(db, `SELECT p.tc,p.cur,json_extract(p.payload,'$.shares') AS shares,i.ticker,q.summary,q.ready
      FROM gt_positions p LEFT JOIN gt_us_eod_instruments i ON i.tc=p.tc
      LEFT JOIN gt_us_eod_quotes q ON q.date=? AND q.tc=p.tc AND q.ticker=i.ticker
      WHERE p.job=? AND p.tc>? ORDER BY p.tc LIMIT ?`, date, job.id, job.cursor, dailyValueBatchSize);
    if (positions.some(position => position.cur !== 'USD' || !position.tc.startsWith('us') ||
      (position.shares && !position.ticker))) return {status: 'pending', reason: 'unsupported-instrument'};
    if (positions.length) {
      const rate = await read(db, `SELECT 1 FROM gt_rates WHERE date=?
        AND json_extract(payload,'$.asOfDate')=? AND json_extract(payload,'$.basis')='ECB_REFERENCE'`, date, fxAsOfDate);
      if (!rate) return loadFx(db, date, fxAsOfDate, tick, fetchSource, clock);
      const quote = positions.find(position => position.shares && !position.ready);
      if (quote) {
        if (tick < quotesOpenAt) return {status: 'pending', reason: 'quote-window'};
        return loadQuote(db, date, quote, key, fetchSource, clock);
      }
    }
  }
  return dailyStep(db, account, date, {closeAt, fxAsOfDate});
}

export async function runUsEodTick(controller, env, {now, fetchSource, clock = () => now}) {
  const account = env.US_EOD_ACCOUNT;
  const tick = controller.scheduledTime;
  if (env.US_EOD_ENABLED !== '1' || !account || !/^[A-Za-z0-9_-]{16,256}$/.test(env.MASSIVE_API_KEY ?? '') ||
      !Number.isSafeInteger(tick) || tick < 0 || tick > now) return {status: 'disabled'};
  const db = env.DB;
  // A repeated tick is a no-op. An interrupted invocation relinquishes its claim by expiration.
  const target = await read(db, `UPDATE gt_us_eod_target SET last_tick=?,lease_until=? WHERE account=?
    AND (last_tick IS NULL OR last_tick<?) AND lease_until<=?
    AND EXISTS(SELECT 1 FROM gt_accounts WHERE id=? AND generation IS NOT NULL) RETURNING next_date`,
  tick, now + 2 * minute, account, tick, now, account);
  if (!target) return {status: 'idle'};
  try {
    const date = target.next_date;
    if (!validDate(date)) return {status: 'pending', reason: 'calendar'};
    const start = Date.parse(date + 'T00:00:00Z');
    if (tick < start) return {status: 'idle'};
    const session = await read(db, 'SELECT close_et,fx_date FROM gt_us_eod_calendar WHERE date=?', date);
    if (!session) return {status: 'pending', reason: 'calendar'};
    let result = {status: 'closed'};
    if (session.close_et !== null) {
      const closeAt = marketCloseAt(date, 'us', session.close_et);
      if (closeAt > tick) return {status: 'idle'};
      if (!validDate(session.fx_date)) return {status: 'pending', reason: 'calendar'};
      const quotesOpenAt = usQuotesOpenAt(date);
      result = await runDay(db, account, date, {closeAt, fxAsOfDate: session.fx_date, quotesOpenAt}, tick, env.MASSIVE_API_KEY, fetchSource, clock);
    }
    if (['closed', 'confirmed', 'already-confirmed'].includes(result.status)) {
      const nextDate = new Date(start + day).toISOString().slice(0, 10);
      await run(db, 'UPDATE gt_us_eod_target SET next_date=? WHERE account=? AND last_tick=?', nextDate, account, tick);
    }
    return result;
  } finally {
    await run(db, 'UPDATE gt_us_eod_target SET lease_until=0 WHERE account=? AND last_tick=?', account, tick);
  }
}

export default {
  scheduled(controller, env) {
    return runUsEodTick(controller, env, {now: Date.now(), fetchSource: fetch, clock: Date.now});
  }
};
