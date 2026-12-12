'use strict';

// Home (whole account), Saham IDX, stock detail and News views. Loaded before
// app.js; only defines functions here. app.js calls initMarkets() and
// loadMarkets() from its bootstrap, and renderMarketsView() from
// renderCurrentView(). Uses app.js helpers ($, api, escapeHtml, fmtIdr...).

const mk = {
  account: null,
  idx: null,
  news: null,
  insights: null,
  idxFilter: 'all',
  idxSearch: '',
  newsFilter: 'idx',
  stockSymbol: null,
  stockCandles: [],
  stockHighlight: null,
  market: null,
  marketRows: {},
  cryptoRows: {},
  highVolume: null
};

const MK_STAGE_ORDER = { ready: 0, 'setting-up': 1, holding: 2, watching: 3, blocked: 4 };
const MK_COLORS = { cash: '#C9C6BB', crypto: '#1F6FEB', idx: '#C98A10', up: '#1A8F5A', down: '#D1433F', grid: '#EEEDE8', text: '#6B6A64', ema20: '#1F6FEB', ema50: '#9A988F' };

const fmtRp = (n) => (Number.isFinite(n) ? `Rp ${Math.round(n).toLocaleString('id-ID')}` : '-');
const fmtSigned = (n, f = fmtIdrShort) => (Number.isFinite(n) ? `${n >= 0 ? '+' : '-'}${f(Math.abs(n))}` : '-');
const pctOf = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
const symLabel = (market, symbol) => (market === 'crypto' ? base(symbol) : symbol);

async function loadMarkets() {
  // News per market, so a busy crypto day can't push the IHSG headlines out of the list.
  const [account, idx, newsIdx, newsCrypto, insights, volume] = await Promise.allSettled([api('/api/account'), api('/api/idx'), api('/api/news?market=idx&limit=60'), api('/api/news?market=crypto&limit=60'), api('/api/insights'), api('/api/volume')]);
  if (volume.status === 'fulfilled') mk.highVolume = volume.value;
  if (account.status === 'fulfilled') mk.account = account.value;
  if (idx.status === 'fulfilled') mk.idx = idx.value;
  const newsParts = [newsIdx, newsCrypto].filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (newsParts.length) {
    mk.news = { ...newsParts[0], items: newsParts.flatMap((n) => n.items || []).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)) };
  }
  if (insights.status === 'fulfilled') mk.insights = insights.value;
  renderOrderLists();
  renderCurrentView();
}

function renderMarketsView(view) {
  if (view === 'home') renderHome();
  else if (view === 'idx') renderIdx();
  else if (view === 'stock') renderStock();
  else if (view === 'news') renderNews();
}

// --- small building blocks -------------------------------------------------------
function sparkSvg(values, { w = 120, h = 36, stroke } = {}) {
  const v = (values || []).filter(Number.isFinite);
  if (v.length < 2) return '';
  const lo = Math.min(...v), hi = Math.max(...v);
  const span = hi - lo || 1;
  const pts = v.map((x, i) => `${((i / (v.length - 1)) * w).toFixed(1)},${(h - 2 - ((x - lo) / span) * (h - 4)).toFixed(1)}`).join(' ');
  const color = stroke || (v.at(-1) >= v[0] ? 'var(--bull)' : 'var(--bear)');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true" preserveAspectRatio="none"><polyline fill="none" style="stroke:${color}" stroke-width="1.6" stroke-linejoin="round" points="${pts}"/></svg>`;
}

// Time-machine odds (src/tools/timeMachine.js) as a three-part bar.
function oddsHtml(o, { compact = false, prefix = '' } = {}) {
  if (!o || o.pTarget == null) return '';
  const t = Math.round(o.pTarget * 100), s = Math.round(o.pStop * 100), n = Math.max(0, 100 - t - s);
  const cls = /target/.test(o.label) ? 'good' : /stop/.test(o.label) ? 'bad' : '';
  return `<div class="odds" title="${o.paths} replays of past daily candles over ${o.horizonDays} days">
    <div class="odds-bar"><span class="t" style="width:${t}%"></span><span class="s" style="width:${s}%"></span><span class="n" style="width:${n}%"></span></div>
    <div class="odds-text"><span>${prefix}<b class="up">${t}%</b> target first · <b class="down">${s}%</b> stop first${n >= 3 ? ` · ${n}% neither` : ''}</span>
    ${compact ? '' : `<span class="pill ${cls}">${escapeHtml(o.label)}</span>`}</div>
    ${compact ? '' : `<div class="muted small">Of the replays that reached a level, ${Math.round((o.share ?? 0) * 100)}% hit the target first; at ${o.rewardRisk}R break-even is ${Math.round((o.breakEven ?? 0) * 100)}%.${o.avgDaysToExit ? ` Decided in ~${Math.round(o.avgDaysToExit)} days on average.` : ''}</div>`}
  </div>`;
}

function toneDot(sentiment) {
  const label = sentiment?.label || 'neutral';
  return `<span class="tone ${label}" title="Tone: ${label}"></span>`;
}

function tickerChip(t) {
  const r = t.reaction;
  const move = r?.sincePct != null ? ` <span class="${r.sincePct >= 0 ? 'up' : 'down'}">${fmtPct(r.sincePct, 1)}</span>` : '';
  const title = r?.awaitingSession ? 'Published after the IDX close: the price moves from the next session' : 'Price since the headline';
  return `<button class="ticker-chip ${t.market}" data-ticker="${t.market}:${t.symbol}" title="${title}">${escapeHtml(symLabel(t.market, t.symbol))}${move}</button>`;
}

const NEWS_MARKET_LABEL = { idx: 'Saham IHSG', crypto: 'Crypto' };
const NEWS_SOURCES = { idx: 'Google News (saham, IHSG, a 30-day search per stock code), CNBC Indonesia', crypto: 'Google News (incl. a 30-day search per coin), CoinDesk, Cointelegraph' };

// Headlines of one market, with only that market's ticker chips.
function newsOfMarket(items, market) {
  return (items || []).filter((n) => n.market === market).map((n) => ({ ...n, tickers: (n.tickers || []).filter((t) => t.market === market) }));
}

function newsItemHtml(n, i = 0) {
  const ago = fmtAgo(Date.now() - Date.parse(n.publishedAt));
  return `<article class="news-item enter" style="--i:${Math.min(i, 10)}">
    ${toneDot(n.sentiment)}
    <div class="news-body">
      <a href="${escapeHtml(n.link)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(n.title)}</a>
      <div class="news-meta"><span>${escapeHtml(n.source || '')} · ${ago}</span>${(n.tickers || []).slice(0, 4).map(tickerChip).join('')}</div>
    </div>
  </article>`;
}

function bindTickerChips(root) {
  root.querySelectorAll('[data-ticker]').forEach((el) => el.addEventListener('click', (e) => {
    e.preventDefault();
    const [market, symbol] = el.dataset.ticker.split(':');
    if (market === 'idx') openStock(symbol); else openCoin(symbol);
  }));
}

