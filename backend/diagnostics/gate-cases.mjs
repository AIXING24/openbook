import {mockMarketEvidence} from '../market-validation.mjs';
import {marketCloseAt} from '../market-evidence.mjs';

export const gateMutations = [
  ['invalid-date', input => input.date = '2026-02-30'],
  ['invalid-clock', input => input.now = -1],
  ['not-ready', input => input.now -= 3600000 * 4],
  ['legacy-dates', input => input.dateBasis = 'legacy'],
  ['sessions-null', input => input.sessions = null],
  ['prices-null', input => input.prices = null],
  ['actions-null', input => input.actionChecks = null],
  ['providers-null', input => input.approvedProviders = null],
  ['instrument-count-zero', input => input.instruments = []],
  ['instrument-count-over-limit', input => input.instruments = Array(51).fill(input.instruments[0])],
  ['session-count-over-limit', input => input.sessions = Array(51).fill(input.sessions[0])],
  ['price-count-over-limit', input => input.prices = Array(51).fill(input.prices[0])],
  ['action-count-over-limit', input => input.actionChecks = Array(51).fill(input.actionChecks[0])],
  ['null-instrument', input => input.instruments[0] = null],
  ['invalid-market', input => input.instruments[0].mkt = 'unknown'],
  ['wrong-prefix', input => input.instruments[0].tc = 'wrong'],
  ['instrument-currency', input => input.instruments[0].cur = 'HKD'],
  ['invalid-history-date', input => input.instruments[0].historyFrom = '2026-02-30'],
  ['future-history-date', input => input.instruments[0].historyFrom = '2026-12-01'],
  ['duplicate-instrument', input => input.instruments[1] = {...input.instruments[0]}],
  ['missing-session', input => input.sessions.shift()],
  ['duplicate-session', input => input.sessions.push({...input.sessions[0]})],
  ['null-session', input => input.sessions[0] = null],
  ['session-status', input => input.sessions[0].status = 'pending'],
  ['calendar-source-http', input => input.sessions[0].sourceUrl = 'http://fixture.invalid/calendar'],
  ['calendar-source-invalid', input => input.sessions[0].sourceUrl = 'invalid'],
  ['cas-unspecified', input => input.sessions[1].closeMechanism = undefined],
  ['cas-wrong-close', input => input.sessions[1].closeTime = '16:00'],
  ['invalid-open-flag', input => input.sessions[0].open = null],
  ['invalid-price-date', input => input.sessions[0].priceDate = '2026-02-30'],
  ['open-wrong-price-date', input => input.sessions[0].priceDate = '2026-11-23'],
  ['closed-current-price-date', input => input.sessions[0].open = false],
  ['unsupported-close', input => input.sessions[0].closeTime = '15:30'],
  ['not-observed-yet', input => input.sessions[0].readyAt = input.now + 1],
  ['ready-before-close', input => input.sessions[0].readyAt = input.prices[0].closeAt - 1],
  ['missing-price', input => input.prices.shift()],
  ['duplicate-price', input => input.prices[1] = {...input.prices[0]}],
  ['null-price', input => input.prices[0] = null],
  ['unapproved-provider', input => input.approvedProviders['isolated-fixture'] = false],
  ['wrong-price-date', input => input.prices[0].date = '2026-11-23'],
  ['wrong-close-time', input => input.prices[0].closeAt += 1],
  ['wrong-price-currency', input => input.prices[0].currency = 'HKD'],
  ['zero-price', input => input.prices[0].px = 0],
  ['string-price', input => input.prices[0].px = '100'],
  ['adjusted-price', input => input.prices[0].adjustment = 'split-adjusted'],
  ['post-market', input => input.prices[0].session = 'post-market'],
  ['provisional-price', input => input.prices[0].status = 'provisional'],
  ['price-source-http', input => input.prices[0].sourceUrl = 'http://fixture.invalid/price'],
  ['price-source-nonstring', input => input.prices[0].sourceUrl = {}],
  ['future-price-observation', input => input.prices[0].observedAt = input.now + 1],
  ['price-before-close', input => input.prices[0].observedAt = input.prices[0].closeAt - 1],
  ['missing-action', input => input.actionChecks.shift()],
  ['duplicate-action', input => input.actionChecks[1] = {...input.actionChecks[0]}],
  ['null-action', input => input.actionChecks[0] = null],
  ['unreconciled-action', input => input.actionChecks[0].state = 'unknown'],
  ['unresolved-action', input => input.actionChecks[0].unresolved = true],
  ['partial-action-history', input => input.actionChecks[0].fromDate = '2026-11-02'],
  ['invalid-action-date', input => input.actionChecks[0].fromDate = '2026-02-30'],
  ['stale-actions', input => input.actionChecks[0].throughDate = '2026-11-23'],
  ['action-source-http', input => input.actionChecks[0].sourceUrl = 'http://fixture.invalid/actions'],
  ['fx-missing', input => input.fx = null],
  ['fx-invalid-date', input => input.fxDate = '2026-02-30'],
  ['fx-future-date', input => input.fxDate = '2026-11-25'],
  ['fx-date-mismatch', input => input.fx.asOfDate = '2026-11-23'],
  ['fx-provider-not-approved', input => input.approvedProviders['ecb-reference'] = false],
  ['fx-basis', input => input.fx.basis = 'SPOT'],
  ['fx-approximation', input => input.fx.approximate = true],
  ['fx-cny', input => input.fx.rates.CNY = 2],
  ['fx-usd', input => input.fx.rates.USD = 0],
  ['fx-hkd', input => input.fx.rates.HKD = '0.8125'],
  ['fx-source-http', input => input.fx.sourceUrl = 'http://fixture.invalid/fx'],
  ['fx-future-observation', input => input.fx.observedAt = input.now + 1],
  ['fx-old-observation', input => input.fx.observedAt = Date.parse('2026-11-23T00:00:00Z')],
  ['null-shared-session-key', input => input.sessions[0].tc = null],
  ['empty-shared-session-key', input => input.sessions[0].tc = ''],
  ['false-shared-session-key', input => input.sessions[0].tc = false],
  ['numeric-shared-session-key', input => input.sessions[0].tc = 0],
  ['specific-session-wins', input => input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc})],
  ['invalid-specific-does-not-fallback', input => input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc, status: 'pending'})],
  ['duplicate-specific-session', input => input.sessions.push(...Array.from({length: 2}, () => ({...input.sessions[0], tc: input.instruments[0].tc})))],
  ['foreign-specific-session', input => input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc, mkt: 'hk'})],
  ['foreign-session-date', input => input.sessions.push({...input.sessions[0], date: '2026-11-23'})],
  ['specific-no-shared', input => {input.sessions[0].tc = input.instruments[0].tc;}],
  ['closed-previous-session', input => {
    const previous = '2026-11-23', closeAt = marketCloseAt(previous, 'us', '16:00');
    Object.assign(input.sessions[0], {open: false, priceDate: previous, readyAt: closeAt + 900000});
    for (const price of input.prices.filter(price => price.tc.startsWith('us'))) Object.assign(price, {date: previous, closeAt});
  }],
  ['half-day', input => {
    const closeAt = marketCloseAt(input.date, 'us', '13:00');
    Object.assign(input.sessions[0], {closeTime: '13:00', readyAt: closeAt + 900000});
    for (const price of input.prices.filter(price => price.tc.startsWith('us'))) price.closeAt = closeAt;
  }],
  ['mixed-hong-kong-close', input => {
    const instrument = input.instruments[1], closeAt = marketCloseAt(input.date, 'hk', '16:00');
    input.sessions.push({...input.sessions[1], tc: instrument.tc, closeMechanism: 'NON_CAS', closeTime: '16:00', readyAt: closeAt + 900000});
    input.prices[1].closeAt = closeAt;
  }],
  ['previous-reference-fx', input => {input.fxDate = '2026-11-23'; input.fx.asOfDate = input.fxDate;}],
];

