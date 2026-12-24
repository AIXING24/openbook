/* ===== 本地存储 ===== */
const LS_STATE = 'cj.v1', LS_QUOTES = 'cj.quotes.v1', LS_FX = 'cj.fx.v1';
let storageDead = false;
function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { storageDead = true; return false; } }
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 't' + Date.now() + Math.random().toString(36).slice(2, 8));

function normalizePositionOrder(order, trades) {
  if (!Array.isArray(order) || !order.length) return [];
  const stocks = new Set(trades.map(trade => trade.tc));
  const kept = [...new Set(order.filter(tc => typeof tc === 'string' && stocks.has(tc)))];
  if (!kept.length) return [];
  const known = new Set(kept);
  return kept.concat([...stocks].filter(tc => !known.has(tc)));
}
const DEFAULT_STATE = { v: 1, base: 'CNY', upRed: true, theme: 'auto', brokers: [], trades: [], lastBackup: 0, seeded: false, demoVersion: 0, lastBroker: '', positionOrder: [] };
let S = Object.assign({}, DEFAULT_STATE, lsGet(LS_STATE) || {});
S.positionOrder = normalizePositionOrder(S.positionOrder, S.trades);
let historyStarted = false, datasetRestoring = false, restorePending = false;
const LS_RESTORE = 'cj.pnl-restore.v1';
function save() {
  S.positionOrder = normalizePositionOrder(S.positionOrder, S.trades);
  if (datasetRestoring || restorePending || !lsSet(LS_STATE, S)) {
    S = Object.assign({}, DEFAULT_STATE, lsGet(LS_STATE) || {});
    S.positionOrder = normalizePositionOrder(S.positionOrder, S.trades);
    showToast('数据未保存，请检查存储空间或重新打开后再试');
    return false;
  }
  if (historyStarted) PnlHistory.ledgerChanged(S.trades);
  return true;
}
async function restoreDataset(nextState, history, recovering = false) {
  if (datasetRestoring) return false;
  PnlHistory.normalizeBackup(history, nextState.trades, PnlHistory.dateAt());
  datasetRestoring = true;
  try {
    if (!recovering && !lsSet(LS_RESTORE, { state: nextState, history })) return false;
    restorePending = true;
    const restored = await PnlHistory.replace(history, nextState.trades);
    if (!restored) {
      if (!recovering) { localStorage.removeItem(LS_RESTORE); restorePending = false; }
      return false;
    }
    if (!lsSet(LS_STATE, nextState)) return false;
    S = nextState;
    localStorage.removeItem(LS_RESTORE);
    restorePending = false;
    historyStarted = true;
    return true;
  } catch (error) { return false; }
  finally { datasetRestoring = false; }
}

let quotes = lsGet(LS_QUOTES) || {};   // { tc: {px,prev,chg,pct,name,ts,delayed} }
let fx = lsGet(LS_FX) || null;         // { USDCNY, HKDCNY, ts, approx }
function saveQuotes() { lsSet(LS_QUOTES, quotes); }
function saveFx() { lsSet(LS_FX, fx); }
let net = { ok: null, at: 0 };
let onData = null, onBusy = null;      // 数据层 → UI 回调

/* ===== 网络基础 ===== */
async function fjson(url, ms) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 8000);
  try { const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error(r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
async function ftext(url, ms, enc) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 8000);
  try {
    const r = await fetch(url, { signal: c.signal }); if (!r.ok) throw new Error(r.status);
    return new TextDecoder(enc || 'utf-8').decode(await r.arrayBuffer());
  } finally { clearTimeout(t); }
}

/* ===== 腾讯行情解析 =====
   响应为 v_代码="字段~字段~..." 的 GBK 文本, 关键位: [1]名称 [3]现价 [4]昨收 [31]涨跌额 [32]涨跌幅 */
function parseQtText(txt) {
  const out = { quotes: null, fx: null };
  const re = /v_([A-Za-z0-9_.]+)="([^"]*)"/g; let m;
  while ((m = re.exec(txt))) {
    const code = m[1], f = m[2].split('~');
    if (code.startsWith('wh')) {
      if (f.length > 4 && +f[3] > 0) { out.fx = out.fx || {}; out.fx[code.slice(2)] = +f[3]; }
      continue;
    }
    if (f.length < 36) continue;
    const px = +f[3]; if (!(px > 0)) continue;
    (out.quotes = out.quotes || {})[code] = { px, prev: +f[4] || px, open: +f[5] || 0, hi: +f[33] || 0, lo: +f[34] || 0, chg: +f[31] || 0, pct: +f[32] || 0, name: f[1] || '' };
  }
  return out;
}

