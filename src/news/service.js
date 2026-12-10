// News feed for the dashboard: free, keyless RSS sources for Indonesian stocks
// and crypto, each headline tagged with the tickers it mentions and a tone
// score, then compared with what the price did after it was published.
//
// "Correlation" here is measured, not assumed: for every tagged headline the
// app records the daily close before it came out and the next daily close
// after it, and per ticker it reports how often the headline's tone matched
// the next-day move, plus the Pearson correlation between tone and that move.
import { parseFeed } from './rss.js';
import { buildMatchers, tagTickers, sentimentOf } from './tagger.js';
import { IDX_NAMES, fetchIdxDaily, lastIdxCloseMs, idxSessionOpen } from '../markets/idx.js';
import { IDX_UNIVERSE_NAMES } from '../markets/idxUniverse.js';
import { CRYPTO_NAMES } from '../markets/crypto.js';

export const NEWS_JOURNAL_KEY = 'news-journal.json';
export const PRICE_HISTORY_KEY = 'price-history.json';
// Daily closes for IDX stocks in the news that aren't on the watchlist (the
// tick only loads the watchlist), so their headlines can be measured too.
export const NEWS_PRICE_EXTRA_KEY = 'news-price-extra.json';
export const NEWS_REFRESH_MS = 15 * 60_000;
// Window for the per-ticker stats on the News tab.
export const NEWS_STATS_DAYS = 30;
const KEEP_DAYS = 45;
const KEEP_ITEMS = 2000;
const FETCH_TIMEOUT_MS = 10_000;
const HISTORY_DAYS = 60;
// Per-emiten Google News searches each refresh (rotating through the list),
// which also backfill older headlines whose next-day move is already known.
export const TICKER_FEEDS_PER_RUN = 6;
const TICKER_TARGETS_MAX = 60;
const EXTRA_PRICES_PER_RUN = 15;
const EXTRA_PRICES_MAX = 150;

export function newsFeeds({ idx = [] } = {}) {
  const feeds = [
    { id: 'google-id-saham', market: 'idx', url: 'https://news.google.com/rss/search?q=saham+OR+IHSG+OR+emiten&hl=id&gl=ID&ceid=ID:id' },
    { id: 'cnbc-id-market', market: 'idx', url: 'https://www.cnbcindonesia.com/market/rss' },
    { id: 'google-crypto', market: 'crypto', url: 'https://news.google.com/rss/search?q=bitcoin+OR+crypto+OR+ethereum&hl=en-US&gl=US&ceid=US:en' },
    { id: 'coindesk', market: 'crypto', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
    { id: 'cointelegraph', market: 'crypto', url: 'https://cointelegraph.com/rss' }
  ];
  // One Google News query for the IDX watchlist codes, so each emiten gets its own headlines.
  if (idx.length) {
    const q = encodeURIComponent(`(${idx.slice(0, 20).join(' OR ')}) saham`);
    feeds.push({ id: 'google-id-watchlist', market: 'idx', url: `https://news.google.com/rss/search?q=${q}&hl=id&gl=ID&ceid=ID:id` });
  }
  return feeds;
}

// Who gets their own news search: the IDX and crypto watchlists, then every
// IDX stock that showed up in recent headlines (most mentioned first).
export function tickerTargets({ watchlists = {}, journal = [], nowMs = Date.now() }) {
  const out = [];
  const seen = new Set();
  const add = (market, symbol) => { const k = `${market}:${symbol}`; if (!seen.has(k)) { seen.add(k); out.push({ market, symbol }); } };
  for (const s of watchlists.idx || []) add('idx', s);
  for (const s of watchlists.crypto || []) add('crypto', s);
  const cutoff = nowMs - NEWS_STATS_DAYS * 86_400_000;
  const counts = new Map();
  for (const n of journal) {
    if (Date.parse(n.publishedAt) < cutoff) continue;
    for (const t of n.tickers || []) if (t.market === 'idx') counts.set(t.symbol, (counts.get(t.symbol) || 0) + 1);
  }
  [...counts.entries()].sort((a, b) => b[1] - a[1]).forEach(([s]) => add('idx', s));
  return out.slice(0, TICKER_TARGETS_MAX);
}

function quoted(s) { return `"${String(s).replace(/"/g, '')}"`; }

// Google News search for one ticker over the last 30 days.
export function tickerFeed({ market, symbol }) {
  if (market === 'idx') {
    const name = IDX_NAMES[symbol]?.[0] || (IDX_UNIVERSE_NAMES[symbol] || '').replace(/\s*\(Persero\)/i, '').replace(/\s+Tb[k.]*$/i, '').trim();
    const q = `(${[quoted(symbol), ...(name ? [quoted(name)] : [])].join(' OR ')}) saham when:${NEWS_STATS_DAYS}d`;
    return { id: `ticker-idx-${symbol}`, market, symbol, url: `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=id&gl=ID&ceid=ID:id` };
  }
  const name = CRYPTO_NAMES[symbol]?.[0] || symbol.replace(/USDT$/, '');
  const q = `${quoted(name)} crypto when:${NEWS_STATS_DAYS}d`;
  return { id: `ticker-crypto-${symbol}`, market, symbol, url: `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en` };
}

async function fetchText(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SallyPaperBot/1.0)', Accept: 'application/rss+xml, application/xml, text/xml' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function idOf(item) {
  const key = item.title.toLowerCase().replace(/[^a-z0-9À-ɏ]+/g, ' ').trim().slice(0, 120);
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (Math.imul(h, 31) + key.charCodeAt(i)) | 0;
  return `n${(h >>> 0).toString(36)}`;
}