function oddsFor(market, symbol) {
  return market === 'idx' ? mk.idx?.odds?.[symbol] : mk.insights?.odds?.[symbol];
}

// --- home: the whole account -----------------------------------------------------
function renderHome() {
  const a = mk.account;
  if (!a) { $('homeEquity').textContent = 'Rp -'; return; }
  animateNumber($('homeEquity'), a.equityIdr, fmtIdr);
  $('homeReturn').innerHTML = `<span class="${a.totalReturnPct >= 0 ? 'up' : 'down'}">${fmtPct(a.totalReturnPct)}</span> since the ${fmtIdr(a.initialBalanceIdr)} deposit`;
  const c = a.markets.crypto, s = a.markets.idx;
  const parts = [
    { key: 'cash', label: 'Cash', value: a.cashIdr },
    { key: 'crypto', label: 'Crypto', value: c.marketValueIdr },
    { key: 'idx', label: 'Saham IDX', value: s.marketValueIdr }
  ];
  const total = parts.reduce((sum, p) => sum + Math.max(0, p.value), 0) || 1;
  $('allocBar').innerHTML = parts.map((p) => `<span class="seg-${p.key}" style="width:${pctOf(Math.max(0, p.value), total).toFixed(2)}%" title="${p.label} ${fmtIdr(p.value)}"></span>`).join('');
  $('allocLegend').innerHTML = parts.map((p) => `<div><i class="dot-${p.key}"></i><span>${p.label}</span><b>${fmtIdrShort(p.value)}</b><small>${pctOf(Math.max(0, p.value), total).toFixed(0)}%</small></div>`).join('');

  const status = robotStatus();
  const auto = state.status?.autopilot;
  $('homeCrypto').innerHTML = `
    <div class="market-head"><span class="market-badge crypto">Crypto</span></div>
    <div class="market-num">${fmtIdrShort(c.marketValueIdr)}<small class="${c.unrealizedProfitIdr >= 0 ? 'up' : 'down'}">${fmtSigned(c.unrealizedProfitIdr)} open</small></div>
    <div class="mini-stats"><div><span>Positions</span><b>${c.openPositions}/${state.settings?.maxOpenPositions ?? '-'}</b></div><div><span>Realized</span><b class="${c.realizedProfitIdr >= 0 ? 'up' : 'down'}">${fmtSigned(c.realizedProfitIdr)}</b></div><div><span>Strategy</span><b>${escapeHtml(auto?.paused ? 'Paused' : PROFILE_SHORT[auto?.chosen] || '-')}</b></div></div>`;
  const ihsg = mk.idx?.ihsg;
  const idxOn = mk.idx?.enabled;
  $('homeIdx').innerHTML = `
    <div class="market-head"><span class="market-badge idx">Saham IDX</span>${!idxOn ? '<span class="pill">Off</span>' : ihsg ? `<span class="pill ${ihsg.regimeOk ? 'good' : 'warn'}">IHSG ${ihsg.regimeOk ? 'above' : 'below'} ${ihsg.smaDays || 50}d</span>` : '<span class="pill">Waiting for data</span>'}</div>
    <div class="market-num">${fmtIdrShort(s.marketValueIdr)}<small class="${s.unrealizedProfitIdr >= 0 ? 'up' : 'down'}">${fmtSigned(s.unrealizedProfitIdr)} open</small></div>
    <div class="mini-stats"><div><span>Positions</span><b>${s.openPositions}/${state.settings?.idx?.maxOpenPositions ?? '-'}</b></div><div><span>Realized</span><b class="${s.realizedProfitIdr >= 0 ? 'up' : 'down'}">${fmtSigned(s.realizedProfitIdr)}</b></div><div><span>Market</span><b>${mk.idx?.sessionOpen ? 'Open' : 'Closed'}</b></div></div>`;

  const positions = [...c.positions, ...s.positions];
  $('homePositions').innerHTML = positions.length ? positions.map((p, i) => positionCardHtml(p, i)).join('')
    : '<div class="empty">No open positions in either market. The robot buys when a breakout rule is met; the odds of each trade show here.</div>';
  bindPositionCards($('homePositions'));

  $('homeNews').innerHTML = ['idx', 'crypto'].map((market) => {
    const news = newsOfMarket(mk.news?.items, market).filter((n) => n.tickers.length).slice(0, 3);
    return `<div class="news-group-head"><span class="market-badge ${market} tiny">${NEWS_MARKET_LABEL[market]}</span></div>`
      + (news.length ? news.map(newsItemHtml).join('') : '<div class="empty small">No tagged headlines yet. News refreshes every 15 minutes.</div>');
  }).join('');
  bindTickerChips($('homeNews'));

  if ($('homeVolume')) { $('homeVolume').innerHTML = highVolumeHtml(); bindTickerChips($('homeVolume')); }

  const scans = [...(mk.insights?.scanner || []).map((x) => ({ ...x, market: 'crypto' })), ...(mk.idx?.scanner || []).map((x) => ({ ...x, market: 'idx' }))];
  $('homeScanner').innerHTML = scans.length ? scans.slice(0, 16).map((x) => `<button class="scan-chip ${x.market}" data-ticker="${x.market}:${x.symbol}"><b>${escapeHtml(symLabel(x.market, x.symbol))}</b>${escapeHtml(x.labels.join(', '))}</button>`).join('')
    : '<div class="muted small">No scanner setups on the last daily close.</div>';
  bindTickerChips($('homeScanner'));
}

function positionCardHtml(p, i) {
  const idx = p.market === 'idx';
  const pnl = p.unrealizedProfitIdr ?? 0;
  const risk = p.entryPrice - (p.initialStop ?? p.stopPrice);
  const rNow = risk > 0 && Number.isFinite(p.currentPrice) ? Math.round(((p.currentPrice - p.entryPrice) / risk) * 100) / 100 : null;
  const size = idx ? `${p.quantity / 100} lot` : `${Number(p.quantity.toPrecision(4))} ${base(p.symbol)}`;
  const price = idx ? fmtRp : fmtPrice;
  return `<div class="card position-card enter" style="--i:${i}" data-pos="${p.market}:${p.symbol}">
    <div class="position-head">
      <div class="coin-name"><span class="coin-dot ${p.market}">${escapeHtml(symLabel(p.market, p.symbol).slice(0, 4))}</span><div><b>${escapeHtml(symLabel(p.market, p.symbol))} <span class="market-badge ${p.market} tiny">${idx ? 'IDX' : 'Crypto'}</span></b><small>${size} · entry ${price(p.entryPrice)} · stop ${price(p.stopPrice)}</small></div></div>
      <div class="row-right"><b class="${pnl >= 0 ? 'up' : 'down'}">${fmtSigned(pnl)}</b><span class="muted small">${rNow != null ? `${rNow >= 0 ? '+' : ''}${rNow}R` : fmtPct(p.unrealizedProfitPct ?? 0)}</span></div>
    </div>
    ${oddsHtml(oddsFor(p.market, p.symbol), { compact: true, prefix: 'From here: ' })}
  </div>`;
}