/* ===== K线 ===== */
async function fetchKline(tc, period, count, fq) {
  if (/^us/.test(tc)) tc = 'us' + tc.slice(2).toUpperCase();   // 兜底: 美股代码大小写敏感, 任何路径进来都归一化
  const fqv = fq === undefined ? 'qfq' : fq;
  const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=' + tc + ',' + period + ',,,' + count + ',' + fqv;
  const j = await fjson(url);
  const d = j && j.data && j.data[tc]; if (!d) return null;
  const rows = d['qfq' + period] || d[period]; if (!rows || !rows.length) return null;
  const k = rows.map(r => ({ d: r[0], o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +r[5] })).filter(r => isFinite(r.o) && isFinite(r.c));
  const qt = d.qt && d.qt[tc];
  return { k, qt, pandata: d.pandata };
}

/* ===== 分红自动检测(双K线复权因子法) =====
   原理: qfq/raw 比值=累计复权因子, 因子跳变日=除息日, 跳变幅度反推每份分红。
   实测 511260: 估算 ¥12.75/10份 vs 官方 ¥12.747, 误差 0.02%。
   局限: 腾讯美股K线无复权数据 → 美股不支持; 大幅跳变(>10%)标记为疑似送转/份额折算 */
async function detectDividends(tc, sinceDate) {
  if (/^us/.test(tc)) return [];
  let raw, qfq;
  try {
    [raw, qfq] = await Promise.all([fetchKline(tc, 'day', 250, ''), fetchKline(tc, 'day', 250, 'qfq')]);
  } catch (e) { return null; }
  if (!raw || !qfq || !raw.k.length || !qfq.k.length) return null;
  const rmap = new Map(raw.k.map(r => [r.d, r]));
  let prevF = null, prevC = null;
  const events = [];
  for (const row of qfq.k) {
    const r = rmap.get(row.d);
    if (!r || !r.c || !row.c) continue;
    const f = row.c / r.c;
    if (prevF != null && Math.abs(f / prevF - 1) > 0.0005) {
      const jump = f / prevF - 1;
      if (row.d >= sinceDate) {
        const perShare = prevC * jump / (1 + jump);
        events.push({ date: row.d, perShare: +perShare.toFixed(4), pct: +jump.toFixed(4), kind: jump > 0.10 ? 'big' : 'div' });
      }
    }
    prevF = f; prevC = r.c;
  }
  return events;
}

