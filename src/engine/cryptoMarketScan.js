// Market-wide crypto scan: every Binance spot USDT pair with trading volume,
// not just the robot's watchlist. Read-only, like the IDX market scan
// (idxMarketScan.js): it builds recommendations and the high-volume list,
// and never trades. The robot still buys only coins on the watchlist.
//
// Two parts, both run after the trading tick under their own lease:
// - Every 5 minutes: one call to Binance's bulk 24h ticker (all pairs in one
//   request). It refreshes price, 24h change and 24h volume of every scanned
//   coin, and the high-volume list (volume.js).
// - Twice a day (00:10 and 12:10 UTC, i.e. 07:10 and 19:10 WIB, the first
//   just after the daily candle closes): a sweep loads 120 daily candles per
//   coin, 40 coins per tick, watchlist first, then by 24h volume. With ~400
//   pairs a sweep takes about 10 minutes. Each coin gets the same card fields
//   as a stock (stage, breakout plan, dip check, scanner setups, volume).
import { readJson, writeJson, tryAcquireLease, releaseLease } from '../storage.js';
import { fetch24hrTickers, fetchKlines } from '../binanceData.js';
import { enrichCandles } from '../indicators.js';
import { BTC_SYMBOL, profilesFor, resolveEngineCfg } from './config.js';
import { regimeAllows, regimeDaysOf, regimeInfo } from './paperBreakout.js';
import { breakoutPlans } from './insights.js';
import { runScanner } from '../tools/scanner.js';
import { dipCheck } from './strategies/dip.js';
import { cryptoVolume, VOLUME_FLOOR } from './volume.js';
import { queryMarket } from './idxMarketScan.js';

export const CRYPTO_MARKET_KEY = 'crypto-market-scan.json';
const LEASE = 'crypto-market-scan';
const LEASE_TTL_MS = 5 * 60_000;
const MIN_STEP_GAP_MS = 40_000;
const TICKER_GAP_MS = 5 * 60_000;
const DAILY_LIMIT = 120;
const SLOTS_UTC_MIN = [{ id: 'am', minute: 10 }, { id: 'pm', minute: 12 * 60 + 10 }];
export const DEFAULT_CRYPTO_BATCH = 40;
// Alert again for the same coin only after a day.
const ALERT_REPEAT_MS = 24 * 3_600_000;

// Stablecoins, fiat and wrapped pairs: no trading signal in them.
const SKIP_BASES = new Set(['USDC', 'FDUSD', 'TUSD', 'DAI', 'USDP', 'BUSD', 'EUR', 'AEUR', 'EURI', 'GBP', 'USDE', 'USD1', 'BFUSD', 'XUSD', 'RLUSD', 'PYUSD', 'USDS', 'PAXG', 'WBTC', 'WBETH', 'BNSOL', 'TRY', 'BRL', 'ZAR', 'UAH', 'IDRT', 'NGN', 'RUB', 'PLN', 'ARS', 'JPY', 'MXN', 'COP', 'CZK']);

export function isScannable(t) {
  if (!t?.symbol?.endsWith('USDT')) return false;
  const base = t.symbol.slice(0, -4);
  if (!base || SKIP_BASES.has(base)) return false;
  return Number(t.quoteVolume) > 0 && Number(t.count ?? 1) > 0 && Number(t.lastPrice) > 0;
}

export function currentCryptoSlot(nowMs) {
  const d = new Date(nowMs);
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  const started = SLOTS_UTC_MIN.filter((s) => minute >= s.minute);
  if (started.length) return `${d.toISOString().slice(0, 10)}-${started.at(-1).id}`;
  return `${new Date(nowMs - 86_400_000).toISOString().slice(0, 10)}-pm`;
}

function emptyState() {
  return { slot: null, queue: [], total: 0, done: 0, startedAt: null, finishedAt: null, lastStepMs: 0, tickerAt: null, universeCount: 0, rows: {}, failed: {}, regime: null, alerted: {}, highVolume: [] };
}

function round(v, d = 2) { return Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null; }
function fmtPx(v) { return Number.isFinite(v) ? Number(v.toPrecision(5)).toString() : '-'; }

