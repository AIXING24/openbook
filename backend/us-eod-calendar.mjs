import {marketCloseAt} from './market-evidence.mjs';

export function usQuotesOpenAt(date){
  // The US session's 16:00 reference and Massive's 20:15 opening share the same New York offset.
  return marketCloseAt(date,'us','16:00')+255*60_000;
}