function bindPositionCards(root) {
  root.querySelectorAll('[data-pos]').forEach((el) => el.addEventListener('click', () => {
    const [market, symbol] = el.dataset.pos.split(':');
    if (market === 'idx') openStock(symbol); else openCoin(symbol);
  }));
}

// --- Saham IDX ---------------------------------------------------------------------
function renderIdx() {
  renderOrderLists();
  const d = mk.idx;
  const s = mk.account?.markets?.idx;
  if (!d) return;
  const ihsg = d.ihsg;
  $('ihsgCard').innerHTML = !d.enabled
    ? '<div class="eyebrow">IHSG</div><div class="muted">IDX trading is off. Turn it on in Settings.</div>'
    : ihsg ? `
      <div class="ihsg-top"><div><div class="eyebrow">IHSG composite</div><div class="big-number">${Math.round(ihsg.close).toLocaleString('id-ID')}</div>
      <div class="muted small">${ihsg.date} · ${ihsg.smaDays || 50}-day avg ${Math.round(ihsg.sma ?? ihsg.sma200).toLocaleString('id-ID')} (${fmtPct(ihsg.abovePct, 1)})</div></div>${sparkSvg(ihsg.sparkline, { w: 140, h: 48 })}</div>
      <div class="ihsg-foot"><span class="pill ${ihsg.regimeOk ? 'good' : 'warn'}">${ihsg.regimeOk ? `Buying allowed: IHSG above its ${ihsg.smaDays || 50}-day average` : `IHSG below its ${ihsg.smaDays || 50}-day average: no new buys`}</span><span class="pill">${d.sessionOpen ? 'Market open' : 'Market closed'}</span></div>`
      : '<div class="eyebrow">IHSG</div><div class="muted">Waiting for the first IDX data load (Yahoo Finance).</div>';
  if (s) {
    $('idxBookCard').innerHTML = `<div class="eyebrow">Saham book · shared cash</div>
      <div class="big-number">${fmtIdr(s.marketValueIdr)}</div>
      <div class="muted small">Cash available to both markets: ${fmtIdr(mk.account.cashIdr)}</div>
      <div class="mini-stats"><div><span>Positions</span><b>${s.openPositions}/${state.settings?.idx?.maxOpenPositions ?? '-'}</b></div><div><span>Open P&amp;L</span><b class="${s.unrealizedProfitIdr >= 0 ? 'up' : 'down'}">${fmtSigned(s.unrealizedProfitIdr)}</b></div><div><span>Realized</span><b class="${s.realizedProfitIdr >= 0 ? 'up' : 'down'}">${fmtSigned(s.realizedProfitIdr)}</b></div></div>
      <div class="status-chips">${d.autoTrade ? '<span class="pill good">Auto-trade on</span>' : '<span class="pill warn">Watching only</span>'}<span class="pill">Checked ${d.lastRunAt ? fmtAgo(Date.now() - Date.parse(d.lastRunAt)) : 'not yet'}</span>${d.risk?.haltReason ? `<span class="pill bad">${escapeHtml(d.risk.haltReason)}</span>` : ''}</div>`;
  }
  const positions = s?.positions || [];
  $('idxPositions').innerHTML = positions.length ? positions.map((p, i) => positionCardHtml(p, i)).join('') : '<div class="empty">No open stock positions.</div>';
  bindPositionCards($('idxPositions'));

  const q = mk.idxSearch.trim().toUpperCase();
  let stocks = [...(d.stocks || [])].sort((a, b) => (MK_STAGE_ORDER[a.stage] - MK_STAGE_ORDER[b.stage]) || ((a.plan?.distancePct ?? 99) - (b.plan?.distancePct ?? 99)));
  if (q) stocks = stocks.filter((x) => x.symbol.includes(q) || x.name.toUpperCase().includes(q));
  if (mk.idxFilter !== 'all') stocks = stocks.filter((x) => x.stage === mk.idxFilter);
  const newsCount = Object.fromEntries((mk.news?.tickers || []).filter((t) => t.market === 'idx').map((t) => [t.symbol, t]));
  $('idxList').innerHTML = !d.stocks?.length ? '<div class="empty">No stocks loaded yet. They appear after the first IDX check.</div>'
    : !stocks.length ? '<div class="empty">No stocks match this filter.</div>'
      : stocks.map((x, i) => {
        const nc = newsCount[x.symbol];
        return `<div class="row stock-row enter" style="--i:${Math.min(i, 12)}" data-stock="${x.symbol}">
          <div class="coin-name"><span class="coin-dot idx">${x.symbol}</span><div><b>${x.symbol}</b><small>${escapeHtml(x.name)}</small></div></div>
          <div class="row-mid">
            <div class="row-tags">${stageChipHtml(x.stage)}${x.setups.map((l) => `<span class="pill">${escapeHtml(l)}</span>`).join('')}${nc ? `<span class="pill pill-soft">${nc.count} news</span>` : ''}</div>
            ${signalHtml(rowFacts(x))}
          </div>
          <div class="row-right"><b>${fmtRp(x.price)}</b><span class="change ${x.changePct >= 0 ? 'up' : 'down'}">${fmtPct(x.changePct ?? 0)}</span>${sparkSvg(x.sparkline, { w: 72, h: 22 })}</div>
        </div>`;
      }).join('');
  $('idxList').querySelectorAll('[data-stock]').forEach((el) => el.addEventListener('click', () => openStock(el.dataset.stock)));

  if ($('idxScannerScope')) $('idxScannerScope').textContent = (d.scannerScope === 'market' ? 'All IHSG stocks, value ≥ Rp 5B' : 'Watchlist, value ≥ Rp 5B');
  $('idxScanner').innerHTML = (d.scanner || []).length ? d.scanner.map((x) => `<button class="scan-chip idx" data-ticker="idx:${x.symbol}"><b>${x.symbol}</b>${escapeHtml(x.labels.join(', '))} · RSI ${x.rsi14 ?? '-'}</button>`).join('')
    : '<div class="muted small">No setups on the last daily close.</div>';
  bindTickerChips($('idxScanner'));
  if ($('idxVolume')) { $('idxVolume').innerHTML = highVolumeHtml(16, 'idx'); bindTickerChips($('idxVolume')); }
  renderIdxMarket();
  if (Date.now() - marketState.idx.loadedAt > 60_000) loadIdxMarket();
  $('idxErrors').textContent = d.errors?.length ? `Couldn't load: ${d.errors.map((e) => e.symbol).join(', ')}.` : '';
}

// --- all IHSG stocks / all Binance coins (market-wide scans) ---------------------------
// src/engine/idxMarketScan.js and src/engine/cryptoMarketScan.js. Same list,
// filters and cards for both; only the ids, the API and the wording differ.
const MARKET_UI = {
  idx: { list: 'idxMarketList', status: 'idxMarketStatus', filter: 'idxMarketFilter', search: 'idxMarketSearch', more: 'idxMarketMore', api: '/api/idx/market', view: 'idx', noun: 'stocks', what: 'IDX stocks', first: 'about 20 minutes' },
  crypto: { list: 'cryptoMarketList', status: 'cryptoMarketStatus', filter: 'cryptoMarketFilter', search: 'cryptoMarketSearch', more: 'cryptoMarketMore', api: '/api/crypto/market', view: 'radar', noun: 'coins', what: 'Binance USDT coins', first: 'about 10 minutes' }
};
const marketState = {
  idx: { view: 'recommended', search: '', limit: 40, data: null, loadedAt: 0, req: 0 },
  crypto: { view: 'recommended', search: '', limit: 40, data: null, loadedAt: 0, req: 0 }
};

