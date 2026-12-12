'use strict';

// One signal card for crypto and stocks. Every list (crypto watchlist, all
// Binance coins, IDX watchlist, all IHSG stocks) turns its data into the same
// "facts" and renders them with signalHtml(), so the cards read the same:
//   1. a status chip in plain words (On hold / Waiting / Almost there / Buy signal / Holding)
//   2. one sentence: what the robot is waiting for, or why it is on hold
//   3. a labelled bar: price now -> the price the robot buys at, and how far that is
//   4. small check chips: market trend, enough trading, dip buy, high volume
// Loaded before markets.js and app.js; uses their helpers only at call time.

const SIG_STAGE_LABEL = { blocked: 'On hold', watching: 'Waiting', 'setting-up': 'Almost there', ready: 'Buy signal', holding: 'Holding' };
const SIG_STAGE_HELP = {
  blocked: 'The robot will not buy this now.',
  watching: 'Rules are fine, the price is not there yet.',
  'setting-up': 'Within 3% of the buy price.',
  ready: 'The buy rule is met now.',
  holding: 'The robot owns it.'
};
// Bar: full = at the buy price, empty = this far (or more) below it.
const SIG_BAR_RANGE_PCT = 15;

function sigEsc(v) { return typeof escapeHtml === 'function' ? escapeHtml(v) : String(v ?? ''); }
function sigPrice(market, v) {
  if (!Number.isFinite(v)) return '-';
  return market === 'idx' ? `Rp ${Math.round(v).toLocaleString('id-ID')}` : fmtPrice(v);
}
function sigNum(v) { return Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '-'; }
function sigMoney(market, v) {
  if (!Number.isFinite(v)) return '-';
  if (market === 'idx') return v >= 1e12 ? `Rp ${(v / 1e12).toFixed(1)}T` : `Rp ${(v / 1e9).toFixed(1)}B`;
  return v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : `$${(v / 1e6).toFixed(1)}M`;
}

// --- facts from each data source ---------------------------------------------------

// IDX stock row (watchlist or all-stocks scan) or crypto all-coins row: same fields.
function rowFacts(x) {
  const market = x.market === 'crypto' ? 'crypto' : 'idx';
  const index = x.regime || (market === 'idx' ? (typeof mk !== 'undefined' && mk.idx?.ihsg ? { name: 'IHSG', ok: mk.idx.ihsg.regimeOk, abovePct: mk.idx.ihsg.abovePct, days: mk.idx.ihsg.smaDays || 50 } : null) : null);
  const value = market === 'idx' ? x.valueIdr : x.valueUsd;
  const floor = market === 'idx' ? (state.settings?.idx?.minDailyValueIdr ?? 10e9) : (state.settings?.minTradeQuoteVolumeUsdt ?? 20e6);
  return {
    market, stage: x.stage,
    regime: index ? { ...index, ok: x.regimeOk } : { name: market === 'idx' ? 'IHSG' : 'Bitcoin', ok: x.regimeOk },
    liquid: x.liquid,
    liquidText: Number.isFinite(value) ? `${sigMoney(market, value)} traded a day, the robot needs ${sigMoney(market, floor)}` : '',
    buy: x.plan ? { level: x.plan.level, distancePct: x.plan.distancePct, days: x.plan.days || 55, live: market === 'crypto' } : null,
    price: x.price,
    dip: x.dip ? { ...x.dip, kind: x.dip.kind || (x.dip.climax || x.dip.volX != null ? 'climax' : 'rsi') } : null,
    volume: x.volume || null,
    holdingText: x.stage === 'holding' ? x.why : null
  };
}

