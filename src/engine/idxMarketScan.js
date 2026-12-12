// Market-wide IDX scan: every listed stock (markets/idxUniverse.js), not just
// the robot's trading watchlist. Read-only: it builds recommendations and
// never trades. The robot still buys only stocks on the IDX watchlist.
//
// Yahoo Finance has no bulk endpoint, so ~960 stocks are fetched in small
// batches, one batch per engine tick (about 50 stocks a minute), outside the
// engine lease. A full sweep takes ~20 minutes and runs twice per trading
// day: after the lunch break starts (11:35 WIB) and after the close (16:20
// WIB, the one the daily-close setups use). That's ~2,000 Yahoo requests a
// day, spread out, well under Yahoo's informal limits.
//
// Each stock's row is built by the same buildIdxView the watchlist uses, so a
// stock shows the same stage, plan, dip check and setups in both places.
import { readJson, writeJson, tryAcquireLease, releaseLease } from '../storage.js';
import { loadIdxSeries, idxEngineCfg, IDX_REGIME_SYMBOL } from '../markets/idx.js';
import { IDX_UNIVERSE_SYMBOLS, IDX_UNIVERSE_NAMES } from '../markets/idxUniverse.js';
import { buildIdxView } from './idxPass.js';
import { breakoutPlans } from './insights.js';
import { runScanner } from '../tools/scanner.js';
import { regimeAllows, regimeDaysOf, regimeInfo } from './paperBreakout.js';
import { pickVolumeAlerts } from './volume.js';

export const IDX_MARKET_KEY = 'idx-market-scan.json';
const LEASE = 'idx-market-scan';
const LEASE_TTL_MS = 5 * 60_000;
const MIN_STEP_GAP_MS = 40_000;
const UNIVERSE_REFRESH_MS = 7 * 86_400_000;
const WIB_MS = 7 * 3_600_000;
// Sweep start times, WIB minutes after midnight, on weekdays.
const SLOTS = [{ id: 'mid', minute: 11 * 60 + 35 }, { id: 'close', minute: 16 * 60 + 20 }];
const SCANNER_MIN_VALUE = 5_000_000_000;
const STAGE_ORDER = { ready: 0, 'setting-up': 1, holding: 2, watching: 3, blocked: 4 };

export const DEFAULT_BATCH = 50;
// Bump when buildIdxView adds fields the app needs (2: volume + regime).
const ROWS_VERSION = 2;

// The latest sweep slot that has started by nowMs, e.g. "2026-12-09-close".
// Weekends roll back to Friday's close.
export function currentSlot(nowMs) {
  for (let back = 0; back < 7; back += 1) {
    const wib = new Date(nowMs + WIB_MS - back * 86_400_000);
    const day = wib.getUTCDay();
    if (day === 0 || day === 6) continue;
    const date = wib.toISOString().slice(0, 10);
    const minute = back === 0 ? wib.getUTCHours() * 60 + wib.getUTCMinutes() : 24 * 60;
    const started = SLOTS.filter((s) => minute >= s.minute);
    if (started.length) return `${date}-${started.at(-1).id}`;
  }
  return null;
}

function emptyState() {
  return { slot: null, queue: [], total: 0, done: 0, startedAt: null, finishedAt: null, lastStepMs: 0, rows: {}, failed: {}, universe: null };
}

