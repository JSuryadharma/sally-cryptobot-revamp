// Backtest trades on a chart: where the robot bought and sold during the last
// backtest, coin by coin, plus a plain trade list. Uses helpers from app.js
// ($, fmtPrice, fmtPct, fmtIdr, escapeHtml, base, themeColors), which are
// globals by the time anything here runs. Loaded before app.js so that
// renderVerdict() always finds renderBacktestTrades.

const BT = { data: null, symbol: null, picked: null, hits: [] };

const BT_EXIT_TEXT = {
  target: 'Hit the profit target',
  stop: 'Hit the cut-loss price',
  time: 'Time limit reached, sold',
  trend: 'Trend turned down, sold',
  channel: 'Fell below the recent low, sold',
  bounce: 'Sold on the first up day',
  manual: 'Sold by hand',
  partial: 'Sold part for profit'
};

const BT_STRATEGY_TEXT = {
  breakout55: 'Breakout buy (new 55-day high)',
  breakout: 'Breakout buy (new 20-day high)',
  cryptoDip: 'Dip buy',
  gap: 'Gap rebound buy'
};

function btDate(iso, withTime) {
  const d = new Date(iso);
  return withTime
    ? d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function btResultClass(t) {
  if (t.open) return 'open';
  return (t.profitIdr ?? 0) > 0 ? 'win' : 'loss';
}

function btTradesFor(symbol) {
  const trades = BT.data?.trades || [];
  return symbol ? trades.filter((t) => t.symbol === symbol) : trades;
}

window.renderBacktestTrades = function renderBacktestTrades(verdict) {
  const card = $('backtestTradesCard');
  if (!card) return;
  const chart = verdict?.available ? verdict.chart : null;
  if (!chart) {
    BT.data = null;
    card.classList.add('hidden');
    return;
  }
  BT.data = chart;
  card.classList.remove('hidden');
  const trades = chart.trades || [];
  const won = trades.filter((t) => !t.open && (t.profitIdr ?? 0) > 0).length;
  const lost = trades.filter((t) => !t.open && (t.profitIdr ?? 0) <= 0).length;
  const open = trades.filter((t) => t.open).length;
  const months = verdict.benchmarkSummary?.months;
  $('btTradesSummary').innerHTML = trades.length
    ? `In the last ${months ?? '?'} month${months === 1 ? '' : 's'} the robot made <b>${trades.length}</b> trade${trades.length === 1 ? '' : 's'}: `
      + `<span class="up">${won} won</span>, <span class="down">${lost} lost</span>${open ? `, ${open} still open at the end` : ''}.`
    : 'The robot did not buy anything in this backtest, so there is nothing to draw. Try a longer window.';

  const counts = {};
  for (const t of trades) counts[t.symbol] = (counts[t.symbol] || 0) + 1;
  const symbols = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b));
  if (!symbols.includes(BT.symbol)) BT.symbol = symbols[0] || null;
  BT.picked = null;
  $('btCoinChips').innerHTML = symbols.map((s) => `<button class="chip ${s === BT.symbol ? 'active' : ''}" data-bt-symbol="${s}">${escapeHtml(base(s))} <span class="bt-count">${counts[s]}</span></button>`).join('');
  $('btCoinChips').querySelectorAll('[data-bt-symbol]').forEach((b) => b.addEventListener('click', () => btSelect(b.dataset.btSymbol)));
  $('btChartBlock').classList.toggle('hidden', !symbols.length);
  btRenderList();
  btDraw();
};

function btSelect(symbol, pickedIndex = null) {
  BT.symbol = symbol;
  BT.picked = pickedIndex;
  $('btCoinChips').querySelectorAll('[data-bt-symbol]').forEach((b) => b.classList.toggle('active', b.dataset.btSymbol === symbol));
  btRenderList();
  btDraw();
}