/* ===== 美股页面报价（纽约交易日；历史快照仍使用常规行情缓存） ===== */
// Nasdaq U.S. Stock Market Holiday Schedules, 2026–2027.
const usClosedDates = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);
const usEarlyCloseDates = new Set(['2026-11-27', '2026-12-24', '2027-11-26']);
const usClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const usDisplayQuotes = lsGet('cj.us-display-quotes.v1') || {};
const positivePrice = n => Number.isFinite(n) && n > 0;
const sameUsPrice = (a, b) => positivePrice(a) && positivePrice(b) && Math.abs(a - b) < 0.005;
const shiftUsDate = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
function usTradingDay(date) {
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  return date >= '2026-01-01' && date <= '2027-12-31' && weekday > 0 && weekday < 6 && !usClosedDates.has(date);
}
function usPreviousTradingDay(date) {
  for (let days = 1; days <= 7; days++) {
    const candidate = shiftUsDate(date, -days);
    if (usTradingDay(candidate)) return candidate;
  }
  return null;
}
function usClockParts(timestamp) {
  const {year, month, day, hour, minute, second} = Object.fromEntries(usClock.formatToParts(timestamp).map(part => [part.type, part.value]));
  return {date: year + '-' + month + '-' + day, time: hour + ':' + minute + ':' + second, minute: +hour * 60 + +minute};
}
function usMarketAt(timestamp) {
  const {date, minute} = usClockParts(timestamp);
  if (minute >= 21 * 60) {
    const next = shiftUsDate(date, 1);
    if (usTradingDay(next)) return {date: next, session: 'overnight'};
  }
  if (!usTradingDay(date)) return {date: null, session: 'closed'};
  if (minute < 4 * 60) return {date, session: 'overnight'};
  if (minute < 570) return {date, session: 'premarket'};
  const early = usEarlyCloseDates.has(date);
  if (minute < (early ? 780 : 960)) return {date, session: 'regular'};
  if (!early && minute < 1200) return {date, session: 'afterHours'};
  return {date, session: 'paused'};
}
function parseUsSourceTime(text, season) {
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text)) return null;
  const offsets = season === undefined ? ['-05:00', '-04:00']
    : season === 'EST' ? ['-05:00'] : season === 'EDT' ? ['-04:00'] : [];
  const matching = offsets.map(offset => Date.parse(text.replace(' ', 'T') + offset))
    .filter(value => {
      if (!Number.isFinite(value)) return false;
      const {date,time} = usClockParts(value);
      return date + ' ' + time === text;
    });
  return matching.length === 1 ? matching[0] : null;
}
function regularUsQuote(q) {
  if (!q || !positivePrice(+q[3])) return null;
  const px = +q[3];
  return {px, prev: +q[4] || px, open: +q[5] || 0, hi: +q[33] || 0, lo: +q[34] || 0,
    chg: +q[31] || 0, pct: +q[32] || 0, name: q[1] || '', sourceAt: parseUsSourceTime(q[30])};
}
function usDisplayCandidate(response, regular, now, market) {
  const extended = response.pandata;
  const extAt = parseUsSourceTime(extended?.time, extended?.season ?? '');
  const extMarket = extAt === null ? null : usMarketAt(extAt);
  const regularTime = regular.sourceAt === null ? null : usClockParts(regular.sourceAt);
  const closeMinute = regularTime && (usEarlyCloseDates.has(regularTime.date) ? 780 : 960);
  const sourceTime = extAt === null ? null : usClockParts(extAt);
  // Tencent's sampled frozen after-hours response uses 20:01:00 ET.
  // Accept that marker only when the regular close and the implied extended reference agree.
  const frozenAfterHours = extended?.tag === 'after' && sourceTime?.time === '20:01:00' &&
    extMarket?.date === regularTime?.date && extMarket?.session === 'paused' && closeMinute === 960 &&
    regularTime.minute === closeMinute &&
    sameUsPrice(regular.px, response.k?.find(row => row.d === regularTime.date)?.c) &&
    sameUsPrice(regular.px, +extended.last - +extended.netchange);
  const extType = frozenAfterHours ? 'afterHours' : extMarket?.session;
  const awaitingNewTradeDate = market.session === 'overnight' || market.session === 'premarket';
  const mayKeepAfterHours = extType === 'afterHours' && (
    market.session === 'paused' && extMarket.date === market.date ||
    awaitingNewTradeDate && extMarket.date === usPreviousTradingDay(market.date) ||
    market.session === 'closed' && extMarket.date === regularTime?.date);
  const useExtended = extAt !== null && extAt <= now && positivePrice(+extended.last) &&
    (extMarket.date === market.date && extType === market.session || mayKeepAfterHours) &&
    (extType === 'premarket' && extended.tag === 'before' ||
      (extType === 'overnight' || extType === 'afterHours') && extended.tag === 'after');
  const validRegular = regularTime && regular.sourceAt <= now && usTradingDay(regularTime.date) &&
    regularTime.minute >= 570 && regularTime.minute <= closeMinute;
  if (!useExtended && !validRegular) return null;
  const sourceAt = useExtended ? extAt : regular.sourceAt;
  const date = useExtended ? extMarket.date : regularTime.date;
  const referenceDate = usPreviousTradingDay(date);
  const ref = response.k?.find(row => row.d === referenceDate)?.c;
  const matchingReference = positivePrice(ref) &&
    (regularTime?.date === date && sameUsPrice(ref, regular.prev) ||
      regularTime?.date === referenceDate && regularTime.minute === closeMinute && sameUsPrice(ref, regular.px));
  const px = useExtended ? +extended.last : regular.px;
  const chg = matchingReference ? px - ref : null;
  return {...regular, px, prev: matchingReference ? ref : null, chg, pct: matchingReference ? chg / ref * 100 : null,
    sourceAt, sessionDate: date, session: useExtended ? extType : 'regular'};
}
function displayQuote(tc, market) {
  if (market) return market.quotes[tc];
  if (!/^us/.test(tc || '')) return quotes[tc];
  return usDisplayQuotes[tc] || (quotes[tc] && {...quotes[tc], sourceAt: null, sessionDate: null, prev: null, chg: null, pct: null});
}
function updateUsQuote(tc, response) {
  const regular = regularUsQuote(response?.qt);
  if (!regular) return null;
  const now = Date.now();
  // PnlHistory retains its existing regular-only inputs and v1 cache contract.
  const {sourceAt, ...historyQuote} = regular;
  quotes[tc] = {...historyQuote, ts: now};
  const current = usDisplayQuotes[tc];
  const market = usMarketAt(now);
  // During the pause, a trusted final quote can fill an empty display cache.
  if (current && market.session === 'paused') return {updatedAt: null};
  const selected = usDisplayCandidate(response, regular, now, market);
  if (!selected || current && selected.sourceAt <= current.sourceAt) return {updatedAt: null};
  usDisplayQuotes[tc] = selected;
  lsSet('cj.us-display-quotes.v1', usDisplayQuotes);
  return {updatedAt: selected.sourceAt};
}
async function usQuote(tc) {
  try { return updateUsQuote(tc, await fetchKline(tc, 'day', 3)); }
  catch (e) { return null; }
}
/* 美股交易所后缀自动探测: 错误后缀只回 1 根K线; 可带已知后缀优先(NYSE=N, NASDAQ=OQ, Arca/AMEX=AM) */
async function resolveUS(sym, prefSuf) {
  const sufs = [...new Set([prefSuf, 'OQ', 'N', 'AM'].filter(Boolean))];
  for (const suf of sufs) {
    const tc = 'us' + sym + '.' + suf;
    try {
      const r = await fetchKline(tc, 'day', 5);
      if (r && r.k.length >= 2) return { tc, code: sym + '.' + suf, mkt: 'us', name: (r.qt && r.qt[1]) || sym };
    } catch (e) {}
  }
  return null;
}