async function loadMarketList(kind) {
  const ms = marketState[kind];
  const ui = MARKET_UI[kind];
  const id = ++ms.req;
  ms.loadedAt = Date.now();
  const params = new URLSearchParams({ view: ms.view, q: ms.search.trim(), limit: String(ms.limit) });
  try {
    const res = await api(`${ui.api}?${params}`);
    if (id !== ms.req) return;
    ms.data = res;
    if (kind === 'idx') { mk.market = res; for (const r of res.rows) mk.marketRows[r.symbol] = r; } else { for (const r of res.rows) mk.cryptoRows[r.symbol] = r; }
  } catch (e) {
    if (id === ms.req) ms.data = { error: e.message, rows: [] };
  }
  if (state.view === ui.view) renderMarketList(kind);
}
function loadIdxMarket() { return loadMarketList('idx'); }
function renderIdxMarket() { renderMarketList('idx'); }

function marketRowHtml(x, i) {
  const crypto = x.market === 'crypto';
  const label = crypto ? base(x.symbol) : x.symbol;
  const fmtVal = crypto ? fmtPrice : fmtRp;
  const add = crypto && !x.onWatchlist ? `<button class="link-btn" data-addcoin="${x.symbol}">+ Watchlist</button>` : '';
  return `<div class="row stock-row enter" style="--i:${Math.min(i, 12)}" ${crypto ? `data-open="${x.symbol}"` : `data-stock="${x.symbol}"`}>
    <div class="coin-name"><span class="coin-dot ${crypto ? '' : 'idx'}">${escapeHtml(label.slice(0, 4))}</span><div><b>${escapeHtml(label)}</b><small>${escapeHtml(crypto ? `${sigMoney('crypto', x.valueUsd || 0)} traded in 24h` : (x.name || ''))}</small></div></div>
    <div class="row-mid">
      <div class="row-tags">${stageChipHtml(x.stage)}${x.setups.map((l) => `<span class="pill">${escapeHtml(l)}</span>`).join('')}${x.onWatchlist ? '<span class="pill good">On watchlist</span>' : ''}</div>
      ${signalHtml(rowFacts(x))}
    </div>
    <div class="row-right"><b>${fmtVal(x.price)}</b><span class="change ${x.changePct >= 0 ? 'up' : 'down'}">${fmtPct(x.changePct ?? 0)}</span>${sparkSvg(x.sparkline, { w: 72, h: 22 })}${add}</div>
  </div>`;
}

function renderMarketList(kind) {
  const ui = MARKET_UI[kind];
  const m = marketState[kind].data;
  const list = $(ui.list);
  if (!list) return;
  if (!m) { list.innerHTML = `<div class="empty">Loading all ${ui.noun}...</div>`; return; }
  if (m.error) { list.innerHTML = `<div class="empty">${escapeHtml(m.error)}</div>`; return; }
  const when = m.finishedAt || m.startedAt;
  $(ui.status).textContent = m.running
    ? `Scanning ${m.done}/${m.total} ${ui.noun}...`
    : `${m.scannedCount} of ${m.universeCount} ${ui.noun}${when ? ` · updated ${fmtAgo(Date.now() - Date.parse(when))}` : ''}`;
  document.querySelectorAll(`#${ui.filter} .chip`).forEach((c) => {
    const n = m.counts?.[c.dataset.view];
    c.textContent = `${c.textContent.replace(/ \(\d+\)$/, '')}${n != null ? ` (${n})` : ''}`;
  });
  const rows = m.rows || [];
  list.innerHTML = !m.scannedCount
    ? `<div class="empty">The first scan of all ${m.universeCount || ''} ${ui.what} starts with the next robot check and takes ${ui.first}.</div>`
    : !rows.length ? `<div class="empty">${marketState[kind].view === 'volume' ? `No ${ui.noun} at 2x their usual volume right now.` : `No ${ui.noun} match.`}</div>`
      : rows.map(marketRowHtml).join('');
  list.querySelectorAll('[data-stock]').forEach((el) => el.addEventListener('click', () => openStock(el.dataset.stock)));
  list.querySelectorAll('[data-open]').forEach((el) => el.addEventListener('click', () => openCoin(el.dataset.open)));
  list.querySelectorAll('[data-addcoin]').forEach((btn) => btn.addEventListener('click', async (event) => {
    event.stopPropagation();
    btn.disabled = true;
    try {
      await saveSettings({ watchlist: [...(state.settings?.watchlist || []), btn.dataset.addcoin] });
      btn.replaceWith(Object.assign(document.createElement('span'), { className: 'muted small', textContent: 'Added' }));
    } catch (e) { btn.disabled = false; toast('Could not add coin', e.message); }
  }));
  $(ui.more).classList.toggle('hidden', !(m.matched > rows.length));
}

function bindMarketControls(kind) {
  const ui = MARKET_UI[kind];
  const ms = marketState[kind];
  if (!$(ui.list)) return;
  document.querySelectorAll(`#${ui.filter} .chip`).forEach((chip) => chip.addEventListener('click', () => {
    ms.view = chip.dataset.view;
    ms.limit = 40;
    document.querySelectorAll(`#${ui.filter} .chip`).forEach((c) => c.classList.toggle('active', c === chip));
    loadMarketList(kind);
  }));
  let timer = null;
  $(ui.search).addEventListener('input', (e) => {
    ms.search = e.target.value;
    clearTimeout(timer);
    timer = setTimeout(() => loadMarketList(kind), 250);
  });
  $(ui.more).addEventListener('click', () => { ms.limit += 60; loadMarketList(kind); });
}

// --- high volume, last 24h (src/engine/volume.js) -------------------------------------
function highVolumeHtml(limit = 8, only = null) {
  const v = mk.highVolume;
  if (!v) return '<div class="muted small">Loading...</div>';
  const group = (market, all) => {
    // Coins/stocks the robot could trade (liquid) first, then by how big the spike is.
    const items = [...all].sort((a, b) => (b.liquid === true) - (a.liquid === true) || b.ratio - a.ratio);
    const scanning = market === 'idx' ? v.idxScanning : v.cryptoScanning;
    const label = market === 'idx' ? 'Saham IHSG' : 'Crypto';
    const chips = items.slice(0, limit).map((x) => `<button class="vol-chip ${market}" data-ticker="${market}:${x.symbol}"><b>${escapeHtml(market === 'crypto' ? base(x.symbol) : x.symbol)}</b><span class="vol-x">${x.ratio}x</span><span class="change ${x.changePct >= 0 ? 'up' : 'down'}">${fmtPct(x.changePct ?? 0, 1)}</span></button>`).join('');
    return `<div class="news-group-head"><span class="market-badge ${market} tiny">${label}</span><span class="muted small">${items.length} ${market === 'idx' ? 'stocks' : 'coins'}</span></div>
      <div class="chip-cloud">${chips || `<span class="muted small">${scanning ? 'Scanning the whole market now; the list fills in when the scan finishes.' : 'None right now.'}</span>`}</div>`;
  };
  const parts = (only ? [only] : ['crypto', 'idx']).map((m) => group(m, v[m] || [])).join('');
  return `${parts}
    <p class="muted small vol-rule">Rule: traded at least ${v.threshold}x its ${v.avgDays}-day average in the last 24h (stocks: today's session). High volume shows big interest, not direction: check whether the price is up or down.</p>`;
}