function btTradeText(t) {
  const coin = escapeHtml(base(t.symbol));
  const buy = `Bought ${btDate(t.boughtAt, BT.data.tf !== '1d')} at ${fmtPrice(t.buyPrice)}`;
  const adds = t.fills.filter((f) => f.side === 'add');
  const addText = adds.length ? `, bought more at ${adds.map((f) => fmtPrice(f.price)).join(', ')}` : '';
  const sell = t.open
    ? `still holding at the end${t.lastPrice ? ` (last price ${fmtPrice(t.lastPrice)})` : ''}`
    : `sold ${btDate(t.soldAt, BT.data.tf !== '1d')} at ${fmtPrice(t.sellPrice)}`;
  const why = t.open ? 'Not sold yet' : (BT_EXIT_TEXT[t.exit] || 'Sold');
  const cls = btResultClass(t);
  const pct = Number.isFinite(t.resultPct) ? fmtPct(t.resultPct, 1) : '-';
  const money = Number.isFinite(t.profitIdr) ? `${t.profitIdr >= 0 ? '+' : '-'}${fmtIdr(Math.abs(t.profitIdr))}` : '';
  const kind = BT_STRATEGY_TEXT[t.profile] || 'Robot buy';
  return { coin, kind, line: `${buy}${addText}, ${sell}.`, why, cls, pct, money };
}

function btRenderList() {
  const trades = btTradesFor(BT.symbol);
  $('btListTitle').textContent = BT.symbol ? `${base(BT.symbol)} trades` : 'Trades';
  $('btTradeList').innerHTML = trades.map((t, i) => {
    const x = btTradeText(t);
    const label = x.cls === 'win' ? 'Profit' : x.cls === 'loss' ? 'Loss' : 'Open';
    return `<button class="bt-trade ${i === BT.picked ? 'picked' : ''}" data-bt-index="${i}">
      <span class="bt-num ${x.cls}">${i + 1}</span>
      <span class="bt-body"><b>${x.kind} · ${x.why}</b><small>${x.line}</small></span>
      <span class="bt-result ${x.cls}"><b>${x.pct}</b><small>${label}${x.money ? ` ${x.money}` : ''}</small></span>
    </button>`;
  }).join('');
  $('btTradeList').querySelectorAll('[data-bt-index]').forEach((b) => b.addEventListener('click', () => btSelect(BT.symbol, Number(b.dataset.btIndex))));
}

// Index of the candle that contains time `ms` (candles sorted by open time).
function btCandleIndex(candles, ms) {
  const sec = ms / 1000;
  let lo = 0, hi = candles.length - 1, found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid][0] <= sec) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

