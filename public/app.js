'use strict';

// iOS Safari ignores user-scalable=no, so pinch zoom is blocked here too.
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(type, (event) => event.preventDefault(), { passive: false });
}

const state = {
  view: 'home',
  config: null,
  settings: null,
  coins: [],
  coinsUpdatedAt: null,
  portfolio: null,
  status: null,
  verdict: null,
  accuracy: null,
  paper: null,
  gap: null,
  prices: {},
  movers: [],
  moversError: null,
  seenNotifications: null,
  coinSymbol: null,
  planProfile: null,
  chartTf: null,
  chartCandles: [],
  chartStructure: null,
  chartHighlight: null,
  stageFilter: 'all',
  search: '',
  backtestMonths: 1
};

const STAGE_LABEL = SIG_STAGE_LABEL; // public/signals.js
const STAGE_ORDER = { ready: 0, 'setting-up': 1, holding: 2, watching: 3, blocked: 4 };
const TF_MS = { '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };
const TF_LABEL = { '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1D' };
const TF_WORD = { '5m': '5-minute', '15m': '15-minute', '1h': '1-hour', '4h': '4-hour', '1d': 'daily' };
const RING_CIRCUMFERENCE = 119.4;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const $ = (id) => document.getElementById(id);
const fmtIdr = (n) => 'Rp ' + Math.round(n || 0).toLocaleString('id-ID');
const fmtIdrShort = (n) => {
  const v = Math.abs(n || 0);
  const sign = n < 0 ? '-' : '';
  if (v >= 1e9) return `${sign}Rp ${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${sign}Rp ${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${sign}Rp ${Math.round(v / 1e3)}k`;
  return `${sign}Rp ${Math.round(v)}`;
};
const fmtPct = (n, digits = 2) => `${n >= 0 ? '+' : ''}${Number(n ?? 0).toFixed(digits)}%`;
function fmtPrice(n) {
  if (!Number.isFinite(n)) return '-';
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 5 : 8;
  return '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: abs >= 1000 ? 2 : 0 });
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function base(symbol) { return symbol.replace(/USDT$/, ''); }
function fmtCountdown(ms) {
  if (!Number.isFinite(ms)) return '-';
  if (ms <= 0) return 'now';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(sec).padStart(2, '0')}s`;
}
function fmtAgo(ms) {
  if (!Number.isFinite(ms)) return 'never';
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
function fmtClock(ms) {
  const tz = state.config?.timeZone;
  const far = Math.abs(ms - Date.now()) > 6 * 86_400_000;
  const opts = far ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz } : { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz };
  try { return new Intl.DateTimeFormat(undefined, opts).format(new Date(ms)); }
  catch { return new Date(ms).toLocaleString(); }
}

// --- API --------------------------------------------------------------------------
// Set by the server when the app runs under a URL prefix (BASE_PATH, e.g. "/sally").
const BASE_PATH = document.querySelector('meta[name="base-path"]')?.content || '';

async function api(path, opts) {
  const res = await fetch(BASE_PATH + path, opts && { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
  return res.json();
}

// --- small animation helpers ---------------------------------------------------
function animateNumber(el, target, format) {
  const from = Number(el.dataset.value);
  el.dataset.value = String(target);
  if (!Number.isFinite(from) || reducedMotion.matches || from === target) { el.textContent = format(target); return; }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 700);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = format(from + (target - from) * eased);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function flash(el, direction) {
  if (!el || reducedMotion.matches) return;
  el.classList.remove('flash-up', 'flash-down');
  void el.offsetWidth;
  el.classList.add(direction > 0 ? 'flash-up' : 'flash-down');
}

function toast(title, message) {
  const host = $('toastHost');
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<b>${escapeHtml(title)}</b>${escapeHtml(message || '')}`;
  host.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 6000);
}

// --- navigation ----------------------------------------------------------------
const VIEW_TITLE = { home: 'Home', dashboard: 'Crypto', radar: 'Crypto radar', idx: 'Saham IDX', news: 'News', settings: 'Settings' };
// Detail and sub views keep their parent's tab lit.
const VIEW_TAB = { radar: 'dashboard', coin: 'dashboard', stock: 'idx' };
function showView(name) {
  state.view = name;
  document.querySelectorAll('.view').forEach((el) => el.classList.add('hidden'));
  $(`view-${name}`).classList.remove('hidden');
  document.querySelectorAll('.nav-tab').forEach((el) => el.classList.toggle('active', el.dataset.view === (VIEW_TAB[name] || name)));
  $('pageTitle').textContent = name === 'coin' ? base(state.coinSymbol || '') : name === 'stock' ? (mk.stockSymbol || 'Stock') : VIEW_TITLE[name];
  window.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  renderCurrentView();
}
document.querySelectorAll('.nav-tab').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.view)));
document.querySelectorAll('[data-goto]').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.goto)));
$('backButton').addEventListener('click', () => showView('radar'));
window.addEventListener('scroll', () => document.querySelector('.topbar').classList.toggle('scrolled', window.scrollY > 4), { passive: true });

function openCoin(symbol) {
  if (symbol !== state.coinSymbol) { state.chartTf = null; state.planProfile = null; state.chartHighlight = null; }
  state.coinSymbol = symbol;
  showView('coin');
  loadChart().catch(console.error);
}

// --- data ----------------------------------------------------------------------
function coinBySymbol(symbol) { return state.coins.find((c) => c.symbol === symbol) || null; }
function livePrice(coin) {
  return state.prices[coin.symbol]?.price ?? coin.prediction?.headline?.trigger?.livePrice ?? coin.prediction?.headline?.livePrice ?? coin.latest?.close;
}
function liveChange(coin) { return state.prices[coin.symbol]?.changePct ?? coin.latest?.changePct ?? 0; }
function headline(coin) { return coin?.prediction?.headline || null; }
const STRATEGY_NOTES = {
  breakout: 'Buys a daily close above the 20-day high while Bitcoin is above its 50-day average. Sells at +1R, otherwise after 30 days.',
  breakout55: 'Buys a daily close above the 55-day high while Bitcoin is above its 50-day average. Sells at +3R, otherwise after 30 days.'
};
const AUTOPILOT_STATUS = {
  ok: ['good', 'Measured'],
  learning: ['', 'Learning'],
  benched: ['bad', 'Benched']
};
const PROFILE_SHORT = { swing: 'Swing', trend: 'Trend', scalping: 'Scalp', breakout: 'Breakout', breakout55: 'Breakout 55', cryptoDip: 'Dip buy', gap: 'Gap' };
function shortProfile(h) { return h?.profile ? `${PROFILE_SHORT[h.profile] || h.profile} · ${TF_LABEL[h.timeframe] || ''}` : ''; }
function stageOf(coin) { return headline(coin)?.stage || 'blocked'; }

async function loadCore() {
  const [coins, portfolio, status] = await Promise.allSettled([api('/api/coins'), api('/api/portfolio'), api('/api/engine/status')]);
  if (coins.status === 'fulfilled') { state.coins = coins.value.coins || []; state.coinsUpdatedAt = coins.value.updatedAt; }
  if (portfolio.status === 'fulfilled') state.portfolio = portfolio.value;
  if (status.status === 'fulfilled') state.status = status.value;
  renderHeader();
  renderCurrentView();
}

async function loadPrices() {
  try {
    const { prices } = await api('/api/prices');
    const previous = state.prices;
    state.prices = prices || {};
    for (const [symbol, p] of Object.entries(state.prices)) {
      const before = previous[symbol]?.price;
      if (Number.isFinite(before) && before !== p.price) {
        document.querySelectorAll(`[data-price="${symbol}"]`).forEach((el) => { el.textContent = fmtPrice(p.price); flash(el, p.price - before); });
      }
    }
    updateLiveDistances();
  } catch (error) {
    console.warn('prices unavailable', error.message);
  }
}

async function loadNotifications() {
  try {
    const { items } = await api('/api/notifications');
    if (state.seenNotifications) {
      const fresh = (items || []).filter((n) => !state.seenNotifications.has(n.id) && n.category === 'trade').slice(0, 3);
      for (const n of fresh.reverse()) toast(n.title, n.message);
    }
    state.seenNotifications = new Set((items || []).map((n) => n.id));
  } catch (error) {
    console.warn('notifications unavailable', error.message);
  }
}

async function loadVerdict() {
  state.verdict = await api('/api/backtest-verdict').catch(() => null);
  renderVerdict();
}

async function loadAccuracy() {
  [state.accuracy, state.paper, state.gap] = await Promise.all([
    api('/api/predictions/accuracy').catch(() => null),
    api('/api/paper/breakout').catch(() => null),
    api('/api/paper/gap').catch(() => null)
  ]);
  renderAccuracy();
  renderPaper();
  renderGap();
}

function renderCurrentView() {
  if (state.view === 'dashboard') renderDashboard();
  else if (state.view === 'radar') renderRadar();
  else if (state.view === 'coin') renderCoin();
  else if (state.view === 'settings') renderSettings();
  else renderMarketsView(state.view);
}

// --- header + robot status -------------------------------------------------------
function robotStatus() {
  const s = state.status;
  if (!s) return { cls: '', title: 'Checking the robot...', sub: '' };
  if (s.stale) return { cls: 'bad', title: 'The engine has not checked in', sub: `Last check ${fmtAgo(s.ageMs)}. Check the cron-job.org job.` };
  const next = s.nextTickEta ? Date.parse(s.nextTickEta) - Date.now() : null;
  const nextText = next == null ? '' : next > 0 ? `, next in ~${Math.max(1, Math.round(next / 60000))} min` : ', next any moment';
  const sub = `Last check ${fmtAgo(s.ageMs)}${nextText}.`;
  if (s.halt) return { cls: 'warn', title: 'New entries are paused', sub: `${s.halt.reason}. ${sub}` };
  if (s.autopilot?.paused) return { cls: 'warn', title: 'Autopilot paused new buys', sub: `${s.autopilot.summary} ${sub}` };
  if (!s.autoTradeEnabled) return { cls: 'warn', title: 'Watching only', sub: `Auto-trade is off, so the robot won't open trades. ${sub}` };
  return { cls: 'ok', title: 'Robot is running', sub };
}

function renderHeader() {
  const status = robotStatus();
  const pill = $('enginePill');
  pill.className = `engine-pill ${status.cls}`;
  $('enginePillText').textContent = state.status?.stale ? 'Engine stale' : state.status ? `Checked ${fmtAgo(state.status.ageMs)}` : 'Engine';
  pill.title = status.sub ? `${status.title} · ${status.sub}` : status.title;
  const p = state.portfolio;
  if (p) $('headerBalance').textContent = fmtIdr(p.equityIdr ?? p.balanceIdr);
}

// --- dashboard -------------------------------------------------------------------
function renderDashboard() {
  if ($('cryptoVolume')) { $('cryptoVolume').innerHTML = highVolumeHtml(16, 'crypto'); bindTickerChips($('cryptoVolume')); }
  const status = robotStatus();
  $('statusRing').className = `status-ring ${status.cls}`;
  $('statusTitle').textContent = status.title;
  $('statusSub').textContent = status.sub;
  const inPlay = state.coins.filter((c) => ['ready', 'setting-up'].includes(stageOf(c))).length;
  const positions = Object.keys(state.portfolio?.positions || {}).length;
  const max = state.settings?.maxOpenPositions ?? '-';
  $('statusChips').innerHTML = [
    `<span class="pill ${inPlay ? 'warn' : ''}">${inPlay} coin${inPlay === 1 ? '' : 's'} setting up</span>`,
    `<span class="pill">${positions}/${max} positions</span>`,
    state.status?.autopilot ? `<span class="pill pill-soft">Autopilot: ${escapeHtml(PROFILE_SHORT[state.status.autopilot.chosen] || state.status.autopilot.chosen)}</span>` : '',
    state.settings ? `<span class="pill">Risk ${state.settings.riskPerTradePct}% per trade</span>` : ''
  ].join('');

  renderDecision();
  renderEquity();
  renderFiring();
  renderPositions();
  renderActivity();
  renderVerdict();
  renderAccuracy();
  renderPaper();
  renderGap();
}