// Best effort: the IDX website's company list (often behind Cloudflare, so
// failures are expected and just keep the built-in list).
export async function fetchIdxListedCodes({ fetcher = fetch } = {}) {
  const url = 'https://www.idx.co.id/primary/ListedCompany/GetCompanyProfiles?emitenType=s&start=0&length=9999';
  const res = await fetcher(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const rows = (json?.data || []).map((d) => [String(d.KodeEmiten || '').trim().toUpperCase(), String(d.NamaEmiten || '').trim()]).filter(([s]) => /^[A-Z]{4}$/.test(s));
  if (rows.length < 500) throw new Error(`only ${rows.length} codes`);
  return rows;
}

export function universeOf(state) {
  const extra = state?.universe?.rows || [];
  const names = { ...IDX_UNIVERSE_NAMES };
  for (const [s, n] of extra) if (!names[s] && n) names[s] = n.replace(/^PT\.?\s+/i, '').replace(/\s*Tbk\.?$/i, '');
  const symbols = [...new Set([...IDX_UNIVERSE_SYMBOLS, ...extra.map(([s]) => s)])].sort();
  for (const s of symbols) if (!(s in names)) names[s] = '';
  return { symbols, names };
}

// Rows for one batch of stocks. Pure apart from the loader.
export async function scanBatch(symbols, { settings, nowMs, loader = loadIdxSeries, names = IDX_UNIVERSE_NAMES, watchlist = [] }) {
  const { series, live, errors } = await loader([...symbols, IDX_REGIME_SYMBOL], { nowMs, concurrency: 3 });
  const cfg = idxEngineCfg(settings);
  const regime = series[IDX_REGIME_SYMBOL]?.['1d'];
  const stockSeries = Object.fromEntries(Object.entries(series).filter(([s]) => s !== IDX_REGIME_SYMBOL));
  const plans = breakoutPlans({ symbols: Object.keys(stockSeries), series, live, cfg, profileKey: 'idxBreakout' });
  const scan = Object.fromEntries(runScanner(stockSeries, { minValue: SCANNER_MIN_VALUE, minPrice: 50 }).map((s) => [s.symbol, s]));
  const ihsgInfo = regimeInfo(regime, regimeDaysOf(cfg), 'IHSG');
  const rows = {};
  for (const symbol of Object.keys(stockSeries)) {
    const daily = series[symbol]['1d'];
    if (!daily?.length) continue;
    const regimeOk = regimeAllows(cfg, regime, daily, daily.at(-1).time);
    const v = buildIdxView({ symbol, series, live, cfg, positions: {}, plan: plans[symbol], scan: scan[symbol], regimeOk, regime: ihsgInfo });
    if (!v) continue;
    rows[symbol] = {
      ...v, name: names[symbol] || v.name, sparkline: v.sparkline.slice(-20),
      onWatchlist: watchlist.includes(symbol), scannedAt: new Date(nowMs).toISOString()
    };
  }
  const failed = Object.fromEntries(errors.filter((e) => e.symbol !== IDX_REGIME_SYMBOL).map((e) => [e.symbol, e.error]));
  return { rows, failed, regimeOk: Boolean(regime?.length) };
}

// One step of the sweep: start a new sweep when a slot opens, else scan the
// next batch. Returns a short status, or null when there's nothing to do.
export async function idxMarketScanStep({ settings, nowMs = Date.now(), loader, fetcher, batchSize = DEFAULT_BATCH, read = readJson, write = writeJson } = {}) {
  if (!settings?.idx?.enabled || process.env.IDX_MARKET_SCAN === 'off') return null;
  const state = { ...emptyState(), ...(await read(IDX_MARKET_KEY, null) || {}) };
  if (nowMs - (state.lastStepMs || 0) < MIN_STEP_GAP_MS) return null;
  const slot = currentSlot(nowMs);
  let started = false;
  // A new slot, or rows built by older code (no volume field): sweep again.
  if (slot && (slot !== state.slot || state.rowsVersion !== ROWS_VERSION)) {
    if (!state.universe?.checkedAt || nowMs - Date.parse(state.universe.checkedAt) > UNIVERSE_REFRESH_MS) {
      try {
        state.universe = { checkedAt: new Date(nowMs).toISOString(), rows: await fetchIdxListedCodes({ fetcher }), error: null };
      } catch (error) {
        state.universe = { checkedAt: new Date(nowMs).toISOString(), rows: state.universe?.rows || [], error: error.message };
      }
    }
    const { symbols } = universeOf(state);
    // Drop rows not refreshed for a week (suspended or delisted stocks).
    for (const [s, r] of Object.entries(state.rows)) if (nowMs - Date.parse(r.scannedAt || 0) > 7 * 86_400_000) delete state.rows[s];
    Object.assign(state, { slot, rowsVersion: ROWS_VERSION, queue: symbols, total: symbols.length, done: 0, startedAt: new Date(nowMs).toISOString(), finishedAt: null, failed: {} });
    started = true;
  }
  if (!state.queue.length) {
    if (started) await write(IDX_MARKET_KEY, state);
    return null;
  }
  const batch = state.queue.slice(0, batchSize);
  const { names } = universeOf(state);
  const { rows, failed } = await scanBatch(batch, { settings, nowMs, loader, names, watchlist: settings.idx.watchlist || [] });
  // A failed stock keeps its last good row (marked stale by scannedAt).
  Object.assign(state.rows, rows);
  for (const s of batch) {
    if (rows[s]) delete state.failed[s];
    else state.failed[s] = failed[s] || 'no data';
  }
  state.queue = state.queue.slice(batch.length);
  state.done = state.total - state.queue.length;
  state.lastStepMs = nowMs;
  // Volume alert when a sweep finishes: stocks newly at >= 2x their 20-day
  // average value (volume.js), each at most once a day.
  let alerts = [];
  if (!state.queue.length) {
    state.finishedAt = new Date(nowMs).toISOString();
    alerts = pickVolumeAlerts(state, highVolumeList(state.rows), nowMs, { minValue: idxEngineCfg(settings).minTradeQuoteVolumeUsdt, watchlist: settings.idx.watchlist || [] });
  }
  await write(IDX_MARKET_KEY, state);
  return { slot: state.slot, scanned: Object.keys(rows).length, failed: batch.length - Object.keys(rows).length, done: state.done, total: state.total, alerts };
}

// Runs a step under its own lease, so it never blocks the trading tick.
export async function runIdxMarketScan({ settings }) {
  const owner = `scan-${process.pid}-${Date.now()}`;
  if (!(await tryAcquireLease(LEASE, owner, LEASE_TTL_MS))) return { skipped: 'locked' };
  try {
    return await idxMarketScanStep({ settings });
  } finally {
    await releaseLease(LEASE, owner).catch(() => {});
  }
}

// --- reading -----------------------------------------------------------------------

function isRecommended(r) {
  return r.liquid && (r.stage === 'ready' || r.stage === 'setting-up' || (r.setups.length > 0 && r.stage !== 'blocked'));
}

// Recommended first (ready, then near a breakout, then scanner setups), each by traded value.
export function rankRows(a, b) {
  return (STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage])
    || (b.setups.length > 0) - (a.setups.length > 0)
    || ((a.plan?.distancePct ?? 99) - (b.plan?.distancePct ?? 99))
    || (b.valueIdr - a.valueIdr);
}