function btDraw() {
  const canvas = $('btChart');
  if (!canvas || !BT.data || !BT.symbol) return;
  const C = themeColors();
  const candles = BT.data.candles?.[BT.symbol] || [];
  const trades = btTradesFor(BT.symbol);
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width, h = rect.height;
  ctx.clearRect(0, 0, w, h);
  BT.hits = [];
  if (!candles.length) return;

  let min = Math.min(...candles.map((c) => c[3])), max = Math.max(...candles.map((c) => c[2]));
  const span = (max - min) || max * 0.01;
  min -= span * 0.08; max += span * 0.08;
  ctx.font = '11px Inter, sans-serif';
  const widest = Math.max(...[0, 1, 2, 3, 4].map((k) => ctx.measureText(fmtPrice(min + ((max - min) * k) / 4)).width));
  const pad = { l: 8, r: Math.ceil(widest) + 14, t: 26, b: 44 };
  const plotW = w - pad.l - pad.r, plotH = h - pad.t - pad.b;
  const step = plotW / candles.length;
  const x = (i) => pad.l + step * (i + 0.5);
  const y = (p) => pad.t + (1 - (p - min) / (max - min)) * plotH;

  ctx.strokeStyle = C.grid; ctx.lineWidth = 1; ctx.fillStyle = C.text; ctx.font = '11px Inter, sans-serif'; ctx.textAlign = 'left';
  for (let k = 0; k <= 4; k += 1) {
    const p = min + ((max - min) * k) / 4;
    ctx.beginPath(); ctx.moveTo(pad.l, y(p)); ctx.lineTo(w - pad.r, y(p)); ctx.stroke();
    ctx.fillText(fmtPrice(p), w - pad.r + 6, y(p) + 4);
  }

  // Shade each holding period so the eye sees "in a trade" at a glance.
  const tone = { win: C.up, loss: C.down, open: C.text };
  trades.forEach((t, n) => {
    const a = btCandleIndex(candles, Date.parse(t.boughtAt));
    const b = t.open ? candles.length - 1 : btCandleIndex(candles, Date.parse(t.soldAt));
    ctx.globalAlpha = BT.picked === n ? 0.16 : 0.07;
    ctx.fillStyle = tone[btResultClass(t)];
    ctx.fillRect(x(a) - step / 2, pad.t, (b - a + 1) * step, plotH);
    ctx.globalAlpha = 1;
  });

  const bodyW = Math.max(1, Math.min(step * 0.62, 9));
  ctx.globalAlpha = BT.picked == null ? 1 : 0.55;
  candles.forEach((c, i) => {
    const col = c[4] >= c[1] ? C.up : C.down;
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x(i), y(c[2])); ctx.lineTo(x(i), y(c[3])); ctx.stroke();
    const top = y(Math.max(c[1], c[4]));
    ctx.fillRect(x(i) - bodyW / 2, top, bodyW, Math.max(1, y(Math.min(c[1], c[4])) - top));
  });
  ctx.globalAlpha = 1;

  const tri = (cx, cy, up, color, size = 7) => {
    ctx.fillStyle = color; ctx.strokeStyle = C.labelOn; ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (up) { ctx.moveTo(cx, cy - size); ctx.lineTo(cx + size, cy + size * 0.8); ctx.lineTo(cx - size, cy + size * 0.8); }
    else { ctx.moveTo(cx, cy + size); ctx.lineTo(cx + size, cy - size * 0.8); ctx.lineTo(cx - size, cy - size * 0.8); }
    ctx.closePath(); ctx.fill(); ctx.stroke();
  };
  // Labels skip themselves when they would cover one already drawn; tapping
  // a trade always shows its own labels (drawn first, see order below).
  const placed = [];
  const tag = (text, cx, cy, color) => {
    ctx.font = '700 10px Inter, sans-serif';
    const tw = ctx.measureText(text).width + 8;
    const left = Math.max(pad.l, Math.min(cx - tw / 2, w - pad.r - tw));
    const box = { l: left - 2, r: left + tw + 2, t: cy - 10, b: cy + 9 };
    if (placed.some((p) => box.l < p.r && box.r > p.l && box.t < p.b && box.b > p.t)) return;
    placed.push(box);
    ctx.fillStyle = color; ctx.fillRect(left, cy - 8, tw, 15);
    ctx.fillStyle = C.labelOn; ctx.textAlign = 'left'; ctx.fillText(text, left + 4, cy + 3);
  };

  const labels = [];
  trades.forEach((t, n) => {
    const cls = btResultClass(t);
    const color = tone[cls];
    const dim = BT.picked != null && BT.picked !== n;
    ctx.globalAlpha = dim ? 0.35 : 1;
    const bi = btCandleIndex(candles, Date.parse(t.boughtAt));
    const ei = t.open ? candles.length - 1 : btCandleIndex(candles, Date.parse(t.soldAt));
    const exitPrice = t.open ? (t.lastPrice ?? candles.at(-1)[4]) : t.sellPrice;

    // Line from buy price to sell price.
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.setLineDash(t.open ? [5, 4] : []);
    ctx.beginPath(); ctx.moveTo(x(bi), y(t.buyPrice)); ctx.lineTo(x(ei), y(exitPrice)); ctx.stroke();
    ctx.setLineDash([]);

    // Buy: green arrow under the candle.
    const buyY = Math.min(y(candles[bi][3]) + 12, pad.t + plotH + 4);
    tri(x(bi), buyY, true, C.up);
    BT.hits.push({ x: x(bi), y: buyY, n });
    for (const f of t.fills.filter((f) => f.side === 'add')) {
      const ai = btCandleIndex(candles, Date.parse(f.at));
      const ay = y(f.price);
      ctx.fillStyle = C.signal; ctx.strokeStyle = C.labelOn; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x(ai), ay - 6); ctx.lineTo(x(ai) + 6, ay); ctx.lineTo(x(ai), ay + 6); ctx.lineTo(x(ai) - 6, ay); ctx.closePath(); ctx.fill(); ctx.stroke();
      BT.hits.push({ x: x(ai), y: ay, n });
    }
    // Sell: arrow above the candle, green if the trade made money, red if not.
    if (!t.open) {
      const sellY = Math.max(y(candles[ei][2]) - 12, pad.t - 4);
      tri(x(ei), sellY, false, color);
      BT.hits.push({ x: x(ei), y: sellY, n });
    }
    if (!dim) {
      const pct = Number.isFinite(t.resultPct) ? fmtPct(t.resultPct, 1) : '';
      if (BT.picked === n || trades.length <= 8) {
        const list = [[`Buy ${n + 1}`, x(bi), Math.min(buyY + 16, h - 10), C.up],
          t.open ? [`Open ${pct}`, x(ei), Math.max(y(exitPrice) - 18, 10), color] : [`Sell ${pct}`, x(ei), Math.max(y(candles[ei][2]) - 30, 10), color]];
        if (BT.picked === n) labels.unshift(...list); else labels.push(...list);
      }
    }
    ctx.globalAlpha = 1;
  });

  for (const l of labels) tag(...l);

  // Date labels along the bottom.
  ctx.fillStyle = C.text; ctx.font = '11px Inter, sans-serif';
  const dateOf = (c) => btDate(new Date(c[0] * 1000).toISOString(), false);
  ctx.textAlign = 'left'; ctx.fillText(dateOf(candles[0]), pad.l, h - 4);
  ctx.textAlign = 'center'; ctx.fillText(dateOf(candles[Math.floor(candles.length / 2)]), x(Math.floor(candles.length / 2)), h - 4);
  ctx.textAlign = 'right'; ctx.fillText(dateOf(candles.at(-1)), w - pad.r, h - 4);

  $('btChartNote').textContent = `${base(BT.symbol)} · ${BT.data.tf === '1d' ? 'daily' : '4-hour'} candles · tap an arrow or a trade for details`;
  btRenderDetail();
}