// Ring period: the hold length for live breakouts, else the candle length.
function periodOf(h) {
  return h?.liveHold ? (h.liveHold.buyAt ? (h.liveHold.hours || 1 / 12) * 3_600_000 : 5 * 60_000) : TF_MS[h.timeframe];
}

// Live breakout timing: the robot buys on 5m checks once price has held above
// the level, so the card counts down to that instead of to a candle close.
function renderLiveDecision(all, ring) {
  const holding = all.filter((x) => x.h.liveHold?.buyAt).sort((a, b) => a.h.liveHold.buyAt - b.h.liveHold.buyAt);
  const hours = all.find((x) => x.h.liveHold)?.h.liveHold.hours;
  const rule = hours ? `holds above its breakout level for ${hours} hours` : 'trades above its breakout level';
  let deadline;
  let text;
  if (holding.length) {
    const first = holding[0];
    deadline = first.h.liveHold.buyAt;
    ring.dataset.period = String(periodOf(first.h));
    const others = [...new Set(holding.slice(1).map((x) => base(x.coin.symbol)))].slice(0, 3);
    text = `<b>${escapeHtml(base(first.coin.symbol))}</b> is above its breakout level. If it stays above, the robot buys at <b>${escapeHtml(fmtClock(deadline))}</b>.${others.length ? ` Also above: ${escapeHtml(others.join(', '))}.` : ''}`;
  } else {
    deadline = Math.min(...all.map((x) => x.h.decisionAt));
    ring.dataset.period = String(5 * 60_000);
    const closest = all.filter((x) => x.h.liveHold && x.h.stage !== 'blocked' && Number.isFinite(x.h.trigger?.distancePct)).sort((a, b) => a.h.trigger.distancePct - b.h.trigger.distancePct)[0];
    text = `No coin is above its breakout level. The robot checks live prices every 5 minutes and buys once a coin ${rule}.${closest ? ` Closest: ${escapeHtml(base(closest.coin.symbol))}, ${closest.h.trigger.distancePct}% away.` : ''}`;
  }
  $('decisionCountdown').dataset.deadline = String(deadline);
  ring.dataset.deadline = String(deadline);
  ring.classList.toggle('signal', holding.length > 0);
  $('decisionText').innerHTML = text;
}

function renderDecision() {
  // Every enabled strategy of every coin not held, not just each coin's
  // headline, so a 4h check with coins set up isn't hidden behind a daily one.
  const all = state.coins.flatMap((coin) => (headline(coin)?.stage === 'holding' ? [] : Object.values(coin.prediction?.byProfile || {}))
    .filter((h) => h.decisionAt).map((h) => ({ coin, h })));
  const upcoming = all.filter((x) => x.h.decisionAt > Date.now());
  const pool = upcoming.length ? upcoming : all;
  const inPlayOf = (list) => list.filter((x) => ['ready', 'setting-up'].includes(x.h.stage));
  const ring = $('decisionRing');
  if (!pool.length) {
    $('decisionCountdown').textContent = '-';
    $('decisionText').textContent = 'Waiting for the first engine check.';
    ring.dataset.deadline = '';
    return;
  }
  if (all.some((x) => x.h.liveHold)) { renderLiveDecision(all.filter((x) => x.h.liveHold), ring); return; }
  pool.sort((a, b) => a.h.decisionAt - b.h.decisionAt);
  const next = pool[0].h;
  const atNext = inPlayOf(pool.filter((x) => x.h.decisionAt === next.decisionAt));
  const laterPlay = inPlayOf(pool)[0] || null;
  $('decisionCountdown').dataset.deadline = String(next.decisionAt);
  ring.dataset.deadline = String(next.decisionAt);
  ring.dataset.period = String(TF_MS[next.timeframe]);
  ring.classList.toggle('signal', atNext.length > 0);
  const names = (list) => [...new Set(list.map((x) => base(x.coin.symbol)))].slice(0, 3).join(', ');
  // Buys happen at the trigger candle's close (the daily close for the
  // breakouts the autopilot trades), so the countdown is to that close.
  let text;
  if (atNext.length) {
    text = `The ${TF_WORD[next.timeframe]} candle closes at <b>${escapeHtml(fmtClock(next.decisionAt))}</b>. ${escapeHtml(names(atNext))} could fire then.`;
  } else if (laterPlay) {
    const later = inPlayOf(pool.filter((x) => x.h.decisionAt === laterPlay.h.decisionAt));
    text = `Next ${TF_WORD[next.timeframe]} check at ${escapeHtml(fmtClock(next.decisionAt))}, no coin set up for it. ${escapeHtml(names(later))} could fire at the ${TF_WORD[laterPlay.h.timeframe]} close, ${escapeHtml(fmtClock(laterPlay.h.decisionAt))}.`;
  } else {
    text = `No coin is set up yet. The next ${TF_WORD[next.timeframe]} check is at ${escapeHtml(fmtClock(next.decisionAt))}.`;
  }
  $('decisionText').innerHTML = text;
}

function renderEquity() {
  const p = state.portfolio;
  if (!p) return;
  const equity = p.equityIdr ?? p.balanceIdr;
  animateNumber($('equityValue'), equity, fmtIdr);
  const ret = p.totalReturnPct ?? 0;
  $('returnValue').innerHTML = `<span class="${ret >= 0 ? 'up' : 'down'}">${fmtPct(ret)}</span> since start (${fmtIdr(p.initialBalanceIdr)})`;
  $('cashValue').textContent = fmtIdrShort(p.balanceIdr);
  $('positionsValue').textContent = fmtIdrShort(equity - p.balanceIdr);
  $('realizedValue').textContent = fmtIdrShort(p.realizedProfitIdr || 0);
}

function triggerLine(coin, h) {
  if (!h) return 'Not enough data yet.';
  if (h.stage === 'holding') {
    const si = h.scaleIn;
    if (si && !si.triggered) return `Buys more at <b>${fmtPrice(si.price)}</b> (${h.distanceToStopPct}% away)${si.newStop ? `, then stop <b>${fmtPrice(si.newStop)}</b>` : ''}`;
    return `Stop at <b>${fmtPrice(h.stopPrice)}</b> (${h.distanceToStopPct}% away)${si?.triggered ? ' · bought more' : ''}`;
  }
  if (h.liveHold && h.stage === 'ready') return `Above <b>${fmtPrice(h.trigger.price)}</b>, buys at <b>${escapeHtml(fmtClock(h.liveHold.buyAt))}</b> if it stays above`;
  if (h.liveHold && h.stage !== 'blocked') {
    return `Buys once price ${h.liveHold.hours ? `holds above <b>${fmtPrice(h.trigger.price)}</b> for ${h.liveHold.hours}h` : `trades above <b>${fmtPrice(h.trigger.price)}</b>`} <span class="muted" data-dist="${coin.symbol}" data-trigger="${h.trigger.price}">${distanceText(h.trigger.price, livePrice(coin))}</span>`;
  }
  if (h.stage === 'ready') return `Would buy near <b>${fmtPrice(h.plan?.entryPrice ?? livePrice(coin))}</b> if the candle closes like this`;
  if (h.stage === 'setting-up') {
    return `Buys if the ${TF_LABEL[h.timeframe]} candle closes above <b>${fmtPrice(h.trigger.price)}</b> <span class="muted" data-dist="${coin.symbol}" data-trigger="${h.trigger.price}">${distanceText(h.trigger.price, livePrice(coin))}</span>`;
  }
  if (h.stage === 'watching' && h.entry === 'breakout') {
    return `Waiting for a ${TF_WORD[h.timeframe]} close above <b>${fmtPrice(h.trigger.price)}</b> <span class="muted" data-dist="${coin.symbol}" data-trigger="${h.trigger.price}">${distanceText(h.trigger.price, livePrice(coin))}</span>`;
  }
  if (h.stage === 'watching') {
    return h.conditions.find((c) => c.key === 'tfTrend')?.ok
      ? 'Uptrend intact, waiting for a pullback to the EMA20'
      : `Waiting for the ${TF_WORD[h.timeframe]} chart to turn up again`;
  }
  const failing = h.conditions.filter((c) => !c.ok && !c.na)[0];
  return failing ? `Waiting because ${escapeHtml(failing.failText)}` : 'On hold';
}

function distanceText(trigger, price) {
  if (!Number.isFinite(trigger) || !Number.isFinite(price)) return '';
  const d = ((trigger - price) / price) * 100;
  return d > 0 ? `(${d.toFixed(2)}% above now)` : '(price is above it now)';
}

function updateLiveDistances() {
  updateSignalDistances();
  document.querySelectorAll('[data-dist]').forEach((el) => {
    const coin = coinBySymbol(el.dataset.dist);
    if (coin) el.textContent = distanceText(Number(el.dataset.trigger), livePrice(coin));
  });
}

function rankCoins(coins) {
  return [...coins].sort((a, b) => {
    const ha = headline(a), hb = headline(b);
    return (STAGE_ORDER[stageOf(a)] - STAGE_ORDER[stageOf(b)])
      || ((hb?.met ?? 0) / (hb?.total || 1) - (ha?.met ?? 0) / (ha?.total || 1))
      || ((ha?.decisionAt ?? Infinity) - (hb?.decisionAt ?? Infinity));
  });
}

function renderFiring() {
  const list = $('firingList');
  if (!state.coins.length) { list.innerHTML = '<div class="empty">No coins scanned yet. The robot fills this in on its next check.</div>'; return; }
  const ranked = rankCoins(state.coins.filter((c) => stageOf(c) !== 'holding'));
  const top = ranked.filter((c) => stageOf(c) !== 'blocked').slice(0, 3);
  if (!top.length) {
    list.innerHTML = `<div class="empty">Nothing is close to firing. ${ranked.length} coins are out of play right now, mostly because their trend is down.</div>`;
    return;
  }
  list.innerHTML = top.map((coin, i) => {
    const h = headline(coin);
    const period = periodOf(h);
    return `<div class="card fire-card enter" style="--i:${i}" data-open="${coin.symbol}">
      <div class="fire-head">
        <div class="coin-name"><span class="coin-dot">${escapeHtml(base(coin.symbol).slice(0, 4))}</span><div><b>${escapeHtml(base(coin.symbol))}</b><small>${escapeHtml(shortProfile(h))}</small></div></div>
        ${stageChipHtml(h.stage)}
      </div>
      ${signalHtml(coinFacts(coin, h), { holdingHtml: triggerLine(coin, h) })}
      ${oddsHtml(mk.insights?.plans?.[coin.symbol]?.odds, { compact: true, prefix: 'If bought: ' })}
      <div class="fire-foot">
        <svg class="ring sm" viewBox="0 0 44 44" aria-hidden="true"><circle class="ring-track" cx="22" cy="22" r="19"/><circle class="ring-fill ${h.stage === 'ready' ? 'bull' : 'signal'}" data-deadline="${h.decisionAt}" data-period="${period}" cx="22" cy="22" r="19"/></svg>
        <span>Decides in <span class="count" data-deadline="${h.decisionAt}">${fmtCountdown(h.decisionAt - Date.now())}</span></span>
        ${h.plan?.riskIdr ? `<span style="margin-left:auto">Risk ${fmtIdrShort(h.plan.riskIdr)}</span>` : ''}
      </div>
    </div>`;
  }).join('');
  bindOpeners(list);
  tickClock();
}