/* ===== 搜索( smartbox JSONP, 无 CORS 头故走 script 标签 ) ===== */
let searchChain = Promise.resolve();
function smartSearch(q) {
  const run = () => rawSearch(q);
  const p = searchChain.then(run, run);
  searchChain = p.catch(() => {});
  return p;
}
function rawSearch(q) {
  return new Promise(res => {
    const s = document.createElement('script'); let done = false;
    const finish = v => {
      if (done) return; done = true; clearTimeout(tm); s.remove();
      try { delete window.v_hint; } catch (e) { window.v_hint = undefined; }
      res(v);
    };
    const tm = setTimeout(() => finish([]), 6000);
    s.onload = () => { let out = []; try { out = parseHint(window.v_hint); } catch (e) {} finish(out); };
    s.onerror = () => finish(null);
    s.src = 'https://smartbox.gtimg.cn/s3/?v=2&q=' + encodeURIComponent(q) + '&t=all';
    document.head.appendChild(s);
  });
}
/* smartbox 返回格式(实测): 首条5字段[市场~代码~名称~拼音~类型], 其余条目4字段[代码~名称~拼音~类型]。
   类型后缀市场信息不可靠, 市场主要由代码形状推断; 白名单保留 股票GP/场内基金ETF,LOF */
function parseHint(h) {
  if (!h || h.indexOf('none_match') >= 0) return [];
  const g = h.split('~');
  const out = [];
  const keep = ty => /^(GP|ETF|LOF)/.test(ty);
  const tyOf = ty => ty.indexOf('ETF') === 0 ? 'ETF' : ty.indexOf('LOF') === 0 ? 'LOF' : '';
  const mktOf = (code, ty) => {
    if (/^\d{6}$/.test(code)) {
      if (/^(60|68|51|56|58|50)/.test(code)) return 'sh';
      if (/^(00|30|15|16)/.test(code)) return 'sz';
      const m = /\^(\w+)$/.exec(ty);
      return (m && (m[1] === 'sh' || m[1] === 'sz')) ? m[1] : null;
    }
    if (/^\d{1,5}$/.test(code)) return 'hk';
    if (/^[A-Za-z]/.test(code)) return 'us';
    return null;
  };
  const push = (mkt, code, name, ty) => {
    if (!mkt || !keep(ty) || !code) return;
    const c = mkt === 'us' ? code.toUpperCase() : code;   // 行情接口对美股代码大小写敏感(实测), 统一大写
    out.push({ mkt, code: c, tc: mkt + c, name, ty: tyOf(ty) });
  };
  let i = 0;
  if (g.length >= 5 && ['sh', 'sz', 'hk', 'us'].indexOf(g[0]) >= 0) {
    push(g[0], g[1], g[2], g[4]);
    i = 5;
  }
  for (; i + 3 < g.length; i += 4) {
    push(mktOf(g[i], g[i + 3]), g[i], g[i + 1], g[i + 3]);
    if (out.length >= 10) break;
  }
  return out;
}

