import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichCandles } from '../src/indicators.js';
import { resolveEngineCfg } from '../src/engine/config.js';
import { cryptoMarketScanStep, currentCryptoSlot, isScannable, CRYPTO_MARKET_KEY } from '../src/engine/cryptoMarketScan.js';
import { queryMarket } from '../src/engine/idxMarketScan.js';
import { idxVolume, cryptoVolume, HIGH_VOLUME_X } from '../src/engine/volume.js';
import { regimeInfo } from '../src/engine/paperBreakout.js';
import { buildIdxView } from '../src/engine/idxPass.js';
import { mulberry32 } from './helpers.mjs';

function dailyBars({ days = 120, startPrice = 100, drift = 0, seed = 1, volume = 1_000_000, endMs = Date.UTC(2026, 11, 12) }) {
  const rand = mulberry32(seed);
  const out = [];
  let p = startPrice;
  for (let k = days; k >= 1; k -= 1) {
    const t = endMs - k * 86_400_000;
    const close = p * (1 + drift + (rand() - 0.5) * 0.03);
    out.push({ time: t / 1000, date: new Date(t).toISOString().slice(0, 10), open: p, high: Math.max(p, close) * 1.005, low: Math.min(p, close) * 0.995, close, volume, closeTime: t + 86_399_999 });
    p = close;
  }
  return enrichCandles(out);
}

test('volume rule: 2x the 20-day average and above the floor', () => {
  const bars = dailyBars({ volume: 1_000_000, startPrice: 10 });
  const avg = 10_000_000; // ~ volume x price
  const v = cryptoVolume(bars, avg * 3);
  assert.equal(HIGH_VOLUME_X, 2);
  assert.ok(v.ratio > 2.5 && v.ratio < 3.5, `ratio ${v.ratio}`);
  assert.equal(v.high, true);
  assert.equal(cryptoVolume(bars, avg * 1.2).high, false);
  // Tiny coin: 3x but under $1M a day.
  const tiny = dailyBars({ volume: 1000, startPrice: 1 });
  assert.equal(cryptoVolume(tiny, 3000).high, false);
  // IDX: today's forming candle vs the sessions before it.
  const stock = dailyBars({ volume: 10_000_000, startPrice: 1000 });
  const today = { ...stock.at(-1), date: '2099-01-01', volume: 40_000_000 };
  const iv = idxVolume(stock, today);
  assert.ok(iv.ratio > 3 && iv.high);
});

test('regimeInfo gives the index, its average and the gap in plain numbers', () => {
  const down = dailyBars({ drift: -0.01, seed: 3 });
  const r = regimeInfo(down, 50, 'IHSG');
  assert.equal(r.ok, false);
  assert.ok(r.abovePct < 0);
  assert.equal(r.days, 50);
});

test('stock card text says the index is BELOW its average when the filter blocks', () => {
  const daily = dailyBars({ drift: 0.002, seed: 4, volume: 50_000_000, startPrice: 2000 });
  const regime = { name: 'IHSG', days: 50, ok: false, price: 5194.49, avg: 5378.31, abovePct: -3.42 };
  const cfg = { minTradeQuoteVolumeUsdt: 10e9, profiles: {} };
  const v = buildIdxView({ symbol: 'AAAA', series: { AAAA: { '1d': daily } }, live: {}, cfg, positions: {}, plan: { level: 2500, distancePct: 4 }, scan: null, regimeOk: false, regime });
  assert.equal(v.stage, 'blocked');
  assert.match(v.why, /IHSG is 3.42% below its 50-day average \(5,194 vs 5,378\)/);
  assert.doesNotMatch(v.why, /not met/);
  assert.ok(v.volume && Number.isFinite(v.volume.ratio));
});

test('scannable pairs skip stablecoins and dead pairs', () => {
  assert.equal(isScannable({ symbol: 'PEPEUSDT', quoteVolume: '1000', lastPrice: '0.00001', count: 5 }), true);
  assert.equal(isScannable({ symbol: 'USDCUSDT', quoteVolume: '1e9', lastPrice: '1', count: 5 }), false);
  assert.equal(isScannable({ symbol: 'OLDUSDT', quoteVolume: '0', lastPrice: '1', count: 0 }), false);
  assert.equal(isScannable({ symbol: 'BTCEUR', quoteVolume: '1e9', lastPrice: '1', count: 5 }), false);
});

test('slots: 00:10 and 12:10 UTC', () => {
  assert.equal(currentCryptoSlot(Date.UTC(2026, 11, 12, 0, 5)), '2026-12-11-pm');
  assert.equal(currentCryptoSlot(Date.UTC(2026, 11, 12, 0, 15)), '2026-12-12-am');
  assert.equal(currentCryptoSlot(Date.UTC(2026, 11, 12, 13, 0)), '2026-12-12-pm');
});