function exitBarHtml(exit) {
  const stop = exit.stopPrice, entry = exit.entryPrice, price = exit.livePrice;
  const target = exit.targetPrice;
  const si = exit.scaleIn && !exit.scaleIn.triggered ? exit.scaleIn : null;
  const finalStop = si?.newStop;
  const points = [stop, entry, price, exit.breakevenArmPrice, target, finalStop].filter(Number.isFinite);
  const lo = Math.min(...points), hi = Math.max(...points);
  const pad = (hi - lo) * 0.12 || entry * 0.01;
  const pos = (v) => `${(((v - (lo - pad)) / (hi - lo + 2 * pad)) * 100).toFixed(1)}%`;
  return `<div class="exit-bar">
      ${Number.isFinite(finalStop) ? `<span class="marker stop" style="left:${pos(finalStop)}" title="Stop after buying more ${fmtPrice(finalStop)}"></span>` : ''}
      <span class="marker ${si ? 'add' : 'stop'}" style="left:${pos(stop)}" title="${si ? 'Buy more at' : 'Stop'} ${fmtPrice(stop)}"></span>
      <span class="marker entry" style="left:${pos(entry)}" title="Entry ${fmtPrice(entry)}"></span>
      ${Number.isFinite(exit.breakevenArmPrice) ? `<span class="marker be" style="left:${pos(exit.breakevenArmPrice)}" title="Breakeven arms at ${fmtPrice(exit.breakevenArmPrice)}"></span>` : ''}
      ${Number.isFinite(target) ? `<span class="marker be" style="left:${pos(target)}" title="Take profit at ${fmtPrice(target)}"></span>` : ''}
      <span class="marker price" style="left:${pos(price)}" title="Now ${fmtPrice(price)}"></span>
    </div>
    <div class="exit-labels"><span class="down">${si ? `${Number.isFinite(finalStop) ? `Stop ${fmtPrice(finalStop)} · ` : ''}<span class="add-label">Buy more ${fmtPrice(stop)}</span>` : `Stop ${fmtPrice(stop)}${exit.scaleIn?.triggered ? ' (bought more)' : ''}`}</span><span>${Number.isFinite(target) ? `Take profit at ${fmtPrice(target)}` : Number.isFinite(exit.breakevenArmPrice) ? `Breakeven at ${fmtPrice(exit.breakevenArmPrice)}` : exit.stopKind === 'trailing' ? 'Trailing stop active' : 'Stop at breakeven'}</span></div>`;
}

// When the stop (and target) are next checked, and the time stop if one is pending.
function exitCheckText(exit) {
  const checkTf = exit.checkTf || exit.timeframe;
  const countdown = `<span data-deadline="${exit.nextCheckAt}">${fmtCountdown(exit.nextCheckAt - Date.now())}</span>`;
  const when = checkTf === exit.timeframe
    ? `Stop checked when the ${TF_WORD[exit.timeframe]} candle closes, in ${countdown}`
    : `Stop${Number.isFinite(exit.targetPrice) ? ' and target' : ''} checked every ${TF_WORD[checkTf]} candle, next in ${countdown}`;
  return `${when}${exit.timeStopAt ? `. Exits by ${escapeHtml(fmtClock(exit.timeStopAt))} ${exit.targetPrice ? 'if it has not hit the target' : 'unless it reaches +0.5R'}.` : '.'}`;
}

function renderPositions() {
  const list = $('positionsList');
  const positions = Object.values(state.portfolio?.positions || {});
  if (!positions.length) { list.innerHTML = '<div class="empty">No open positions. The robot buys when a coin on the radar shows "Buy signal" and its buy rule is met.</div>'; return; }
  list.innerHTML = positions.map((pos, i) => {
    const coin = coinBySymbol(pos.symbol);
    const exit = coin?.prediction?.exit;
    const pnl = pos.unrealizedProfitIdr ?? 0;
    return `<div class="card position-card enter" style="--i:${i}" data-open="${pos.symbol}">
      <div class="position-head">
        <div class="coin-name"><span class="coin-dot">${escapeHtml(base(pos.symbol).slice(0, 4))}</span><div><b>${escapeHtml(base(pos.symbol))}</b><small>${escapeHtml(shortProfile(exit) || pos.profile || "")} · entry ${fmtPrice(pos.entryPrice)}</small></div></div>
        <div class="row-right"><b class="${pnl >= 0 ? 'up' : 'down'}">${pnl >= 0 ? '+' : ''}${fmtIdrShort(pnl)}</b><span class="muted small">${exit?.rNow != null ? `${exit.rNow >= 0 ? '+' : ''}${exit.rNow}R` : fmtPct(pos.unrealizedProfitPct ?? 0)}</span></div>
      </div>
      ${exit ? exitBarHtml(exit) : ''}
      ${exit?.nextCheckAt ? `<div class="muted small">${exitCheckText(exit)}</div>` : ''}
      ${oddsHtml(mk.insights?.odds?.[pos.symbol], { compact: true, prefix: 'From here: ' })}
    </div>`;
  }).join('');
  bindOpeners(list);
}

function renderActivity() {
  const list = $('activityList');
  const items = state.status?.activity || [];
  if (!items.length) { list.innerHTML = '<div class="muted small">Nothing yet. Trades, skipped signals and pauses show up here.</div>'; return; }
  list.innerHTML = items.slice(0, 12).map((item) => {
    const when = fmtAgo(Date.now() - Date.parse(item.at));
    if (item.kind === 'fill') {
      const buy = item.type === 'BUY';
      const pnl = item.realizedProfitIdr != null && !buy ? ` · ${item.realizedProfitIdr >= 0 ? '+' : ''}${fmtIdrShort(item.realizedProfitIdr)}` : '';
      const idx = item.market === 'idx';
      return `<div class="activity-item"><span class="icon ${buy ? 'buy' : 'sell'}">${buy ? 'B' : 'S'}</span><div><b>${buy ? 'Bought' : item.partial ? 'Sold part of' : 'Sold'} ${escapeHtml(idx ? item.symbol : base(item.symbol))}</b>${idx ? ' <span class="market-badge idx tiny">IDX</span>' : ''} at ${idx ? fmtRp(item.price) : fmtPrice(item.price)}${pnl}<small>${escapeHtml(item.reason || '')} · ${when}</small></div></div>`;
    }
    if (item.kind === 'pause') return `<div class="activity-item"><span class="icon pause">!</span><div><b>Entries paused</b><small>${escapeHtml(item.reason)} · ${when}</small></div></div>`;
    return `<div class="activity-item"><span class="icon skip">-</span><div>Skipped ${escapeHtml(base(item.symbol))}<small>${escapeHtml(item.reason || '')} · ${when}</small></div></div>`;
  }).join('');
}

function renderVerdict() {
  const v = state.verdict;
  window.renderBacktestTrades?.(v);
  const badge = $('verdictBadge');
  if (!v?.available) { badge.className = 'pill'; badge.textContent = 'None'; $('verdictMeta').textContent = 'No backtest run yet. Run one to see how the current rules did recently.'; return; }
  badge.className = `pill ${v.verdict === 'Deploy' ? 'good' : v.verdict === 'Abandon' ? 'bad' : 'warn'}`;
  badge.textContent = `${v.verdict} · ${v.totalScore}/100`;
  const s = v.benchmarkSummary || {};
  $('verdictMeta').textContent = `${s.months ?? '?'} month${s.months === 1 ? '' : 's'}: ${s.closedTrades ?? 0} trades, return ${fmtPct(s.totalReturnPct ?? 0)}, win rate ${s.winRate ?? '-'}%, max drawdown ${s.maxDrawdownPct ?? '-'}%${s.openAtEnd ? `, ${s.openAtEnd} still open` : ''}. Run ${new Date(v.generatedAtIso).toLocaleString()}.`;
}

// Prediction accuracy, in plain words. Every buy signal (bought or skipped) is
// a guess that price rises by the amount at risk (entry minus stop, "1R")
// before it falls to the stop. With a 1:1 target, 50% right is break-even,
// so the coin flip is the yardstick. Data: src/engine/outcomes.js.
const ACC_EXPLAIN = `<details class="acc-how"><summary>How is this measured?</summary>
  <p>Each time the robot spots a buy setup it notes the buy price and the stop-loss (the price where it would sell to cut the loss). The gap between them is what it risks.</p>
  <p><b>Example:</b> buy at $100, stop-loss at $95, so it risks $5. The signal is <b>right</b> if the price reaches $105 before $95, and <b>wrong</b> if it drops to $95 first. "Rose 2x" means it reached $110 first.</p>
  <p>Every setup is followed, also the ones the robot skipped, so the sample is bigger than real trades alone. A signal is <b>still open</b> until one of the two prices is hit.</p>
  <p>Since winners and losers are the same size here, you need <b>more than 50% right</b> to make money. For "rose 2x" the bar is about 34%.</p>
</details>`;

function accTone(rate, breakEven) {
  if (rate >= breakEven + 5) return { cls: 'good', word: 'Better than a coin flip' };
  if (rate >= breakEven - 5) return { cls: 'warn', word: 'About a coin flip' };
  return { cls: 'bad', word: 'Worse than a coin flip' };
}

function accBar(rate, breakEven, cls) {
  return `<div class="acc-bar" role="img" aria-label="${rate}% right, break-even ${breakEven}%">
    <span class="acc-fill ${cls}" style="width:${Math.max(0, Math.min(100, rate))}%"></span>
    <span class="acc-mark" style="left:${breakEven}%"></span>
  </div>`;
}