async function addIdxToWatchlist(symbol) {
  const list = state.settings?.idx?.watchlist || [];
  if (list.includes(symbol)) return;
  try {
    await saveSettings({ idx: { watchlist: [...list, symbol] } });
    if (mk.marketRows[symbol]) mk.marketRows[symbol].onWatchlist = true;
    toast(`${symbol} added`, 'The robot watches and can buy it from the next IDX check.');
    renderStock();
    loadMarkets();
  } catch (e) { toast('Could not add stock', e.message); }
}

// --- stock detail --------------------------------------------------------------------
function openStock(symbol) {
  if (symbol !== mk.stockSymbol) { mk.stockCandles = []; mk.stockHighlight = null; }
  mk.stockSymbol = symbol;
  showView('stock');
  loadStockChart().catch((e) => { $('stockChartNote').textContent = e.message; });
}

async function loadStockChart() {
  const res = await api(`/api/idx/${mk.stockSymbol}/candles`);
  mk.stockCandles = res.candles || [];
  $('stockChartNote').textContent = 'Daily candles · tap one to inspect';
  drawStockChart();
}

function stockBySymbol(symbol) { return (mk.idx?.stocks || []).find((s) => s.symbol === symbol) || mk.marketRows[symbol] || null; }

function renderStock() {
  const x = stockBySymbol(mk.stockSymbol);
  $('stockSymbol').textContent = mk.stockSymbol || '-';
  $('stockName').textContent = x?.name || '';
  const onWatchlist = (state.settings?.idx?.watchlist || []).includes(mk.stockSymbol);
  $('stockWatchBtn')?.classList.toggle('hidden', onWatchlist);
  if (!x) {
    $('stockPlan').innerHTML = '<div class="muted">Loading...</div>';
    if (mk.stockSymbol && !mk.marketRows[mk.stockSymbol]) {
      const sym = mk.stockSymbol;
      api(`/api/idx/market/${sym}`).then((row) => { mk.marketRows[sym] = row; if (mk.stockSymbol === sym) renderStock(); })
        .catch(() => { if (mk.stockSymbol === sym) $('stockPlan').innerHTML = '<div class="muted">Not scanned yet. Add it to the watchlist or wait for the next market scan.</div>'; });
    }
    return;
  }
  $('stockPrice').textContent = fmtRp(x.price);
  $('stockChange').className = `change ${x.changePct >= 0 ? 'up' : 'down'}`;
  $('stockChange').textContent = fmtPct(x.changePct ?? 0);
  $('stockStage').className = `stage-chip ${x.stage}`;
  $('stockStage').textContent = STAGE_LABEL[x.stage];
  $('stockStage').title = SIG_STAGE_HELP[x.stage] || '';
  const p = x.plan;
  const held = (mk.account?.markets?.idx?.positions || []).find((q) => q.symbol === x.symbol);
  const odds = held ? oddsFor('idx', x.symbol) : p?.odds;
  $('stockPlan').innerHTML = `
    ${onWatchlist ? '' : '<p class="muted small">Not on the robot\'s IDX watchlist: this is a recommendation only, the robot won\'t buy it until you add it.</p>'}
    ${signalHtml(rowFacts(x))}
    <div class="kv-grid">
      ${held ? `<div class="kv"><span>Entry</span><b>${fmtRp(held.entryPrice)}</b></div><div class="kv"><span>Stop</span><b class="down">${fmtRp(held.stopPrice)}</b></div>${held.profile === 'idxDip' ? '<div class="kv"><span>Sells at</span><b class="up">Close above 5-day avg</b></div>' : `<div class="kv"><span>Target</span><b class="up">${fmtRp(held.entryPrice + 2 * (held.entryPrice - held.initialStop))}</b></div>`}<div class="kv"><span>Size</span><b>${held.quantity / 100} lot</b></div>`
        : p ? `<div class="kv"><span>Buy above</span><b>${fmtRp(p.level)}</b></div><div class="kv"><span>Planned stop</span><b class="down">${fmtRp(p.stop)}</b></div><div class="kv"><span>Target (+2R)</span><b class="up">${fmtRp(p.target)}</b></div><div class="kv"><span>Distance</span><b>${p.distancePct}%</b></div>` : ''}
      <div class="kv"><span>RSI14</span><b>${x.rsi14 != null ? Math.round(x.rsi14) : '-'}</b></div><div class="kv"><span>ATR</span><b>${x.atrPct != null ? x.atrPct.toFixed(1) : '-'}%</b></div><div class="kv"><span>Daily value</span><b>Rp ${(x.valueIdr / 1e9).toFixed(1)}B</b></div><div class="kv"><span>IHSG trend</span><b class="${x.regimeOk ? 'up' : 'down'}">${x.regimeOk ? 'Up: buying allowed' : 'Down: no breakout buys'}</b></div>${x.volume ? `<div class="kv"><span>Volume vs 20-day avg</span><b class="${x.volume.high ? 'up' : ''}">${x.volume.ratio}x</b></div>` : ''}
      ${!held && x.dip ? `<div class="kv"><span>Dip buy (2-day RSI)</span><b class="${x.dip.ok ? 'up' : ''}">${x.dip.rsi}</b> <span>buys under ${x.dip.rsiMax}</span></div><div class="kv"><span>${x.dip.smaDays}-day average</span><b class="${x.dip.uptrend ? 'up' : 'down'}">${fmtRp(x.dip.sma)}</b> <span>${x.dip.uptrend ? 'price above: dip buy on' : 'price below: dip buy off'}</span></div>` : ''}
    </div>
    ${odds ? `<div class="field-label">${held ? 'Odds from here (time machine)' : 'If it breaks out (time machine)'}</div>${oddsHtml(odds)}` : ''}
    ${x.setups.length ? `<div class="row-tags" style="margin-top:10px">${x.setups.map((l) => `<span class="pill">${escapeHtml(l)}</span>`).join('')}</div>` : ''}`;
  const news = (mk.news?.items || []).filter((n) => n.tickers?.some((t) => t.market === 'idx' && t.symbol === x.symbol));
  const agg = (mk.news?.tickers || []).find((t) => t.market === 'idx' && t.symbol === x.symbol);
  $('stockNews').innerHTML = (agg ? `<div class="muted small corr-line">${correlationSentence(agg)}</div>` : '')
    + (news.length ? news.slice(0, 8).map(newsItemHtml).join('') : '<div class="muted small">No headlines about this stock in the last 3 weeks.</div>');
  bindTickerChips($('stockNews'));
  $('stockPosition').textContent = held ? `Holding ${held.quantity / 100} lot since ${fmtClock(Date.parse(held.openedAt))}.` : 'No open position.';
  $('stockSellBtn').disabled = !held;
  $('stockBuyBtn').disabled = Boolean(held) || !mk.idx?.enabled;
  if (mk.stockCandles.length) drawStockChart();
}

