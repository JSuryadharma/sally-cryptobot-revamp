import test from 'node:test';
import assert from 'node:assert/strict';
import { groupTrades, buildTradeChart, chartTimeframe } from '../src/backtestTrades.js';

// Ledger order: newest first.
const txs = [
  { type: 'BUY', tradeId: 't2', symbol: 'ETHUSDT', profile: 'breakout55', price: 3000, stopPrice: 2800, spendIdr: 1_000_000, createdAt: '2026-11-10T00:00:00Z' },
  { type: 'SELL', tradeId: 't1', symbol: 'BTCUSDT', price: 110, exitKind: 'target', partial: false, tradeRealizedIdr: 90_000, rMultiple: 2, createdAt: '2026-11-05T00:00:00Z' },
  { type: 'BUY', tradeId: 't1', symbol: 'BTCUSDT', dca: true, price: 95, spendIdr: 500_000, createdAt: '2026-11-03T00:00:00Z' },
  { type: 'BUY', tradeId: 't1', symbol: 'BTCUSDT', profile: 'breakout55', price: 100, stopPrice: 90, spendIdr: 1_000_000, createdAt: '2026-11-01T00:00:00Z' }
];

test('groupTrades pairs buys, buy-mores and the final sell per trade', () => {
  const trades = groupTrades(txs, { openAtEnd: [{ symbol: 'ETHUSDT', unrealizedIdr: -20_000, unrealizedR: -0.2 }], lastPrices: { ETHUSDT: 2950 } });
  assert.equal(trades.length, 2);
  const [btc, eth] = trades;
  assert.equal(btc.symbol, 'BTCUSDT');
  assert.equal(btc.open, false);
  assert.equal(btc.buyPrice, 100);
  assert.equal(btc.sellPrice, 110);
  assert.equal(btc.exit, 'target');
  assert.deepEqual(btc.fills.map((f) => f.side), ['buy', 'add', 'sell']);
  assert.equal(btc.resultPct, 6); // 90k on 1.5M spent
  assert.equal(eth.open, true);
  assert.equal(eth.profitIdr, -20_000);
  assert.equal(eth.lastPrice, 2950);
});

test('buildTradeChart keeps candles only for traded coins inside the window', () => {
  const day = 86_400;
  const start = Date.UTC(2026, 10, 1);
  const bars = Array.from({ length: 40 }, (_, i) => ({ time: start / 1000 + (i - 5) * day, open: 1, high: 2, low: 0.5, close: 1.5 }));
  const series = { BTCUSDT: { '1d': bars }, ETHUSDT: { '1d': bars }, SOLUSDT: { '1d': bars } };
  const chart = buildTradeChart({ transactions: txs, series, startMs: start, endMs: start + 30 * day * 1000, months: 3, equityCurve: [{ date: '2026-11-01', equityIdr: 1e7 }] });
  assert.equal(chart.tf, '1d');
  assert.deepEqual(Object.keys(chart.candles).sort(), ['BTCUSDT', 'ETHUSDT']);
  assert.equal(chart.candles.BTCUSDT.length, 33); // 3 bars of lead-in + 30 days
  assert.deepEqual(chart.equity, [['2026-11-01', 10_000_000]]);
  assert.equal(chartTimeframe(1), '4h');
});