// Crypto watchlist coin: the prediction headline (src/engine/prediction.js).
function coinFacts(coin, h) {
  if (!h) return null;
  const market = 'crypto';
  const cond = (key) => h.conditions?.find((c) => c.key === key);
  const reg = cond('btcRegime');
  const trade = cond('tradeable');
  const r = mk.insights?.regime;
  const volRow = mk.highVolume?.crypto?.find((v) => v.symbol === coin.symbol);
  const plan = mk.insights?.plans?.[coin.symbol];
  const trig = h.trigger;
  const price = typeof livePrice === 'function' ? livePrice(coin) : trig?.livePrice;
  return {
    market, stage: h.stage, symbol: coin.symbol,
    regime: { name: 'Bitcoin', ok: reg ? reg.ok : true, abovePct: r?.abovePct, days: r?.days || 50 },
    liquid: trade ? trade.ok : true,
    liquidText: trade?.detail ? `${trade.detail.replace('24h vol ~', '')} traded in 24h, the robot needs ${sigMoney(market, state.settings?.minTradeQuoteVolumeUsdt ?? 20e6)}` : '',
    buy: trig && h.entry === 'breakout' ? { level: trig.price, distancePct: Number.isFinite(price) && price > 0 ? Math.round(((trig.price - price) / price) * 10_000) / 100 : trig.distancePct, days: plan?.profile === 'breakout' ? 20 : 55, live: Boolean(h.liveHold), cleanBreak: Boolean(h.liveHold) } : null,
    price,
    dip: mk.insights?.dips?.[coin.symbol] || null,
    volume: volRow ? { ratio: volRow.ratio, high: true } : null,
    holdingText: h.stage === 'holding' && typeof triggerLine === 'function' ? triggerLine(coin, h) : null,
    holdingHtml: h.stage === 'holding'
  };
}

// --- the sentence ------------------------------------------------------------------

function signalSentence(f) {
  const r = f.regime || {};
  const name = r.name || (f.market === 'idx' ? 'IHSG' : 'Bitcoin');
  if (f.stage === 'holding') return f.holdingText || 'The robot owns it and sells at the stop or the target.';
  if (f.dip?.ok && f.liquid) {
    return f.dip.kind === 'climax'
      ? `Dip buy signal: the price closed under its lower Bollinger band on ${f.dip.volX}x normal volume (panic selling). The robot buys these and sells on the first up day.`
      : `Dip buy signal: a sharp 2-day drop (RSI ${f.dip.rsi}) while the price is still above its ${f.dip.smaDays || 200}-day average. The robot buys at the close.`;
  }
  if (!r.ok) {
    const gap = Number.isFinite(r.abovePct) ? `${Math.abs(r.abovePct).toFixed(1)}% below` : 'below';
    return `On hold: ${name} is in a downtrend (${gap} its ${r.days || 50}-day average). The robot only buys breakouts again when ${name} climbs back above it.`;
  }
  if (!f.liquid) return `On hold: too little trading${f.liquidText ? ` (${f.liquidText})` : ''}.`;
  const b = f.buy;
  if (!b) return 'Not enough price history yet.';
  if (b.distancePct <= 0) return `Buy signal: the price is above ${sigPrice(f.market, b.level)}, its highest price in ${b.days} days.${f.market === 'idx' ? ' The robot buys if it closes there today.' : ''}`;
  const how = f.market === 'idx' ? 'closes above' : b.cleanBreak ? 'clearly breaks above' : 'rises above';
  return `Waiting: the robot buys when the price ${how} ${sigPrice(f.market, b.level)}${b.cleanBreak ? ` (its ${b.days}-day high plus a small safety margin)` : `, its highest price in ${b.days} days`}.`;
}

// --- chips ---------------------------------------------------------------------------

