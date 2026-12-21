'use strict';
/**
 * Naksab 1 - paper trading engine.
 * PAPER MODE ONLY: no API keys, no orders are ever sent to Binance.
 * Only PUBLIC market data is read (WebSocket + REST, no authentication).
 */
const fs = require('fs');
const path = require('path');

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT'];
const START_BALANCE = 1000;

// Public market-data hosts. The ".vision" hosts work from regions where
// api.binance.com is blocked (e.g. some US data centers), so they come first.
const REST_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];
const WS_HOSTS = ['wss://data-stream.binance.vision', 'wss://stream.binance.com:9443'];

const DEFAULTS = {
  positionPct: 10, // % of current equity used per trade
  slPct: 1.5, // stop-loss %
  tpPct: 3, // take-profit %
  maxOpen: 3, // max simultaneous open positions
  rsiPeriod: 14,
  emaFast: 9,
  emaSlow: 21,
  rsiBuy: 28, // oversold level that can trigger an entry
  rsiMax: 70, // do not enter on an EMA cross if RSI is above this
  feePct: 0.1, // simulated trading fee per side (%)
};

const LIMITS = {
  positionPct: [1, 50],
  slPct: [0.1, 20],
  tpPct: [0.1, 50],
  maxOpen: [1, 5],
  rsiPeriod: [2, 50],
  emaFast: [2, 50],
  emaSlow: [3, 100],
  rsiBuy: [5, 50],
  rsiMax: [50, 95],
  feePct: [0, 1],
};