test('the crypto scan sweeps all pairs, refreshes volume from the ticker and alerts once', async () => {
  const coins = {
    BTCUSDT: dailyBars({ startPrice: 60000, drift: 0.003, seed: 1, volume: 20_000 }),
    ETHUSDT: dailyBars({ startPrice: 3000, drift: 0.002, seed: 2, volume: 300_000 }),
    PEPEUSDT: dailyBars({ startPrice: 0.00001, drift: -0.001, seed: 3, volume: 5e12 }),
    JUNKUSDT: dailyBars({ startPrice: 0.5, seed: 4, volume: 1000 })
  };
  const avgValue = (s) => coins[s].slice(-20).reduce((t, b) => t + b.volume * b.close, 0) / 20;
  const vol = { BTCUSDT: avgValue('BTCUSDT'), ETHUSDT: avgValue('ETHUSDT'), PEPEUSDT: avgValue('PEPEUSDT'), JUNKUSDT: avgValue('JUNKUSDT') };
  const tickers = async () => [
    ...Object.keys(coins).map((s) => ({ symbol: s, lastPrice: String(coins[s].at(-1).close), priceChangePercent: '1.5', quoteVolume: String(vol[s]), count: 100 })),
    { symbol: 'USDCUSDT', lastPrice: '1', priceChangePercent: '0', quoteVolume: '1e9', count: 100 }
  ];
  const klines = async (s) => { if (!coins[s]) throw new Error('HTTP 400'); return coins[s]; };
  let stored = null;
  const read = async () => stored;
  const write = async (key, value) => { assert.equal(key, CRYPTO_MARKET_KEY); stored = structuredClone(value); };
  const cfg = resolveEngineCfg({ profiles: { breakout55: true, cryptoDip: true }, minTradeQuoteVolumeUsdt: 20_000_000 });
  const settings = { watchlist: ['ETHUSDT'] };
  let t = Date.UTC(2026, 11, 12, 0, 15);
  const s1 = await cryptoMarketScanStep({ settings, cfg, nowMs: t, tickers, klines, read, write, batchSize: 2 });
  assert.equal(s1.slot, '2026-12-12-am');
  assert.deepEqual(Object.keys(stored.rows).sort(), ['BTCUSDT', 'ETHUSDT'], 'BTC and the watchlist go first');
  assert.equal(stored.total, 4, 'USDC is skipped');
  assert.deepEqual(s1.alerts, [], 'no alerts on the first fill');
  while (stored.queue.length) { t += 60_000; await cryptoMarketScanStep({ settings, cfg, nowMs: t, tickers, klines, read, write, batchSize: 2 }); }
  assert.ok(stored.finishedAt);
  const eth = stored.rows.ETHUSDT;
  assert.equal(eth.market, 'crypto');
  assert.ok(eth.regime && eth.regime.name === 'Bitcoin');
  assert.ok(eth.plan?.level > 0);
  assert.ok(eth.volume.ratio > 0.8 && eth.volume.ratio < 1.2);
  assert.equal(stored.rows.JUNKUSDT.liquid, false);
  assert.equal(stored.rows.JUNKUSDT.stage, 'blocked');
  assert.match(stored.rows.JUNKUSDT.why, /traded in 24h/);

  // PEPE volume triples: high volume, one alert, not repeated next time.
  vol.PEPEUSDT *= 3;
  t += 6 * 60_000;
  const s2 = await cryptoMarketScanStep({ settings, cfg, nowMs: t, tickers, klines, read, write });
  assert.deepEqual(s2.alerts.map((a) => a.symbol), ['PEPEUSDT']);
  assert.equal(stored.rows.PEPEUSDT.volume.high, true);
  assert.equal(queryMarket(stored, { view: 'volume' }).rows[0].symbol, 'PEPEUSDT');
  assert.equal(queryMarket(stored, { view: 'all', watchlist: ['ETHUSDT'] }).rows.find((r) => r.symbol === 'ETHUSDT').onWatchlist, true);
  t += 6 * 60_000;
  const s3 = await cryptoMarketScanStep({ settings, cfg, nowMs: t, tickers, klines, read, write });
  assert.deepEqual(s3.alerts, []);
  // ETH spikes 1 hour later: it waits for the 4-hour window instead of a new notification now.
  vol.ETHUSDT *= 3;
  t += 60 * 60_000;
  assert.deepEqual((await cryptoMarketScanStep({ settings, cfg, nowMs: t, tickers, klines, read, write })).alerts, []);
  t += 3 * 3_600_000 + 60_000;
  const s5 = await cryptoMarketScanStep({ settings, cfg, nowMs: t, tickers, klines, read, write });
  assert.deepEqual(s5.alerts.map((a) => a.symbol), ['ETHUSDT'], 'PEPE was already alerted today');
});

test('volume alerts: liquid or watchlist only, one notification per 4 hours', async () => {
  const { pickVolumeAlerts } = await import('../src/engine/volume.js');
  const state = {};
  const list = [{ symbol: 'JOEUSDT', last24h: 2e6 }, { symbol: 'ZECUSDT', last24h: 5e8 }, { symbol: 'NEARUSDT', last24h: 5e6 }];
  const t0 = Date.UTC(2026, 11, 12, 10);
  assert.deepEqual(pickVolumeAlerts(state, list, t0, { minValue: 20e6, watchlist: ['NEARUSDT'] }).map((a) => a.symbol), ['ZECUSDT', 'NEARUSDT']);
  assert.deepEqual(pickVolumeAlerts(state, [{ symbol: 'SOLUSDT', last24h: 9e8 }], t0 + 60_000, { minValue: 20e6 }), []);
  assert.deepEqual(pickVolumeAlerts(state, [{ symbol: 'SOLUSDT', last24h: 9e8 }, ...list], t0 + 4 * 3_600_000, { minValue: 20e6 }).map((a) => a.symbol), ['SOLUSDT']);
});
