
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { getSignals } = require("./engine");

const app = express();
app.use(cors());
app.use(express.json());

const BASE = "https://testnet.binance.vision";
const FUTURES_BASE = "https://demo-fapi.binance.com";
const MODE = process.env.BINANCE_MODE || "SPOT_TESTNET";
if (!["SPOT_TESTNET", "FUTURES_DEMO"].includes(MODE)) {
  throw new Error("Unsupported BINANCE_MODE; live trading is not supported");
}
const FUTURES_DEMO = MODE === "FUTURES_DEMO";
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "DOGEUSDT"];
const LEGACY = new Set(["7604410", "7758007"]);
const MAX_BUY = 10;
const STOP_LOSS = 1;
const TAKE_PROFIT = 2;
const COOLDOWN = 30 * 60 * 1000;

let autoEnabled = false;
let autoBusy = false;
const inFlight = new Set();
let demoState = {
  balance: 10000,
  positions: {},
  history: [],
  updatedAt: null
};

function auth(req) {
  const token = process.env.DEMO_ORDER_TOKEN;
  return !!token && req.headers.authorization === `Bearer ${token}`;
}

function credentials() {
  const key = (process.env.BINANCE_API_KEY || "").trim();
  const secret = (process.env.BINANCE_API_SECRET || "").trim();
  if (!key || !secret) throw new Error("Binance API keys missing");
  return { key, secret };
}

async function binance(method, path, values = {}, signed = false) {
  const { key, secret } = credentials();
  const params = new URLSearchParams();

  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }

  if (signed) {
    params.set("recvWindow", "5000");
    params.set("timestamp", String(Date.now()));
    const q = params.toString();
    const sig = crypto.createHmac("sha256", secret).update(q).digest("hex");

    const url = `${BASE}${path}${method === "GET" ? "?" + q + "&signature=" + sig : ""}`;

    const response = await fetch(url, {
      method,
      headers: {
        "X-MBX-APIKEY": key,
        ...(method === "POST" ? {
          "Content-Type": "application/x-www-form-urlencoded"
        } : {})
      },
      ...(method === "POST" ? {
        body: q + "&signature=" + sig
      } : {})
    });

    const data = await response.json();
    if (!response.ok) throw new Error(data.msg || `Binance error ${response.status}`);
    return data;
  }

  const q = params.toString();
  const response = await fetch(`${BASE}${path}${q ? "?" + q : ""}`, {
    headers: { "X-MBX-APIKEY": key }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.msg || `Binance error ${response.status}`);
  return data;
}

// Read-only Futures diagnostics; never route a Spot order to Futures.
async function futuresRead(path, signed = false) {
  if (!["/fapi/v1/time", "/fapi/v3/account"].includes(path)) throw new Error("Unsupported Futures diagnostic");
  let query = "";
  const headers = { Accept: "application/json" };
  if (signed) {
    const { key, secret } = credentials();
    const clock = await futuresRead("/fapi/v1/time");
    if (!Number.isSafeInteger(clock.serverTime) || clock.serverTime <= 0) throw new Error("Invalid Binance server time");
    const params = new URLSearchParams({ recvWindow: "5000", timestamp: String(clock.serverTime) });
    const payload = params.toString();
    const signature = crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
    query = "?" + payload + "&signature=" + signature;
    headers["X-MBX-APIKEY"] = key;
  }
  const response = await fetch(FUTURES_BASE + path + query, {
    method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store"
  });
  let data;
  try { data = await response.json(); }
  catch { throw new Error("Binance returned a non-JSON response (" + response.status + ")"); }
  if (!response.ok || (typeof data.code === "number" && data.code < 0)) {
    const error = new Error(data.msg || "Binance HTTP " + response.status);
    error.binanceCode = typeof data.code === "number" ? data.code : null;
    throw error;
  }
  return data;
}