export const MARKET_VIEWS = {
  recommended: isRecommended,
  ready: (r) => r.stage === 'ready',
  'setting-up': (r) => r.stage === 'setting-up',
  dip: (r) => r.liquid && Boolean(r.dip?.ok),
  setups: (r) => r.setups.length > 0,
  liquid: (r) => r.liquid,
  volume: (r) => Boolean(r.volume?.high),
  all: () => true
};

export function marketStatus(state) {
  const { symbols } = universeOf(state);
  return {
    universeCount: symbols.length,
    scannedCount: Object.keys(state?.rows || {}).length,
    failedCount: Object.keys(state?.failed || {}).length,
    slot: state?.slot || null,
    done: state?.done || 0,
    total: state?.total || 0,
    running: Boolean(state?.queue?.length),
    startedAt: state?.startedAt || null,
    finishedAt: state?.finishedAt || null,
    universeSource: state?.universe?.rows?.length ? 'idx.co.id + built-in list' : 'built-in list'
  };
}

export function queryMarket(state, { view = 'recommended', q = '', limit = 60, watchlist = [] } = {}) {
  const filter = MARKET_VIEWS[view] || MARKET_VIEWS.recommended;
  const needle = String(q || '').trim().toUpperCase();
  const wl = new Set(watchlist);
  let rows = Object.values(state?.rows || {}).map((r) => ({ ...r, onWatchlist: wl.has(r.symbol) }));
  if (needle) rows = rows.filter((r) => r.symbol.includes(needle) || (r.name || '').toUpperCase().includes(needle));
  else rows = rows.filter(filter);
  rows.sort(view === 'volume' && !needle ? (a, b) => (b.volume?.ratio ?? 0) - (a.volume?.ratio ?? 0) : rankRows);
  const counts = Object.fromEntries(Object.entries(MARKET_VIEWS).map(([k, f]) => [k, Object.values(state?.rows || {}).filter(f).length]));
  return { matched: rows.length, counts, rows: rows.slice(0, Math.max(1, Math.min(Number(limit) || 60, 1000))) };
}

// Stocks at >= 2x their 20-day average traded value (volume.js), biggest ratio first.
export function highVolumeList(rows, limit = 50) {
  return Object.values(rows || {})
    .filter((r) => r.volume?.high)
    .sort((a, b) => b.volume.ratio - a.volume.ratio)
    .slice(0, limit)
    .map((r) => ({ symbol: r.symbol, market: 'idx', name: r.name, ratio: r.volume.ratio, last24h: r.volume.last24h, avg20: r.volume.avg20, changePct: r.changePct, price: r.price, liquid: Boolean(r.liquid) }));
}

// Scanner chips for the dashboard: the market-wide hits, biggest traded value first.
export function marketScannerHits(state, limit = 20) {
  return Object.values(state?.rows || {})
    .filter((r) => r.setups.length && r.valueIdr >= SCANNER_MIN_VALUE)
    .sort((a, b) => b.valueIdr - a.valueIdr)
    .slice(0, limit)
    .map((r) => ({ symbol: r.symbol, labels: r.setups, rsi14: r.rsi14 != null ? Math.round(r.rsi14 * 10) / 10 : null, close: r.price, changePct: r.changePct, valueTraded: r.valueIdr, date: r.sessionDate }));
}

export async function readIdxMarket() {
  return readJson(IDX_MARKET_KEY, null);
}