// One coin's card. Same fields as an IDX stock row (idxPass.buildIdxView).
export function buildCryptoRow({ symbol, daily, ticker, cfg, btcDaily, regime, watchlist = [] }) {
  if (!daily?.length) return null;
  const last = daily.at(-1);
  const price = ticker ? Number(ticker.lastPrice) : last.close;
  const changePct = ticker ? round(Number(ticker.priceChangePercent)) : null;
  const vol24 = ticker ? Number(ticker.quoteVolume) : (last.volume || 0) * last.close;
  const liquid = vol24 >= cfg.minTradeQuoteVolumeUsdt;
  const profileKey = cfg.profiles?.breakout55 ? 'breakout55' : 'breakout';
  const days = profilesFor(cfg)[profileKey]?.breakoutLookback || 55;
  const plan = breakoutPlans({ symbols: [symbol], series: { [symbol]: { '1d': daily } }, live: { [symbol]: { '1d': { close: price } } }, cfg, profileKey })[symbol] || null;
  const regimeOk = symbol === BTC_SYMBOL ? Boolean(regime?.ok) : regimeAllows(cfg, btcDaily, daily, last.time);
  const dipProfile = cfg.profiles?.cryptoDip ? profilesFor(cfg).cryptoDip : null;
  const dip = dipProfile ? dipCheck(daily, daily.length - 1, dipProfile) : null;
  const setups = runScanner({ [symbol]: { '1d': daily } })[0]?.labels || [];
  const dipReady = Boolean(dip?.ok && liquid);
  let stage = 'watching';
  if (dipReady) stage = 'ready';
  else if (!regimeOk || !liquid) stage = 'blocked';
  else if (plan && plan.distancePct <= 0) stage = 'ready';
  else if (plan && plan.distancePct <= 3) stage = 'setting-up';
  const why = dipReady ? `Dip buy signal: the last daily close fell under its lower Bollinger band on ${dip.climax.volX}x normal volume (a selling climax).`
    : !regimeOk ? (regime && !regime.ok
      ? `On hold: Bitcoin is ${Math.abs(regime.abovePct)}% below its ${regime.days}-day average. The robot only buys breakouts while Bitcoin is above it.`
      : 'On hold: Bitcoin is below its 50-day average. The robot only buys breakouts while Bitcoin is above it.')
      : !liquid ? `On hold: only $${(vol24 / 1e6).toFixed(1)}M traded in 24h; the robot needs at least $${Math.round(cfg.minTradeQuoteVolumeUsdt / 1e6)}M.`
        : plan?.distancePct <= 0 ? `Above its ${days}-day high (${fmtPx(plan.level)}).`
          : plan ? `Buys when the price rises above ${fmtPx(plan.level)}, its highest price in ${days} days (${plan.distancePct}% above now).` : 'Not enough price history yet.';
  return {
    symbol, market: 'crypto', name: symbol.replace(/USDT$/, ''),
    price, changePct, date: last.date,
    sparkline: daily.slice(-20).map((c) => c.close),
    atrPct: last.atrPct ?? null, rsi14: last.rsi14 != null ? round(last.rsi14, 1) : null,
    valueUsd: Math.round(vol24), liquid, regimeOk, regime, stage, why,
    plan: plan ? { ...plan, days } : null,
    dip: dip ? { ok: dip.ok, kind: 'climax', below: dip.climax.below, lower: dip.climax.lower, volX: dip.climax.volX, needVolX: dipProfile.climaxVolMult } : null,
    setups,
    volume: cryptoVolume(daily, vol24),
    onWatchlist: watchlist.includes(symbol)
  };
}

// Refreshes price, change and 24h volume of every row from the bulk ticker.
// Returns the coins that just became high-volume (for the alert).
export function applyTickers(state, tickers, nowMs) {
  const bySymbol = new Map(tickers.filter(isScannable).map((t) => [t.symbol, t]));
  state.universeCount = bySymbol.size;
  state.tickerAt = new Date(nowMs).toISOString();
  for (const [symbol, row] of Object.entries(state.rows)) {
    const t = bySymbol.get(symbol);
    if (!t) continue;
    const vol24 = Number(t.quoteVolume);
    row.price = Number(t.lastPrice);
    row.changePct = round(Number(t.priceChangePercent));
    row.valueUsd = Math.round(vol24);
    if (row.volume?.avg20 > 0) {
      const ratio = vol24 / row.volume.avg20;
      row.volume = { ...row.volume, last24h: Math.round(vol24), ratio: round(ratio, 1), high: ratio >= row.volume.threshold && vol24 >= VOLUME_FLOOR.crypto };
    }
    if (row.plan?.level) row.plan.distancePct = round(((row.plan.level - row.price) / row.price) * 100);
  }
  state.highVolume = highVolumeList(state.rows);
  const fresh = [];
  for (const h of state.highVolume) {
    if (nowMs - (state.alerted[h.symbol] || 0) < ALERT_REPEAT_MS) continue;
    state.alerted[h.symbol] = nowMs;
    fresh.push(h);
  }
  for (const [s, at] of Object.entries(state.alerted)) if (nowMs - at > 2 * ALERT_REPEAT_MS) delete state.alerted[s];
  return { bySymbol, fresh };
}

export function highVolumeList(rows, limit = 50) {
  return Object.values(rows || {})
    .filter((r) => r.volume?.high)
    .sort((a, b) => b.volume.ratio - a.volume.ratio)
    .slice(0, limit)
    .map((r) => ({ symbol: r.symbol, market: r.market, name: r.name, ratio: r.volume.ratio, last24h: r.volume.last24h, avg20: r.volume.avg20, changePct: r.changePct, price: r.price }));
}

