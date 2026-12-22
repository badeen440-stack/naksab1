
const express = require("express");
const cors = require("cors");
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

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Naksab 1 running on port ${PORT}`);
});

