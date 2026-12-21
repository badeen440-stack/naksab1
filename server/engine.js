
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "DOGEUSDT"];

const BASES = [
  "https://data-api.binance.vision",
  "https://api.binance.com"
];

async function getCandles(symbol) {
  for (const base of BASES) {
    try {
      const response = await fetch(
        `${base}/api/v3/klines?symbol=${symbol}&interval=15m&limit=100`
      );

      if (!response.ok) continue;

      const data = await response.json();

      return data.slice(0, -1).map(candle => ({
        close: Number(candle[4]),
        time: candle[0]
      }));
    } catch (error) {
      continue;
    }
  }

  throw new Error(`Cannot fetch ${symbol} candles`);
}

function ema(values, period) {
  const multiplier = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result = values[i] * multiplier + result * (1 - multiplier);
  }

  return result;
}

function rsi(values, period = 14) {
  let gains = 0;
  let losses = 0;

  for (let i = values.length - period - 1; i < values.length - 1; i++) {
    const change = values[i + 1] - values[i];

    if (change > 0) gains += change;
    else losses -= change;
  }

  if (losses === 0) return 100;

  const rs = gains / losses;
  return 100 - (100 / (1 + rs));
}

async function analyze(symbol) {
  const candles = await getCandles(symbol);
  const closes = candles.map(c => c.close);

  const fast = ema(closes.slice(-20), 20);
  const slow = ema(closes.slice(-50), 50);

  const currentRSI = rsi(closes);
  const previousRSI = rsi(closes.slice(0, -1));

  let signal = "HOLD";

  if (
    fast > slow &&
    previousRSI <= 40 &&
    currentRSI > 40
  ) {
    signal = "BUY";
  } else if (
    fast < slow ||
    currentRSI > 70
  ) {
    signal = "SELL";
  }

  return {
    symbol,
    price: closes[closes.length - 1],
    ema20: fast,
    ema50: slow,
    rsi: currentRSI,
    signal,
    candleTime: candles[candles.length - 1].time
  };
}

async function getSignals() {
  return Promise.all(
    SYMBOLS.map(async symbol => {
      try {
        return await analyze(symbol);
      } catch (error) {
        return {
          symbol,
          signal: "ERROR",
          error: error.message
        };
      }
    })
  );
}

module.exports = { getSignals };

