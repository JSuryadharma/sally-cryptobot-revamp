import test from 'node:test';
import assert from 'node:assert/strict';
import { loadIdxSeries } from '../src/markets/idx.js';
import { IDX_UNIVERSE_SYMBOLS, IDX_UNIVERSE_NAMES } from '../src/markets/idxUniverse.js';
import { currentSlot, idxMarketScanStep, queryMarket, marketScannerHits, marketStatus, IDX_MARKET_KEY } from '../src/engine/idxMarketScan.js';
import { mulberry32 } from './helpers.mjs';

function yahooJson({ days, startMs, startPrice, drift, seed, volume = 50_000_000, spikeAt = null }) {
  const rand = mulberry32(seed);
  const ts = []; const o = []; const h = []; const l = []; const c = []; const v = [];
  let p = startPrice;
  for (let t = startMs; ts.length < days; t += 86_400_000) {
    const wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const open = p;
    let move = drift + (rand() - 0.5) * 0.03;
    if (spikeAt != null && ts.length === spikeAt) move = 0.12;
    const close = Math.max(50, open * (1 + move));
    ts.push(Math.floor(t / 1000) + 2 * 3600);
    o.push(open); c.push(close);
    h.push(Math.max(open, close) * (1 + rand() * 0.01)); l.push(Math.min(open, close) * (1 - rand() * 0.01));
    v.push(volume);
    p = close;
  }
  return { chart: { result: [{ meta: { gmtoffset: 25200, regularMarketPrice: p }, timestamp: ts, indicators: { quote: [{ open: o, high: h, low: l, close: c, volume: v }] } }] } };
}

test('the built-in universe lists every IDX stock once, with names for nearly all', () => {
  assert.ok(IDX_UNIVERSE_SYMBOLS.length >= 950, `only ${IDX_UNIVERSE_SYMBOLS.length}`);
  assert.equal(new Set(IDX_UNIVERSE_SYMBOLS).size, IDX_UNIVERSE_SYMBOLS.length);
  for (const s of IDX_UNIVERSE_SYMBOLS) assert.match(s, /^[A-Z]{4}$/);
  for (const s of ['BBCA', 'BBRI', 'TLKM', 'GOTO', 'BREN', 'AMMN', 'CDIA']) assert.ok(IDX_UNIVERSE_NAMES[s] !== undefined, s);
  assert.ok(Object.values(IDX_UNIVERSE_NAMES).filter(Boolean).length >= 950);
});

test('sweep slots: after 11:35 and 16:20 WIB on weekdays, weekends roll back to Friday close', () => {
  // 2026-12-09 is a Wednesday. 16:30 WIB = 09:30 UTC.
  assert.equal(currentSlot(Date.UTC(2026, 11, 9, 9, 30)), '2026-12-09-close');
  assert.equal(currentSlot(Date.UTC(2026, 11, 9, 5, 0)), '2026-12-09-mid');
  assert.equal(currentSlot(Date.UTC(2026, 11, 9, 1, 0)), '2026-12-08-close');
  assert.equal(currentSlot(Date.UTC(2026, 11, 12, 3, 0)), '2026-12-11-close'); // Saturday
});

test('the market scan sweeps the universe in batches and ranks recommendations', async () => {
  const start = Date.UTC(2025, 0, 6);
  const universe = ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE'];
  const jsons = {
    IHSG: yahooJson({ days: 320, startMs: start, startPrice: 7000, drift: 0.004, seed: 5, volume: 1e9 }),
    AAAA: yahooJson({ days: 320, startMs: start, startPrice: 9000, drift: 0.0015, seed: 6, spikeAt: 319 }),
    BBBB: yahooJson({ days: 320, startMs: start, startPrice: 1000, drift: -0.002, seed: 7 }),
    CCCC: yahooJson({ days: 320, startMs: start, startPrice: 500, drift: 0.001, seed: 8, volume: 1000 }),
    EEEE: yahooJson({ days: 320, startMs: start, startPrice: 2000, drift: 0.0005, seed: 9 })
  };
  const fetcher = async (url) => {
    const sym = Object.keys(jsons).find((s) => url.includes(s === 'IHSG' ? '%5EJKSE' : `${s}.JK`));
    if (!sym) throw new Error('HTTP 404');
    return jsons[sym];
  };
  const loader = (symbols, opts) => loadIdxSeries(symbols, { ...opts, fetcher });
  let stored = { universe: { checkedAt: new Date().toISOString(), rows: universe.map((s) => [s, `${s} Corp`]) } };
  const read = async () => stored;
  const write = async (key, value) => { assert.equal(key, IDX_MARKET_KEY); stored = structuredClone(value); };
  const settings = { riskPerTradePct: 2, maxPortfolioRiskPct: 10, tradeAllocationPct: 0.3, dailyLossLimitPct: 4, maxConsecutiveLosses: 3, drawdownHaltPct: 25, idx: { enabled: true, watchlist: ['AAAA'] } };
  const nowMs = Date.UTC(2026, 11, 9, 9, 30);
  const step1 = await idxMarketScanStep({ settings, nowMs, loader, read, write, batchSize: 400 });
  assert.equal(step1.slot, '2026-12-09-close');
  assert.ok(stored.total >= IDX_UNIVERSE_SYMBOLS.length);
  // The real universe isn't in the fake data, so only the fake codes load.
  assert.ok(stored.rows.AAAA && stored.rows.BBBB && stored.rows.EEEE);
  assert.equal(stored.rows.AAAA.name, 'AAAA Corp');
  assert.ok(stored.failed.BBCA, 'real codes have no fake data, so they fail and are recorded');
  // Too soon for the next step.
  assert.equal(await idxMarketScanStep({ settings, nowMs: nowMs + 10_000, loader, read, write, batchSize: 400 }), null);
  let t = nowMs;
  while (stored.queue.length) { t += 60_000; await idxMarketScanStep({ settings, nowMs: t, loader, read, write, batchSize: 400 }); }
  assert.ok(stored.finishedAt);
  assert.equal(stored.done, stored.total);
  // Same slot: nothing new to do.
  assert.equal(await idxMarketScanStep({ settings, nowMs: t + 60_000, loader, read, write }), null);

  const status = marketStatus(stored);
  assert.equal(status.running, false);
  assert.ok(status.scannedCount >= 4);
  const all = queryMarket(stored, { view: 'all', watchlist: ['AAAA'] });
  assert.ok(all.rows.find((r) => r.symbol === 'AAAA').onWatchlist);
  assert.equal(all.rows.find((r) => r.symbol === 'CCCC').liquid, false);
  const rec = queryMarket(stored, { view: 'recommended' });
  assert.ok(rec.rows.every((r) => r.liquid));
  assert.ok(rec.rows.some((r) => r.symbol === 'AAAA'), 'the breakout stock is recommended');
  assert.equal(queryMarket(stored, { q: 'eeee corp' }).rows[0].symbol, 'EEEE');
  for (const hit of marketScannerHits(stored)) assert.ok(hit.labels.length && hit.valueTraded >= 5e9);
});

test('the market scan stays off when IDX is off', async () => {
  assert.equal(await idxMarketScanStep({ settings: { idx: { enabled: false } }, read: async () => null, write: async () => assert.fail() }), null);
});
