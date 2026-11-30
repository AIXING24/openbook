import {validDate} from '../validation.mjs';
import {assessValuationEvidence, marketCloseAt} from '../market-evidence.mjs';

export const gateVariants = ['reference', 'mirror', 'url-cache', 'date-cache', 'lookup-index'];
const profiles = {sh: {zone: 'Asia/Shanghai', cur: 'CNY'}, sz: {zone: 'Asia/Shanghai', cur: 'CNY'}, hk: {zone: 'Asia/Hong_Kong', cur: 'HKD'}, us: {zone: 'America/New_York', cur: 'USD'}};
const approved = (registry, id) => typeof id === 'string' && Object.hasOwn(registry, id) && registry[id] === true;
const httpsUrl = value => {try {return new URL(value).protocol === 'https:';} catch {return false;}};

export function gateOutcome(input, variant) {
  try {return {result: probeEvidenceGate(input, variant)};} catch (error) {return {error: error.name, message: error.message};}
}

function grouped(records, keyOf, metrics) {
  const groups = new Map();
  for (const record of records) {
    if (metrics) metrics.indexRows++;
    const key = keyOf(record);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return groups;
}

export function probeEvidenceGate(input, variant, metrics = null) {
  if (!gateVariants.includes(variant)) throw Error('Unknown local gate variant');
  if (variant === 'reference') {
    if (metrics) throw Error('Reference is uninstrumented');
    return assessValuationEvidence(input);
  }
  if (metrics) Object.assign(metrics, {dateChecks: 0, dateParses: 0, urlChecks: 0, urlParses: 0, scanRows: 0, indexRows: 0, closeResolutions: 0});
  const dateCache = new Map(), urlCache = new Map();
  const cachedCheck = (value, cache, enabled, validate, name) => {
    if (metrics) metrics[name + 'Checks']++;
    if (enabled && typeof value === 'string' && cache.has(value)) return cache.get(value);
    if (metrics) metrics[name + 'Parses']++;
    const result = validate(value);
    if (enabled && typeof value === 'string') cache.set(value, result);
    return result;
  };
  const isDate = value => cachedCheck(value, dateCache, variant === 'date-cache', validDate, 'date');
  const isHttps = value => cachedCheck(value, urlCache, variant === 'url-cache', httpsUrl, 'url');
  const select = (records, predicate) => records.filter(record => {
    if (metrics) metrics.scanRows++;
    return predicate(record);
  });
  const {date, now, instruments = [], sessions = [], prices = [], fx, fxDate, dateBasis, actionChecks = [], approvedProviders = {}} = input;
  if (!isDate(date) || !Number.isFinite(now) || now < 0) throw Error('Invalid valuation date or clock');
  const targetAt = Date.parse(date + 'T23:00:00Z'), issues = [], accepted = [], closeCache = new Map();
  const issue = (reason, tc) => issues.push({reason, ...(tc ? {tc} : {})});
  if (now < targetAt) issue('daily-window-not-ready');
  if (dateBasis !== 'market-local') issue('legacy-trade-date-basis-unverified');
  if (!Array.isArray(sessions) || sessions.length > 50 || !Array.isArray(prices) || prices.length > 50 || !Array.isArray(actionChecks) || actionChecks.length > 50 || !approvedProviders || typeof approvedProviders !== 'object') return {status: 'pending', date, targetAt, issues: [...issues, {reason: 'unsupported-evidence-shape'}]};
  if (!Array.isArray(instruments) || !instruments.length || instruments.length > 50) return {status: 'pending', date, targetAt, issues: [...issues, {reason: 'unsupported-instrument-count'}]};
  const indexed = variant === 'lookup-index';
  const pricesByTicker = indexed ? grouped(prices, price => price?.tc, metrics) : null;
  const actionsByTicker = indexed ? grouped(actionChecks, check => check?.tc, metrics) : null;
  const sessionsByMarket = indexed ? grouped(sessions, session => session?.mkt, metrics) : null;
  const sessionsByDate = new Map();
  const seen = new Set();
  for (const instrument of instruments) {
    const {tc, mkt, cur, historyFrom} = instrument || {}, profile = profiles[mkt];
    if (!profile || typeof tc !== 'string' || !tc.startsWith(mkt) || cur !== profile.cur || !isDate(historyFrom) || historyFrom > date || seen.has(tc)) {issue('invalid-instrument', tc); continue;}
    seen.add(tc);
    let specific, matching;
    if (indexed) {
      if (!sessionsByDate.has(mkt)) {
        const forDate = select(sessionsByMarket.get(mkt) ?? [], session => session.date === date);
        const byTicker = grouped(forDate, session => session.tc, metrics);
        sessionsByDate.set(mkt, {byTicker, shared: select(forDate, session => !session.tc)});
      }
      const selected = sessionsByDate.get(mkt);
      specific = selected.byTicker.get(tc) ?? [];
      matching = specific.length ? specific : selected.shared;
    } else {
      specific = select(sessions, session => session?.tc === tc && session.mkt === mkt && session.date === date);
      matching = specific.length ? specific : select(sessions, session => session?.mkt === mkt && session.date === date && !session.tc);
    }
    if (matching.length !== 1 || matching[0].status !== 'verified' || !isHttps(matching[0].sourceUrl)) {issue('calendar-unverified', tc); continue;}
    const session = matching[0];
    if (mkt === 'hk' && !(session.closeMechanism === 'CAS' ? ['16:10', '12:10'] : session.closeMechanism === 'NON_CAS' ? ['16:00', '12:00'] : []).includes(session.closeTime)) {issue('hong-kong-close-mechanism-unverified', tc); continue;}
    if (typeof session.open !== 'boolean' || !isDate(session.priceDate) || (session.open ? session.priceDate !== date : session.priceDate >= date)) {issue('calendar-price-date-invalid', tc); continue;}
    let closeAt;
    try {
      const key = [mkt, session.priceDate, session.closeTime].join('|');
      if (!closeCache.has(key)) {
        if (metrics) metrics.closeResolutions++;
        closeCache.set(key, marketCloseAt(session.priceDate, mkt, session.closeTime));
      }
      closeAt = closeCache.get(key);
    } catch {issue('calendar-close-unsupported', tc); continue;}
    if (!Number.isFinite(session.readyAt) || session.readyAt < closeAt || session.readyAt > now || closeAt > targetAt) {issue('market-close-not-ready', tc); continue;}
    const records = indexed ? pricesByTicker.get(tc) ?? [] : select(prices, price => price?.tc === tc);
    if (records.length !== 1) {issue('missing-or-duplicate-close', tc); continue;}
    const price = records[0];
    if (!approved(approvedProviders, price.provider)) {issue('price-provider-not-approved', tc); continue;}
    if (price.date !== session.priceDate || price.closeAt !== closeAt) {issue('price-session-date-mismatch', tc); continue;}
    if (price.currency !== cur || !Number.isFinite(price.px) || price.px <= 0) {issue('invalid-close-price', tc); continue;}
    if (price.adjustment !== 'unadjusted') {issue('adjusted-close-not-compatible-with-ledger', tc); continue;}
    if (price.session !== 'regular' || price.status !== 'final' || !isHttps(price.sourceUrl) || !Number.isFinite(price.observedAt) || price.observedAt < closeAt || price.observedAt > now) {issue('close-not-confirmed', tc); continue;}
    const checks = indexed ? actionsByTicker.get(tc) ?? [] : select(actionChecks, check => check?.tc === tc);
    if (checks.length !== 1 || checks[0].state !== 'reconciled' || checks[0].unresolved !== false || !isDate(checks[0].fromDate) || checks[0].fromDate > historyFrom || !isDate(checks[0].throughDate) || checks[0].throughDate < date || !isHttps(checks[0].sourceUrl)) {issue('corporate-actions-unreconciled', tc); continue;}
    accepted.push({...price, market: mkt, marketTimeZone: profile.zone, carriedFromPreviousSession: !session.open});
  }
  if (!isDate(fxDate) || fxDate > date || !fx || fx.asOfDate !== fxDate) issue('fx-date-unverified');
  else if (!approved(approvedProviders, fx.provider)) issue('fx-provider-not-approved');
  else if (fx.basis !== 'ECB_REFERENCE' || fx.approximate !== false || fx.rates?.CNY !== 1 || !['USD', 'HKD'].every(currency => Number.isFinite(fx.rates?.[currency]) && fx.rates[currency] > 0) || !isHttps(fx.sourceUrl) || !Number.isFinite(fx.observedAt) || fx.observedAt < Date.parse(fxDate + 'T00:00:00Z') || fx.observedAt > now) issue('fx-reference-invalid');
  if (issues.length) return {status: 'pending', date, targetAt, issues};
  return {status: 'verified-candidate', date, targetAt, prices: accepted, fx: {...fx, carriedFromPreviousReferenceDate: fxDate < date}, notes: ['Candidate evidence only; no database write or production activation.', 'FX uses an informational reference rate, not an execution or exact market-close rate.']};
}
