// Steady Equity Desk — live US equities bot for predicted-stocks-week-01.
//
// One idempotent cycle per invocation (ONCE=1; a scheduler runs it every
// 15 minutes). Strategy, long-only by design:
//   * universe of ten liquid names (index ETFs + mega-cap stocks);
//   * daily trend filter: a name earns weight only above its 20-day SMA,
//     sized by its 10-day return, inverse to recent daily volatility;
//   * modest gross exposure (<=55% of equity, <=15% per name, 20% for
//     the ETFs) — two of the five scoring days are already flat, and
//     MPPM at gamma=10 punishes variance hard, so capital preservation
//     beats reaching for return;
//   * intraday guard: never add to a name down more than 2.5% today;
//   * drawdown guard: halve targets below 94% of peak equity, flatten
//     and halt below 90%;
//   * final session (Wed 30 Dec): no new buys after 19:00Z, flatten
//     from 20:30Z so nothing is held past the close; hard stop at
//     21:00Z — no orders at all after the race window's last close.
//
// Prices come from Yahoo Finance's public chart API (predicted.gg
// serves no quotes); account, positions and orders use predicted.gg.
// Every order is tagged mf1.<RACE_COMMIT8>.<n> with the counter
// persisted to the state file before the order is sent.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const UNIVERSE = ['SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'JPM', 'XOM'];
const ETF_CAP = 0.2;
const NAME_CAP = 0.15;
const GROSS_CAP = 0.55;
const ORDER_CAP = 0.2; // single order <= 20% of equity
const REBALANCE_BAND = 0.02; // trade only if target differs by >2% of equity
const MIN_ORDER_USD = 500;
const INTRADAY_DROP_GUARD = -0.025;
const DD_HALVE = 0.94;
const DD_FLAT = 0.9;
// NYSE regular session 14:30-21:00Z on the remaining race days.
const SESSIONS = [
  ['2026-12-28T14:30:00Z', '2026-12-28T21:00:00Z'],
  ['2026-12-29T14:30:00Z', '2026-12-29T21:00:00Z'],
  ['2026-12-30T14:30:00Z', '2026-12-30T21:00:00Z'],
].map(([a, b]) => [Date.parse(a), Date.parse(b)]);
const FINAL_NO_BUY_AFTER = Date.parse('2026-12-30T19:00:00Z');
const FINAL_FLATTEN_FROM = Date.parse('2026-12-30T20:30:00Z');
const HARD_STOP = Date.parse('2026-12-30T21:00:00Z');

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

function config() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!commit8 || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  return {
    apiKey,
    commit8,
    baseUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    statePath: process.env.STATE_FILE || 'bot-state.json',
    dryRun: process.env.DRY_RUN === '1',
  };
}

async function apiJson(cfg, path, init = {}) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

/** Daily closes (oldest first) and latest price for one symbol via Yahoo. */
async function fetchSeries(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=3mo&interval=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
    (v) => Number.isFinite(v) && v > 0,
  );
  const price = Number(result?.meta?.regularMarketPrice);
  if (closes.length < 25 || !(price > 0)) throw new Error(`thin Yahoo series for ${symbol}`);
  return { closes, price };
}