// Fetches every feed (failures are reported, not thrown) and merges new
// headlines into the journal. Same headline from two feeds is kept once.
// tickerCursor rotates the per-ticker searches across refreshes.
export async function refreshNews(journal, { watchlists, nowMs = Date.now(), fetcher = fetchText, tickerCursor = 0, tickerFeedsPerRun = TICKER_FEEDS_PER_RUN }) {
  const matchers = buildMatchers(watchlists);
  const targets = tickerTargets({ watchlists, journal, nowMs });
  const picked = [];
  for (let k = 0; k < Math.min(tickerFeedsPerRun, targets.length); k += 1) picked.push(targets[(tickerCursor + k) % targets.length]);
  const nextTickerCursor = targets.length ? (tickerCursor + picked.length) % targets.length : 0;
  const feeds = [...newsFeeds(watchlists), ...picked.map(tickerFeed)];
  const seen = new Map((journal || []).map((n) => [n.id, n]));
  const errors = [];
  const results = await Promise.allSettled(feeds.map(async (feed) => ({ feed, items: parseFeed(await fetcher(feed.url), { maxItems: 100 }) })));
  let added = 0;
  results.forEach((r, k) => {
    if (r.status === 'rejected') { errors.push({ feed: feeds[k].id, error: r.reason?.message || String(r.reason) }); return; }
    for (const item of r.value.items) {
      const id = idOf(item);
      if (seen.has(id)) continue;
      const text = `${item.title}. ${item.summary || ''}`;
      const tickers = tagTickers(item.title, matchers);
      // Summaries add context but also noise: only use them when the title names nothing.
      const finalTickers = tickers.length ? tickers : tagTickers(text, matchers);
      seen.set(id, {
        id, title: item.title, link: item.link, source: item.source || r.value.feed.id, feed: r.value.feed.id,
        market: r.value.feed.market, publishedAt: new Date(item.publishedMs ?? nowMs).toISOString(), fetchedAt: new Date(nowMs).toISOString(),
        tickers: finalTickers, sentiment: sentimentOf(text)
      });
      added += 1;
    }
  });
  const cutoff = nowMs - KEEP_DAYS * 86_400_000;
  const merged = [...seen.values()]
    .filter((n) => Date.parse(n.publishedAt) >= cutoff && Date.parse(n.publishedAt) <= nowMs + 3_600_000)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, KEEP_ITEMS);
  return { journal: merged, added, errors, feeds: feeds.length, tickerFeeds: picked.map((t) => t.symbol), nextTickerCursor, targets, picked };
}

// Progress of the per-ticker searches and price loads, for the News tab's loader.
// searchedAt: { 'idx:BREN': ms } from the news state; a search counts for a day.
export function backfillStatus({ targets = [], searchedAt = {}, pricesWanted = 0, pricesLoaded = 0, lastRunMs = null, nowMs = Date.now(), perRun = TICKER_FEEDS_PER_RUN }) {
  const out = {};
  for (const market of ['idx', 'crypto']) {
    const mine = targets.filter((t) => t.market === market);
    const searched = mine.filter((t) => nowMs - (searchedAt[`${t.market}:${t.symbol}`] || 0) < 86_400_000).length;
    out[market] = { searched, total: mine.length, ...(market === 'idx' ? { pricesLoaded, pricesWanted } : {}) };
  }
  const left = targets.filter((t) => nowMs - (searchedAt[`${t.market}:${t.symbol}`] || 0) >= 86_400_000).length;
  const runs = Math.ceil(left / perRun);
  out.etaMin = left ? Math.round(runs * NEWS_REFRESH_MS / 60_000) : 0;
  out.nextRunMs = lastRunMs ? lastRunMs + NEWS_REFRESH_MS : null;
  return out;
}

