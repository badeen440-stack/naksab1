"use strict";
const crypto = require("node:crypto");
const path = require("node:path");
const BASE = "https://demo-fapi.binance.com";
const SYMBOLS = ["BTCUSDT","ETHUSDT","DOGEUSDT"];
const SETTINGS = Object.freeze({initialBalance:10000,notional:10,maxPositions:3,stopPercent:0.4,targetPercent:0.8,feeRate:0.0005,lossLimit:1,cooldownMs:60000,maxHoldMs:300000,cycleMs:5000});
const positive = n => Number.isFinite(n) && n > 0;
function ema(a,n) { const k=2/(n+1); return a.reduce((p,x,i)=>i===0?x:p+(x-p)*k,0); }
function rsi(a,n=14) {
  if(a.length<=n) return NaN;
  let g=0,l=0;
  for(let i=1;i<=n;i++){ const d=a[i]-a[i-1]; g+=Math.max(d,0)/n; l+=Math.max(-d,0)/n; }
  for(let i=n+1;i<a.length;i++){const d=a[i]-a[i-1];g=(g*(n-1)+Math.max(d,0))/n;l=(l*(n-1)+Math.max(-d,0))/n;}
  return l===0?(g===0?50:100):100-100/(1+g/l);
}
function analyze(rows,now) {
  const closed=rows.filter(x=>Array.isArray(x)&&Number(x[6])<now).slice(-100);
  const prices=closed.map(x=>Number(x[4]));
  if(prices.length<60 || !prices.every(positive)) throw Error("Insufficient valid closed candles");
  const last=closed.at(-1), candleTime=Number(last[0]);
  if(!Number.isFinite(candleTime)||now-Number(last[6])>120000) throw Error("Stale candle data");
  const e20=ema(prices,20),e50=ema(prices,50),rs=rsi(prices),previous=rsi(prices.slice(0,-1));
  let signal="HOLD";
  if(e20>e50 && previous<=50 && rs>50 && rs<70) signal="LONG";
  if(e20<e50 && previous>=50 && rs<50 && rs>30) signal="SHORT";
  return {signal,ema20:e20,ema50:e50,rsi:rs,candleTime};
}
function pnl(p,price) { return (p.side==="LONG"?1:-1)*(price-p.entry)*p.quantity-SETTINGS.feeRate*(p.entry+price)*p.quantity; }
function createPaper(){
  let balance=SETTINGS.initialBalance, enabled=false, day=new Date().toISOString().slice(0,10), daily=0;
  const positions=new Map(), history=[], lastClose=new Map(), lastCandle=new Map();
  function rollover(now){const d=new Date(now).toISOString().slice(0,10);if(d!==day){day=d;daily=0;}}
  function open(symbol,side,price,candleTime,now){
    rollover(now);
    if(!SYMBOLS.includes(symbol)||!["LONG","SHORT"].includes(side)||!positive(price)) return false;
    if(!enabled||daily<=-SETTINGS.lossLimit||positions.has(symbol)||positions.size>=SETTINGS.maxPositions||
       balance<SETTINGS.notional*(positions.size+1)||lastCandle.get(symbol)===candleTime||
       now-(lastClose.get(symbol)??-Infinity)<SETTINGS.cooldownMs) return false;
    const sign=side==="LONG"?1:-1;
    positions.set(symbol,{symbol,side,entry:price,quantity:SETTINGS.notional/price,
      stop:price*(1-sign*SETTINGS.stopPercent/100),target:price*(1+sign*SETTINGS.targetPercent/100),openedAt:now});
    lastCandle.set(symbol,candleTime);return true;
  }
  function close(symbol,price,reason,now){
    rollover(now);const p=positions.get(symbol);if(!p||!positive(price))return false;
    const profit=pnl(p,price);balance+=profit;daily+=profit;positions.delete(symbol);lastClose.set(symbol,now);
    history.unshift({...p,exit:price,profit,reason,closedAt:now,fees:(p.entry+price)*p.quantity*SETTINGS.feeRate});
    if(history.length>200)history.pop();if(daily<=-SETTINGS.lossLimit)enabled=false;return true;
  }
  function step(symbol,quote,sig,now){
    const {bid,ask}=quote;
    if(!positive(bid)||!positive(ask)||ask<bid||now-quote.at>12000)return;
    const p=positions.get(symbol);
    if(p){const x=p.side==="LONG"?bid:ask;const stop=p.side==="LONG"?x<=p.stop:x>=p.stop;const target=p.side==="LONG"?x>=p.target:x<=p.target;
      if(stop||target||now-p.openedAt>=SETTINGS.maxHoldMs) close(symbol,x,stop?"STOP_LOSS":target?"TAKE_PROFIT":"TIME_LIMIT",now);
      return;
    }
    if(!sig||now-sig.candleTime>180000||(ask-bid)/bid>0.0015)return;
    if(sig.signal==="LONG"||sig.signal==="SHORT")open(symbol,sig.signal,sig.signal==="LONG"?ask:bid,sig.candleTime,now);
  }
  return {positions,history,step,close,setEnabled(v){rollover(Date.now());enabled=Boolean(v)&&daily>-SETTINGS.lossLimit;return enabled;},
    snapshot(quotes,now=Date.now()){rollover(now);return {enabled,balance,dailyPnl:daily,
      realizedPnl:balance-SETTINGS.initialBalance,positions:[...positions.values()].map(p=>{const q=quotes.get(p.symbol);const fresh=q&&now-q.at<=12000;
        return {...p,mark:fresh?(p.side==="LONG"?q.bid:q.ask):null,unrealizedPnl:fresh?pnl(p,p.side==="LONG"?q.bid:q.ask):null};}),history:history.slice(0,40)};}};
}
function selfTest(){
  const assert=require("node:assert/strict"),now=Date.now();
  const p=createPaper(),q=new Map();
  assert.equal(rsi(Array(30).fill(10)),50);
  assert.equal(p.step("BTCUSDT",{bid:100,ask:100,at:now},{signal:"LONG",candleTime:now},now),undefined);
  assert.equal(p.positions.size,0);
  p.setEnabled(true);
  p.step("BTCUSDT",{bid:100,ask:100,at:now},{signal:"LONG",candleTime:now},now);
  p.step("ETHUSDT",{bid:100,ask:100,at:now},{signal:"SHORT",candleTime:now},now);
  assert.equal(p.positions.size,2);
  p.step("BTCUSDT",{bid:99,ask:99,at:now+1},null,now+1);
  p.step("ETHUSDT",{bid:99,ask:99,at:now+1},null,now+1);
  assert.equal(p.positions.size,0);
  assert.equal(p.history[0].reason,"TAKE_PROFIT");assert(p.history[0].profit>0);
  assert.equal(p.history[1].reason,"STOP_LOSS");assert(p.history[1].profit<0);
  p.step("BTCUSDT",{bid:100,ask:100,at:now+2},{signal:"LONG",candleTime:now+2},now+2);
  assert.equal(p.positions.size,0);
  p.setEnabled(false);assert.equal(p.snapshot(q).enabled,false);
  return {passed:true,cases:10};
}
const testResult=selfTest();
function mount(app,auth){
  const paper=createPaper(),quotes=new Map(),signals=new Map();
  let busy=false,lastCycle=null,lastError=null,marketFailures=0,marketRetryAt=0,testBusy=false,lastTest=0,signalFetched=0;
  async function request(endpoint,params={},signed=false,method="GET"){
    const allowedGet=["/fapi/v1/time","/fapi/v1/klines","/fapi/v1/ticker/bookTicker","/fapi/v1/exchangeInfo","/fapi/v3/account","/fapi/v1/positionSide/dual"];
    if((method==="GET"&&!allowedGet.includes(endpoint))||(method==="POST"&&endpoint!=="/fapi/v1/order/test")||!["GET","POST"].includes(method))throw Error("Endpoint disabled");
    const query=new URLSearchParams(Object.entries(params).map(([k,v])=>[k,String(v)])),headers={Accept:"application/json"};
    if(signed){const key=(process.env.BINANCE_API_KEY||"").trim(),secret=(process.env.BINANCE_API_SECRET||"").trim();if(!key||!secret)throw Error("Missing credentials");
      const t=await request("/fapi/v1/time");if(!Number.isSafeInteger(t.serverTime))throw Error("Invalid exchange time");
      query.set("timestamp",String(t.serverTime));query.set("recvWindow","5000");
      query.set("signature",crypto.createHmac("sha256",secret).update(query.toString()).digest("hex"));headers["X-MBX-APIKEY"]=key;
    }
    const r=await fetch(BASE+endpoint+(query.size?"?"+query:""),{method,headers,redirect:"error",signal:AbortSignal.timeout(8000),cache:"no-store"});
    let d;try{d=await r.json();}catch{throw Error("Binance HTTP "+r.status);}
    if(!r.ok||(typeof d.code==="number"&&d.code<0)){const e=Error(d.msg||"Binance HTTP "+r.status);e.code=d.code??null;e.http=r.status;throw e;}
    return d;
  }
  async function cycle(){
    if(busy||Date.now()<marketRetryAt)return;busy=true;
    try{
      const book=await Promise.all(SYMBOLS.map(async symbol=>[symbol,await request("/fapi/v1/ticker/bookTicker",{symbol})]));
      const now=Date.now();
      for(const [symbol,b] of book){const bid=Number(b.bidPrice),ask=Number(b.askPrice);if(!positive(bid)||!positive(ask)||ask<bid)throw Error("Invalid market quote");quotes.set(symbol,{bid,ask,at:now});}
      // Exits are evaluated before fetching new candles.
      for(const symbol of SYMBOLS)if(paper.positions.has(symbol))paper.step(symbol,quotes.get(symbol),null,now);
      if(now-signalFetched>=15000){
        const all=await Promise.allSettled(SYMBOLS.map(async symbol=>[symbol,analyze(await request("/fapi/v1/klines",{symbol,interval:"1m",limit:101}),Date.now())]));
        for(let i=0;i<all.length;i++){const r=all[i];if(r.status==="fulfilled")signals.set(...r.value);else signals.delete(SYMBOLS[i]);}
        signalFetched=Date.now();
      }
      const t=Date.now();
      for(const symbol of SYMBOLS)paper.step(symbol,quotes.get(symbol),signals.get(symbol),t);
      lastCycle=t;lastError=signals.size===SYMBOLS.length?null:"Some signals unavailable";marketFailures=0;
    }catch(e){lastError=e.message;marketFailures++;marketRetryAt=Date.now()+Math.min(120000,5000*2**Math.min(marketFailures,5));}
    finally{busy=false;}
  }
  const timer=setInterval(()=>void cycle(),SETTINGS.cycleMs);timer.unref();void cycle();
  app.use("/api/futures-demo",(req,res,next)=>{res.set("Cache-Control","no-store");next();});
  app.get("/futures",(req,res)=>{res.set("Cache-Control","no-store");res.sendFile(path.join(__dirname,"futures.html"));});
  app.get("/api/futures-demo/status",(req,res)=>{
    const now=Date.now();
    res.json({success:true,network:"Binance USD-M Futures Demo",mode:"PAPER_SIMULATION",orderExecution:false,
      sessionOnly:true,settings:SETTINGS,selfTest:testResult,lastCycle,lastError,marketHealthy:lastCycle!==null&&now-lastCycle<30000&&!lastError,
      signals:SYMBOLS.map(symbol=>{const q=quotes.get(symbol),s=signals.get(symbol);return {symbol,...(s||{signal:"HOLD"}),bid:q&&now-q.at<=12000?q.bid:null,ask:q&&now-q.at<=12000?q.ask:null};}),...paper.snapshot(quotes,now)});
  });
  function guard(req,res,next){if(!auth(req))return res.status(401).json({success:false,error:"Unauthorized"});next();}
  app.post("/api/futures-demo/paper/start",guard,(req,res)=>{
    if(req.body.confirm!=="PAPER_ONLY")return res.status(400).json({success:false,error:"Confirmation required"});
    if(lastError||!lastCycle||Date.now()-lastCycle>30000)return res.status(503).json({success:false,error:"Market data unavailable"});
    const enabled=paper.setEnabled(true);res.status(enabled?200:409).json({success:enabled,enabled,orderExecution:false,...(!enabled?{error:"Daily simulated loss limit reached"}:{})});
  });
  app.post("/api/futures-demo/paper/stop",guard,(req,res)=>{paper.setEnabled(false);res.json({success:true,enabled:false,orderExecution:false});});
  app.post("/api/futures-demo/paper/close",guard,(req,res)=>{
    const symbol=req.body.symbol,p=paper.positions.get(symbol),q=quotes.get(symbol),now=Date.now();
    if(!p||!q||now-q.at>12000)return res.status(409).json({success:false,error:"No position or fresh price"});
    paper.close(symbol,p.side==="LONG"?q.bid:q.ask,"MANUAL",now);
    res.json({success:true,orderExecution:false});
  });
  app.get("/api/futures-demo/account",guard,async(req,res)=>{
    try{const d=await request("/fapi/v3/account",{},true),a=d.assets?.find(x=>x.asset==="USDT");
      res.json({success:true,network:"Binance USD-M Futures Demo",walletBalance:a?.walletBalance??null,availableBalance:a?.availableBalance??null,
        openPositions:(d.positions||[]).filter(x=>Number(x.positionAmt)!==0).map(x=>({symbol:x.symbol,positionAmt:x.positionAmt,entryPrice:x.entryPrice,unrealizedProfit:x.unrealizedProfit})),orderExecution:false});
    }catch(e){res.status(502).json({success:false,code:e.code??null,error:e.message});}
  });
  app.post("/api/futures-demo/order-test",guard,async(req,res)=>{
    if(req.body.confirm!=="VALIDATION_ONLY"||!SYMBOLS.includes(req.body.symbol)||!["LONG","SHORT"].includes(req.body.side))return res.status(400).json({success:false,error:"Invalid validation request"});
    if(testBusy||Date.now()-lastTest<15000)return res.status(429).json({success:false,error:"Test rate limit"});
    testBusy=true;lastTest=Date.now();
    try{
      const symbol=req.body.symbol,side=req.body.side==="LONG"?"BUY":"SELL";
      const [info,book,mode]=await Promise.all([request("/fapi/v1/exchangeInfo"),request("/fapi/v1/ticker/bookTicker",{symbol}),request("/fapi/v1/positionSide/dual",{},true)]);
      const m=info.symbols?.find(x=>x.symbol===symbol&&x.status==="TRADING");
      if(!m)throw Error("Market unavailable");
      const f=m.filters.find(x=>x.filterType==="MARKET_LOT_SIZE")||m.filters.find(x=>x.filterType==="LOT_SIZE");
      const min=Number(m.filters.find(x=>x.filterType==="MIN_NOTIONAL")?.notional||0),step=Number(f?.stepSize),price=Number(side==="BUY"?book.askPrice:book.bidPrice);
      if(!positive(step)||!positive(price)||!positive(Number(f?.minQty)))throw Error("Market size rules unavailable");
      const decimals=(String(f.stepSize).split(".")[1]||"").replace(/0+$/,"").length;
      const qty=Math.ceil(Math.max(Number(f.minQty),min*1.03/price)/step-1e-10)*step;
      if(!positive(qty)||qty>Number(f.maxQty)||qty*price>200)throw Error("Test quantity outside safety limit");
      const positionSide=mode.dualSidePosition===true||mode.dualSidePosition==="true"?req.body.side:"BOTH";
      await request("/fapi/v1/order/test",{symbol,side,positionSide,type:"MARKET",quantity:qty.toFixed(decimals)},true,"POST");
      res.json({success:true,mode:"VALIDATION_ONLY",symbol,side:req.body.side,quantity:qty.toFixed(decimals),estimatedNotional:qty*price,orderExecution:false});
    }catch(e){res.status(502).json({success:false,code:e.code??null,error:e.message,orderExecution:false});}
    finally{testBusy=false;}
  });
}
module.exports={mount,selfTest,createPaper,analyze,rsi,pnl};