async function futuresCheck(req, res) {
  res.set("Cache-Control", "no-store");
  try {
    const account = await futuresRead("/fapi/v3/account", true);
    if (!Array.isArray(account.assets) || !Array.isArray(account.positions)) throw new Error("Unexpected Futures account response");
    res.json({ success: true, network: "Binance USD-M Futures Demo", authenticated: true, readOnlyCheck: true, orderExecution: true, executionVerified: false });
  } catch (error) {
    res.status(502).json({ success: false, network: "Binance USD-M Futures Demo", code: error.binanceCode ?? null, error: error.message, orderExecution: false });
  }
}

if (FUTURES_DEMO) require("./futures-paper").mount(app, auth);

app.get("/api/futures-demo/check", (req, res) => {
  if (!FUTURES_DEMO) return res.status(409).json({ success: false, error: "Futures Demo mode is not configured" });
  return futuresCheck(req, res);
});

// Isolate legacy Spot handlers while the Futures integration is verified.
app.use((req, res, next) => {
  if (!FUTURES_DEMO) return next();
  if (req.method === "GET" && req.path === "/api/binance-testnet/check") return futuresCheck(req, res);
  if (req.path.startsWith("/api/binance-testnet/") || req.path === "/api/monitor" ||
      req.path === "/api/signals" || req.path === "/api/auto/start") {
    return res.status(409).json({ success: false, mode: MODE, error: "Legacy Spot endpoint disabled during Futures Demo verification" });
  }
  return next();
});

app.get("/", (req, res) => {
  res.json({
    name: "Naksab 1",
    status: "online",
    network: FUTURES_DEMO ? "Binance USD-M Futures Demo" : "Binance Spot Testnet",
    orderExecution: true,
    ...(FUTURES_DEMO ? { executionVerified: false, executionRoute: "/api/futures-demo/exchange/status" } : {})
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    connected: true,
    engine: "Naksab 1",
    network: MODE,
    autoEnabled: FUTURES_DEMO ? null : autoEnabled,
    orderExecution: true,
    ...(FUTURES_DEMO ? { executionVerified: false, executionRoute: "/api/futures-demo/exchange/status" } : {}),
    symbols: SYMBOLS
  });
});

