import {mockTrade, normalizeTrade} from './validation.mjs';

export function normalizeLedgerTrade(trade, {syntheticOnly = true} = {}) {
  const normalized = normalizeTrade(trade);
  if (normalized.demo || (syntheticOnly && !mockTrade(normalized))) {
    throw new Error(syntheticOnly ? 'Synthetic valid trade required' : 'Invalid trade');
  }
  return normalized;
}