export function gateCases(randomCount = 400) {
  if (!Number.isSafeInteger(randomCount) || randomCount < 0 || randomCount > 1000) throw Error('Invalid local case budget');
  const cases = [];
  for (const count of [5, 50]) {
    cases.push({name: 'valid-' + count, input: mockMarketEvidence(count)});
    for (const [name, mutate] of gateMutations) {
      const input = mockMarketEvidence(count);
      mutate(input);
      cases.push({name: name + '-' + count, input});
    }
    for (const date of ['2026-03-06', '2026-03-09', '2026-10-30', '2026-11-02']) {
      const input = mockMarketEvidence(count), fromDate = date.slice(0, 7) + '-01';
      input.date = date;
      input.now = Date.parse(date + 'T00:30:00Z') + 86400000;
      input.fxDate = date;
      Object.assign(input.fx, {asOfDate: date, observedAt: input.now});
      for (const instrument of input.instruments) instrument.historyFrom = fromDate;
      for (const session of input.sessions) Object.assign(session, {date, priceDate: date, readyAt: marketCloseAt(date, session.mkt, session.closeTime) + 900000});
      for (const [index, price] of input.prices.entries()) {
        const instrument = input.instruments[index], session = input.sessions.find(session => session.mkt === instrument.mkt);
        Object.assign(price, {date, closeAt: marketCloseAt(date, session.mkt, session.closeTime), observedAt: input.now});
      }
      for (const action of input.actionChecks) Object.assign(action, {fromDate, throughDate: date});
      cases.push({name: 'dst-boundary-' + date + '-' + count, input});
    }
  }
  let seed = 20261126;
  const next = limit => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  for (let index = 0; index < randomCount; index++) {
    const input = mockMarketEvidence(index % 2 ? 50 : 5);
    const mutations = 1 + next(4);
    for (let step = 0; step < mutations; step++) {
      try {gateMutations[next(gateMutations.length)][1](input);} catch {}
    }
    cases.push({name: 'seeded-' + index, input});
  }
  return cases;
}