async function loadDaily(symbol, baseUrl, nowMs) {
  const raw = await fetchKlines(symbol, '1d', DAILY_LIMIT, baseUrl);
  const enriched = enrichCandles(raw);
  const closed = enriched.length && nowMs >= raw.at(-1).closeTime ? enriched.length : enriched.length - 1;
  return enriched.slice(0, closed);
}

// One step. Returns { status, alerts } or null when there's nothing to do.
export async function cryptoMarketScanStep({ settings, cfg, nowMs = Date.now(), tickers: tickerFn = fetch24hrTickers, klines = loadDaily, batchSize = DEFAULT_CRYPTO_BATCH, read = readJson, write = writeJson } = {}) {
  if (process.env.CRYPTO_MARKET_SCAN === 'off') return null;
  const state = { ...emptyState(), ...(await read(CRYPTO_MARKET_KEY, null) || {}) };
  if (nowMs - (state.lastStepMs || 0) < MIN_STEP_GAP_MS) return null;
  const engineCfg = cfg || resolveEngineCfg({});
  const baseUrl = settings?.binanceBaseUrl;
  const watchlist = settings?.watchlist || [];
  let alerts = [];
  let bySymbol = null;
  const tickerDue = !state.tickerAt || nowMs - Date.parse(state.tickerAt) >= TICKER_GAP_MS;
  const slot = currentCryptoSlot(nowMs);
  const sweepDue = slot !== state.slot;
  if (tickerDue || sweepDue || state.queue.length) {
    const all = await tickerFn(baseUrl);
    const res = applyTickers(state, all, nowMs);
    bySymbol = res.bySymbol;
    // No alerts for the very first fill: everything would be "new".
    alerts = state.lastAlertCheck ? res.fresh : [];
    state.lastAlertCheck = nowMs;
  }
  if (sweepDue) {
    const ranked = [...bySymbol.values()].sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume)).map((t) => t.symbol);
    const queue = [...new Set([BTC_SYMBOL, ...watchlist.filter((s) => bySymbol.has(s)), ...ranked])];
    for (const [s, r] of Object.entries(state.rows)) if (!bySymbol.has(s) || nowMs - Date.parse(r.scannedAt || 0) > 3 * 86_400_000) delete state.rows[s];
    Object.assign(state, { slot, queue, total: queue.length, done: 0, startedAt: new Date(nowMs).toISOString(), finishedAt: null, failed: {} });
  }
  let scanned = 0;
  if (state.queue.length) {
    const batch = state.queue.slice(0, batchSize);
    const btcDaily = await klines(BTC_SYMBOL, baseUrl, nowMs).catch(() => null);
    const regime = regimeInfo(btcDaily, regimeDaysOf(engineCfg), 'Bitcoin');
    if (regime) state.regime = regime;
    for (const symbol of batch) {
      try {
        const daily = symbol === BTC_SYMBOL && btcDaily ? btcDaily : await klines(symbol, baseUrl, nowMs);
        const row = buildCryptoRow({ symbol, daily, ticker: bySymbol?.get(symbol), cfg: engineCfg, btcDaily, regime: state.regime, watchlist });
        if (row) { state.rows[symbol] = { ...row, scannedAt: new Date(nowMs).toISOString() }; scanned += 1; delete state.failed[symbol]; }
        else state.failed[symbol] = 'no data';
      } catch (error) {
        state.failed[symbol] = error.message;
      }
    }
    state.queue = state.queue.slice(batch.length);
    state.done = state.total - state.queue.length;
    if (!state.queue.length) state.finishedAt = new Date(nowMs).toISOString();
    state.highVolume = highVolumeList(state.rows);
  }
  if (!bySymbol && !scanned) return null;
  state.lastStepMs = nowMs;
  await write(CRYPTO_MARKET_KEY, state);
  return { slot: state.slot, scanned, done: state.done, total: state.total, highVolume: state.highVolume.length, alerts };
}

export async function runCryptoMarketScan({ settings, cfg }) {
  const owner = `cscan-${process.pid}-${Date.now()}`;
  if (!(await tryAcquireLease(LEASE, owner, LEASE_TTL_MS))) return { skipped: 'locked' };
  try {
    return await cryptoMarketScanStep({ settings, cfg });
  } finally {
    await releaseLease(LEASE, owner).catch(() => {});
  }
}

export function cryptoMarketStatus(state) {
  return {
    universeCount: state?.universeCount || 0,
    scannedCount: Object.keys(state?.rows || {}).length,
    failedCount: Object.keys(state?.failed || {}).length,
    slot: state?.slot || null,
    done: state?.done || 0,
    total: state?.total || 0,
    running: Boolean(state?.queue?.length),
    startedAt: state?.startedAt || null,
    finishedAt: state?.finishedAt || null,
    tickerAt: state?.tickerAt || null,
    regime: state?.regime || null
  };
}

export function queryCryptoMarket(state, opts) {
  return queryMarket(state, opts);
}

export async function readCryptoMarket() {
  return readJson(CRYPTO_MARKET_KEY, null);
}
