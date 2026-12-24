
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { getSignals } = require("./engine");

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    name: "Naksab 1",
    status: "online",
    message: "Trading engine server is running"
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    connected: true,
    engine: "Naksab 1",
    symbols: ["BTCUSDT", "ETHUSDT", "DOGEUSDT"]
  });
});

app.get("/api/signals", async (req, res) => {
  try {
    const signals = await getSignals();
    res.json({ success: true, signals });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

let demoState = {
  balance: 10000,
  positions: {},
  history: [],
  updatedAt: null
};

app.post("/api/demo-state", (req, res) => {
  const d = req.body;
  if (!d || typeof d.balance !== "number" ||
      !d.positions || typeof d.positions !== "object" ||
      !Array.isArray(d.history)) {
    return res.status(400).json({success:false});
  }
  demoState = {...d, updatedAt: new Date().toISOString()};
  res.json({success:true});
});

app.get("/api/demo-state", (req, res) => {
  res.json({success:true, ...demoState});
});
app.get("/api/binance-testnet/check", async (req, res) => {
  const key = process.env.BINANCE_API_KEY;
  const secret = process.env.BINANCE_API_SECRET;

  if (!key || !secret) {
    return res.status(503).json({
      success: false,
      error: "API keys missing"
    });
  }

  try {
    const params = new URLSearchParams({
      omitZeroBalances: "true",
      recvWindow: "5000",
      timestamp: Date.now().toString()
    });

    const query = params.toString();
    const signature = crypto
      .createHmac("sha256", secret)
      .update(query)
      .digest("hex");

    const response = await fetch(
      `https://testnet.binance.vision/api/v3/account?${query}&signature=${signature}`,
      { headers: { "X-MBX-APIKEY": key } }
    );

    const data = await response.json();



    if (!response.ok) {
      return res.status(response.status).json({
        success: false,
        error: data.msg || "Binance connection failed"
      });
    }

    res.json({
      success: true,
      network: "Binance Spot Testnet",
      canTrade: data.canTrade,
      assetsWithBalance: (data.balances || []).length
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
app.get("/api/binance-testnet/balance", async (req, res) => {
  try {
    const params = new URLSearchParams({
      recvWindow: "5000",
      timestamp: Date.now().toString()
    });

    const query = params.toString();
    const signature = crypto
      .createHmac("sha256", process.env.BINANCE_API_SECRET)
      .update(query)
      .digest("hex");

    const response = await fetch(
      `https://testnet.binance.vision/api/v3/account?${query}&signature=${signature}`,
      { headers: { "X-MBX-APIKEY": process.env.BINANCE_API_KEY } }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    const usdt = data.balances.find(x => x.asset === "USDT");

    res.json({
      success: true,
      asset: "USDT",
      free: usdt.free,
      locked: usdt.locked
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/binance-testnet/buy", async (req, res) => {
  try {
    if (req.headers.authorization !== `Bearer ${process.env.DEMO_ORDER_TOKEN}`) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    const symbol = req.body.symbol || "BTCUSDT";

    if (!["BTCUSDT", "ETHUSDT", "DOGEUSDT"].includes(symbol)) {
      return res.status(400).json({ success: false, error: "Invalid symbol" });
    }

    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({ success: false, error: "Missing API keys" });
    }

    const params = new URLSearchParams({
      symbol,
      side: "BUY",
      type: "MARKET",
      quoteOrderQty: "10",
      recvWindow: "5000",
      timestamp: Date.now().toString()
    });

    const query = params.toString();

    const signature = crypto
      .createHmac("sha256", secret)
      .update(query)
      .digest("hex");

    const response = await fetch(
      "https://testnet.binance.vision/api/v3/order/test",
      {
        method: "POST",
        headers: {
          "X-MBX-APIKEY": key,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: query + "&signature=" + signature
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        success: false,
        binanceError: data
      });
    }

    res.json({
      success: true,
      mode: "DRY RUN",
      symbol,
      amount: "10 USDT",
      message: "Order validation successful. No trade executed."
    });

  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

    
app.post("/api/binance-testnet/execute-buy", async (req, res) => {
  try {
    if (req.headers.authorization !== `Bearer ${process.env.DEMO_ORDER_TOKEN}`) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    if (req.body.confirm !== "BUY_BTC_TESTNET_0.00021000") {
      return res.status(400).json({ success: false, error: "Confirmation required" });
    }

    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({ success: false, error: "Missing API keys" });
    }

    const params = new URLSearchParams({
      symbol: "BTCUSDT",
      side: "BUY",
      type: "MARKET",
      quantity: "0.00021000",
      recvWindow: "5000",
      timestamp: Date.now().toString()
    });

    const query = params.toString();
    const signature = crypto.createHmac("sha256", secret)
      .update(query).digest("hex");

    const response = await fetch(
      "https://testnet.binance.vision/api/v3/order",
      {
        method: "POST",
        headers: {
          "X-MBX-APIKEY": key,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: query + "&signature=" + signature
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        success: false,
        binanceError: data
      });
    }

    res.json({
      success: true,
      mode: "TESTNET",
      symbol: data.symbol,
      orderId: data.orderId,
      status: data.status,
      executedQty: data.executedQty,
      cummulativeQuoteQty: data.cummulativeQuoteQty
    });

  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

  

app.post("/api/binance-testnet/manual-order", async (req, res) => {
  try {
    const token = process.env.DEMO_ORDER_TOKEN;

    if (!token || req.headers.authorization !== `Bearer ${token}`) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized"
      });
    }

    const { symbol, side, amount, confirm } = req.body;

    if (confirm !== "NAKSAB1_MANUAL_TESTNET") {
      return res.status(400).json({
        success: false,
        error: "Confirmation required"
      });
    }

    if (!["BTCUSDT", "ETHUSDT", "DOGEUSDT"].includes(symbol) ||
        !["BUY", "SELL"].includes(side)) {
      return res.status(400).json({
        success: false,
        error: "Invalid order"
      });
    }

    const value = Number(amount);

    if (!Number.isFinite(value) || value <= 0) {
      return res.status(400).json({
        success: false,
        error: "Invalid amount"
      });
    }

    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({
        success: false,
        error: "Missing API keys"
      });
    }

    const base = "https://testnet.binance.vision";

    const signedRequest = async (endpoint, values) => {
      const p = new URLSearchParams({
        ...values,
        recvWindow: "5000",
        timestamp: Date.now().toString()
      });

      const q = p.toString();

      const sig = crypto.createHmac("sha256", secret)
        .update(q)
        .digest("hex");

      return fetch(`${base}${endpoint}?${q}&signature=${sig}`, {
        method: "POST",
        headers: {
          "X-MBX-APIKEY": key
        }
      });
    };

    const infoResponse = await fetch(
      `${base}/api/v3/exchangeInfo?symbol=${symbol}`
    );

    const info = await infoResponse.json();

    if (!infoResponse.ok) {
      return res.status(infoResponse.status).json(info);
    }

    const market = info.symbols?.[0];

    if (!market || market.status !== "TRADING") {
      return res.status(400).json({
        success: false,
        error: "Symbol unavailable"
      });
    }

    const filters = market.filters || [];

    const lot =
      filters.find(f =>
        f.filterType === "MARKET_LOT_SIZE" &&
        Number(f.stepSize) > 0
      ) ||
      filters.find(f => f.filterType === "LOT_SIZE");

    if (!lot) {
      return res.status(400).json({
        success: false,
        error: "Quantity rules unavailable"
      });
    }

    const tickerResponse = await fetch(
      `${base}/api/v3/ticker/price?symbol=${symbol}`
    );

    const ticker = await tickerResponse.json();

    if (!tickerResponse.ok) {
      return res.status(tickerResponse.status).json(ticker);
    }

    const price = Number(ticker.price);
    const params = {
      symbol,
      side,
      type: "MARKET"
    };

    if (side === "BUY") {
      if (value > 10) {
        return res.status(400).json({
          success: false,
          error: "Maximum buy is 10 USDT"
        });
      }

      const quoteAmount = Number(value.toFixed(2));

      if (quoteAmount <= 0) {
        return res.status(400).json({
          success: false,
          error: "Invalid USDT amount"
        });
      }

      params.quoteOrderQty = quoteAmount.toFixed(2);

    } else {
      const asset = symbol.replace("USDT", "");

      const accountParams = new URLSearchParams({
        timestamp: Date.now().toString(),
        recvWindow: "5000"
      });

      const aq = accountParams.toString();

      const asig = crypto.createHmac("sha256", secret)
        .update(aq)
        .digest("hex");

      const accountResponse = await fetch(
        `${base}/api/v3/account?${aq}&signature=${asig}`,
        {
          headers: {
            "X-MBX-APIKEY": key
          }
        }
      );

      const account = await accountResponse.json();

      if (!accountResponse.ok) {
        return res.status(accountResponse.status).json(account);
      }

      const holding = account.balances.find(
        x => x.asset === asset
      );

      const free = Number(holding?.free || 0);

      if (value > free) {
        return res.status(400).json({
          success: false,
          error: "Insufficient balance"
        });
      }

      const step = Number(lot.stepSize);
      const precision = (lot.stepSize.split(".")[1] || "")
        .replace(/0+$/, "").length;

      const quantity =
        Math.floor((value + step * 0.0000001) / step) * step;

      const minQty = Number(lot.minQty);
      const notional = quantity * price;

      if (quantity < minQty || quantity <= 0) {
        return res.status(400).json({
          success: false,
          error: "Quantity below Binance minimum"
        });
      }

      if (notional > 10) {
        return res.status(400).json({
          success: false,
          error: "Maximum sell value is 10 USDT"
        });
      }

      const minNotionalFilter = filters.find(
        f => f.filterType === "NOTIONAL" ||
             f.filterType === "MIN_NOTIONAL"
      );

      const minNotional = Number(
        minNotionalFilter?.minNotional || 0
      );

      if (notional < minNotional) {
        return res.status(400).json({
          success: false,
          error: `Minimum order value is ${minNotional} USDT`
        });
      }

      params.quantity = quantity.toFixed(precision);
    }

    const response = await signedRequest(
      "/api/v3/order",
      params
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        success: false,
        binanceError: data
      });
    }

   const fills = (data.fills || []).map(fill => ({
  price: Number(fill.price),
  qty: Number(fill.qty),
  commission: Number(fill.commission),
  commissionAsset: fill.commissionAsset
}));

const totalCommission = fills.reduce(
  (sum, fill) => sum + fill.commission,
  0
);

res.json({
  success: true,
  mode: "TESTNET",
  symbol: data.symbol,
  side: data.side,
  orderId: data.orderId,
  status: data.status,
  executedQty: data.executedQty,
  cummulativeQuoteQty: data.cummulativeQuoteQty,
  averagePrice: Number(data.cummulativeQuoteQty) /
    Number(data.executedQty || 1),
  fills,
  totalCommission
});

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});


  

const PORT = process.env.PORT || 3000;
app.get("/api/binance-testnet/btc-balance", async (req, res) => {
  try {
    const p = new URLSearchParams({
      timestamp: Date.now().toString(),
      recvWindow: "5000"
    });
    const q = p.toString();
    const sig = crypto.createHmac("sha256", process.env.BINANCE_API_SECRET)
      .update(q).digest("hex");

    const r = await fetch(
      `https://testnet.binance.vision/api/v3/account?${q}&signature=${sig}`,
      { headers: { "X-MBX-APIKEY": process.env.BINANCE_API_KEY } }
    );

    const d = await r.json();
    if (!r.ok) return res.status(r.status).json(d);

    const btc = d.balances.find(x => x.asset === "BTC");
    res.json({ success: true, BTC: btc || { free: "0", locked: "0" } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/monitor", async (req, res) => {
  try {
    const base = "https://testnet.binance.vision";
    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    const params = new URLSearchParams({
      timestamp: Date.now().toString(),
      recvWindow: "5000"
    });

    const query = params.toString();
    const signature = crypto
      .createHmac("sha256", secret)
      .update(query)
      .digest("hex");

    const [accountResponse, priceResponse] = await Promise.all([
      fetch(`${base}/api/v3/account?${query}&signature=${signature}`, {
        headers: { "X-MBX-APIKEY": key }
      }),
      fetch(`${base}/api/v3/ticker/price?symbol=BTCUSDT`)
    ]);

    const account = await accountResponse.json();
    const ticker = await priceResponse.json();

    if (!accountResponse.ok) {
      return res.status(accountResponse.status).json(account);
    }

    if (!priceResponse.ok) {
      return res.status(priceResponse.status).json(ticker);
    }

    const btc = account.balances.find(x => x.asset === "BTC");
    const qty = Number(btc?.free || 0) + Number(btc?.locked || 0);
    const price = Number(ticker.price);
   const value = qty * price;
const pnl = 0;

    res.json({
      success: true,
      mode: "TESTNET",
      symbol: "BTCUSDT",
      price,
      quantity: qty,
      value,
      pnl
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});

app.get("/api/binance-testnet/trades", async (req, res) => {
  try {
    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({
        success: false,
        error: "Missing API keys"
      });
    }

    const symbols = ["BTCUSDT", "ETHUSDT", "DOGEUSDT"];

    const results = await Promise.all(
      symbols.map(async symbol => {
        const params = new URLSearchParams({
          symbol,
          limit: "100",
          timestamp: Date.now().toString(),
          recvWindow: "5000"
        });

        const query = params.toString();
        const signature = crypto
          .createHmac("sha256", secret)
          .update(query)
          .digest("hex");

        const response = await fetch(
          `https://testnet.binance.vision/api/v3/allOrders?${query}&signature=${signature}`,
          {
            headers: {
              "X-MBX-APIKEY": key
            }
          }
        );

        const data = await response.json();

        if (!response.ok) {
          throw new Error(
            `${symbol}: ${data.msg || "Binance error"}`
          );
        }

        return {
          symbol,
          orders: data.filter(order => order.status === "FILLED")
        };
      })
    );

    res.json({
      success: true,
      mode: "TESTNET",
      trades: results
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});

app.get("/api/binance-testnet/my-trades", async (req, res) => {
  try {
    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({
        success: false,
        error: "Missing API keys"
      });
    }

    const symbols = ["BTCUSDT", "ETHUSDT", "DOGEUSDT"];

    const results = await Promise.all(
      symbols.map(async symbol => {
        const params = new URLSearchParams({
          symbol,
          limit: "1000",
          timestamp: Date.now().toString(),
          recvWindow: "5000"
        });

        const query = params.toString();
        const signature = crypto
          .createHmac("sha256", secret)
          .update(query)
          .digest("hex");

        const response = await fetch(
          `https://testnet.binance.vision/api/v3/myTrades?${query}&signature=${signature}`,
          {
            headers: {
              "X-MBX-APIKEY": key
            }
          }
        );

        const data = await response.json();

        if (!response.ok) {
          throw new Error(
            `${symbol}: ${data.msg || "Binance error"}`
          );
        }

        return {
          symbol,
          trades: data.map(trade => ({
            id: trade.id,
            orderId: trade.orderId,
            price: trade.price,
            qty: trade.qty,
            quoteQty: trade.quoteQty,
            commission: trade.commission,
            commissionAsset: trade.commissionAsset,
            isBuyer: trade.isBuyer,
            time: trade.time
          }))
        };
      })
    );

    res.json({
      success: true,
      mode: "TESTNET",
      trades: results
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});
app.get("/api/binance-testnet/performance", async (req, res) => {
  try {
    const key = process.env.BINANCE_API_KEY;
    const secret = process.env.BINANCE_API_SECRET;

    if (!key || !secret) {
      return res.status(503).json({
        success: false,
        error: "Missing API keys"
      });
    }

    const symbols = ["BTCUSDT", "ETHUSDT", "DOGEUSDT"];

    const results = await Promise.all(
      symbols.map(async symbol => {
        const params = new URLSearchParams({
          symbol,
          limit: "1000",
          timestamp: Date.now().toString(),
          recvWindow: "5000"
        });

        const query = params.toString();
        const signature = crypto
          .createHmac("sha256", secret)
          .update(query)
          .digest("hex");

        const response = await fetch(
          `https://testnet.binance.vision/api/v3/myTrades?${query}&signature=${signature}`,
          {
            headers: {
              "X-MBX-APIKEY": key
            }
          }
        );

        const trades = await response.json();

        if (!response.ok) {
          throw new Error(`${symbol}: ${trades.msg || "Binance error"}`);
        }

        let quantity = 0;
        let cost = 0;
        let realizedPnl = 0;
        let fees = 0;

        for (const trade of trades) {
          const qty = Number(trade.qty);
          const quote = Number(trade.quoteQty);
          const commission = Number(trade.commission);

          if (trade.commissionAsset === "USDT") {
            fees += commission;
          }

          if (trade.isBuyer) {
            quantity += qty;
            cost += quote;

            if (trade.commissionAsset === symbol.replace("USDT", "")) {
              quantity -= commission;
            }
          } else {
            if (quantity > 0) {
              const averageCost = cost / quantity;
              const soldQty = Math.min(qty, quantity);

              realizedPnl += (quote * (soldQty / qty)) -
                (averageCost * soldQty);

              quantity -= soldQty;
              cost -= averageCost * soldQty;
            }
          }
        }

        const priceResponse = await fetch(
          `https://testnet.binance.vision/api/v3/ticker/price?symbol=${symbol}`
        );
        const priceData = await priceResponse.json();

        if (!priceResponse.ok) {
          throw new Error(`${symbol}: Could not get current price`);
        }

        const currentPrice = Number(priceData.price);
        const unrealizedPnl =
          quantity > 0 ? (quantity * currentPrice) - cost : 0;

        return {
          symbol,
          quantity,
          averageEntry: quantity > 0 ? cost / quantity : 0,
          currentPrice,
          investedValue: cost,
          currentValue: quantity * currentPrice,
          realizedPnl,
          unrealizedPnl,
          fees,
          totalPnl: realizedPnl + unrealizedPnl - fees
        };
      })
    );

    res.json({
      success: true,
      mode: "TESTNET",
      performance: results
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Naksab 1 running on port ${PORT}`);
});

