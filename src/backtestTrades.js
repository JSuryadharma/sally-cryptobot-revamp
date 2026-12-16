// Turns a backtest run into what the dashboard needs to draw it: one entry per
// trade (buys, buy-mores and sells with prices and times), the candles of each
// traded coin over the window, and the account value per day.
// Display only: nothing here feeds back into the engine.

const TF_SEC = { '4h': 4 * 3600, '1d': 86_400 };

// 1 month on daily candles is only ~30 bars, too few to see entries; use 4h.
export function chartTimeframe(months) {
  return months <= 1 ? '4h' : '1d';
}

const round = (v, digits = 6) => (Number.isFinite(v) ? Number(v.toPrecision(digits)) : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

// transactions come newest first (ledger order).
export function groupTrades(transactions, { openAtEnd = [], lastPrices = {} } = {}) {
  const byId = new Map();
  for (const t of [...transactions].reverse()) {
    if (t.type !== 'BUY' && t.type !== 'SELL') continue;
    const id = t.tradeId || `${t.symbol}-${t.createdAt}`;
    let trade = byId.get(id);
    if (!trade) {
      trade = { id, symbol: t.symbol, profile: t.profile || null, fills: [], spendIdr: 0, open: true };
      byId.set(id, trade);
    }
    if (t.type === 'BUY') {
      trade.spendIdr += t.spendIdr || 0;
      trade.fills.push({ side: t.dca ? 'add' : 'buy', at: t.createdAt, price: round(t.price), stop: round(t.stopPrice) });
    } else {
      trade.fills.push({ side: 'sell', at: t.createdAt, price: round(t.price), exit: t.exitKind || null, partial: !!t.partial });
      if (!t.partial) {
        trade.open = false;
        trade.profitIdr = r2(t.tradeRealizedIdr);
        trade.r = t.rMultiple ?? null;
      }
    }
  }
  const openBySymbol = Object.fromEntries(openAtEnd.map((p) => [p.symbol, p]));
  return [...byId.values()].sort((a, b) => Date.parse(a.fills[0]?.at) - Date.parse(b.fills[0]?.at)).map((trade) => {
    const buy = trade.fills.find((f) => f.side === 'buy') || trade.fills[0];
    const lastSell = [...trade.fills].reverse().find((f) => f.side === 'sell' && !f.partial);
    const out = {
      symbol: trade.symbol, profile: trade.profile, open: trade.open,
      boughtAt: buy?.at ?? null, buyPrice: buy?.price ?? null, stop: buy?.stop ?? null,
      soldAt: lastSell?.at ?? null, sellPrice: lastSell?.price ?? null, exit: lastSell?.exit ?? null,
      fills: trade.fills
    };
    if (trade.open) {
      const p = openBySymbol[trade.symbol];
      out.profitIdr = r2(p?.unrealizedIdr ?? null);
      out.r = p?.unrealizedR ?? null;
      out.lastPrice = round(lastPrices[trade.symbol]);
    } else {
      out.profitIdr = trade.profitIdr;
      out.r = trade.r;
    }
    out.resultPct = trade.spendIdr > 0 && Number.isFinite(out.profitIdr) ? r2((out.profitIdr / trade.spendIdr) * 100) : null;
    return out;
  });
}

// Candles of each traded coin inside [startMs, endMs], as [timeSec, o, h, l, c].
export function tradeCandles(series, symbols, { startMs, endMs, tf }) {
  const out = {};
  const fromSec = startMs / 1000 - 3 * TF_SEC[tf];
  const toSec = endMs / 1000;
  for (const symbol of symbols) {
    const bars = series?.[symbol]?.[tf] || [];
    out[symbol] = bars
      .filter((b) => b.time >= fromSec && b.time < toSec)
      .map((b) => [b.time, round(b.open), round(b.high), round(b.low), round(b.close)]);
  }
  return out;
}

export function buildTradeChart({ transactions = [], series, startMs, endMs, months, equityCurve = [], openAtEnd = [] }) {
  const tf = chartTimeframe(months);
  const lastPrices = {};
  for (const p of openAtEnd) {
    const bars = series?.[p.symbol]?.[tf] || [];
    if (bars.length) lastPrices[p.symbol] = bars[bars.length - 1].close;
  }
  const trades = groupTrades(transactions, { openAtEnd, lastPrices });
  const symbols = [...new Set(trades.map((t) => t.symbol))];
  return {
    tf,
    trades,
    candles: tradeCandles(series, symbols, { startMs, endMs, tf }),
    equity: equityCurve.map((p) => [p.date, Math.round(p.equityIdr)])
  };
}