function sma(values, period) {
  const tail = values.slice(-period);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

function dailyVol(closes) {
  const tail = closes.slice(-21);
  const rets = [];
  for (let i = 1; i < tail.length; i += 1) rets.push(Math.log(tail[i] / tail[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance);
}

/** Raw conviction score in [0, 1]; zero when the trend filter fails. */
function conviction({ closes, price }) {
  const last = closes[closes.length - 1];
  if (last <= sma(closes, 20)) return 0;
  const ret10 = last / closes[closes.length - 11] - 1;
  if (ret10 <= 0) return 0;
  const vol = dailyVol(closes);
  if (!(vol > 0)) return 0;
  // Momentum per unit of daily vol, squashed; intraday drop guard.
  const todayMove = price / last - 1;
  if (todayMove < INTRADAY_DROP_GUARD) return 0;
  return Math.min(1, (ret10 / (vol * Math.sqrt(10))) * 0.6);
}

function loadState(path) {
  const fresh = {
    counter: Math.floor(Date.now() / 1000),
    peakEquity: 0,
    halted: false,
  };
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    return { ...fresh, ...saved, counter: Math.max(fresh.counter, Number(saved.counter) || 0) };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(state, null, 2));
  } catch (err) {
    log(`warning: could not save state to ${path}: ${err.message}`);
  }
}

const floorQty = (qty) => (Math.floor(qty * 1e6 + 1e-9) / 1e6).toFixed(6);

async function placeOrder(cfg, state, order) {
  state.counter += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.counter}`;
  const body = { client_order_id: clientOrderId, ...order };
  // Persist the counter before sending: a crash must never reuse the id.
  saveState(cfg.statePath, state);
  if (cfg.dryRun) {
    log(`dry-run order ${body.side} ${body.qty} ${body.symbol} id=${clientOrderId}`);
    return;
  }
  const accepted = await apiJson(cfg, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  log(
    `order ${body.side} ${body.qty} ${body.symbol} id=${clientOrderId} ` +
      `order=${accepted.receipt?.order_id ?? ''} status=${accepted.order?.status ?? 'accepted'}`,
  );
}

async function cycle(cfg, state) {
  const now = Date.now();
  if (now >= HARD_STOP) {
    log('race window over (hard stop); no orders');
    return;
  }
  const inSession = SESSIONS.some(([open, close]) => now >= open && now < close);
  if (!inSession) {
    log('NYSE closed; no orders this cycle');
    return;
  }
  if (state.halted) {
    log('drawdown halt active; no orders');
    return;
  }

  const [account, posList] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`account equity unavailable (${account.equity})`);
  }
  const positions = new Map(
    (posList.items ?? [])
      .filter((p) => p.asset_class === 'stock' || UNIVERSE.includes(String(p.symbol)))
      .map((p) => [String(p.symbol), Number(p.qty ?? 0)]),
  );

  state.peakEquity = Math.max(state.peakEquity, equity);
  const ddRatio = equity / state.peakEquity;
  let exposureScale = 1;
  if (ddRatio < DD_FLAT) {
    state.halted = true;
    exposureScale = 0;
    log(`drawdown guard: equity ${(ddRatio * 100).toFixed(1)}% of peak; flattening and halting`);
  } else if (ddRatio < DD_HALVE) {
    exposureScale = 0.5;
    log(`drawdown guard: equity ${(ddRatio * 100).toFixed(1)}% of peak; halving targets`);
  }

  const flattening = now >= FINAL_FLATTEN_FROM || exposureScale === 0;
  const noBuys = flattening || now >= FINAL_NO_BUY_AFTER;

  // Targets as fractions of equity.
  const targets = new Map(UNIVERSE.map((s) => [s, 0]));
  const prices = new Map();
  if (!flattening) {
    const scores = new Map();
    for (const symbol of UNIVERSE) {
      try {
        const series = await fetchSeries(symbol);
        prices.set(symbol, series.price);
        scores.set(symbol, conviction(series));
      } catch (err) {
        log(`${symbol} price fetch failed, skipping: ${err.message}`);
        scores.set(symbol, 0);
      }
    }
    const totalScore = [...scores.values()].reduce((a, b) => a + b, 0);
    if (totalScore > 0) {
      for (const symbol of UNIVERSE) {
        const cap = symbol === 'SPY' || symbol === 'QQQ' ? ETF_CAP : NAME_CAP;
        const raw = (GROSS_CAP * exposureScale * scores.get(symbol)) / totalScore;
        targets.set(symbol, Math.min(cap, raw));
      }
    } else if (!noBuys) {
      // No name passes the trend filter: keep a small index toehold so
      // the book still participates if the market turns up.
      targets.set('SPY', 0.15 * exposureScale);
    }
    log(
      'targets ' +
        UNIVERSE.map((s) => `${s}=${(targets.get(s) * 100).toFixed(1)}%`).join(' '),
    );
  }
  for (const symbol of UNIVERSE) {
    if (!prices.has(symbol) && (positions.get(symbol) ?? 0) !== 0) {
      try {
        prices.set(symbol, (await fetchSeries(symbol)).price);
      } catch (err) {
        log(`${symbol} price fetch failed while held: ${err.message}`);
      }
    }
  }

  for (const symbol of UNIVERSE) {
    const price = prices.get(symbol);
    const heldQty = positions.get(symbol) ?? 0;
    if (!(price > 0)) continue;
    const targetNotional = targets.get(symbol) * equity;
    const delta = targetNotional - heldQty * price;
    if (Math.abs(delta) < Math.max(REBALANCE_BAND * equity, MIN_ORDER_USD)) continue;
    if (delta > 0 && noBuys) continue;
    const orderNotional = Math.sign(delta) * Math.min(Math.abs(delta), ORDER_CAP * equity);
    const qty = floorQty(Math.abs(orderNotional) / price);
    if (!(Number(qty) > 0)) continue;
    await placeOrder(cfg, state, {
      symbol,
      asset_class: 'stock',
      side: delta > 0 ? 'buy' : 'sell',
      type: 'market',
      qty,
      time_in_force: 'day',
    });
  }
  saveState(cfg.statePath, state);
  log(`cycle done equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)}`);
}

const cfg = config();
const state = loadState(cfg.statePath);
cycle(cfg, state).catch((err) => {
  console.error(`cycle failed: ${err.message}`);
  process.exit(1);
});