app.get("/api/signals", async (req, res) => {
  try {
    res.json({ success: true, signals: await getSignals() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/binance-testnet/check", async (req, res) => {
  try {
    const account = await binance("GET", "/api/v3/account", {
      omitZeroBalances: "true"
    }, true);
    res.json({
      success: true,
      network: "Binance Spot Testnet",
      canTrade: account.canTrade,
      assetsWithBalance: (account.balances || []).length
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/binance-testnet/balance", async (req, res) => {
  try {
    const account = await binance("GET", "/api/v3/account", {}, true);
    const usdt = account.balances.find(x => x.asset === "USDT") || {};
    res.json({
      success: true,
      asset: "USDT",
      free: Number(usdt.free || 0),
      locked: Number(usdt.locked || 0)
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/binance-testnet/btc-balance", async (req, res) => {
  try {
    const account = await binance("GET", "/api/v3/account", {}, true);
    const btc = account.balances.find(x => x.asset === "BTC") || {
      free: "0", locked: "0"
    };
    res.json({ success: true, BTC: btc });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Orders are considered Naksab 1 orders only if their client ID has N1_
// or they are the two previously confirmed BTC test orders.
async function projectTrades(symbol) {
  const orders = await binance("GET", "/api/v3/allOrders", {
    symbol, limit: 1000
  }, true);

  const ownedOrders = orders.filter(o =>
    String(o.clientOrderId || "").startsWith("N1_") ||
    (symbol === "BTCUSDT" && LEGACY.has(String(o.orderId)))
  );

  const ids = new Set(ownedOrders.map(o => String(o.orderId)));
  if (!ids.size) return [];

  const trades = await binance("GET", "/api/v3/myTrades", {
    symbol, limit: 1000
  }, true);

  return trades
    .filter(t => ids.has(String(t.orderId)))
    .sort((a, b) => a.time - b.time);
}

function accountSymbolTrades(trades, symbol) {
  const baseAsset = symbol.replace("USDT", "");
  let quantity = 0;
  let cost = 0;
  let realizedPnl = 0;
  let usdtFees = 0;
  const feesByAsset = {};

  for (const t of trades) {
    const qty = Number(t.qty);
    const quote = Number(t.quoteQty);
    const fee = Number(t.commission);
    const feeAsset = t.commissionAsset;

    feesByAsset[feeAsset] = (feesByAsset[feeAsset] || 0) + fee;

    if (feeAsset === "USDT") usdtFees += fee;

    if (t.isBuyer) {
      const netQty = qty - (feeAsset === baseAsset ? fee : 0);
      const totalCost = quote + (feeAsset === "USDT" ? fee : 0);
      quantity += netQty;
      cost += totalCost;
    } else {
      const soldQty = qty + (feeAsset === baseAsset ? fee : 0);
      const avgCost = quantity > 0 ? cost / quantity : 0;
      const usedQty = Math.min(soldQty, quantity);
      const proceeds = quote - (feeAsset === "USDT" ? fee : 0);

      if (soldQty > 0) {
        realizedPnl += proceeds * (usedQty / soldQty) - avgCost * usedQty;
      }

      quantity -= usedQty;
      cost -= avgCost * usedQty;

      if (quantity < 1e-12) {
        quantity = 0;
        cost = 0;
      }
    }
  }

  return {
    quantity: Math.max(0, quantity),
    averageEntry: quantity > 0 ? cost / quantity : 0,
    investedValue: Math.max(0, cost),
    realizedPnl,
    usdtFees,
    feesByAsset
  };
}

async function performanceData() {
  return Promise.all(SYMBOLS.map(async symbol => {
    const trades = await projectTrades(symbol);
    const p = accountSymbolTrades(trades, symbol);
    const ticker = await binance("GET", "/api/v3/ticker/price", { symbol });
    const currentPrice = Number(ticker.price);
    const currentValue = p.quantity * currentPrice;
    const unrealizedPnl = currentValue - p.investedValue;

    return {
      symbol,
      quantity: p.quantity,
      averageEntry: p.averageEntry,
      currentPrice,
      investedValue: p.investedValue,
      currentValue,
      realizedPnl: p.realizedPnl,
      unrealizedPnl,
      fees: p.usdtFees,
      feesByAsset: p.feesByAsset,
      totalPnl: p.realizedPnl + unrealizedPnl
    };
  }));
}

app.get("/api/binance-testnet/performance", async (req, res) => {
  try {
    res.json({
      success: true,
      mode: "TESTNET",
      performance: await performanceData()
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/binance-testnet/my-trades", async (req, res) => {
  try {
    const results = await Promise.all(SYMBOLS.map(async symbol => {
      const trades = await projectTrades(symbol);
      return {
        symbol,
        trades: trades.map(t => ({
          id: t.id,
          orderId: t.orderId,
          price: t.price,
          qty: t.qty,
          quoteQty: t.quoteQty,
          commission: t.commission,
          commissionAsset: t.commissionAsset,
          isBuyer: t.isBuyer,
          time: t.time
        }))
      };
    }));
    res.json({ success: true, mode: "TESTNET", trades: results });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/binance-testnet/trades", async (req, res) => {
  try {
    const results = await Promise.all(SYMBOLS.map(async symbol => {
      const orders = await binance("GET", "/api/v3/allOrders", {
        symbol, limit: 1000
      }, true);
      return {
        symbol,
        orders: orders.filter(o =>
          String(o.clientOrderId || "").startsWith("N1_") ||
          (symbol === "BTCUSDT" && LEGACY.has(String(o.orderId)))
        )
      };
    }));
    res.json({ success: true, mode: "TESTNET", trades: results });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

async function placeMarketOrder(symbol, side, amount, kind = "manual") {
  if (!SYMBOLS.includes(symbol)) throw new Error("Invalid symbol");
  if (!["BUY", "SELL"].includes(side)) throw new Error("Invalid side");

  const info = await binance("GET", "/api/v3/exchangeInfo", { symbol });
  const market = info.symbols?.[0];
  if (!market || market.status !== "TRADING") throw new Error("Symbol unavailable");

  const filters = market.filters || [];
  const lot = filters.find(f => f.filterType === "MARKET_LOT_SIZE" && Number(f.stepSize) > 0)
    || filters.find(f => f.filterType === "LOT_SIZE");
  if (!lot) throw new Error("Quantity rules unavailable");

  const clientOrderId = `N1_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const params = {
    symbol,
    side,
    type: "MARKET",
    newOrderRespType: "FULL",
    newClientOrderId: clientOrderId
  };

  if (side === "BUY") {
    const quote = Number(amount);
    if (!Number.isFinite(quote) || quote <= 0 || quote > MAX_BUY) {
      throw new Error("Buy amount must be between 0 and 10 USDT");
    }
    params.quoteOrderQty = quote.toFixed(2);
  } else {
    const position = accountSymbolTrades(await projectTrades(symbol), symbol);
    const qty = Number(amount);
    if (!Number.isFinite(qty) || qty <= 0) throw new Error("Invalid sell quantity");
    if (qty > position.quantity + 1e-12) {
      throw new Error("Sell quantity exceeds Naksab 1 owned quantity");
    }

    const ticker = await binance("GET", "/api/v3/ticker/price", { symbol });
    const price = Number(ticker.price);
    if (kind === "manual" && qty * price > 10.01) {
      throw new Error("Manual sell maximum is 10 USDT per order");
    }

    const step = Number(lot.stepSize);
    const precision = (lot.stepSize.split(".")[1] || "").replace(/0+$/, "").length;
    const rounded = Math.floor((qty + step * 1e-8) / step) * step;
    if (rounded <= 0 || rounded > position.quantity + 1e-12) {
      throw new Error("Invalid sell quantity after Binance rounding");
    }

    const minQty = Number(lot.minQty || 0);
    if (rounded < minQty) throw new Error("Quantity below Binance minimum");

    const minFilter = filters.find(f =>
      f.filterType === "NOTIONAL" || f.filterType === "MIN_NOTIONAL"
    );
    const minNotional = Number(minFilter?.minNotional || 0);
    if (rounded * price < minNotional) {
      throw new Error(`Minimum order value is ${minNotional} USDT`);
    }

    params.quantity = rounded.toFixed(precision);
  }

  return binance("POST", "/api/v3/order", params, true);
}

app.post("/api/binance-testnet/buy", async (req, res) => {
  try {
    if (!auth(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    const symbol = req.body.symbol || "BTCUSDT";
    if (!SYMBOLS.includes(symbol)) return res.status(400).json({ success: false, error: "Invalid symbol" });
    if (Number(req.body.amount || 10) > MAX_BUY) {
      return res.status(400).json({ success: false, error: "Maximum buy is 10 USDT" });
    }
    await binance("POST", "/api/v3/order/test", {
      symbol, side: "BUY", type: "MARKET",
      quoteOrderQty: Number(req.body.amount || 10).toFixed(2)
    }, true);
    res.json({ success: true, mode: "DRY RUN", message: "No order executed" });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

app.post("/api/binance-testnet/execute-buy", async (req, res) => {
  try {
    if (!auth(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    if (req.body.confirm !== "BUY_BTC_TESTNET_0.00021000") {
      return res.status(400).json({ success: false, error: "Confirmation required" });
    }
    const data = await placeMarketOrder("BTCUSDT", "BUY", 10, "manual");
    res.json({ success: true, mode: "TESTNET", ...data });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

app.post("/api/binance-testnet/manual-order", async (req, res) => {
  try {
    if (!auth(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
    const { symbol, side, amount, confirm } = req.body;
    if (confirm !== "NAKSAB1_MANUAL_TESTNET") {
      return res.status(400).json({ success: false, error: "Confirmation required" });
    }
    if (!SYMBOLS.includes(symbol) || !["BUY", "SELL"].includes(side)) {
      return res.status(400).json({ success: false, error: "Invalid order" });
    }
    const data = await placeMarketOrder(symbol, side, Number(amount), "manual");
    res.json({
      success: true,
      mode: "TESTNET",
      symbol: data.symbol,
      side: data.side,
      orderId: data.orderId,
      status: data.status,
      executedQty: data.executedQty,
      cummulativeQuoteQty: data.cummulativeQuoteQty,
      fills: data.fills || []
    });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

app.get("/api/monitor", async (req, res) => {
  try {
    const data = await performanceData();
    const btc = data.find(x => x.symbol === "BTCUSDT");
    res.json({
      success: true,
      mode: "TESTNET",
      symbol: "BTCUSDT",
      price: btc.currentPrice,
      quantity: btc.quantity,
      value: btc.currentValue,
      pnl: btc.realizedPnl + btc.unrealizedPnl
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/auto/status", (req, res) => {
  res.json({
    success: true,
    mode: MODE,
    enabled: autoEnabled,
    orderExecution: !FUTURES_DEMO,
    maxBuyUSDT: MAX_BUY,
    stopLossPercent: STOP_LOSS,
    takeProfitPercent: TAKE_PROFIT,
    cooldownMinutes: 30,
    symbols: SYMBOLS
  });
});

app.post("/api/auto/start", (req, res) => {
  if (!auth(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
  autoEnabled = true;
  res.json({ success: true, enabled: true, mode: "TESTNET" });
});

app.post("/api/auto/stop", (req, res) => {
  if (!auth(req)) return res.status(401).json({ success: false, error: "Unauthorized" });
  autoEnabled = false;
  res.json({ success: true, enabled: false, mode: "TESTNET" });
});

async function autoCycle() {
  if (FUTURES_DEMO || !autoEnabled || autoBusy) return;
  autoBusy = true;

  try {
    const signals = await getSignals();

    for (const symbol of SYMBOLS) {
      if (!autoEnabled) break;
      if (inFlight.has(symbol)) continue;

      const signal = signals.find(s => s.symbol === symbol);
      if (!signal || !Number.isFinite(Number(signal.price))) continue;

      const trades = await projectTrades(symbol);
      const position = accountSymbolTrades(trades, symbol);
      const price = Number(signal.price);
      const entry = position.averageEntry;

      let exitReason = "";
      if (position.quantity > 0 && entry > 0) {
        if (price <= entry * (1 - STOP_LOSS / 100)) exitReason = "STOP_LOSS";
        else if (price >= entry * (1 + TAKE_PROFIT / 100)) exitReason = "TAKE_PROFIT";
        else if (String(signal.signal).toUpperCase() === "SELL") exitReason = "SELL_SIGNAL";
      }

      if (exitReason && position.quantity > 0) {
        inFlight.add(symbol);
        try {
          await placeMarketOrder(symbol, "SELL", position.quantity, "auto");
        } finally {
          inFlight.delete(symbol);
        }
        continue;
      }

      if (position.quantity > 0 || String(signal.signal).toUpperCase() !== "BUY") continue;

      const lastTradeTime = trades.length ? Number(trades[trades.length - 1].time) : 0;
      if (lastTradeTime && Date.now() - lastTradeTime < COOLDOWN) continue;

      inFlight.add(symbol);
      try {
        await placeMarketOrder(symbol, "BUY", MAX_BUY, "auto");
      } catch (e) {
        console.error("Auto order failed:", symbol, e.message);
      } finally {
        inFlight.delete(symbol);
      }
    }
  } catch (e) {
    console.error("Auto cycle stopped for this cycle:", e.message);
  } finally {
    autoBusy = false;
  }
}

setInterval(autoCycle, 15000);

app.get("/api/demo-state", (req, res) => {
  res.json({ success: true, ...demoState });
});

app.post("/api/demo-state", (req, res) => {
  const d = req.body;
  if (!d || typeof d.balance !== "number" ||
      !d.positions || typeof d.positions !== "object" ||
      !Array.isArray(d.history)) {
    return res.status(400).json({ success: false });
  }
  demoState = { ...d, updatedAt: new Date().toISOString() };
  res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Naksab 1 ${MODE} server running on port ${PORT}`);
});