/* ---------- indicators ---------- */
function emaSeries(values, period) {
  const out = [];
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function rsi(values, period) {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + (d > 0 ? d : 0)) / period;
    loss = (loss * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

const round = (n, d = 8) => Math.round(n * 10 ** d) / 10 ** d;

class Engine {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
    this.file = path.join(this.dataDir, 'state.json');
    this.symbols = SYMBOLS;
    this.settings = { ...DEFAULTS };
    this.botRunning = true;
    this.cash = START_BALANCE;
    this.positions = [];
    this.trades = [];
    this.equityCurve = [];
    this.nextId = 1;
    this.startedAt = Date.now();

    this.prices = {};
    this.candles = {}; // symbol -> [{t, c}] closed 1m candles
    this.conn = { source: null, lastTick: 0, host: null, error: null };
    this.lastEquitySample = 0;
    this.lastHistoryTry = 0;
    this.dirty = false;
    this.ws = null;
    this.wsAttempts = 0;
    this.hostIdx = 0;
    this.stopped = false;
    this.timers = [];
    this.polling = false;

    for (const s of this.symbols) this.candles[s] = [];
    this.load();
  }

  /* ---------- lifecycle ---------- */
  start(opts = {}) {
    this.stopped = false;
    if (opts.feed !== false) {
      this.loadHistory();
      this.connectWS();
      this.timers.push(setInterval(() => this.watchdog(), 5000));
    }
    this.timers.push(setInterval(() => this.save(), 10000));
  }

  stop() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.timers = [];
    try {
      if (this.ws) this.ws.close();
    } catch (_) {}
    this.save(true);
  }

  /* ---------- persistence ---------- */
  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (typeof raw.cash === 'number') this.cash = raw.cash;
      if (Array.isArray(raw.positions)) this.positions = raw.positions;
      if (Array.isArray(raw.trades)) this.trades = raw.trades;
      if (Array.isArray(raw.equityCurve)) this.equityCurve = raw.equityCurve;
      if (raw.settings) this.settings = this.cleanSettings({ ...DEFAULTS, ...raw.settings });
      if (typeof raw.botRunning === 'boolean') this.botRunning = raw.botRunning;
      if (raw.nextId) this.nextId = raw.nextId;
      if (raw.startedAt) this.startedAt = raw.startedAt;
    } catch (_) {
      /* first run or unreadable file: start fresh */
    }
  }

  save(force = false) {
    if (!this.dirty && !force) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const data = {
        cash: this.cash,
        positions: this.positions,
        trades: this.trades.slice(-500),
        equityCurve: this.equityCurve.slice(-1440),
        settings: this.settings,
        botRunning: this.botRunning,
        nextId: this.nextId,
        startedAt: this.startedAt,
      };
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch (e) {
      console.error('[engine] save failed:', e.message);
    }
  }

  /* ---------- Binance public data ---------- */
  async restGet(pathAndQuery) {
    let lastErr = null;
    for (let i = 0; i < REST_HOSTS.length; i++) {
      const host = REST_HOSTS[(this.hostIdx + i) % REST_HOSTS.length];
      try {
        const res = await fetch(host + pathAndQuery, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return await res.json();
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('REST failed');
  }

  async loadHistory() {
    this.lastHistoryTry = Date.now();
    for (const s of this.symbols) {
      if (this.candles[s].length >= 60) continue;
      try {
        const rows = await this.restGet(`/api/v3/klines?symbol=${s}&interval=1m&limit=200`);
        rows.pop(); // drop the still-open candle
        this.candles[s] = rows.map((r) => ({ t: r[0], c: parseFloat(r[4]) }));
        if (!this.prices[s] && rows.length) this.prices[s] = parseFloat(rows[rows.length - 1][4]);
      } catch (e) {
        this.conn.error = 'history: ' + e.message;
      }
    }
  }

  connectWS() {
    if (this.stopped) return;
    if (typeof WebSocket === 'undefined') {
      this.conn.error = 'WebSocket not available in this Node version (need Node 22+); using REST polling';
      return;
    }
    const host = WS_HOSTS[this.hostIdx % WS_HOSTS.length];
    const streams = this.symbols.map((s) => s.toLowerCase() + '@kline_1m').join('/');
    let ws;
    try {
      ws = new WebSocket(`${host}/stream?streams=${streams}`);
    } catch (e) {
      this.conn.error = 'ws: ' + e.message;
      return this.scheduleReconnect();
    }
    this.ws = ws;
    ws.onopen = () => {
      this.wsAttempts = 0;
      this.conn.host = host;
      this.conn.error = null;
      console.log('[engine] Binance WebSocket connected:', host);
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        const k = msg.data && msg.data.k;
        if (!k) return;
        this.conn.source = 'websocket';
        this.ingestPrice(k.s, parseFloat(k.c));
        if (k.x) this.ingestClosedCandle(k.s, k.t, parseFloat(k.c));
      } catch (_) {}
    };
    ws.onerror = () => {
      this.conn.error = 'websocket error (' + host + ')';
    };
    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
        this.scheduleReconnect();
      }
    };
  }

  scheduleReconnect() {
    if (this.stopped) return;
    this.wsAttempts++;
    this.hostIdx++; // rotate to the next host
    const delay = Math.min(30000, 1500 * this.wsAttempts);
    setTimeout(() => this.connectWS(), delay);
  }

  async watchdog() {
    const now = Date.now();
    // Fill missing history
    const need = this.symbols.some((s) => this.candles[s].length < 60);
    if (need && now - this.lastHistoryTry > 30000) this.loadHistory();
    // REST price fallback when the stream is silent
    if (now - this.conn.lastTick > 15000 && !this.polling) {
      this.polling = true;
      try {
        const q = encodeURIComponent(JSON.stringify(this.symbols));
        const rows = await this.restGet('/api/v3/ticker/price?symbols=' + q);
        this.conn.source = 'rest';
        for (const r of rows) this.ingestPrice(r.symbol, parseFloat(r.price));
        this.conn.error = null;
      } catch (e) {
        this.conn.error = 'rest: ' + e.message;
      }
      this.polling = false;
    }
    // equity curve sample every minute
    if (now - this.lastEquitySample >= 60000 && this.conn.lastTick) {
      this.lastEquitySample = now;
      this.equityCurve.push({ t: now, e: round(this.equity(), 2) });
      if (this.equityCurve.length > 1440) this.equityCurve.shift();
      this.dirty = true;
    }
  }

  /* ---------- market events ---------- */
  ingestPrice(symbol, price, ts = Date.now()) {
    if (!this.symbols.includes(symbol) || !isFinite(price) || price <= 0) return;
    this.prices[symbol] = price;
    this.conn.lastTick = ts;
    this.checkExits(symbol);
  }

  ingestClosedCandle(symbol, t, close) {
    const arr = this.candles[symbol];
    if (!arr) return;
    if (arr.length && arr[arr.length - 1].t >= t) return;
    arr.push({ t, c: close });
    if (arr.length > 300) arr.shift();
    this.evaluateSignal(symbol);
  }

  /* ---------- strategy (RSI + EMA) ---------- */
  indicators(symbol) {
    const s = this.settings;
    const closes = this.candles[symbol].map((x) => x.c);
    const fast = emaSeries(closes, s.emaFast);
    const slow = emaSeries(closes, s.emaSlow);
    const n = closes.length - 1;
    const r = rsi(closes, s.rsiPeriod);
    if (n < 1 || fast[n] === undefined || slow[n] === undefined || fast[n - 1] === undefined || slow[n - 1] === undefined) {
      return { ready: false, rsi: r, emaFast: fast[n] ?? null, emaSlow: slow[n] ?? null };
    }
    return {
      ready: r !== null,
      rsi: r,
      emaFast: fast[n],
      emaSlow: slow[n],
      crossUp: fast[n - 1] <= slow[n - 1] && fast[n] > slow[n],
      crossDown: fast[n - 1] >= slow[n - 1] && fast[n] < slow[n],
    };
  }

  evaluateSignal(symbol) {
    if (!this.botRunning) return;
    const ind = this.indicators(symbol);
    if (!ind.ready) return;
    const s = this.settings;
    const open = this.positions.find((p) => p.symbol === symbol);

    if (open) {
      if (open.source === 'bot' && ind.crossDown) this.closePosition(open.id, 'SIGNAL_EXIT');
      return;
    }
    if (this.positions.length >= s.maxOpen) return;
    const oversold = ind.rsi < s.rsiBuy;
    const trendEntry = ind.crossUp && ind.rsi < s.rsiMax;
    if (oversold || trendEntry) {
      try {
        this.openPosition(symbol, this.equity() * (s.positionPct / 100), 'bot');
      } catch (_) {}
    }
  }

  /* ---------- paper trading core ---------- */
  equity() {
    let v = this.cash;
    for (const p of this.positions) v += p.qty * (this.prices[p.symbol] || p.entry);
    return v;
  }

  openPosition(symbol, usdt, source = 'manual') {
    if (!this.symbols.includes(symbol)) throw new Error('Unknown symbol');
    const price = this.prices[symbol];
    if (!price) throw new Error('No live price yet for ' + symbol);
    usdt = Math.floor(usdt * 100) / 100;
    if (!isFinite(usdt) || usdt < 10) throw new Error('Minimum trade size is 10 USDT');
    if (usdt > this.cash + 1e-9) throw new Error('Not enough virtual balance');
    const s = this.settings;
    const fee = usdt * (s.feePct / 100);
    const pos = {
      id: this.nextId++,
      symbol,
      side: 'LONG',
      source,
      usdt,
      qty: (usdt - fee) / price,
      entry: price,
      sl: price * (1 - s.slPct / 100),
      tp: price * (1 + s.tpPct / 100),
      openedAt: Date.now(),
    };
    this.cash -= usdt;
    this.positions.push(pos);
    this.dirty = true;
    this.save();
    return pos;
  }

  closePosition(id, reason = 'MANUAL') {
    const i = this.positions.findIndex((p) => p.id === id);
    if (i < 0) throw new Error('Position not found');
    const p = this.positions[i];
    const price = this.prices[p.symbol] || p.entry;
    const gross = p.qty * price;
    const net = gross - gross * (this.settings.feePct / 100);
    const pnl = net - p.usdt;
    this.cash += net;
    this.positions.splice(i, 1);
    const trade = {
      id: p.id,
      symbol: p.symbol,
      side: p.side,
      source: p.source,
      usdt: round(p.usdt, 2),
      qty: p.qty,
      entry: p.entry,
      exit: price,
      pnl: round(pnl, 4),
      pnlPct: round((pnl / p.usdt) * 100, 3),
      reason,
      openedAt: p.openedAt,
      closedAt: Date.now(),
    };
    this.trades.push(trade);
    if (this.trades.length > 500) this.trades.shift();
    this.dirty = true;
    this.save();
    return trade;
  }

  checkExits(symbol) {
    const price = this.prices[symbol];
    for (const p of this.positions.filter((x) => x.symbol === symbol)) {
      if (price <= p.sl) this.closePosition(p.id, 'STOP_LOSS');
      else if (price >= p.tp) this.closePosition(p.id, 'TAKE_PROFIT');
    }
  }

  /* ---------- controls ---------- */
  setBot(running) {
    this.botRunning = !!running;
    this.dirty = true;
    this.save();
  }

  cleanSettings(input) {
    const out = { ...this.settings };
    for (const key of Object.keys(DEFAULTS)) {
      if (input[key] === undefined) continue;
      const v = Number(input[key]);
      if (!isFinite(v)) continue;
      const [lo, hi] = LIMITS[key];
      out[key] = Math.min(hi, Math.max(lo, v));
    }
    if (['maxOpen', 'rsiPeriod', 'emaFast', 'emaSlow'].some((k) => input[k] !== undefined)) {
      ['maxOpen', 'rsiPeriod', 'emaFast', 'emaSlow'].forEach((k) => (out[k] = Math.round(out[k])));
    }
    if (out.emaFast >= out.emaSlow) out.emaFast = Math.max(2, out.emaSlow - 1);
    return out;
  }

  updateSettings(input) {
    this.settings = this.cleanSettings(input || {});
    this.dirty = true;
    this.save();
    return this.settings;
  }

  reset() {
    this.cash = START_BALANCE;
    this.positions = [];
    this.trades = [];
    this.equityCurve = [];
    this.nextId = 1;
    this.startedAt = Date.now();
    this.dirty = true;
    this.save();
  }

  /* ---------- state for the dashboard ---------- */
  snapshot() {
    const now = Date.now();
    const age = this.conn.lastTick ? now - this.conn.lastTick : null;
    let status = 'connecting';
    if (age !== null) status = age < 15000 ? 'live' : 'offline';
    else if (this.conn.error) status = 'offline';

    const equity = this.equity();
    const positions = this.positions.map((p) => {
      const price = this.prices[p.symbol] || p.entry;
      const value = p.qty * price;
      const pnl = value - value * (this.settings.feePct / 100) - p.usdt;
      return { ...p, price, pnl: round(pnl, 4), pnlPct: round((pnl / p.usdt) * 100, 3) };
    });

    const wins = this.trades.filter((t) => t.pnl > 0).length;
    const daily = {};
    for (const t of this.trades) {
      const d = new Date(t.closedAt).toISOString().slice(0, 10);
      const row = (daily[d] = daily[d] || { date: d, pnl: 0, trades: 0, wins: 0 });
      row.pnl += t.pnl;
      row.trades++;
      if (t.pnl > 0) row.wins++;
    }

    const indicators = {};
    for (const s of this.symbols) {
      const i = this.indicators(s);
      indicators[s] = {
        rsi: i.rsi === null || i.rsi === undefined ? null : round(i.rsi, 2),
        emaFast: i.emaFast ?? null,
        emaSlow: i.emaSlow ?? null,
        candles: this.candles[s].length,
      };
    }

    return {
      now,
      mode: 'PAPER',
      connection: {
        status,
        source: this.conn.source,
        host: this.conn.host,
        lastTickAgeMs: age,
        error: this.conn.error,
      },
      bot: { running: this.botRunning },
      settings: this.settings,
      symbols: this.symbols,
      startBalance: START_BALANCE,
      balance: round(this.cash, 2),
      equity: round(equity, 2),
      pnl: round(equity - START_BALANCE, 2),
      pnlPct: round(((equity - START_BALANCE) / START_BALANCE) * 100, 3),
      prices: this.prices,
      indicators,
      positions,
      trades: this.trades.slice(-100).reverse(),
      daily: Object.values(daily)
        .sort((a, b) => (a.date < b.date ? 1 : -1))
        .slice(0, 14)
        .map((d) => ({ ...d, pnl: round(d.pnl, 2) })),
      stats: {
        trades: this.trades.length,
        wins,
        winRate: this.trades.length ? round((wins / this.trades.length) * 100, 1) : 0,
        realizedPnl: round(this.trades.reduce((a, t) => a + t.pnl, 0), 2),
      },
      equityCurve: this.equityCurve.slice(-300),
    };
  }
}

module.exports = { Engine, emaSeries, rsi, SYMBOLS, DEFAULTS, START_BALANCE };