// IDX stocks named in recent headlines that have no daily closes from the
// tick: fetch them from Yahoo, refreshing each once per finished session.
// extra: { idx: { SYM: [[closeMs, close]] }, live: { SYM: { price, changePct } }, fetchedAt: { SYM: ms } }
export async function refreshExtraPrices(extra, { journal, haveIdx = {}, nowMs = Date.now(), loader = fetchIdxDaily, perRun = EXTRA_PRICES_PER_RUN }) {
  const next = { idx: { ...(extra?.idx || {}) }, live: { ...(extra?.live || {}) }, fetchedAt: { ...(extra?.fetchedAt || {}) } };
  const cutoff = nowMs - NEWS_STATS_DAYS * 86_400_000;
  const wanted = new Map();
  for (const n of journal || []) {
    if (Date.parse(n.publishedAt) < cutoff) continue;
    for (const t of n.tickers || []) if (t.market === 'idx' && !haveIdx[t.symbol]) wanted.set(t.symbol, Math.max(wanted.get(t.symbol) || 0, Date.parse(n.publishedAt)));
  }
  // Forget stocks that left the news.
  for (const s of Object.keys(next.idx)) if (!wanted.has(s)) { delete next.idx[s]; delete next.live[s]; delete next.fetchedAt[s]; }
  const lastClose = lastIdxCloseMs(nowMs) ?? 0;
  // Missing first, then the ones whose data predates the latest close; while the
  // market is open, also refresh the live price every hour.
  const due = [...wanted.keys()]
    .filter((s) => !next.fetchedAt[s] || next.fetchedAt[s] < lastClose || (idxSessionOpen(nowMs) && nowMs - next.fetchedAt[s] > 3_600_000))
    .sort((a, b) => (next.fetchedAt[a] || 0) - (next.fetchedAt[b] || 0) || wanted.get(b) - wanted.get(a))
    .slice(0, perRun);
  const errors = [];
  for (const symbol of due) {
    try {
      const { candles, livePrice } = await loader(symbol, { range: '3mo' });
      const closed = candles.filter((c) => c.closeTime <= nowMs);
      if (!closed.length) throw new Error('no closed bars');
      next.idx[symbol] = closed.slice(-HISTORY_DAYS).map((c) => [c.closeTime, c.close]);
      const prev = closed.at(-1).close;
      const price = Number.isFinite(livePrice) ? livePrice : prev;
      // During the session the live price is today's; after the close it equals the last bar.
      const base = price === prev && closed.length > 1 ? closed.at(-2).close : prev;
      next.live[symbol] = { price, changePct: Math.round((price / base - 1) * 10_000) / 100 };
      next.fetchedAt[symbol] = nowMs;
    } catch (error) {
      next.fetchedAt[symbol] = nowMs;
      errors.push({ symbol, error: error.message });
    }
  }
  // Keep the store bounded.
  const keep = Object.keys(next.idx).sort((a, b) => (wanted.get(b) || 0) - (wanted.get(a) || 0)).slice(0, EXTRA_PRICES_MAX);
  for (const s of Object.keys(next.idx)) if (!keep.includes(s)) { delete next.idx[s]; delete next.live[s]; }
  const pricesWanted = wanted.size;
  const pricesLoaded = [...wanted.keys()].filter((s) => next.idx[s]?.length).length;
  return { extra: next, fetched: due.length - errors.length, errors, pricesWanted, pricesLoaded };
}

// Compact daily closes per market for the correlation math, from the series
// the tick already loaded: { SYMBOL: [[closeMs, close], ...] }.
export function priceHistoryFrom(series, tfMs = 86_400_000) {
  const out = {};
  for (const [symbol, byTf] of Object.entries(series || {})) {
    const daily = byTf?.['1d'];
    if (!daily?.length) continue;
    out[symbol] = daily.slice(-HISTORY_DAYS).map((b) => [b.closeTime ?? b.time * 1000 + tfMs, b.close]);
  }
  return out;
}