function drawStockChart() {
  const tc = themeColors();
  Object.assign(MK_COLORS, { up: tc.up, down: tc.down, grid: tc.grid, text: tc.text, ema20: tc.ema20, ema50: tc.ema50, cross: tc.cross, signal: tc.signal });
  const canvas = $('stockChart');
  const candles = mk.stockCandles;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width, h = rect.height;
  ctx.clearRect(0, 0, w, h);
  if (!candles.length) return;
  const x0 = stockBySymbol(mk.stockSymbol);
  const held = (mk.account?.markets?.idx?.positions || []).find((q) => q.symbol === mk.stockSymbol);
  const levels = [];
  if (held) {
    levels.push({ price: held.entryPrice, color: MK_COLORS.text, dash: [], label: `Entry ${fmtRp(held.entryPrice)}` });
    levels.push({ price: held.stopPrice, color: MK_COLORS.down, dash: [6, 4], label: `Stop ${fmtRp(held.stopPrice)}`, below: true });
  } else if (x0?.plan) {
    levels.push({ price: x0.plan.level, color: MK_COLORS.signal, dash: [6, 4], label: `55-day high ${fmtRp(x0.plan.level)}` });
  }
  ctx.font = '600 11px Inter, sans-serif';
  const pad = { l: 8, r: Math.ceil(ctx.measureText(fmtRp(Math.max(...candles.map((c) => c.high)))).width) + 14, t: 12, b: 22 };
  let min = Math.min(...candles.map((c) => c.low)), max = Math.max(...candles.map((c) => c.high));
  for (const l of levels) { min = Math.min(min, l.price); max = Math.max(max, l.price); }
  const span = (max - min) || max * 0.01;
  min -= span * 0.04; max += span * 0.04;
  const plotW = w - pad.l - pad.r, plotH = h - pad.t - pad.b;
  const x = (i) => pad.l + (candles.length === 1 ? plotW / 2 : (i / (candles.length - 1)) * plotW);
  const y = (p) => pad.t + (1 - (p - min) / (max - min)) * plotH;
  const step = plotW / Math.max(1, candles.length - 1);
  ctx.strokeStyle = MK_COLORS.grid; ctx.lineWidth = 1; ctx.fillStyle = MK_COLORS.text; ctx.font = '11px Inter, sans-serif';
  for (let k = 0; k <= 4; k += 1) {
    const p = min + ((max - min) * k) / 4;
    ctx.beginPath(); ctx.moveTo(pad.l, y(p)); ctx.lineTo(w - pad.r, y(p)); ctx.stroke();
    ctx.fillText(Math.round(p).toLocaleString('id-ID'), w - pad.r + 6, y(p) + 4);
  }
  const bodyW = Math.max(1, Math.min(step * 0.62, 10));
  candles.forEach((c, i) => {
    const col = c.close >= c.open ? MK_COLORS.up : MK_COLORS.down;
    ctx.strokeStyle = col; ctx.fillStyle = col;
    ctx.beginPath(); ctx.moveTo(x(i), y(c.high)); ctx.lineTo(x(i), y(c.low)); ctx.stroke();
    const top = y(Math.max(c.open, c.close));
    ctx.fillRect(x(i) - bodyW / 2, top, bodyW, Math.max(1, y(Math.min(c.open, c.close)) - top));
  });
  const line = (key, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.beginPath();
    let started = false;
    candles.forEach((c, i) => {
      if (!Number.isFinite(c[key])) { started = false; return; }
      if (!started) { ctx.moveTo(x(i), y(c[key])); started = true; } else ctx.lineTo(x(i), y(c[key]));
    });
    ctx.stroke();
  };
  line('ema50', MK_COLORS.ema50);
  line('ema20', MK_COLORS.ema20);
  for (const l of levels) {
    ctx.strokeStyle = l.color; ctx.setLineDash(l.dash); ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(pad.l, y(l.price)); ctx.lineTo(w - pad.r, y(l.price)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = l.color; ctx.font = '600 11px Inter, sans-serif';
    ctx.fillText(l.label, pad.l + 4, y(l.price) + (l.below ? 14 : -5));
  }
  ctx.fillStyle = MK_COLORS.text; ctx.font = '11px Inter, sans-serif';
  ctx.textAlign = 'left'; ctx.fillText(candles[0].date, pad.l, h - 6);
  ctx.textAlign = 'right'; ctx.fillText(candles.at(-1).date, w - pad.r, h - 6);
  ctx.textAlign = 'left';
  if (mk.stockHighlight != null && candles[mk.stockHighlight]) {
    ctx.strokeStyle = MK_COLORS.cross; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x(mk.stockHighlight), pad.t); ctx.lineTo(x(mk.stockHighlight), pad.t + plotH); ctx.stroke();
    ctx.setLineDash([]);
  }
  $('stockLegend').innerHTML = `<span><i style="border-color:${MK_COLORS.ema20}"></i>EMA20</span><span><i style="border-color:${MK_COLORS.ema50}"></i>EMA50</span>${levels.map((l) => `<span><i class="${l.dash.length ? 'dash' : ''}" style="border-color:${l.color}"></i>${escapeHtml(l.label.split(' Rp')[0])}</span>`).join('')}`;
}

async function stockTrade(action) {
  const symbol = mk.stockSymbol;
  const btn = action === 'BUY' ? $('stockBuyBtn') : $('stockSellBtn');
  btn.disabled = true;
  try {
    await api(`/api/idx/${symbol}/trade`, { method: 'POST', body: { action } });
    toast(`${action === 'BUY' ? 'Bought' : 'Sold'} ${symbol}`, 'Paper trade done on the shared cash.');
    await Promise.all([loadMarkets(), loadCore()]);
  } catch (error) {
    toast(`${action} failed`, error.message);
  } finally {
    renderStock();
  }
}

// --- news ------------------------------------------------------------------------------
function correlationSentence(t) {
  const tone = t.avgTone > 0.15 ? 'mostly positive' : t.avgTone < -0.15 ? 'mostly negative' : 'mixed';
  const match = t.toneMatchedMovePct != null ? ` Tone matched the next-day move ${t.toneMatchedMovePct}% of the time (${t.tonedMeasured ?? t.measured} measured${t.toneMoveCorrelation != null ? `, correlation ${t.toneMoveCorrelation >= 0 ? '+' : ''}${t.toneMoveCorrelation}` : ''}).` : (t.measured > 0 ? ` ${t.measured} measured, all with a neutral tone.` : ' Not enough closes after the headlines yet to measure the reaction.');
  return `<b>${escapeHtml(symLabel(t.market, t.symbol))}</b>: ${t.count} headline${t.count === 1 ? '' : 's'} in 30 days, ${tone} (${t.bullish} up, ${t.bearish} down).${match}`;
}