function accRecentRow(r) {
  const when = new Date(r.barTime * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const what = `${escapeHtml(base(r.symbol))} · ${escapeHtml(PROFILE_SHORT[r.profile] || r.profile)} · ${when}${r.taken ? ' · bought' : ' · skipped'}`;
  const prices = `Buy ${fmtPrice(r.entry)}, stop ${fmtPrice(r.stop)}`;
  if (r.mfeR >= 1) {
    return `<div class="activity-item"><span class="icon buy">✓</span><div>${r.mfeR >= 2 ? 'Right, rose 2x the risk' : 'Right, rose before the stop'}<small>${what}. ${prices}</small></div></div>`;
  }
  if (r.status === 'pending') {
    return `<div class="activity-item"><span class="icon skip">…</span><div>Still open<small>${what}. ${prices}</small></div></div>`;
  }
  const why = r.status === 'stopped' ? 'Wrong, hit the stop-loss first' : 'Wrong, ran out of time';
  return `<div class="activity-item"><span class="icon sell acc-miss">✗</span><div>${why}<small>${what}. ${prices}</small></div></div>`;
}

function renderAccuracy() {
  const a = state.accuracy;
  const badge = $('accuracyBadge');
  const body = $('accuracyBody');
  const one = a?.levels?.['1R'];
  if (!one || !one.overall.decided) {
    badge.className = 'pill';
    badge.textContent = a?.signals ? `${a.signals} waiting` : 'None yet';
    body.innerHTML = `<div class="muted">${a?.signals
      ? `${a.signals} buy signal${a.signals === 1 ? '' : 's'} noted, none decided yet. Each one counts once the price reaches its target or its stop-loss.`
      : 'No buy signals yet. Every setup the robot spots, bought or skipped, is checked here.'}</div>${ACC_EXPLAIN}`;
    return;
  }
  const o = one.overall;
  const rate = Math.round(o.hitRatePct);
  const tone = accTone(rate, 50);
  badge.className = `pill ${tone.cls}`;
  badge.textContent = `${rate}% right`;

  const two = a.levels['2R']?.overall;
  const rate2 = two?.decided ? Math.round(two.hitRatePct) : null;
  const tk = one.taken, sk = one.skipped;
  const since = a.since ? new Date(a.since).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : null;

  // Does a higher confidence score mean better odds? AUC 50 = no link.
  const auc = one.scoreAucPct;
  const scoreVerdict = auc == null ? null
    : auc >= 60 ? 'Yes. Signals with a higher score were right more often.'
    : auc > 40 ? 'Not really. The score has made little difference so far.'
    : 'No. So far, higher-score signals were right less often than low-score ones.';
  const buckets = one.byScore.filter((b) => b.decided);
  const scoreRows = buckets.map((b) => {
    const r = Math.round(b.hitRatePct);
    return `<div class="acc-score-row"><span class="acc-score-label">Score ${escapeHtml(b.bucket)}</span>
      ${accBar(r, 50, accTone(r, 50).cls)}
      <span class="acc-score-num">${r}%<small>${b.hits}/${b.decided}</small></span></div>`;
  }).join('');

  const recent = (a.recent || []).slice(0, 5).map(accRecentRow).join('');

  body.innerHTML = `
    <div class="acc-hero">
      <div class="big-number">${rate}%</div>
      <div><b>${tone.word}</b><small>${o.hits} of ${o.decided} buy signals were right${since ? ` since ${since}` : ''}. Needs more than 50% to make money.</small></div>
    </div>
    ${accBar(rate, 50, tone.cls)}
    <div class="acc-legend"><span>0%</span><span>Coin flip 50%</span><span>100%</span></div>
    ${o.decided < 30 ? '<div class="acc-note">Still a small sample, so treat this as an early read.</div>' : ''}
    <div class="mini-stats acc-stats">
      <div><b>${rate2 ?? '-'}${rate2 == null ? '' : '%'}</b>rose 2x the risk (needs 34%)</div>
      <div><b>${tk.decided ? Math.round(tk.hitRatePct) + '%' : '-'}</b>right when bought (${tk.decided})</div>
      <div><b>${sk.decided ? Math.round(sk.hitRatePct) + '%' : '-'}</b>right when skipped (${sk.decided})</div>
    </div>
    ${scoreRows ? `<div class="acc-section"><div class="acc-q">Does a higher confidence score help?</div>
      ${scoreVerdict ? `<div class="muted small">${scoreVerdict}</div>` : ''}
      <div class="acc-scores">${scoreRows}</div></div>` : ''}
    ${recent ? `<div class="acc-section"><div class="acc-q">Latest signals${a.pending ? ` <span class="muted small">(${a.pending} still open)</span>` : ''}</div><div class="activity">${recent}</div></div>` : ''}
    ${ACC_EXPLAIN}`;
}

// Paper-only daily breakout entry, recorded next to the live robot. Results
// are what each signal would have made with a 2x ATR stop and a fixed target.
function renderPaper() {
  const p = state.paper;
  const badge = $('paperBadge');
  const rules = p?.rules || [];
  const closed = rules.reduce((s, r) => s + r.closed, 0);
  const signals = rules.reduce((s, r) => s + r.signals, 0);
  if (!closed) {
    badge.className = 'pill';
    badge.textContent = signals ? `${signals} open` : 'Watching';
    $('paperMeta').textContent = 'Paper only, no trades placed. Records a signal when a coin closes above its 20- or 55-day high while BTC is above its 50-day average.'
      + (signals ? ` ${signals} signal${signals === 1 ? '' : 's'} still open.` : ' None yet.');
  } else {
    const totalR = Math.round(rules.reduce((s, r) => s + r.totalR, 0) * 100) / 100;
    badge.className = `pill ${totalR > 0 ? 'good' : totalR < 0 ? 'bad' : 'warn'}`;
    badge.textContent = `${totalR > 0 ? '+' : ''}${totalR}R`;
    $('paperMeta').textContent = `Paper only, no trades placed. ${closed} closed, ${signals - closed} open, after ${p.costPct}% costs.`;
  }
  $('paperRules').innerHTML = rules.map((r) =>
    `<div class="activity-item"><span class="icon">+${r.targetR}R</span><div>${escapeHtml(r.label)}<small>${r.closed ? `${r.closed} closed, ${r.winPct}% wins, avg ${r.avgR}R per trade` : 'no closed trades yet'}${r.open ? `, ${r.open} open` : ''}</small></div></div>`
  ).join('');
}

// Paper-only gap rebound (src/engine/paperGap.js): buys nothing, records what
// each signal would have made with its stop (max 15% loss) and +1.5R target.
// Written for someone who doesn't trade: plain words and rupiah up front, the
// R numbers and the exact rule only under "How it works".
const GAP_RISK_PCT = 0.5; // PROFILES.gap.riskPct in src/engine/config.js
const GAP_EXIT_TEXT = {
  target: 'reached its profit target',
  stop: 'hit its safety stop',
  maxloss: 'hit the 15% loss limit',
  time: 'sold after 7 days'
};
const fmtShortDate = (sec) => new Date(sec * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function gapTradeR(r, costPct) {
  if (r.exitPrice == null) return null;
  const risk = r.entry - r.stop;
  return risk > 0 ? (r.exitPrice - r.entry) / risk - (r.entry * costPct / 100) / risk : null;
}
function renderGap() {
  const g = state.gap;
  const badge = $('gapBadge');
  const costPct = g?.costPct ?? 0;
  const equity = state.portfolio?.equityIdr ?? state.portfolio?.balanceIdr ?? 20_000_000;
  const riskIdr = equity * GAP_RISK_PCT / 100;
  const money = (r) => `${r >= 0 ? '+' : '-'}${fmtIdrShort(Math.abs(r * riskIdr))}`;
  const robotOn = state.settings?.gapSleeve?.enabled !== false;
  const stats = $('gapStats');
  if (!g?.closed) {
    badge.className = 'pill';
    badge.textContent = g?.open ? `${g.open} in progress` : 'Waiting';
    $('gapMeta').textContent = g?.open
      ? `${g.open} practice trade${g.open === 1 ? ' is' : 's are'} in progress. Results show here once ${g.open === 1 ? 'it ends' : 'they end'}.`
      : 'No chances spotted yet. These only happen after a sharp crash, so weeks can pass without one.';
    stats.classList.add('hidden');
  } else {
    const wins = Math.round(g.closed * g.winPct / 100);
    const verdict = g.totalR > 0.05 ? 'good' : g.totalR < -0.05 ? 'bad' : 'warn';
    badge.className = `pill ${verdict}`;
    badge.textContent = verdict === 'good' ? 'Making money' : verdict === 'bad' ? 'Losing money' : 'About even';
    $('gapMeta').innerHTML = `${verdict === 'good' ? 'So far this works.' : verdict === 'bad' ? 'So far this loses.' : 'So far this breaks even.'} `
      + `With the robot's usual trade size, these ${g.closed} trades would have ${g.totalR >= 0 ? 'made' : 'lost'} <b class="${g.totalR >= 0 ? 'up' : 'down'}">${money(g.totalR).replace(/^[+-]/, '')}</b> after fees.`
      + (g.open ? ` ${g.open} more ${g.open === 1 ? 'is' : 'are'} still in progress.` : '');
    stats.innerHTML = `<div><b>${wins} of ${g.closed}</b>trades won</div>`
      + `<div><b class="${g.totalR >= 0 ? 'up' : 'down'}">${money(g.totalR)}</b>total result</div>`
      + `<div><b class="${g.avgR >= 0 ? 'up' : 'down'}">${money(g.avgR)}</b>per trade</div>`;
    stats.classList.remove('hidden');
  }
  $('gapTrades').innerHTML = (g?.recent || []).slice(0, 6).map((r) => {
    const coin = escapeHtml(base(r.symbol));
    if (r.status === 'open') {
      const now = r.lastPrice != null ? ((r.lastPrice / r.entry) - 1) * 100 : null;
      return `<div class="activity-item"><span class="icon">${coin}</span><div>In progress${now != null ? `, <span class="${now >= 0 ? 'up' : 'down'}">${fmtPct(now, 1)}</span> so far` : ''}`
        + `<small>Bought ${fmtShortDate(r.entryTime)} at ${fmtPrice(r.entry)}. Sells at ${fmtPrice(r.target)} for a profit or ${fmtPrice(r.exitStop)} to cap the loss.</small></div></div>`;
    }
    const tr = gapTradeR(r, costPct);
    const pct = ((r.exitPrice / r.entry) - 1) * 100 - costPct;
    const won = tr > 0;
    return `<div class="activity-item"><span class="icon ${won ? 'buy' : 'loss'}">${coin}</span><div><span class="${won ? 'up' : 'down'}">${won ? 'Won' : 'Lost'} ${tr != null ? money(tr) : ''}</span> <span class="muted small">(${fmtPct(pct, 1)})</span>`
      + `<small>Bought ${fmtShortDate(r.entryTime)}, ${GAP_EXIT_TEXT[r.status] || 'closed'}${r.exitTime ? ` on ${fmtShortDate(r.exitTime)}` : ''}.</small></div></div>`;
  }).join('');
  const detail = g?.closed
    ? `<p>Results in trading terms: ${g.closed} closed, ${g.winPct}% won, ${g.avgR > 0 ? '+' : ''}${g.avgR}R (${fmtPct(g.avgPct)}) per trade, ${g.totalR > 0 ? '+' : ''}${g.totalR}R in total, after ${costPct}% fees. "R" is the amount a trade risks; rupiah figures assume ${GAP_RISK_PCT}% of your ${fmtIdrShort(equity)} balance (${fmtIdrShort(riskIdr)}) at risk per trade.</p>`
    : '';
  $('gapHow').innerHTML = `<ol>
      <li><b>A crash on heavy selling.</b> A coin falls so fast on one day that it leaves a gap on the daily chart, on at least twice its normal trading volume.</li>
      <li><b>Wait for the bounce.</b> Within 10 days, while the price is still under that gap, the hourly chart turns back up (RSI recovers from under 30 and the price closes above its 20-hour average). That's the buy.</li>
      <li><b>Exit plan.</b> Sell at a profit of 1.5 times the amount risked, or at a safety stop just under the last 24 hours' low (never more than 15% down), or after 7 days, whichever comes first.</li>
    </ol>
    <p>The robot also places these trades for real on your paper account when "Gap rebound trades" is on in Settings (now <b>${robotOn ? 'on' : 'off'}</b>, ${GAP_RISK_PCT}% of the balance at risk each). This card keeps recording every chance either way.</p>
    ${detail}`;
}

document.querySelectorAll('#backtestMonthsRow button').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('#backtestMonthsRow button').forEach((b) => b.classList.toggle('active', b === btn));
  state.backtestMonths = Number(btn.dataset.months);
}));
$('runBacktestBtn').addEventListener('click', async () => {
  const btn = $('runBacktestBtn');
  btn.disabled = true;
  btn.textContent = 'Running, this takes up to a minute...';
  try {
    state.verdict = await api('/api/backtest/run', { method: 'POST', body: { months: state.backtestMonths } });
    renderVerdict();
  } catch (error) {
    $('verdictMeta').textContent = `Backtest failed: ${error.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run backtest';
  }
});

function bindOpeners(root) {
  root.querySelectorAll('[data-open]').forEach((el) => el.addEventListener('click', () => openCoin(el.dataset.open)));
}

// --- radar -----------------------------------------------------------------------
function renderRadar() {
  renderMarketList('crypto');
  if (Date.now() - marketState.crypto.loadedAt > 60_000) loadMarketList('crypto');
  const list = $('radarList');
  if (state.stageFilter === 'movers') { renderMovers(list); return; }
  const q = state.search.trim().toUpperCase();
  let coins = rankCoins(state.coins);
  if (q) coins = coins.filter((c) => c.symbol.includes(q));
  if (state.stageFilter !== 'all') coins = coins.filter((c) => stageOf(c) === state.stageFilter);
  if (!state.coins.length) { list.innerHTML = '<div class="empty">No coins scanned yet.</div>'; return; }
  if (!coins.length) { list.innerHTML = '<div class="empty">No coins match this filter.</div>'; return; }
  list.innerHTML = coins.map((coin, i) => {
    const h = headline(coin);
    const change = liveChange(coin);
    const stage = stageOf(coin);
    const when = h?.decisionAt && stage !== 'holding' && stage !== 'blocked' ? ` · decides in <span data-deadline="${h.decisionAt}">${fmtCountdown(h.decisionAt - Date.now())}</span>` : '';
    return `<div class="row enter" style="--i:${Math.min(i, 12)}" data-open="${coin.symbol}">
      <div class="coin-name"><span class="coin-dot">${escapeHtml(base(coin.symbol).slice(0, 4))}</span><div><b>${escapeHtml(base(coin.symbol))}</b><small>${escapeHtml(shortProfile(h))}</small></div></div>
      <div class="row-mid">
        <div class="row-tags">${stageChipHtml(stage)}${when ? `<span class="muted small">${when.replace(' · ', '')}</span>` : ''}</div>
        ${signalHtml(coinFacts(coin, h), { holdingHtml: triggerLine(coin, h) })}
      </div>
      <div class="row-right"><b data-price="${coin.symbol}">${fmtPrice(livePrice(coin))}</b><span class="change ${change >= 0 ? 'up' : 'down'}">${fmtPct(change)}</span></div>
    </div>`;
  }).join('');
  bindOpeners(list);
}

async function renderMovers(list) {
  list.innerHTML = '<div class="skeleton-card"></div>';
  try {
    const { movers, error } = await api('/api/movers');
    state.movers = movers || [];
    state.moversError = error;
  } catch (error) {
    state.moversError = error.message;
  }
  if (state.stageFilter !== 'movers') return;
  if (state.moversError) { list.innerHTML = `<div class="empty">Top movers unavailable: ${escapeHtml(state.moversError)}</div>`; return; }
  const watch = new Set(state.settings?.watchlist || []);
  list.innerHTML = state.movers.map((m, i) => `<div class="row enter" style="--i:${i}">
      <div class="coin-name"><span class="coin-dot">${escapeHtml(base(m.symbol).slice(0, 4))}</span><div><b>${escapeHtml(base(m.symbol))}</b><small>24h volume $${Math.round(m.quoteVolume / 1e6)}M</small></div></div>
      <div class="row-mid"><span class="muted">${watch.has(m.symbol) ? 'On your watchlist' : 'Not on your watchlist'}</span></div>
      <div class="row-right"><b>${fmtPrice(m.price)}</b><span class="change ${m.changePct >= 0 ? 'up' : 'down'}">${fmtPct(m.changePct)}</span>
      ${watch.has(m.symbol) ? '' : `<button class="link-btn" data-add="${m.symbol}">Add to watchlist</button>`}</div>
    </div>`).join('') || '<div class="empty">No movers right now.</div>';
  list.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', async () => {
    btn.disabled = true;
    await saveSettings({ watchlist: [...(state.settings?.watchlist || []), btn.dataset.add] }).catch((e) => toast('Could not add coin', e.message));
    btn.replaceWith(Object.assign(document.createElement('span'), { className: 'muted small', textContent: 'Added. It appears after the next check.' }));
  }));
}

document.querySelectorAll('#stageFilter .chip').forEach((chip) => chip.addEventListener('click', () => {
  state.stageFilter = chip.dataset.stage;
  document.querySelectorAll('#stageFilter .chip').forEach((c) => c.classList.toggle('active', c === chip));
  renderRadar();
}));
$('radarSearch').addEventListener('input', (e) => { state.search = e.target.value; renderRadar(); });
$('refreshBtn').addEventListener('click', async () => {
  const btn = $('refreshBtn');
  btn.disabled = true;
  try {
    const result = await api('/api/coins/refresh-all', { method: 'POST' });
    if (result.skipped === 'recent') toast('Already up to date', 'The engine checked less than a minute ago.');
    await Promise.all([loadCore(), loadPrices()]);
  } catch (error) {
    toast('Check failed', error.message);
  } finally {
    btn.disabled = false;
  }
});

// --- coin detail -------------------------------------------------------------------
function planFor(coin) {
  const p = coin?.prediction;
  if (!p) return null;
  if (p.exit) return p.exit;
  const keys = Object.keys(p.byProfile || {});
  if (!keys.length) return p.headline;
  if (!state.planProfile || !p.byProfile[state.planProfile]) state.planProfile = p.headline?.profile || keys[0];
  return p.byProfile[state.planProfile];
}

function renderCoin() {
  const coin = coinBySymbol(state.coinSymbol);
  $('coinSymbol').textContent = state.coinSymbol || '-';
  if (!coin) {
    // Not on the watchlist: show the all-coins scan card if there is one.
    const row = mk.cryptoRows?.[state.coinSymbol];
    ['planStepper', 'planHighlight', 'planBlockers', 'planChecklist', 'planTrade', 'planTabs'].forEach((id) => { $(id).innerHTML = ''; });
    $('watchlistStar').classList.toggle('active', (state.settings?.watchlist || []).includes(state.coinSymbol));
    if (row) {
      $('coinPrice').textContent = fmtPrice(row.price);
      $('coinChange').className = `change ${row.changePct >= 0 ? 'up' : 'down'}`;
      $('coinChange').textContent = `${fmtPct(row.changePct ?? 0)} 24h`;
      $('coinStage').className = `stage-chip ${row.stage}`;
      $('coinStage').textContent = STAGE_LABEL[row.stage];
      $('planSentence').textContent = 'Not on the robot\'s watchlist, so it won\'t be bought. Tap the star to add it.';
      $('planHighlight').innerHTML = signalHtml(rowFacts(row));
    } else {
      $('planSentence').textContent = 'Not on the watchlist yet. Tap the star to add it; it appears after the next engine check.';
    }
    return;
  }
  const price = livePrice(coin);
  const priceEl = $('coinPrice');
  priceEl.dataset.price = coin.symbol;
  priceEl.textContent = fmtPrice(price);
  const change = liveChange(coin);
  $('coinChange').className = `change ${change >= 0 ? 'up' : 'down'}`;
  $('coinChange').textContent = `${fmtPct(change)} today`;
  $('watchlistStar').classList.toggle('active', (state.settings?.watchlist || []).includes(coin.symbol));

  const plan = planFor(coin);
  const stage = plan?.stage || 'blocked';
  $('coinStage').className = `stage-chip ${stage}`;
  $('coinStage').textContent = STAGE_LABEL[stage];

  const profiles = Object.values(coin.prediction?.byProfile || {});
  $('planTabs').innerHTML = profiles.length > 1 ? `<div class="segmented small" role="group" aria-label="Strategy">${profiles.map((p) => `<button class="${p.profile === state.planProfile ? 'active' : ''}" data-profile="${p.profile}">${escapeHtml(shortProfile(p))}</button>`).join('')}</div>` : '';
  $('planTabs').querySelectorAll('[data-profile]').forEach((b) => b.addEventListener('click', () => { state.planProfile = b.dataset.profile; state.chartTf = null; renderCoin(); loadChart().catch(console.error); }));

  if (stage === 'holding') renderExitPlan(coin, plan);
  else renderEntryPlan(coin, plan);

  renderDetails(coin);
  renderActionBar(coin, plan);
  if (state.chartCandles.length) drawChart();
  tickClock();
}

function stepperHtml(plan) {
  const ok = (k) => plan.conditions.find((c) => c.key === k)?.ok || plan.conditions.find((c) => c.key === k)?.na;
  const steps = plan.entry === 'breakout' ? [
    { label: 'BTC trend', done: ['btcRegime', 'tradeable'].every(ok) },
    { label: 'Near the high', done: plan.stage === 'setting-up' || plan.stage === 'ready' },
    { label: 'Breakout', done: ok('breakout') },
    { label: 'Buy', done: false }
  ] : [
    { label: 'Trend', done: ['htfTrend', 'btcGate', 'tradeable', 'tfTrend'].every(ok) },
    { label: 'Pullback', done: ok('pullback') },
    { label: 'Reclaim', done: ok('reclaim') && ok('noChase') },
    { label: 'Buy', done: false }
  ];
  let currentSet = false;
  return steps.map((s) => {
    let cls = s.done ? 'done' : '';
    if (!s.done && !currentSet) { cls = 'current'; currentSet = true; }
    return `<li class="${cls}">${s.label}</li>`;
  }).join('');
}

function renderEntryPlan(coin, plan) {
  if (!plan) { $('planSentence').textContent = 'Not enough data yet.'; return; }
  const sentence = plan.profile === headline(coin)?.profile ? coin.prediction.sentence : null;
  $('planSentence').textContent = sentence || triggerLine(coin, plan).replace(/<[^>]+>/g, '');
  $('planStepper').innerHTML = stepperHtml(plan);
  const period = periodOf(plan);
  const lh = plan.liveHold;
  const highlight = lh && (plan.stage === 'setting-up' || plan.stage === 'ready')
    ? `<div><div class="muted">${plan.stage === 'ready' ? 'Above the breakout level, buys if it stays above' : `Buy trigger: ${lh.hours ? `hold above for ${lh.hours}h` : 'trade above'}`}</div><div class="big-number">${fmtPrice(plan.trigger.price)}</div>
       <div class="muted" data-dist="${coin.symbol}" data-trigger="${plan.trigger.price}">${distanceText(plan.trigger.price, livePrice(coin))}</div></div>`
    : plan.stage === 'setting-up' || plan.stage === 'ready'
    ? `<div><div class="muted">${plan.stage === 'ready' ? 'Buys at the candle close if it holds' : 'Buy trigger: close above'}</div><div class="big-number">${fmtPrice(plan.stage === 'ready' ? (plan.plan?.entryPrice ?? plan.trigger.livePrice) : plan.trigger.price)}</div>
       <div class="muted" data-dist="${coin.symbol}" data-trigger="${plan.trigger.price}">${distanceText(plan.trigger.price, livePrice(coin))}</div></div>`
    : `<div><div class="muted">Next check</div><div class="big-number">${escapeHtml(plan.decisionLabel)}</div><div class="muted">${plan.stage !== 'watching' ? 'On hold until the market trend turns up.' : plan.entry === 'breakout' ? (lh ? `Waiting for live price to ${lh.hours ? `hold above ${fmtPrice(plan.trigger.price)} for ${lh.hours}h` : `trade above ${fmtPrice(plan.trigger.price)}`}.` : `Waiting for a close above ${fmtPrice(plan.trigger.price)}.`) : 'Waiting for a pullback to the EMA20.'}</div></div>`;
  $('planHighlight').innerHTML = `
    <svg class="ring" viewBox="0 0 44 44" aria-hidden="true"><circle class="ring-track" cx="22" cy="22" r="19"/><circle class="ring-fill ${plan.stage === 'ready' ? 'bull' : 'signal'}" data-deadline="${plan.decisionAt}" data-period="${period}" cx="22" cy="22" r="19"/></svg>
    ${highlight}
    <div class="plan-countdown"><div class="muted">${lh ? (lh.buyAt ? 'Buys in' : 'Next live check in') : `${TF_LABEL[plan.timeframe]} candle closes in`}</div><div class="big-number" data-deadline="${plan.decisionAt}">${fmtCountdown(plan.decisionAt - Date.now())}</div><div class="muted small">${escapeHtml(plan.decisionLabel)}, robot acts within ~5-15 min</div></div>`;
  $('planBlockers').innerHTML = plan.blockers?.length && plan.stage !== 'blocked'
    ? `<div class="blockers">${plan.blockers.map((b) => `<div>${escapeHtml(b)}</div>`).join('')}</div>` : '';
  $('planChecklist').innerHTML = plan.conditions.map((c) => `<div class="check ${c.na ? '' : c.ok ? 'ok' : 'fail'}">
      <span class="mark">${c.na ? '-' : c.ok ? '&#10003;' : '&#10007;'}</span>
      <div>${escapeHtml(c.label)}<small>${escapeHtml(c.detail)}</small></div></div>`).join('')
    + (plan.pullbackValidFor > 0 && plan.stage !== 'blocked' ? `<div class="muted small" style="margin-top:8px">The pullback still counts for the next ${plan.pullbackValidFor} candle${plan.pullbackValidFor === 1 ? '' : 's'}.</div>` : '');
  $('planTrade').innerHTML = plan.plan ? `
    <div class="kv"><span>Expected entry</span><b>${fmtPrice(plan.plan.entryPrice)}</b></div>
    <div class="kv"><span>Stop-loss</span><b>${fmtPrice(plan.plan.stopPrice)}</b> <span>${plan.plan.stopDistancePct}% below entry</span></div>
    <div class="kv"><span>Position size</span><b>${fmtIdr(plan.plan.positionIdr)}</b></div>
    <div class="kv"><span>Money at risk</span><b>${fmtIdr(plan.plan.riskIdr)}</b></div>` : '';
}

function renderExitPlan(coin, exit) {
  const pos = state.portfolio?.positions?.[coin.symbol];
  $('planSentence').textContent = coin.prediction.sentence;
  $('planStepper').innerHTML = exit.profile === 'breakout'
    ? '<li class="done">BTC trend</li><li class="done">Near the high</li><li class="done">Breakout</li><li class="done">Bought</li>'
    : '<li class="done">Trend</li><li class="done">Pullback</li><li class="done">Reclaim</li><li class="done">Bought</li>';
  const pnl = pos?.unrealizedProfitIdr ?? 0;
  $('planHighlight').innerHTML = `
    <div><div class="muted">Open result</div><div class="big-number ${pnl >= 0 ? 'up' : 'down'}">${pnl >= 0 ? '+' : ''}${fmtIdr(pnl)}</div><div class="muted">${exit.rNow != null ? `${exit.rNow >= 0 ? '+' : ''}${exit.rNow}R` : ''}</div></div>
    ${exit.nextCheckAt ? `<div class="plan-countdown"><div class="muted">Next stop check in</div><div class="big-number" data-deadline="${exit.nextCheckAt}">${fmtCountdown(exit.nextCheckAt - Date.now())}</div><div class="muted small">${escapeHtml(exit.nextCheckLabel || '')}</div></div>` : ''}`;
  $('planBlockers').innerHTML = '';
  $('planChecklist').innerHTML = `<div style="margin-bottom:12px">${exitBarHtml(exit)}</div>`;
  $('planTrade').innerHTML = `
    <div class="kv"><span>Entry</span><b>${fmtPrice(exit.entryPrice)}</b></div>
    ${scaleInRows(exit)}
    ${exit.targetPrice ? `<div class="kv"><span>Take profit at</span><b>${fmtPrice(exit.targetPrice)}</b></div>` : ''}
    ${exit.breakevenArmPrice || !exit.targetPrice ? `<div class="kv"><span>Breakeven arms at</span><b>${exit.breakevenArmPrice ? fmtPrice(exit.breakevenArmPrice) : 'Already armed'}</b></div>` : ''}
    <div class="kv"><span>Time stop</span><b>${exit.timeStopAt ? escapeHtml(fmtClock(exit.timeStopAt)) : 'Not active'}</b></div>`;
}

// The scale-in at the stop (default rule): at the first stop the robot buys
// 0.5x more instead of selling, then the stop moves to where the whole trade
// loses 1.5R.
function scaleInRows(exit) {
  const si = exit.scaleIn;
  const stopRow = (label) => `<div class="kv"><span>${label}</span><b>${fmtPrice(exit.stopPrice)}</b> <span>${exit.distanceToStopPct}% away</span></div>`;
  if (!si) return stopRow(`Stop (${escapeHtml(exit.stopKind)})`);
  const size = `+${si.addFrac}x = ${+Number(si.addQuantity).toPrecision(6)} ${escapeHtml(base(state.coinSymbol))}${si.addSpendIdr ? `, about ${fmtIdrShort(si.addSpendIdr)}` : ''}`;
  if (si.triggered) {
    return `<div class="kv"><span>Buy more</span><b class="up">Done</b> <span>${size}</span></div>
    ${stopRow(`Final stop (whole trade -${si.capR}R)`)}`;
  }
  return `<div class="kv"><span>Buy more at</span><b class="add-label">${fmtPrice(si.price)}</b> <span>${exit.distanceToStopPct}% away · instead of selling</span></div>
    <div class="kv"><span>Buy-more size</span><b>${size}</b></div>
    <div class="kv"><span>Stop after buying more</span><b>${si.newStop ? fmtPrice(si.newStop) : '-'}</b> <span>whole trade loses at most ${si.capR}R</span></div>
    <div class="kv"><span>Buy more status</span><b>Waiting</b> <span>not triggered yet</span></div>`;
}

function renderDetails(coin) {
  $('summaryText').textContent = coin.summary?.text || '-';
  const l = coin.latest || {};
  const cells = [
    ['Daily RSI14', l.rsi14?.toFixed?.(1)], ['Daily ADX14', l.adx14?.toFixed?.(1)], ['Daily ATR', l.atrPct != null ? `${l.atrPct.toFixed(2)}%` : null],
    ['Daily EMA20', fmtPrice(l.ema20)], ['Daily EMA50', fmtPrice(l.ema50)], ['Setup score', coin.entryOrExit?.confidencePct != null ? `${coin.entryOrExit.confidencePct}` : null]
  ];
  $('indicatorGrid').innerHTML = cells.map(([k, v]) => `<div class="kv"><span>${k}</span><b>${escapeHtml(v ?? '-')}</b></div>`).join('');
  const s = state.chartStructure;
  const sr = s?.supportResistance || {};
  $('structureGrid').innerHTML = s ? [
    ['Structure', s.signal?.type && s.signal.type !== 'None' ? `${s.signal.type} ${s.signal.direction}` : s.trend || '-'],
    ['Nearest support', sr.support?.[0] ? fmtPrice(sr.support[0].price) : '-'],
    ['Nearest resistance', sr.resistance?.[0] ? fmtPrice(sr.resistance[0].price) : '-']
  ].map(([k, v]) => `<div class="kv"><span>${k}</span><b>${escapeHtml(v)}</b></div>`).join('') : '';
}

function renderActionBar(coin, plan) {
  const pos = state.portfolio?.positions?.[coin.symbol];
  $('buyBtn').disabled = Boolean(pos);
  $('sellBtn').disabled = !pos;
  $('positionDetail').textContent = pos
    ? `Holding ${Number(pos.quantity).toPrecision(6)} ${base(coin.symbol)} since ${new Date(pos.openedAt).toLocaleString()}.`
    : 'Manual trades use the same stop-loss and risk sizing as the robot.';
}

$('watchlistStar').addEventListener('click', async () => {
  const symbol = state.coinSymbol;
  const list = state.settings?.watchlist || [];
  const next = list.includes(symbol) ? list.filter((s) => s !== symbol) : [...list, symbol];
  await saveSettings({ watchlist: next }).catch((e) => toast('Could not update watchlist', e.message));
  renderCoin();
});
$('buyBtn').addEventListener('click', () => manualTrade('BUY'));
$('sellBtn').addEventListener('click', () => manualTrade('SELL'));

async function manualTrade(action) {
  const symbol = state.coinSymbol;
  if (!confirm(`Place a paper ${action} on ${base(symbol)}? This uses paper money only.`)) return;
  const btn = action === 'BUY' ? $('buyBtn') : $('sellBtn');
  btn.disabled = true;
  try {
    await api(`/api/coins/${symbol}/trade`, { method: 'POST', body: { action } });
    toast(`Paper ${action.toLowerCase()} placed`, `${base(symbol)} ${action === 'BUY' ? 'bought' : 'sold'}.`);
    await Promise.all([loadCore(), loadNotifications()]);
  } catch (error) {
    toast(`${action} failed`, error.message);
  } finally {
    renderCoin();
  }
}

// --- chart ------------------------------------------------------------------------
async function loadChart() {
  const coin = coinBySymbol(state.coinSymbol);
  const plan = planFor(coin);
  if (!state.chartTf) state.chartTf = plan?.timeframe || '4h';
  renderTfRow();
  const res = await api(`/api/coins/${state.coinSymbol}/candles?tf=${state.chartTf}`);
  state.chartCandles = res.candles || [];
  state.chartStructure = res.structure;
  state.chartHighlight = null;
  $('chartDetail').textContent = 'Tap a candle to inspect it';
  drawChart();
  if (coin) renderDetails(coin);
}

function renderTfRow() {
  $('tfRow').innerHTML = ['15m', '1h', '4h', '1d'].map((tf) => `<button class="${tf === state.chartTf ? 'active' : ''}" data-tf="${tf}">${TF_LABEL[tf]}</button>`).join('');
  $('tfRow').querySelectorAll('[data-tf]').forEach((b) => b.addEventListener('click', () => { state.chartTf = b.dataset.tf; loadChart().catch(console.error); }));
}

const CHART = { up: '#1A8F5A', down: '#D1433F', ema20: '#1F6FEB', ema50: '#9A988F', grid: '#EEEDE8', text: '#6B6A64', signal: '#C98A10', signalSoft: 'rgba(201,138,16,0.10)', stop: '#D1433F', entry: '#6B6A64' };

// Chart colors follow the theme (CSS tokens in styles.css).
function themeColors() {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  return {
    up: v('--bull'), down: v('--bear'), ema20: v('--accent'), ema50: v('--chart-ema50'), grid: v('--chart-grid'), text: v('--chart-text'),
    signal: v('--signal'), stop: v('--bear'), entry: v('--chart-text'), cross: v('--chart-cross'), labelOn: v('--chart-label-on')
  };
}

function drawChart() {
  Object.assign(CHART, themeColors());
  const canvas = $('coinChart');
  const candles = state.chartCandles;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width, h = rect.height;
  ctx.clearRect(0, 0, w, h);
  if (!candles.length) return;

  const coin = coinBySymbol(state.coinSymbol);
  const plan = planFor(coin);
  const sameTf = plan && plan.timeframe === state.chartTf;
  ctx.font = '600 11px Inter, sans-serif';
  const widest = Math.max(...[...candles.map((c) => c.high), ...candles.map((c) => c.low)].map((p) => ctx.measureText(fmtPrice(p)).width));
  const pad = { l: 8, r: Math.ceil(widest) + 16, t: 12, b: 22 };
  const levels = [];
  if (sameTf && plan.stage !== 'holding' && ['setting-up', 'ready'].includes(plan.stage)) {
    levels.push({ price: plan.trigger.price, color: CHART.signal, dash: [6, 4], label: `Buy trigger ${fmtPrice(plan.trigger.price)}`, below: false });
    if (plan.plan?.stopPrice) levels.push({ price: plan.plan.stopPrice, color: CHART.stop, dash: [2, 4], label: `Planned stop ${fmtPrice(plan.plan.stopPrice)}`, below: true });
  }
  if (plan?.stage === 'holding') {
    levels.push({ price: plan.entryPrice, color: CHART.entry, dash: [], label: `Entry ${fmtPrice(plan.entryPrice)}`, below: false });
    const si = plan.scaleIn && !plan.scaleIn.triggered ? plan.scaleIn : null;
    if (si) {
      levels.push({ price: si.price, color: CHART.signal, dash: [6, 4], label: `Buy more ${fmtPrice(si.price)}`, below: true });
      if (si.newStop) levels.push({ price: si.newStop, color: CHART.stop, dash: [6, 4], label: `Stop ${fmtPrice(si.newStop)}`, below: true });
    } else {
      levels.push({ price: plan.stopPrice, color: CHART.stop, dash: [6, 4], label: `Stop ${fmtPrice(plan.stopPrice)}`, below: true });
    }
    if (plan.breakevenArmPrice) levels.push({ price: plan.breakevenArmPrice, color: CHART.signal, dash: [2, 4], label: `Breakeven at ${fmtPrice(plan.breakevenArmPrice)}`, below: false });
  }

  let min = Math.min(...candles.map((c) => c.low)), max = Math.max(...candles.map((c) => c.high));
  for (const l of levels) { min = Math.min(min, l.price); max = Math.max(max, l.price); }
  const span = (max - min) || max * 0.01;
  min -= span * 0.04; max += span * 0.04;
  const plotW = w - pad.l - pad.r, plotH = h - pad.t - pad.b;
  const x = (i) => pad.l + (candles.length === 1 ? plotW / 2 : (i / (candles.length - 1)) * plotW);
  const y = (p) => pad.t + (1 - (p - min) / (max - min)) * plotH;
  const step = plotW / Math.max(1, candles.length - 1);

  ctx.strokeStyle = CHART.grid; ctx.lineWidth = 1; ctx.fillStyle = CHART.text; ctx.font = '11px Inter, sans-serif'; ctx.textAlign = 'left';
  for (let k = 0; k <= 4; k += 1) {
    const p = min + ((max - min) * k) / 4;
    ctx.beginPath(); ctx.moveTo(pad.l, y(p)); ctx.lineTo(w - pad.r, y(p)); ctx.stroke();
    ctx.fillText(fmtPrice(p), w - pad.r + 6, y(p) + 4);
  }

  const legend = [];
  if (sameTf && plan.stage !== 'holding' && plan.stage !== 'blocked' && candles.length > 6) {
    const a = x(candles.length - 6) - step / 2, b = x(candles.length - 2) + step / 2;
    ctx.fillStyle = CHART.signalSoft;
    ctx.fillRect(a, pad.t, b - a, plotH);
    legend.push('<span><i class="box" style="background:rgba(201,138,16,0.25)"></i>5-candle pullback window</span>');
  }

  const bodyW = Math.max(1, Math.min(step * 0.62, 10));
  candles.forEach((c, i) => {
    const col = c.close >= c.open ? CHART.up : CHART.down;
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x(i), y(c.high)); ctx.lineTo(x(i), y(c.low)); ctx.stroke();
    const top = y(Math.max(c.open, c.close));
    ctx.fillRect(x(i) - bodyW / 2, top, bodyW, Math.max(1, y(Math.min(c.open, c.close)) - top));
  });
  if (candles.length > 1) {
    const i = candles.length - 1;
    ctx.globalAlpha = 0.25; ctx.fillStyle = CHART.text;
    ctx.fillRect(x(i) - step / 2, pad.t, step, plotH);
    ctx.globalAlpha = 1;
  }

  const line = (key, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.beginPath();
    let started = false;
    candles.forEach((c, i) => {
      if (!Number.isFinite(c[key])) { started = false; return; }
      if (!started) { ctx.moveTo(x(i), y(c[key])); started = true; } else ctx.lineTo(x(i), y(c[key]));
    });
    ctx.stroke();
  };
  line('ema50', CHART.ema50);
  line('ema20', CHART.ema20);
  legend.unshift(`<span><i style="border-color:${CHART.ema20}"></i>EMA20</span>`, `<span><i style="border-color:${CHART.ema50}"></i>EMA50</span>`);

  for (const l of levels) {
    ctx.strokeStyle = l.color; ctx.setLineDash(l.dash); ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(pad.l, y(l.price)); ctx.lineTo(w - pad.r, y(l.price)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = l.color; ctx.textAlign = 'left'; ctx.font = '600 11px Inter, sans-serif';
    ctx.fillText(l.label, pad.l + 4, y(l.price) + (l.below ? 14 : -5));
    legend.push(`<span><i class="${l.dash.length ? 'dash' : ''}" style="border-color:${l.color}"></i>${escapeHtml(l.label.split(' ').slice(0, -1).join(' '))}</span>`);
  }

  const last = candles.at(-1);
  ctx.fillStyle = last.close >= last.open ? CHART.up : CHART.down;
  ctx.fillRect(w - pad.r + 2, y(last.close) - 9, pad.r - 4, 18);
  ctx.fillStyle = CHART.labelOn; ctx.font = '600 11px Inter, sans-serif';
  ctx.fillText(fmtPrice(last.close), w - pad.r + 6, y(last.close) + 4);

  ctx.fillStyle = CHART.text; ctx.font = '11px Inter, sans-serif';
  ctx.textAlign = 'left'; ctx.fillText(shortDate(candles[0]), pad.l, h - 6);
  ctx.textAlign = 'right'; ctx.fillText(shortDate(last), w - pad.r, h - 6);

  if (state.chartHighlight != null && candles[state.chartHighlight]) {
    const i = state.chartHighlight;
    ctx.strokeStyle = CHART.cross; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x(i), pad.t); ctx.lineTo(x(i), pad.t + plotH); ctx.stroke();
    ctx.setLineDash([]);
  }
  if (!sameTf && plan && plan.stage !== 'holding') legend.push(`<span class="muted">Switch to ${TF_LABEL[plan.timeframe]} to see the buy trigger</span>`);
  $('chartLegend').innerHTML = legend.join('');
}

function shortDate(c) {
  const d = new Date(c.time * 1000);
  return state.chartTf === '1d' ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

$('coinChart').addEventListener('click', (event) => {
  const candles = state.chartCandles;
  if (!candles.length) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const plotW = rect.width - 8 - 64;
  const i = Math.max(0, Math.min(candles.length - 1, Math.round(((event.clientX - rect.left - 8) / plotW) * (candles.length - 1))));
  state.chartHighlight = i;
  drawChart();
  const c = candles[i];
  $('chartDetail').textContent = `${shortDate(c)} · O ${fmtPrice(c.open)} H ${fmtPrice(c.high)} L ${fmtPrice(c.low)} C ${fmtPrice(c.close)}`;
});
let resizeTimer = null;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.view === 'coin') drawChart(); }, 120); });

// --- settings ----------------------------------------------------------------------
async function saveSettings(patch) {
  state.settings = await api('/api/settings', { method: 'POST', body: patch });
  return state.settings;
}

function note(id, text, cls = '') {
  const el = $(id);
  el.className = `form-note ${cls}`;
  el.textContent = text;
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  $('autoTradeToggle').checked = s.autoTrade.enabled;
  $('gapSleeveToggle').checked = s.gapSleeve?.enabled !== false;
  renderAutopilot();
  $('setRiskPerTrade').value = s.riskPerTradePct;
  $('setMaxPositions').value = s.maxOpenPositions;
  $('setPortfolioRisk').value = s.maxPortfolioRiskPct;
  $('setDailyLoss').value = s.dailyLossLimitPct;
  $('setLossStreak').value = s.maxConsecutiveLosses;

  $('settingsWatchlist').innerHTML = s.watchlist.map((sym) => `<span class="tag">${escapeHtml(base(sym))}<button data-remove="${sym}" aria-label="Remove ${escapeHtml(sym)}">&times;</button></span>`).join('');
  $('settingsWatchlist').querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', async () => {
    try { await saveSettings({ watchlist: s.watchlist.filter((x) => x !== b.dataset.remove) }); renderSettings(); note('watchlistNote', 'Removed.', 'good'); }
    catch (e) { note('watchlistNote', e.message, 'bad'); }
  }));

  $('telegramToggle').checked = s.telegram.enabled;
  loadBroker();
  note('telegramStatus', s.telegram.configured ? 'Bot token and chat ID are saved.' : 'Not configured yet.');
  $('setInitialBalance').value = s.initialBalanceIdr;
  $('setUsdIdr').value = s.usdIdrRate;
  $('setAllocation').value = s.tradeAllocationPct;
  $('setCost').value = s.roundTripCostPct;
  $('setSlippage').value = s.slippagePct;
  $('setMinVolume').value = s.minTradeQuoteVolumeUsdt;
  $('setBinanceUrl').value = s.binanceBaseUrl;
  renderIdxSettings();
}

// What the autopilot (src/engine/autopilot.js) chose on the last engine check
// and why, from the paper test results. Read-only: there is nothing to switch.
function renderAutopilot() {
  const a = state.status?.autopilot;
  const panel = $('autopilotPanel');
  if (!a) {
    panel.innerHTML = '<div class="muted">The autopilot picks the strategy on the next engine check.</div>';
    return;
  }
  const r = (v) => (v == null ? '-' : `${v >= 0 ? '+' : ''}${v}R`);
  const regime = a.regime?.known
    ? `<span class="pill ${a.regime.btcAboveSma ? 'good' : 'warn'}">${a.regime.btcAboveSma ? `BTC above its ${a.regime.smaDays || 50}-day average` : `BTC below its ${a.regime.smaDays || 50}-day average: no new buys`}</span>`
    : '<span class="pill">BTC trend not known yet</span>';
  const rows = a.candidates.map((c) => {
    const [cls, word] = AUTOPILOT_STATUS[c.status] || ['', c.status];
    const active = c.profile === a.chosen && !a.paused;
    const measured = c.closed
      ? `Paper test, last ${c.closed} closed: ${r(c.avgR)} a trade after costs, ${Math.round(c.winPct)}% winners.`
      : 'No closed paper trades yet.';
    return `<div class="strategy-row"><span><b>${escapeHtml(c.label)}</b><small>${escapeHtml(STRATEGY_NOTES[c.profile] || '')} ${escapeHtml(measured)} Research: ${escapeHtml(c.research)}.</small></span>
      <span class="strategy-badges">${active ? '<span class="pill pill-soft">Trading</span>' : ''}<span class="pill ${cls}">${word}</span></span></div>`;
  }).join('');
  const changes = (a.changes || []).slice(0, 5).map((ch) => `<li>${escapeHtml(fmtClock(Date.parse(ch.at)))}: ${ch.paused ? 'paused new buys' : escapeHtml(PROFILE_SHORT[ch.chosen] || ch.chosen)} (${escapeHtml(ch.why)})</li>`).join('');
  panel.innerHTML = `
    <div class="muted">${escapeHtml(a.summary)}</div>
    <div>${regime}</div>
    ${rows}
    <small class="muted">Not traded: 4h and daily pullbacks and scalping, which lost money on the research test period. A strategy is benched when its last ${a.params?.window ?? 20} paper trades average ${a.params?.benchBelowR ?? -0.15}R or worse, and comes back when they recover.</small>
    ${changes ? `<details><summary class="muted">Recent changes</summary><ul class="muted">${changes}</ul></details>` : ''}`;
}

$('resetData').addEventListener('click', async () => {
  if ($('resetConfirm').value.trim() !== 'RESET') { note('resetNote', 'Type RESET to confirm.', 'bad'); return; }
  try {
    await api('/api/admin/reset', { method: 'POST', body: { scope: $('resetScope').value } });
    $('resetConfirm').value = '';
    note('resetNote', 'Reset done. The robot starts fresh on its next check.', 'good');
    loadCore();
  } catch (e) { note('resetNote', e.message, 'bad'); }
});
$('gapSleeveToggle').addEventListener('change', async (e) => {
  try { await saveSettings({ gapSleeve: { enabled: e.target.checked } }); note('tradingNote', e.target.checked ? 'Gap rebound trades are on.' : 'Gap rebound trades are off. The paper test keeps recording them.', 'good'); loadCore(); }
  catch (error) { e.target.checked = !e.target.checked; note('tradingNote', error.message, 'bad'); }
});
$('autoTradeToggle').addEventListener('change', async (e) => {
  try { await saveSettings({ autoTrade: { enabled: e.target.checked } }); note('tradingNote', e.target.checked ? 'Auto-trading is on.' : 'Auto-trading is off. The robot only watches.', 'good'); loadCore(); }
  catch (err) { e.target.checked = !e.target.checked; note('tradingNote', err.message, 'bad'); }
});
$('saveTrading').addEventListener('click', async () => {
  try {
    await saveSettings({
      riskPerTradePct: Number($('setRiskPerTrade').value),
      maxOpenPositions: Number($('setMaxPositions').value),
      maxPortfolioRiskPct: Number($('setPortfolioRisk').value),
      dailyLossLimitPct: Number($('setDailyLoss').value),
      maxConsecutiveLosses: Number($('setLossStreak').value)
    });
    renderSettings();
    note('tradingNote', 'Saved. Takes effect on the next engine check.', 'good');
  } catch (e) { note('tradingNote', e.message, 'bad'); }
});
$('addSymbolBtn').addEventListener('click', async () => {
  const raw = $('addSymbolInput').value.trim().toUpperCase();
  const symbol = raw.endsWith('USDT') ? raw : `${raw}USDT`;
  if (!/^[A-Z0-9]{1,17}USDT$/.test(symbol)) { note('watchlistNote', 'Enter a Binance USDT pair, like DOGEUSDT.', 'bad'); return; }
  if (state.settings.watchlist.includes(symbol)) { note('watchlistNote', `${symbol} is already on the watchlist.`); return; }
  try {
    const next = await saveSettings({ watchlist: [...state.settings.watchlist, symbol] });
    $('addSymbolInput').value = '';
    renderSettings();
    note('watchlistNote', next.watchlist.includes(symbol) ? `${symbol} added. It appears after the next check.` : `${symbol} isn't allowed.`, next.watchlist.includes(symbol) ? 'good' : 'bad');
  } catch (e) { note('watchlistNote', e.message, 'bad'); }
});
$('addSymbolInput').addEventListener('input', () => note('watchlistNote', ''));
$('telegramToggle').addEventListener('change', async (e) => {
  try { await saveSettings({ telegram: { enabled: e.target.checked } }); renderSettings(); }
  catch (err) { e.target.checked = !e.target.checked; note('telegramStatus', err.message, 'bad'); }
});
$('saveTelegram').addEventListener('click', async () => {
  const telegram = {};
  if ($('telegramToken').value.trim()) telegram.botToken = $('telegramToken').value.trim();
  if ($('telegramChat').value.trim()) telegram.chatId = $('telegramChat').value.trim();
  if (!Object.keys(telegram).length) { note('telegramStatus', 'Enter a bot token or chat ID to save.', 'bad'); return; }
  try { await saveSettings({ telegram }); $('telegramToken').value = ''; $('telegramChat').value = ''; renderSettings(); note('telegramStatus', 'Saved.', 'good'); }
  catch (e) { note('telegramStatus', e.message, 'bad'); }
});
$('testTelegram').addEventListener('click', async () => {
  try { await api('/api/telegram/test', { method: 'POST' }); note('telegramStatus', 'Test message sent.', 'good'); }
  catch (e) { note('telegramStatus', e.message, 'bad'); }
});
// ---------- real trading (src/brokers/execution.js) ----------
async function loadBroker() {
  try {
    const b = await api('/api/broker/status');
    const c = b.crypto;
    const venue = c.venue === 'ajaib' ? 'Ajaib Coin' : 'Binance';
    const where = c.mode === 'paper' ? 'Paper only: the server is not set up for real trading (see docs/LIVE-TRADING.md).'
      : !c.hasKeys ? `Server is set to ${venue} ${c.network}, but the API keys are missing.`
        : `${venue} ${c.network === 'live' ? 'LIVE (real money)' : 'testnet (fake money)'}, max ${Number(c.maxOrder).toLocaleString()} ${c.quote} per order${c.armed ? `, copying buys since ${new Date(c.armedSince).toLocaleString()}` : ', buys switched off'}.`;
    $('brokerSummary').textContent = `${where} ${c.openPositions.length ? `Real coins held: ${c.openPositions.map((p) => p.symbol.replace('USDT', '')).join(', ')}.` : ''}`;
    $('brokerCryptoLabel').textContent = `Copy crypto buys to ${c.venue === 'ajaib' ? 'Ajaib' : 'Binance'}`;
    $('brokerCryptoToggle').checked = c.enabled;
    $('brokerCryptoToggle').disabled = c.mode === 'paper' || !c.hasKeys;
    $('brokerIdxToggle').checked = b.idx.tickets;
    $('brokerLog').innerHTML = b.log.slice(0, 8).map((l) => `<li>${new Date(l.at).toLocaleString()} · ${l.market} ${l.kind} ${l.symbol || ''} ${l.amount != null ? `${Number(l.amount).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${l.quote || ''}` : l.lots != null ? `${l.lots} lot` : ''} ${l.message ? `(${escapeHtml(l.message)})` : ''}</li>`).join('');
  } catch (e) { $('brokerSummary').textContent = `Could not read the real-trading status: ${e.message}`; }
}
$('brokerCryptoToggle').addEventListener('change', async (e) => {
  try { await saveSettings({ liveTrading: { cryptoEnabled: e.target.checked } }); note('brokerNote', e.target.checked ? 'On. Only robot buys from now on are copied.' : 'Off. No new real buys.', 'good'); loadBroker(); }
  catch (err) { e.target.checked = !e.target.checked; note('brokerNote', err.message, 'bad'); }
});
$('brokerIdxToggle').addEventListener('change', async (e) => {
  try { await saveSettings({ liveTrading: { idxTickets: e.target.checked } }); note('brokerNote', e.target.checked ? 'On. New IDX buys and sells arrive as notifications.' : 'Off.', 'good'); loadBroker(); }
  catch (err) { e.target.checked = !e.target.checked; note('brokerNote', err.message, 'bad'); }
});
$('brokerTest').addEventListener('click', async () => {
  note('brokerNote', 'Testing...');
  try { const r = await api('/api/broker/test', { method: 'POST' }); note('brokerNote', r.message, 'good'); }
  catch (e) { note('brokerNote', e.message, 'bad'); }
});
$('saveAdvanced').addEventListener('click', async () => {
  try {
    await saveSettings({
      initialBalanceIdr: Number($('setInitialBalance').value),
      usdIdrRate: Number($('setUsdIdr').value),
      tradeAllocationPct: Number($('setAllocation').value),
      roundTripCostPct: Number($('setCost').value),
      slippagePct: Number($('setSlippage').value),
      minTradeQuoteVolumeUsdt: Number($('setMinVolume').value),
      binanceBaseUrl: $('setBinanceUrl').value.trim()
    });
    renderSettings();
    note('advancedNote', 'Saved. Takes effect on the next engine check.', 'good');
  } catch (e) { note('advancedNote', e.message, 'bad'); }
});

// --- clock: countdowns and rings, once a second --------------------------------------
function tickClock() {
  const now = Date.now();
  document.querySelectorAll('[data-deadline]').forEach((el) => {
    const deadline = Number(el.dataset.deadline);
    if (!deadline) return;
    if (el.classList.contains('ring-fill')) {
      const period = Number(el.dataset.period) || 1;
      const remaining = Math.max(0, deadline - now);
      el.style.strokeDashoffset = String(RING_CIRCUMFERENCE * Math.min(1, remaining / period));
    } else {
      el.textContent = fmtCountdown(deadline - now);
    }
  });
}

// Theme: follow the device, or a fixed light/dark picked with the top-bar button.
const THEME_NEXT = { auto: 'dark', dark: 'light', light: 'auto' };
const THEME_LABEL = { auto: 'Theme: follow device', dark: 'Theme: dark', light: 'Theme: light' };
function applyTheme(mode) {
  if (mode === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = mode;
  try { if (mode === 'auto') localStorage.removeItem('sally-theme'); else localStorage.setItem('sally-theme', mode); } catch {}
  const btn = $('themeBtn');
  btn.dataset.mode = mode;
  btn.title = THEME_LABEL[mode];
  btn.setAttribute('aria-label', THEME_LABEL[mode]);
  redrawCharts();
}
function redrawCharts() {
  if (state.view === 'coin' && state.chartCandles.length) drawChart();
  if (state.view === 'stock') drawStockChart();
  if (state.view === 'dashboard') window.redrawBacktestTrades?.();
}
$('themeBtn').addEventListener('click', () => applyTheme(THEME_NEXT[$('themeBtn').dataset.mode] || 'auto'));
$('themeBtn').dataset.mode = document.documentElement.dataset.theme || 'auto';
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redrawCharts);

async function bootstrap() {
  const [config, settings] = await Promise.all([api('/api/config'), api('/api/settings')]);
  state.config = config;
  state.settings = settings;
  initMarkets();
  await Promise.all([loadCore(), loadPrices(), loadNotifications(), loadVerdict(), loadAccuracy(), loadMarkets()]);
  setInterval(loadCore, 20_000);
  setInterval(loadMarkets, 60_000);
  setInterval(loadPrices, 30_000);
  setInterval(loadNotifications, 30_000);
  setInterval(loadAccuracy, 5 * 60_000);
  setInterval(tickClock, 1000);
  setInterval(() => { if (state.view === 'coin' && state.coinSymbol) loadChart().catch(console.error); }, 60_000);
  renderCurrentView();
}

bootstrap().catch((error) => {
  console.error(error);
  document.querySelector('main').insertAdjacentHTML('afterbegin', `<div class="card" style="border-color:var(--bear);color:var(--bear)">Couldn't load the dashboard: ${escapeHtml(error.message)}</div>`);
});