function btRenderDetail() {
  const el = $('btDetail');
  const t = BT.picked != null ? btTradesFor(BT.symbol)[BT.picked] : null;
  if (!t) { el.classList.add('hidden'); return; }
  const x = btTradeText(t);
  el.className = `bt-detail ${x.cls}`;
  el.innerHTML = `<b>Trade ${BT.picked + 1}: ${x.kind} · ${x.why} · ${x.pct}${x.money ? ` (${x.money})` : ''}</b><span>${x.line}${t.stop ? ` Cut-loss was set at ${fmtPrice(t.stop)}.` : ''}</span>`;
}

document.getElementById('btChart')?.addEventListener('click', (event) => {
  const rect = event.currentTarget.getBoundingClientRect();
  const px = event.clientX - rect.left, py = event.clientY - rect.top;
  let best = null, bestD = 22;
  for (const hit of BT.hits) {
    const d = Math.hypot(hit.x - px, hit.y - py);
    if (d < bestD) { best = hit; bestD = d; }
  }
  btSelect(BT.symbol, best ? best.n : null);
});

let btResizeTimer = null;
window.addEventListener('resize', () => { clearTimeout(btResizeTimer); btResizeTimer = setTimeout(btDraw, 120); });
window.redrawBacktestTrades = btDraw;