// Small line under "Today": the move since the latest headline, when there is one.
function sinceNewsNote(t) {
  if (t.awaitingSession) return 'news after close';
  if (t.priceSinceLatestNewsPct != null) return `news ${fmtPct(t.priceSinceLatestNewsPct, 1)}`;
  if (t.dayChangePct == null) return t.hasPrice === false ? 'loading price' : 'not on watchlist';
  return '';
}

// Hit rate cell: % of toned headlines whose next-day move went the same way.
function matchCell(t) {
  const m = t.toneMatchedMovePct;
  if (m != null) return `<b class="${m >= 50 ? 'up' : 'down'}">${m}%</b><small>n=${t.tonedMeasured ?? t.measured}</small>`;
  if (t.measured > 0) return `<small title="Every measured headline had a neutral tone, so there is nothing to match">neutral</small><small>n=${t.measured}</small>`;
  if (t.hasPrice === false) return '<small title="Daily prices for this stock are being fetched"><span class="spinner sm"></span>loading price</small>';
  return '<small title="Waiting for the next daily close after these headlines">next close</small>';
}

// Loader above the table while the per-stock news searches and price loads run.
function renderBackfill(d, f) {
  const el = $('newsBackfill');
  const b = d?.backfill?.[f];
  const pricesLeft = b ? (b.pricesWanted || 0) - (b.pricesLoaded || 0) : 0;
  if (!b || (b.searched >= b.total && pricesLeft <= 0)) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const what = f === 'idx' ? 'stock' : 'coin';
  const done = b.searched + (b.pricesLoaded || 0);
  const total = b.total + (b.pricesWanted || 0);
  const parts = [`${b.searched} of ${b.total} ${what}s searched`];
  if (b.pricesWanted) parts.push(`prices ${b.pricesLoaded} of ${b.pricesWanted} loaded`);
  const next = d.backfill.nextRunMs ? Math.max(0, Math.round((d.backfill.nextRunMs - Date.now()) / 60_000)) : null;
  const eta = d.backfill.etaMin ? `About ${d.backfill.etaMin < 90 ? `${d.backfill.etaMin} min` : `${Math.round(d.backfill.etaMin / 60)} h`} left. ` : '';
  el.innerHTML = `<span class="spinner"></span><div class="bf-body"><b>Fetching more news per ${what}</b>: ${parts.join(', ')}.
    <div class="bf-bar"><span style="width:${total ? Math.round((done / total) * 100) : 0}%"></span></div>
    <small>${eta}A few ${what}s are searched every 15 minutes${next != null ? `, next batch in ${next} min` : ''}. Hit rates fill in as this finishes.</small></div>`;
  el.classList.remove('hidden');
}

function renderNews() {
  const d = mk.news;
  const f = mk.newsFilter === 'crypto' ? 'crypto' : 'idx';
  if (!d) {
    $('newsBackfill').innerHTML = '<span class="spinner"></span><div class="bf-body"><b>Loading news</b>…</div>';
    $('newsBackfill').classList.remove('hidden');
    $('newsTickers').innerHTML = '<div class="skeleton-card"></div>';
    $('newsList').innerHTML = '<div class="skeleton-card"></div>';
    return;
  }
  renderBackfill(d, f);
  const items = newsOfMarket(d.items, f);
  const tickers = (d.tickers || []).filter((t) => t.market === f).slice(0, 12);
  $('newsUpdated').textContent = d.updatedAt ? `Updated ${fmtAgo(Date.now() - Date.parse(d.updatedAt))}. ${NEWS_MARKET_LABEL[f]} sources: ${NEWS_SOURCES[f]}.` : 'Fetching the first headlines on the next engine check.';
  $('newsTickersTitle').textContent = `${NEWS_MARKET_LABEL[f]}: headline tone vs price`;
  $('newsListTitle').textContent = `Latest ${NEWS_MARKET_LABEL[f]} headlines`;
  $('newsTickers').innerHTML = tickers.length ? tickers.map((t) => {
    const w = Math.round(Math.abs(t.avgTone) * 50);
    const matched = t.toneMatchedMovePct;
    return `<button class="corr-row" data-ticker="${t.market}:${t.symbol}">
      <span class="corr-sym"><b>${escapeHtml(symLabel(t.market, t.symbol))}</b><span class="market-badge ${t.market} tiny">${t.market === 'idx' ? 'IDX' : 'Crypto'}</span></span>
      <span class="corr-count">${t.count}<small>news</small></span>
      <span class="tone-bar" title="Average tone ${t.avgTone}"><span class="${t.avgTone >= 0 ? 'pos' : 'neg'}" style="width:${w}%;${t.avgTone >= 0 ? 'left:50%' : `left:${50 - w}%`}"></span></span>
      <span class="corr-match">${matchCell(t)}</span>
      <span class="corr-move"><b class="${t.dayChangePct >= 0 ? 'up' : 'down'}">${t.dayChangePct != null ? fmtPct(t.dayChangePct) : '-'}</b><small>${escapeHtml(sinceNewsNote(t))}</small></span>
    </button>`;
  }).join('') : '<div class="muted small">No ticker has headlines yet.</div>';
  bindTickerChips($('newsTickers'));
  $('newsList').innerHTML = items.length ? items.slice(0, 60).map(newsItemHtml).join('') : `<div class="empty">No ${NEWS_MARKET_LABEL[f]} headlines yet.</div>`;
  bindTickerChips($('newsList'));
}

// --- settings: IDX card -------------------------------------------------------------------
function renderIdxSettings() {
  const s = state.settings?.idx;
  if (!s) return;
  $('idxEnabledToggle').checked = s.enabled;
  $('idxAutoToggle').checked = s.autoTrade;
  $('idxMaxPositions').value = s.maxOpenPositions;
  $('idxWatchlist').innerHTML = s.watchlist.map((sym) => `<span class="tag">${sym}<button data-idx-remove="${sym}" aria-label="Remove ${sym}">&times;</button></span>`).join('');
  $('idxWatchlist').querySelectorAll('[data-idx-remove]').forEach((b) => b.addEventListener('click', async () => {
    try { await saveSettings({ idx: { watchlist: s.watchlist.filter((x) => x !== b.dataset.idxRemove) } }); renderIdxSettings(); note('idxNote', 'Removed.', 'good'); }
    catch (e) { note('idxNote', e.message, 'bad'); }
  }));
}