function signalChips(f) {
  const out = [];
  const r = f.regime || {};
  const name = r.name || (f.market === 'idx' ? 'IHSG' : 'Bitcoin');
  if (f.stage !== 'holding') {
    out.push(r.ok
      ? { cls: 'ok', text: `${name} uptrend`, tip: `${name} is above its ${r.days || 50}-day average, so buying is allowed.` }
      : { cls: 'no', text: `${name} downtrend`, tip: `${name} is below its ${r.days || 50}-day average. The robot doesn't buy breakouts until it is back above.` });
    out.push(f.liquid
      ? { cls: 'ok', text: 'Enough trading', tip: f.liquidText }
      : { cls: 'no', text: 'Too little trading', tip: f.liquidText });
    if (f.dip) {
      if (f.dip.ok) out.push({ cls: 'ok', text: 'Dip buy ready' });
      else if (f.dip.kind === 'climax') out.push({ cls: 'na', text: 'Dip buy: no panic drop', tip: `Buys a daily close under the lower Bollinger band (${sigPrice(f.market, f.dip.lower)}) on ${f.dip.needVolX || 2}x volume. Last close volume ${f.dip.volX}x.` });
      else if (f.dip.uptrend === false) out.push({ cls: 'na', text: 'Dip buy off', tip: `Only when the price is above its ${f.dip.smaDays || 200}-day average (${sigNum(f.dip.sma)}).` });
      else out.push({ cls: 'na', text: `Dip buy: RSI ${f.dip.rsi}, needs < ${f.dip.rsiMax || 10}`, tip: 'Buys a sharp 2-day drop: 2-day RSI under 10.' });
    }
  }
  if (f.volume?.high) out.push({ cls: 'hot', text: `High volume ${f.volume.ratio}x`, tip: `Traded ${f.volume.ratio}x its 20-day average in the last 24h.` });
  return out;
}

// --- the bar -------------------------------------------------------------------------

function signalBar(f) {
  const b = f.buy;
  // A dip buy buys at the close, not at the breakout price: no bar then.
  if (!b || f.stage === 'holding' || (f.dip?.ok && f.liquid) || !Number.isFinite(b.distancePct) || !Number.isFinite(b.level)) return '';
  const above = b.distancePct <= 0;
  const pct = above ? 100 : Math.max(2, Math.min(100, 100 - (b.distancePct / SIG_BAR_RANGE_PCT) * 100));
  const tone = f.stage === 'blocked' ? 'muted' : above || f.stage === 'ready' ? 'go' : f.stage === 'setting-up' ? 'near' : 'wait';
  const away = above ? 'At or above the buy price' : `${b.distancePct.toFixed(b.distancePct < 10 ? 1 : 0)}% to go`;
  const dist = f.symbol && !above ? ` data-sigdist="${sigEsc(f.symbol)}" data-level="${b.level}"` : '';
  return `<div class="sig-bar-wrap" title="How close the price is to the buy price. Full bar = buy price reached; empty = ${SIG_BAR_RANGE_PCT}% or more below.">
    <div class="sig-bar ${tone}"><span style="width:${pct.toFixed(1)}%"></span></div>
    <div class="sig-bar-legend"><span>Now ${sigPrice(f.market, f.price)}</span><b${dist}>${away}</b><span>Buy ${sigPrice(f.market, b.level)}</span></div>
  </div>`;
}

function signalHtml(f, { holdingHtml = null } = {}) {
  if (!f) return '<div class="muted">Not enough data yet.</div>';
  const chips = signalChips(f);
  const sentence = f.holdingHtml && holdingHtml ? holdingHtml : sigEsc(signalSentence(f));
  return `<div class="sig">
    <div class="sig-say">${sentence}</div>
    ${signalBar(f)}
    ${chips.length ? `<div class="sig-chips">${chips.map((c) => `<span class="sig-chip ${c.cls}"${c.tip ? ` title="${sigEsc(c.tip)}"` : ''}>${sigEsc(c.text)}</span>`).join('')}</div>` : ''}
  </div>`;
}

function stageChipHtml(stage) {
  return `<span class="stage-chip ${stage}" title="${sigEsc(SIG_STAGE_HELP[stage] || '')}">${SIG_STAGE_LABEL[stage] || stage}</span>`;
}

// Live price ticks: keep the "x% to go" text current on crypto cards.
function updateSignalDistances() {
  document.querySelectorAll('[data-sigdist]').forEach((el) => {
    const coin = typeof coinBySymbol === 'function' ? coinBySymbol(el.dataset.sigdist) : null;
    const price = coin && typeof livePrice === 'function' ? livePrice(coin) : null;
    const level = Number(el.dataset.level);
    if (!Number.isFinite(price) || !(price > 0)) return;
    const d = ((level - price) / price) * 100;
    el.textContent = d <= 0 ? 'At or above the buy price' : `${d.toFixed(d < 10 ? 1 : 0)}% to go`;
  });
}