// quietSinceMs: the market has not traded since this time (IDX after its
// close). A headline published after it has no price reaction yet: the price
// is still that session's close, so "since" would always read 0%.
function reactionFor(history, publishedMs, livePrice, quietSinceMs = null) {
  if (!history?.length) return null;
  if (quietSinceMs != null && publishedMs >= quietSinceMs) {
    let before = null;
    for (const [closeMs, close] of history) if (closeMs <= publishedMs) before = close;
    return before ? { beforeClose: before, nextClose: null, nextDayPct: null, sincePct: null, awaitingSession: true } : null;
  }
  let before = null;
  let after = null;
  for (const [closeMs, close] of history) {
    if (closeMs <= publishedMs) before = close;
    else { after = close; break; }
  }
  if (!before) return null;
  const nextDayPct = after ? Math.round((after / before - 1) * 10_000) / 100 : null;
  const latest = livePrice ?? history.at(-1)[1];
  return { beforeClose: before, nextClose: after, nextDayPct, sincePct: Math.round((latest / before - 1) * 10_000) / 100 };
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 4) return null;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0; let sxx = 0; let syy = 0;
  for (let i = 0; i < n; i += 1) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
  return sxx > 0 && syy > 0 ? Math.round((sxy / Math.sqrt(sxx * syy)) * 100) / 100 : null;
}

// history: { crypto: { SYM: [[ms, close]] }, idx: {...} }; live: { crypto: { SYM: price }, idx: {...} }
// quietSince: { idx: ms } while a market is closed (see reactionFor).
// dayChange: { crypto: { SYM: pct }, idx: {...} }, today's move per ticker for the table.
export function correlateNews(journal, history, live = {}, { nowMs = Date.now(), days = NEWS_STATS_DAYS, quietSince = {}, dayChange = {} } = {}) {
  const cutoff = nowMs - days * 86_400_000;
  const items = [];
  const byTicker = new Map();
  for (const n of journal || []) {
    const publishedMs = Date.parse(n.publishedAt);
    const tickers = (n.tickers || []).map((t) => ({ ...t, reaction: reactionFor(history?.[t.market]?.[t.symbol], publishedMs, live?.[t.market]?.[t.symbol], quietSince?.[t.market] ?? null) }));
    items.push({ ...n, tickers });
    if (publishedMs < cutoff) continue;
    for (const t of tickers) {
      const key = `${t.market}:${t.symbol}`;
      if (!byTicker.has(key)) byTicker.set(key, { market: t.market, symbol: t.symbol, count: 0, bullish: 0, bearish: 0, toneSum: 0, pairs: [], latestAt: n.publishedAt });
      const agg = byTicker.get(key);
      agg.count += 1;
      agg.toneSum += n.sentiment?.score || 0;
      if (n.sentiment?.label === 'bullish') agg.bullish += 1;
      if (n.sentiment?.label === 'bearish') agg.bearish += 1;
      if (t.reaction?.nextDayPct != null) agg.pairs.push([n.sentiment?.score || 0, t.reaction.nextDayPct]);
      if (t.reaction && !agg.reacted) { agg.reacted = true; agg.sincePct = t.reaction.sincePct; agg.awaitingSession = Boolean(t.reaction.awaitingSession); }
    }
  }
  const tickers = [...byTicker.values()].map((a) => {
    const toned = a.pairs.filter(([s, r]) => s !== 0 && r !== 0);
    const agree = toned.filter(([s, r]) => Math.sign(s) === Math.sign(r)).length;
    return {
      market: a.market, symbol: a.symbol, count: a.count, bullish: a.bullish, bearish: a.bearish,
      avgTone: Math.round((a.toneSum / a.count) * 100) / 100,
      latestAt: a.latestAt,
      priceSinceLatestNewsPct: a.sincePct ?? null,
      awaitingSession: Boolean(a.awaitingSession),
      dayChangePct: Number.isFinite(dayChange?.[a.market]?.[a.symbol]) ? dayChange[a.market][a.symbol] : null,
      measured: a.pairs.length,
      tonedMeasured: toned.length,
      hasPrice: Boolean(a.reacted),
      toneMatchedMovePct: toned.length ? Math.round((agree / toned.length) * 100) : null,
      toneMoveCorrelation: pearson(a.pairs.map((p) => p[0]), a.pairs.map((p) => p[1]))
    };
  }).sort((x, y) => y.count - x.count);
  return { items, tickers };
}