/* ===== 手输6位代码直判(股票+场内基金前缀; 未知前缀返回null由调用方走搜索) ===== */
function directTc(raw) {
  raw = String(raw || '').trim();
  if (!/^\d{6}$/.test(raw)) return null;
  if (/^(60|68)/.test(raw)) return { tc: 'sh' + raw, code: raw, mkt: 'sh' };
  if (/^(00|30)/.test(raw)) return { tc: 'sz' + raw, code: raw, mkt: 'sz' };
  if (/^(51|56|58|50)/.test(raw)) return { tc: 'sh' + raw, code: raw, mkt: 'sh' };   // 沪 ETF/LOF
  if (/^(15|16)/.test(raw)) return { tc: 'sz' + raw, code: raw, mkt: 'sz' };         // 深 ETF/LOF
  if (/^(43|83|87|92)/.test(raw)) return { err: '北交所代码暂不支持，当前仅支持沪深港美' };
  return null;
}

/* ===== 行情批量刷新 ===== */
let refreshing = false;
async function refreshQuotes() {
  if (refreshing) return;
  const startedAt = Date.now();
  refreshing = true; if (onBusy) onBusy(true);
  const tcs = activeTcs();
  const ah = tcs.filter(t => /^(sh|sz|hk)/.test(t));
  const us = tcs.filter(t => /^us/.test(t));
  const fxStale = !fx || !fx.ts || (Date.now() - fx.ts > 10 * 60 * 1000);
  let any = false, priceAt = net.priceAt || 0;
  if (ah.length || fxStale) {
    const list = ah.slice();
    if (fxStale) list.push('whUSDCNY', 'whHKDCNY');
    try {
      const txt = await ftext('https://qt.gtimg.cn/q=' + list.join(','), 9000, 'gbk');
      const p = parseQtText(txt);
      const returned = ah.filter(tc => p.quotes?.[tc]);
      if (returned.length) {
        const now = Date.now();
        for (const tc of returned) quotes[tc] = {ts: now, ...p.quotes[tc]};
        saveQuotes(); any = true; priceAt = Math.max(priceAt, now);
      }
      if (p.fx && p.fx.USDCNY > 0 && p.fx.HKDCNY > 0) {
        fx = { USDCNY: p.fx.USDCNY, HKDCNY: p.fx.HKDCNY, ts: Date.now(), approx: false }; saveFx(); any = true;
      }
    } catch (e) {}
  }
  for (const tc of us) {
    const result = await usQuote(tc);
    if (result) { any = true; priceAt = Math.max(priceAt, result.updatedAt || 0); }
  }
  if (us.length) saveQuotes();
  if (!fx) {   // 汇率兜底: er-api 免费无 key
    try {
      const j = await fjson('https://open.er-api.com/v6/latest/USD', 9000);
      if (j && j.rates && j.rates.CNY && j.rates.HKD) {
        fx = { USDCNY: j.rates.CNY, HKDCNY: j.rates.CNY / j.rates.HKD, ts: Date.now(), approx: true }; saveFx(); any = true;
      }
    } catch (e) {}
  }
  net = { ok: any, at: Date.now(), priceAt };
  refreshing = false; if (onBusy) onBusy(false);
  if (onData) onData({ startedAt, now: Date.now() });
}
