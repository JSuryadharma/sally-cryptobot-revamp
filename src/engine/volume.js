// "High volume in the last 24h" for crypto and IDX stocks.
//
// The rule (one threshold for both markets, shown in the app):
//   last 24h traded value >= 2x its 20-day average  (HIGH_VOLUME_X)
//   and at least a small floor, so a tiny coin/stock going from almost nothing
//   to a little doesn't count ($1M a day crypto, Rp 1B a day stocks).
// 2x is the same "volume spike" bar the robot's dip buy and gap sleeve use.
//
// Crypto: last 24h = Binance's rolling 24h quote volume (bulk ticker);
// the average = the 20 closed daily candles before today.
// IDX: last 24h = the latest session (today's forming candle during the
// session, else the last close); the average = the 20 sessions before it.

export const HIGH_VOLUME_X = 2;
export const VOLUME_AVG_DAYS = 20;
export const VOLUME_FLOOR = { crypto: 1_000_000, idx: 1_000_000_000 };

function round(v, d = 2) { return Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null; }

// Average daily traded value (volume x close) of the `days` bars ending at index end.
export function avgDailyValue(bars, end, days = VOLUME_AVG_DAYS) {
  if (!bars?.length || end < 0) return null;
  const start = Math.max(0, end - days + 1);
  let sum = 0, n = 0;
  for (let k = start; k <= end; k += 1) {
    const b = bars[k];
    if (!Number.isFinite(b?.volume) || !Number.isFinite(b?.close)) continue;
    sum += b.volume * b.close;
    n += 1;
  }
  return n >= Math.min(days, 10) ? sum / n : null;
}

export function volumeStats({ last24h, avg, market }) {
  if (!Number.isFinite(last24h) || !(avg > 0)) return null;
  const ratio = last24h / avg;
  const floor = VOLUME_FLOOR[market] ?? 0;
  return {
    last24h: Math.round(last24h),
    avg20: Math.round(avg),
    ratio: round(ratio, 1),
    high: ratio >= HIGH_VOLUME_X && last24h >= floor,
    threshold: HIGH_VOLUME_X
  };
}

// IDX: today's session (forming candle `now` if it is a new day) vs the 20 sessions before it.
export function idxVolume(daily, now) {
  if (!daily?.length) return null;
  const forming = now && now.date !== daily.at(-1).date;
  const bar = forming ? now : daily.at(-1);
  const end = forming ? daily.length - 1 : daily.length - 2;
  return volumeStats({ last24h: (bar.volume || 0) * bar.close, avg: avgDailyValue(daily, end), market: 'idx' });
}

// Crypto: the rolling 24h quote volume vs the 20 closed daily candles.
export function cryptoVolume(closedDaily, quoteVolume24h) {
  if (!closedDaily?.length) return null;
  return volumeStats({ last24h: Number(quoteVolume24h), avg: avgDailyValue(closedDaily, closedDaily.length - 1), market: 'crypto' });
}

// Alerts: no spam. A coin/stock is alerted when it is liquid enough for the
// robot (or on the watchlist), at most once a day each, and at most one
// volume notification per market every 4 hours (the rest wait for the next
// window, if they are still high then).
export const ALERT_GAP_MS = 4 * 3_600_000;
export const ALERT_REPEAT_MS = 24 * 3_600_000;

export function pickVolumeAlerts(state, list, nowMs, { minValue = 0, watchlist = [] } = {}) {
  state.alerted = state.alerted || {};
  for (const [s, at] of Object.entries(state.alerted)) if (nowMs - at > 3 * ALERT_REPEAT_MS) delete state.alerted[s];
  if (nowMs - (state.lastAlertAt || 0) < ALERT_GAP_MS) return [];
  const wl = new Set(watchlist);
  const picked = (list || []).filter((h) => (wl.has(h.symbol) || h.last24h >= minValue) && nowMs - (state.alerted[h.symbol] || 0) >= ALERT_REPEAT_MS);
  if (!picked.length) return [];
  for (const h of picked) state.alerted[h.symbol] = nowMs;
  state.lastAlertAt = nowMs;
  return picked;
}