function initMarkets() {
  document.querySelectorAll('#idxFilter .chip').forEach((chip) => chip.addEventListener('click', () => {
    mk.idxFilter = chip.dataset.stage;
    document.querySelectorAll('#idxFilter .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderIdx();
  }));
  $('idxSearch').addEventListener('input', (e) => { mk.idxSearch = e.target.value; renderIdx(); });
  document.querySelectorAll('#newsFilter .chip').forEach((chip) => chip.addEventListener('click', () => {
    mk.newsFilter = chip.dataset.market;
    document.querySelectorAll('#newsFilter .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderNews();
  }));
  $('stockBack').addEventListener('click', () => showView('idx'));
  $('stockWatchBtn')?.addEventListener('click', () => addIdxToWatchlist(mk.stockSymbol));
  bindMarketControls('idx');
  bindMarketControls('crypto');

  $('stockBuyBtn').addEventListener('click', () => stockTrade('BUY'));
  $('stockSellBtn').addEventListener('click', () => stockTrade('SELL'));
  $('stockChart').addEventListener('click', (event) => {
    const candles = mk.stockCandles;
    if (!candles.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const i = Math.max(0, Math.min(candles.length - 1, Math.round(((event.clientX - rect.left - 8) / Math.max(1, rect.width - 80)) * (candles.length - 1))));
    mk.stockHighlight = i;
    const c = candles[i];
    $('stockChartNote').textContent = `${c.date}: O ${fmtRp(c.open)} H ${fmtRp(c.high)} L ${fmtRp(c.low)} C ${fmtRp(c.close)}`;
    drawStockChart();
  });
  window.addEventListener('resize', () => { if (state.view === 'stock') drawStockChart(); });
  const saveIdx = async (patch, msg) => {
    try { await saveSettings({ idx: patch }); renderIdxSettings(); note('idxNote', msg, 'good'); loadMarkets(); }
    catch (e) { note('idxNote', e.message, 'bad'); renderIdxSettings(); }
  };
  $('idxEnabledToggle').addEventListener('change', (e) => saveIdx({ enabled: e.target.checked }, e.target.checked ? 'IDX stocks are on.' : 'IDX stocks are off. Open stock positions stay until you sell them.'));
  $('idxAutoToggle').addEventListener('change', (e) => saveIdx({ autoTrade: e.target.checked }, e.target.checked ? 'The robot buys stocks automatically.' : 'The robot only watches stocks.'));
  $('idxSave').addEventListener('click', () => saveIdx({ maxOpenPositions: Number($('idxMaxPositions').value) }, 'Saved.'));
  $('idxAddBtn').addEventListener('click', () => {
    const sym = $('idxAddInput').value.trim().toUpperCase().replace(/\.JK$/, '');
    if (!/^[A-Z]{4}$/.test(sym)) { note('idxNote', 'Enter a 4-letter IDX code, like BBCA.', 'bad'); return; }
    if (state.settings.idx.watchlist.includes(sym)) { note('idxNote', `${sym} is already on the list.`); return; }
    $('idxAddInput').value = '';
    saveIdx({ watchlist: [...state.settings.idx.watchlist, sym] }, `${sym} added. It appears after the next IDX check.`);
  });
}


// --- order list (src/engine/orderPlans.js) ---------------------------------------------
function orderPx(market, v) { return v == null ? '-' : market === 'idx' ? fmtRp(v) : `$${Number(v).toLocaleString('en-US', { maximumSignificantDigits: 6 })}`; }
function orderSize(market, o) {
  if (market === 'idx') return `${o.lots} lot${o.valueIdr ? ` · ${fmtIdr(o.valueIdr)}` : ''}`;
  return o.valueUsdt != null ? `${o.valueUsdt.toLocaleString('en-US')} USDT · ${fmtIdr(o.valueIdr)}` : `${o.units}`;
}
function orderOdds(o) { return o.odds?.pTarget != null ? `<span class="pill pill-soft" title="Share of past price paths that reached the target before the stop">Target first ${Math.round(o.odds.pTarget * 100)}%</span>` : ''; }
function orderListHtml(orders, market) {
  const name = (s) => (market === 'idx' ? s.replace('.JK', '') : s.replace('USDT', ''));
  const head = market === 'idx'
    ? '<h2>Order list · Saham IDX</h2><span class="muted small">Place these in Ajaib. Prices follow the IDX tick table; sizes risk 2% of your account per stock.</span>'
    : '<h2>Order list · Crypto</h2><span class="muted small">The robot buys these itself (and on Binance when real trading is on). Shown so you can follow along.</span>';
  if (!orders) return `<div class="order-head">${head}</div><div class="empty">The list appears after the next robot check.</div>`;
  const when = market === 'idx' ? 'Buy if today closes ≥' : 'Buy when price breaks';
  const row = (o, kind) => `<div class="order-row ${kind}">
      <div class="order-sym"><b>${name(o.symbol)}</b><span class="order-tag ${kind}">${kind === 'now' ? 'BUY NOW' : kind === 'prep' ? `${o.distancePct}% below trigger` : 'HOLDING'}</span></div>
      <div class="order-grid">
        ${kind === 'hold'
          ? `<div><span>Entry</span><b>${orderPx(market, o.entry)}</b></div><div><span>Now</span><b class="${(o.changePct ?? 0) >= 0 ? 'up' : 'down'}">${orderPx(market, o.price)}${o.changePct != null ? ` (${o.changePct > 0 ? '+' : ''}${o.changePct}%)` : ''}</b></div>`
          : `<div><span>${kind === 'now' ? 'Buy up to' : when}</span><b>${orderPx(market, kind === 'now' ? o.maxEntry : o.entry)}</b></div><div><span>Size</span><b>${orderSize(market, o)}</b></div>`}
        <div><span>Take profit</span><b class="up">${orderPx(market, o.target)}</b></div>
        <div><span>Stop-loss</span><b class="down">${orderPx(market, o.stop)}</b></div>
        ${kind === 'hold' ? `<div><span>Sell by</span><b>${o.sellBy || '-'}</b></div>` : `<div><span>Max loss</span><b>${fmtIdr(o.riskIdr)}</b></div>`}
      </div>
      ${kind !== 'hold' ? `<div class="order-foot">${orderOdds(o)}<span class="muted small">${kind === 'now' ? `Broke the 55-day high ${orderPx(market, o.level)}; now ${orderPx(market, o.price)}.` : `Now ${orderPx(market, o.price)}; 55-day high ${orderPx(market, o.level)}.`}</span></div>` : ''}
    </div>`;
  const section = (title, list, kind, empty) => `<div class="order-section"><div class="order-title">${title}</div>${list.length ? list.map((o) => row(o, kind)).join('') : `<div class="muted small">${empty}</div>`}</div>`;
  return `<div class="order-head">${head}</div>
    ${section('Buy now', orders.buyNow || [], 'now', 'Nothing to buy right now.')}
    ${section('Prepare: buy on breakout', orders.prepare || [], 'prep', `Nothing within 8% of its 55-day high.`)}
    ${section('Sell plan for open positions', orders.sell || [], 'hold', 'No open positions.')}
    <div class="muted small">Updated ${orders.updatedAt ? fmtAgo(Date.now() - Date.parse(orders.updatedAt)) : '-'}${market === 'idx' ? ' · Yahoo prices are about 15 minutes delayed' : ''}.</div>`;
}
function renderOrderLists() {
  if ($('idxOrders')) $('idxOrders').innerHTML = orderListHtml(mk.idx?.orders, 'idx');
  if ($('cryptoOrders')) $('cryptoOrders').innerHTML = orderListHtml(mk.insights?.orders, 'crypto');
}
