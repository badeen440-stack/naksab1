"use strict";
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const BASE = "https://demo-fapi.binance.com";
const SYMBOLS = ["BTCUSDT","ETHUSDT","DOGEUSDT"];
const SETTINGS = Object.freeze({initialBalance:10000,notional:10,maxPositions:3,stopPercent:0.4,targetPercent:0.8,feeRate:0.0005,lossLimit:1,cooldownMs:120000,maxHoldMs:900000,cycleMs:5000});
const FILTER = Object.freeze({maxAtrPct:0.25,maxFiveRangePct:0.65,minEfficiency:0.35,maxSpreadPct:0.08,maxDriftPct:0.25,maxQuoteJumpPct:0.30,shockPauseMs:60000});
const FAST_DEMO = false;
const AUTO_MAX = 3;
const MAX_NOTIONAL = 10;
const MAX_TOTAL_NOTIONAL = 30;
const STATE_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || "";
const BOOT_DELAY = 60000;
const positive = n => Number.isFinite(n) && n > 0;
function ema(a,n) { const k=2/(n+1); return a.reduce((p,x,i)=>i===0?x:p+(x-p)*k,0); }
function rsi(a,n=14) {
  if(a.length<=n) return NaN;
  let g=0,l=0;
  for(let i=1;i<=n;i++){ const d=a[i]-a[i-1]; g+=Math.max(d,0)/n; l+=Math.max(-d,0)/n; }
  for(let i=n+1;i<a.length;i++){const d=a[i]-a[i-1];g=(g*(n-1)+Math.max(d,0))/n;l=(l*(n-1)+Math.max(-d,0))/n;}
  return l===0?(g===0?50:100):100-100/(1+g/l);
}
function volatility(candles){
  const last=candles.at(-1),base=last?.close;
  if(!positive(base)||candles.length<16||candles.some(c=>![c.high,c.low,c.close].every(positive)||c.high<c.low||c.close>c.high||c.close<c.low))throw Error("Invalid volatility candles");
  const recent=candles.slice(-15),tr=recent.slice(1).map((c,i)=>Math.max(c.high-c.low,Math.abs(c.high-recent[i].close),Math.abs(c.low-recent[i].close)));
  const atrPct=tr.reduce((a,b)=>a+b,0)/tr.length/base*100;
  const five=candles.slice(-5),fiveRangePct=(Math.max(...five.map(c=>c.high))-Math.min(...five.map(c=>c.low)))/base*100;
  const ten=candles.slice(-11).map(c=>c.close),travel=ten.slice(1).reduce((a,p,i)=>a+Math.abs(p-ten[i]),0);
  const efficiency=travel>0?Math.abs(ten.at(-1)-ten[0])/travel:0;
  const reason=atrPct>FILTER.maxAtrPct||fiveRangePct>FILTER.maxFiveRangePct?"HIGH_VOLATILITY":efficiency<FILTER.minEfficiency?"CHOPPY_MARKET":null;
  return {atrPct,fiveRangePct,efficiency,reason,reference:base};
}
function entryBlock(sig,q,now,shockUntil=0){
  if(!sig||!q||!positive(q.bid)||!positive(q.ask)||q.ask<q.bid||!Number.isFinite(q.at)||now-q.at>12000||!Number.isFinite(sig.candleTime)||now-sig.candleTime>180000)return "STALE_DATA";
  if(!sig.volatility||!positive(sig.volatility.reference))return "MISSING_FILTER";
  if(sig.volatility.reason)return sig.volatility.reason;
  if(now<shockUntil)return "PRICE_SHOCK";
  const spread=(q.ask-q.bid)/q.bid*100;
  if(spread>FILTER.maxSpreadPct)return "WIDE_SPREAD";
  if(sig.estimatedMovePct!=null&&sig.estimatedMovePct<2*(SETTINGS.feeRate*200+spread+0.03))return "FEE_EDGE";
  if(Math.abs((q.bid+q.ask)/2-sig.volatility.reference)/sig.volatility.reference*100>FILTER.maxDriftPct)return "PRICE_DRIFT";
  return null;
}
function rankedDirection(e20,e50,rs,prices,v){
  if(![e20,e50,rs,prices.at(-1),prices.at(-6)].every(Number.isFinite)||!positive(e50)||!positive(prices.at(-6)))throw Error("Invalid ranking inputs");
  const trend=(e20-e50)/e50*100,momentum=(prices.at(-1)-prices.at(-6))/prices.at(-6)*100;
  const score=trend*2+momentum+(rs-50)*0.008;
  return {direction:score>=0?"LONG":"SHORT",score:Math.abs(score)/(1+Math.max(0,v.atrPct)*2)};
}
function qualityDirection(prices,closed,v){
  const e20=ema(prices,20),e50=ema(prices,50),rs=rsi(prices);
  // Aggregate complete 5-minute closes, never use an unfinished bucket.
  const five=closed.filter(x=>(Number(x[0])+60000)%300000===0).map(x=>Number(x[4]));
  if(five.length<15)return {direction:"HOLD",reason:"CONFIRM_TREND",score:0,estimatedMovePct:0};
  const higherFast=ema(five,5),higherSlow=ema(five,13);
  const momentum=(prices.at(-1)-prices.at(-4))/prices.at(-4)*100;
  const trend=(e20-e50)/e50*100, higher=(higherFast-higherSlow)/higherSlow*100;
  const move=v.atrPct*Math.sqrt(15); // heuristic range proxy, not a return forecast
  const long=trend>0.025&&higher>0.025&&momentum>0.035&&rs>=52&&rs<=68&&prices.at(-1)>e20;
  const short=trend< -0.025&&higher< -0.025&&momentum< -0.035&&rs>=32&&rs<=48&&prices.at(-1)<e20;
  const direction=long?"LONG":short?"SHORT":"HOLD";
  return {direction:v.reason?"HOLD":direction,reason:v.reason||(direction==="HOLD"?"CONFIRM_TREND":null),score:Math.abs(trend)+Math.abs(higher)+Math.abs(momentum),estimatedMovePct:move};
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
  const v=volatility(closed.map(x=>({high:Number(x[2]),low:Number(x[3]),close:Number(x[4])})));
  const rank=qualityDirection(prices,closed,v);
  return {signal:rank.direction,rawSignal:signal,qualityReason:rank.reason,score:rank.score,estimatedMovePct:rank.estimatedMovePct,ema20:e20,ema50:e50,rsi:rs,candleTime,volatility:v};
}
function timedProfit(p,price,now){return now-p.openedAt>=SETTINGS.maxHoldMs && pnl(p,price)>0;}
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
      if(stop||target||timedProfit(p,x,now)) close(symbol,x,stop?"STOP_LOSS":target?"TAKE_PROFIT":"PROFIT_AFTER_15M",now);
      return;
    }
    if(!sig||entryBlock(sig,quote,now))return;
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
  const trend=Array.from({length:30},(_,i)=>({close:100+i*.02,high:100+i*.02+.02,low:100+i*.02-.02}));
  const choppy=Array.from({length:30},(_,i)=>({close:100+(i%2)*.04,high:100+(i%2)*.04+.02,low:100+(i%2)*.04-.02}));
  const volatile=trend.map(c=>({...c,high:c.close+1,low:c.close-1}));
  assert.equal(volatility(trend).reason,null);
  assert.equal(volatility(choppy).reason,"CHOPPY_MARKET");
  assert.equal(volatility(volatile).reason,"HIGH_VOLATILITY");
  const ref=trend.at(-1).close,sg={candleTime:now,volatility:volatility(trend)},quote={bid:ref,ask:ref+.01,at:now};
  assert.equal(entryBlock(sg,quote,now),null);
  assert.equal(entryBlock({...sg,volatility:volatility(choppy)}, {bid:100.04,ask:100.05,at:now},now),"CHOPPY_MARKET");
  assert.equal(entryBlock({...sg,estimatedMovePct:0.05},quote,now),"FEE_EDGE");
  assert.equal(qualityDirection(Array(100).fill(100),Array.from({length:100},(_,i)=>[i*60000,0,0,0,100]),volatility(choppy)).direction,"HOLD");
  assert.equal(rankedDirection(101,100,60,[100,100,100,100,100,101],{atrPct:0.1}).direction,"LONG");
  assert.equal(rankedDirection(99,100,40,[100,100,100,100,100,99],{atrPct:0.1}).direction,"SHORT");
  assert.equal(entryBlock(sg,{...quote,ask:ref+1},now),"WIDE_SPREAD");
  assert.equal(entryBlock(sg,{bid:ref+1,ask:ref+1.01,at:now},now),"PRICE_DRIFT");
  assert.equal(entryBlock(sg,quote,now,now+1000),"PRICE_SHOCK");
  assert.equal(entryBlock(sg,{...quote,at:now-13000},now),"STALE_DATA");
  assert.equal(p.step("BTCUSDT",{bid:100,ask:100,at:now},{signal:"LONG",candleTime:now,volatility:{reference:100}},now),undefined);
  assert.equal(p.positions.size,0);
  p.setEnabled(true);
  p.step("BTCUSDT",{bid:100,ask:100,at:now},{signal:"LONG",candleTime:now,volatility:{reference:100}},now);
  p.step("ETHUSDT",{bid:100,ask:100,at:now},{signal:"SHORT",candleTime:now,volatility:{reference:100}},now);
  assert.equal(p.positions.size,2);
  p.step("BTCUSDT",{bid:99,ask:99,at:now+1},null,now+1);
  p.step("ETHUSDT",{bid:99,ask:99,at:now+1},null,now+1);
  assert.equal(p.positions.size,0);
  assert.equal(p.history[0].reason,"TAKE_PROFIT");assert(p.history[0].profit>0);
  assert.equal(p.history[1].reason,"STOP_LOSS");assert(p.history[1].profit<0);
  p.step("BTCUSDT",{bid:100,ask:100,at:now+2},{signal:"LONG",candleTime:now+2,volatility:{reference:100}},now+2);
  assert.equal(p.positions.size,0);
  p.setEnabled(false);assert.equal(p.snapshot(q).enabled,false);
  const held={side:"LONG",entry:100,quantity:1,openedAt:now-SETTINGS.maxHoldMs};
  assert.equal(timedProfit(held,99.9,now),false);assert.equal(timedProfit(held,100.05,now),false);assert.equal(timedProfit(held,100.3,now),true);
  return {passed:true,cases:26};
}
const testResult=selfTest();
function mount(app,auth){
  const paper=createPaper(),quotes=new Map(),signals=new Map(),shockUntil=new Map();
  let busy=false,lastCycle=null,lastError=null,marketFailures=0,marketRetryAt=0,testBusy=false,lastTest=0,signalFetched=0;
  async function request(endpoint,params={},signed=false,method="GET"){
    const allowedGet=["/fapi/v1/time","/fapi/v1/klines","/fapi/v1/ticker/bookTicker","/fapi/v1/exchangeInfo","/fapi/v3/account","/fapi/v1/positionSide/dual","/fapi/v3/positionRisk","/fapi/v1/openOrders","/fapi/v1/openAlgoOrders","/fapi/v1/order","/fapi/v1/userTrades","/fapi/v1/allOrders"];
    if((method==="GET"&&!allowedGet.includes(endpoint))||(method==="POST"&&!["/fapi/v1/order/test","/fapi/v1/order","/fapi/v1/algoOrder"].includes(endpoint))||(method==="DELETE"&&endpoint!=="/fapi/v1/algoOrder")||!["GET","POST","DELETE"].includes(method))throw Error("Endpoint disabled");
    const query=new URLSearchParams(Object.entries(params).map(([k,v])=>[k,String(v)])),headers={Accept:"application/json"};
    if(signed){const key=(process.env.BINANCE_API_KEY||"").trim(),secret=(process.env.BINANCE_API_SECRET||"").trim();if(!key||!secret)throw Error("Missing credentials");
      const t=await request("/fapi/v1/time");if(!Number.isSafeInteger(t.serverTime))throw Error("Invalid exchange time");
      query.set("timestamp",String(t.serverTime));query.set("recvWindow","5000");
      query.set("signature",crypto.createHmac("sha256",secret).update(query.toString()).digest("hex"));headers["X-MBX-APIKEY"]=key;
    }
    let r;try{r=await fetch(BASE+endpoint+(query.size?"?"+query:""),{method,headers,redirect:"error",signal:AbortSignal.timeout(8000),cache:"no-store"});}catch{const e=Error("Binance network request failed");e.readRetry=method==="GET";throw e;}
    let d;try{d=await r.json();}catch{const e=Error("Binance HTTP "+r.status);e.readRetry=method==="GET"&&(r.status>=500||r.status===429);throw e;}
    if(!r.ok||(typeof d.code==="number"&&d.code<0)){const e=Error(d.msg||"Binance HTTP "+r.status);e.code=d.code??null;e.http=r.status;e.readRetry=method==="GET"&&(r.status>=500||r.status===429||[-1001,-1003,-1007,-1021].includes(e.code));throw e;}
    return d;
  }
  
  // Auto starts only after demo-account reconciliation. No browser session is needed.
  const exchange = {enabled:false,busy:false,lastError:null,lastOrder:null,lastCycle:null,owned:new Map(),lastCandle:new Map(),lastClose:new Map(),daily:0,day:new Date().toISOString().slice(0,10),retryAt:0,failures:0,stopReason:null,lastHeartbeat:0,bootPending:process.env.BINANCE_MODE==="FUTURES_DEMO",bootAt:Date.now()+BOOT_DELAY,bootReconciled:false};
  const prefix="nk1d_";
  let desired=false, storageHealthy=false;
  const statePath=STATE_DIR?path.join(STATE_DIR,"naksab-demo-intent.json"):null;
  function persistIntent(value){
    desired=Boolean(value);
    if(!statePath){storageHealthy=false;throw Error("Persistent state storage unavailable; new entries paused");}
    try{
      fs.writeFileSync(statePath+".tmp",JSON.stringify({enabled:desired}),{mode:0o600});
      fs.renameSync(statePath+".tmp",statePath);storageHealthy=true;
    }catch(e){storageHealthy=false;desired=false;throw Error("Persistent state write failed; new entries paused");}
  }
  if(statePath){
    try{
      if(fs.existsSync(statePath)){const d=JSON.parse(fs.readFileSync(statePath,"utf8"));if(typeof d.enabled!=="boolean")throw Error("Invalid intent");persistIntent(d.enabled);}
      else persistIntent(true);
    }catch(e){desired=false;storageHealthy=false;console.error("[demo] State storage unavailable");}
  }
  console.info("[demo] Durable state",JSON.stringify({storageHealthy,desired}));
  function safetyDisable(){exchange.enabled=false;try{persistIntent(false);}catch(e){console.error("[demo] State storage unavailable");}}
  const skipped=new Map();
  let historyCache=null,historyAt=0,historyPending=null;
  const id=()=>prefix+crypto.randomBytes(10).toString("hex");
  const precision=x=>(String(x).split(".")[1]||"").replace(/0+$/,"").length;
  function sizeFor(m,price){
    const lot=m.filters.find(f=>f.filterType==="MARKET_LOT_SIZE"&&positive(Number(f.stepSize)))||m.filters.find(f=>f.filterType==="LOT_SIZE");
    const step=Number(lot?.stepSize),minQty=Number(lot?.minQty),maxQty=Number(lot?.maxQty);
    const min=Number(m.filters.find(f=>f.filterType==="MIN_NOTIONAL")?.notional||0);
    if(!positive(price)||!positive(step)||!positive(minQty)||!positive(maxQty)||!Number.isFinite(min))throw Error("Invalid market size rules");
    const qty=Math.floor((MAX_NOTIONAL*0.995/price)/step+1e-10)*step;
    const value=qty*price;
    if(!positive(qty)||qty<minQty||qty>maxQty||value<min||value>MAX_NOTIONAL){const e=Error("Exchange minimum exceeds demo cap");e.sizeBlocked=true;throw e;}
    return {quantity:qty.toFixed(precision(lot.stepSize)),value};
  }
  function triggerFor(m,entry,side,percent,isStop){
    const f=m.filters.find(f=>f.filterType==="PRICE_FILTER"),tick=Number(f?.tickSize);
    if(!positive(tick)||!positive(entry))throw Error("Invalid trigger price rules");
    const up=(side==="LONG")!==isStop, raw=entry*(1+(up?1:-1)*percent/100);
    const p=(up?Math.ceil(raw/tick):Math.floor(raw/tick))*tick;
    if(!positive(p)||p===entry)throw Error("Invalid protective price");
    return p.toFixed(precision(f.tickSize));
  }
  const signSide=p=>p.positionSide==="LONG"||p.positionSide==="SHORT"?p.positionSide:Number(p.positionAmt)>0?"LONG":"SHORT";
  async function positions(symbol){
    const p=await request("/fapi/v3/positionRisk",symbol?{symbol}:{},true);
    if(!Array.isArray(p))throw Error("Unexpected Binance positions");
    return p.filter(x=>Number(x.positionAmt)!==0);
  }
  async function algos(symbol){
    const a=await request("/fapi/v1/openAlgoOrders",{symbol},true);
    if(!Array.isArray(a))throw Error("Unexpected protective order response");
    return a;
  }
  async function cancelOwned(symbol){
    const a=await algos(symbol);
    for(const o of a)if(String(o.clientAlgoId||"").startsWith(prefix)){
      await request("/fapi/v1/algoOrder",{clientAlgoId:o.clientAlgoId},true,"DELETE");
    }
  }
  async function submitMarket(params){
    const clientId=id();
    try{return await request("/fapi/v1/order",{...params,newClientOrderId:clientId,newOrderRespType:"RESULT"},true,"POST");}
    catch(e){
      // Do not retry a market write: reconcile by unique client ID first.
      try{return await request("/fapi/v1/order",{symbol:params.symbol,origClientOrderId:clientId},true);}
      catch{throw Error("Order not confirmed; "+e.message+"; check Binance positions before retry");}
    }
  }

  async function settle(symbol,p){
    const trades=await request("/fapi/v1/userTrades",{symbol,startTime:Math.max(0,p.exchangeTime-10000),limit:1000},true);
    if(!Array.isArray(trades))throw Error("Trade history unavailable for "+symbol);
    const fills=trades.filter(t=>String(t.orderId)===String(p.orderId));
    if(!fills.length){const e=Error("Entry fills not yet available for "+symbol);e.readRetry=true;throw e;}
    const first=Math.min(...fills.map(t=>Number(t.time)));
    const entrySide=p.side==="LONG"?"BUY":"SELL";
    const exits=trades.filter(t=>Number(t.time)>=first&&t.side!==entrySide&&(t.positionSide==="BOTH"||t.positionSide===p.side));
    const sumQty=a=>a.reduce((v,t)=>v+Number(t.qty),0);
    const qty=sumQty(fills),out=sumQty(exits);
    if(!positive(qty)||!Number.isFinite(out)||Math.abs(out-qty)>Math.max(1e-9,qty*1e-6)){const e=Error("Exit fills not reconciled for "+symbol);e.readRetry=true;throw e;}
    const relevant=[...fills,...exits];
    if(relevant.some(t=>t.commissionAsset!=="USDT"||!Number.isFinite(Number(t.commission))||!Number.isFinite(Number(t.realizedPnl))))throw Error("Unsupported commission asset or missing fill data");
    const net=relevant.reduce((v,t)=>v+Number(t.realizedPnl)-Number(t.commission),0);
    await syncDaily();
    exchange.lastClosed={symbol,side:p.side,netPnl:net,closedAt:Date.now()};historyAt=0;
    if(exchange.daily<=-SETTINGS.lossLimit){exchange.enabled=false;exchange.stopReason="LOSS_LIMIT";}
  }
  async function syncDaily(){
    const start=Date.parse(new Date().toISOString().slice(0,10)+"T00:00:00Z");
    const all=await Promise.all(SYMBOLS.map(symbol=>request("/fapi/v1/userTrades",{symbol,startTime:start,limit:1000},true)));
    if(all.some(a=>!Array.isArray(a)||a.length>=1000))throw Error("Daily fill history incomplete; safety stop");
    const rows=all.flat();
    if(rows.some(t=>t.commissionAsset!=="USDT"||!Number.isFinite(Number(t.commission))||!Number.isFinite(Number(t.realizedPnl))))throw Error("Daily fee data unavailable");
    exchange.daily=rows.reduce((sum,t)=>sum+Number(t.realizedPnl)-Number(t.commission),0);
  }
  async function closedHistory(){
    if(historyCache&&Date.now()-historyAt<60000)return historyCache;
    if(historyPending)return historyPending;
    historyPending=(async()=>{
      const end=Date.now(),start=end-7*86400000+60000;
      const lists=await Promise.all(SYMBOLS.map(async symbol=>{
        const [trades,orders]=await Promise.all([request("/fapi/v1/userTrades",{symbol,startTime:start,endTime:end,limit:1000},true),request("/fapi/v1/allOrders",{symbol,startTime:start,endTime:end,limit:1000},true)]);
        if(!Array.isArray(trades)||!Array.isArray(orders))throw Error("Exchange history unavailable");
        const ids=new Set(orders.filter(o=>String(o.clientOrderId||"").startsWith(prefix)).map(o=>String(o.orderId)));
        let incomplete=trades.length>=1000||orders.length>=1000, rows=[], groups=new Map();
        for(const t of [...trades].sort((a,b)=>Number(a.time)-Number(b.time)||Number(a.id)-Number(b.id))){
          const side=t.side, key=t.positionSide||"BOTH",qty=Number(t.qty),fee=Number(t.commission),real=Number(t.realizedPnl),at=Number(t.time);
          if(!positive(qty)||!Number.isFinite(fee)||!Number.isFinite(real)||!positive(at)||t.commissionAsset!=="USDT"||!["BUY","SELL"].includes(side)){incomplete=true;groups.delete(key);continue;}
          const signed=side==="BUY"?qty:-qty;
          let g=groups.get(key);
          if(!g){
            if(!ids.has(String(t.orderId))||real!==0||(key==="LONG"&&side!=="BUY")||(key==="SHORT"&&side!=="SELL")){if(real!==0)incomplete=true;continue;}
            g={symbol,side:side==="BUY"?"LONG":"SHORT",quantity:0,netPnl:0,fees:0,openedAt:at,entryOrderId:String(t.orderId),mixed:false};
            groups.set(key,g);
          }
          if(g.quantity&&Math.sign(g.quantity)===Math.sign(signed)&&!ids.has(String(t.orderId)))g.mixed=true;
          if(g.quantity&&Math.sign(g.quantity)!==Math.sign(signed)&&Math.abs(signed)>Math.abs(g.quantity)+1e-8){groups.delete(key);incomplete=true;continue;}
          g.quantity+=signed;g.netPnl+=real-fee;g.fees+=fee;
          if(Math.abs(g.quantity)<1e-8){
            if(g.mixed)incomplete=true;
            else rows.push({...g,closedAt:at});
            groups.delete(key);
          }
        }
        return {rows,incomplete};
      }));
      const history=lists.flatMap(x=>x.rows).sort((a,b)=>b.closedAt-a.closedAt);
      historyCache={history,historyComplete:!lists.some(x=>x.incomplete),historyStart:start,historyEnd:end,winRate:history.length?100*history.filter(x=>x.netPnl>0).length/history.length:null,closedNet:history.reduce((a,x)=>a+x.netPnl,0)};
      historyAt=Date.now();return historyCache;
    })();
    try{return await historyPending;}finally{historyPending=null;}
  }
  async function profitableAfterTime(symbol,p,now){
    if(now-p.openedAt<SETTINGS.maxHoldMs)return false;
    const q=quotes.get(symbol);
    if(!q||now-q.at>12000)return false;
    const price=p.side==="LONG"?q.bid:q.ask;
    if(!positive(price))return false;
    if(!Number.isFinite(p.entryFees)){
      const fills=await request("/fapi/v1/userTrades",{symbol,startTime:Math.max(0,p.exchangeTime-10000),limit:1000},true);
      const entry=Array.isArray(fills)?fills.filter(t=>String(t.orderId)===String(p.orderId)):[];
      if(!entry.length||entry.some(t=>t.commissionAsset!=="USDT"||!Number.isFinite(Number(t.commission)))||Math.abs(entry.reduce((n,t)=>n+Number(t.qty),0)-p.quantity)>Math.max(1e-9,p.quantity*1e-6))return false;
      p.entryFees=entry.reduce((n,t)=>n+Math.max(0,Number(t.commission)),0);
    }
    if(Date.now()-q.at>12000)return false;
    const fee=p.entryFees;
    const rate=Math.max(SETTINGS.feeRate,fee/(p.entry*p.quantity));
    const gross=(p.side==="LONG"?1:-1)*(price-p.entry)*p.quantity;
    return gross-fee-price*p.quantity*(rate+0.0003)>0;
  }
  async function recoverPositions(){
    if(process.env.BINANCE_MODE!=="FUTURES_DEMO")throw Error("Demo mode required");
    const a=await request("/fapi/v3/account",{},true);
    if(a.canTrade===false)throw Error("Account cannot trade");
    const actual=await positions(), recovered=new Map();
    for(const p of actual){
      const symbol=p.symbol,side=signSide(p),qty=Math.abs(Number(p.positionAmt));
      if(!SYMBOLS.includes(symbol)||recovered.has(symbol)||!positive(qty))throw Error("External position; startup paused");
      const aa=await algos(symbol);
      const mine=aa.filter(o=>String(o.clientAlgoId||"").startsWith(prefix)&&String(o.closePosition)==="true"&&o.side===(side==="LONG"?"SELL":"BUY")&&o.positionSide===(p.positionSide||"BOTH"));
      const stop=mine.find(o=>(o.orderType||o.type)==="STOP_MARKET"),target=mine.find(o=>(o.orderType||o.type)==="TAKE_PROFIT_MARKET");
      if(mine.length!==2||aa.length!==2||!stop||!target)throw Error("Unverified position protection; startup paused");
      const trades=await request("/fapi/v1/userTrades",{symbol,startTime:Math.max(0,Date.now()-86400000),limit:1000},true);
      if(!Array.isArray(trades)||!trades.length||trades.length>=1000)throw Error("Position recovery history incomplete");
      const relevant=trades.filter(t=>t.positionSide===(p.positionSide||"BOTH")).sort((a,b)=>Number(b.time)-Number(a.time)||Number(b.id)-Number(a.id));
      const last=relevant[0];if(!last||last.side!==(side==="LONG"?"BUY":"SELL"))throw Error("Unverified position entry");
      const fills=relevant.filter(t=>String(t.orderId)===String(last.orderId));
      const fillQty=fills.reduce((n,t)=>n+Number(t.qty),0);
      if(Math.abs(fillQty-qty)>Math.max(1e-9,qty*1e-6))throw Error("Position quantity not reconciled");
      const order=await request("/fapi/v1/order",{symbol,orderId:last.orderId},true);
      if(!String(order.clientOrderId||"").startsWith(prefix)||order.status!=="FILLED")throw Error("External entry; startup paused");
      const at=Math.min(...fills.map(t=>Number(t.time)));
      if(!positive(at)||!positive(Number(p.entryPrice)))throw Error("Invalid recovered position");
      recovered.set(symbol,{side,openedAt:at,entry:Number(p.entryPrice),quantity:qty,orderId:last.orderId,exchangeTime:at,stop:Number(stop.triggerPrice),target:Number(target.triggerPrice),ids:mine.map(o=>o.clientAlgoId)});
    }
    await syncDaily();
    exchange.owned=recovered;
    exchange.bootReconciled=true;
    console.info("[demo] Startup reconciled",JSON.stringify({managed:recovered.size,daily:exchange.daily}));
  }
  async function closeExchange(symbol,side){
    const rows=await positions(symbol),p=rows.find(x=>signSide(x)===side);
    if(p){
      const params={symbol,side:side==="LONG"?"SELL":"BUY",positionSide:p.positionSide||"BOTH",type:"MARKET",quantity:String(p.positionAmt).replace(/^-/,"")};
      if(params.positionSide==="BOTH")params.reduceOnly="true";
      const o=await submitMarket(params);
      if(o.status!=="FILLED"||(await positions(symbol)).some(x=>signSide(x)===side))throw Error("Close not fully confirmed; check Binance");
      exchange.lastOrder={symbol,side,status:o.status,orderId:o.orderId,action:"CLOSE",at:Date.now()};
    }
    if(!(await positions(symbol)).length)await cancelOwned(symbol);
    const owned=exchange.owned.get(symbol);
    if(owned){await settle(symbol,owned);exchange.owned.delete(symbol);exchange.lastClose.set(symbol,Date.now());}
    return exchange.lastOrder;
  }
  async function openExchange(symbol,side,automatic=false){
    if(!SYMBOLS.includes(symbol)||!["LONG","SHORT"].includes(side))throw Error("Invalid symbol or side");
    if(process.env.BINANCE_MODE!=="FUTURES_DEMO")throw Error("Demo mode required");
    if(exchange.bootPending)throw Error("Startup reconciliation pending");
    if(!storageHealthy)throw Error("Persistent state unavailable");
    await syncDaily();
    if(exchange.daily<=-SETTINGS.lossLimit){exchange.enabled=false;exchange.stopReason="LOSS_LIMIT";const e=Error("Session loss limit reached");e.lossLimit=true;throw e;}
    if(exchange.owned.has(symbol))throw Error("Managed position awaiting reconciliation");
    const [all,info,book,mode,account]=await Promise.all([positions(),request("/fapi/v1/exchangeInfo"),request("/fapi/v1/ticker/bookTicker",{symbol}),request("/fapi/v1/positionSide/dual",{},true),request("/fapi/v3/account",{},true)]);
    if(account.canTrade===false)throw Error("Binance account cannot trade");
    if(all.some(p=>!exchange.owned.has(p.symbol)))throw Error("External position; no new entries");
    if(all.some(p=>p.symbol===symbol)||all.length>=SETTINGS.maxPositions)throw Error("Existing position or maximum positions reached");
    const orders=await request("/fapi/v1/openOrders",{symbol},true);
    if(!Array.isArray(orders)||orders.length)throw Error("Existing open orders; no new position");
    const pending=await algos(symbol);
    if(pending.some(o=>!String(o.clientAlgoId||"").startsWith(prefix)))throw Error("Existing external conditional orders");
    await cancelOwned(symbol);
    const m=info.symbols?.find(x=>x.symbol===symbol&&x.status==="TRADING");
    if(!m)throw Error("Market unavailable");
    const price=Number(side==="LONG"?book.askPrice:book.bidPrice);
    const bid=Number(book.bidPrice),ask=Number(book.askPrice);
    if(!positive(bid)||!positive(ask)||ask<bid||(ask-bid)/bid>0.0015)throw Error("Spread too wide or invalid");
    const {quantity,value}=sizeFor(m,price);
    const exposure=all.reduce((sum,p)=>sum+Math.abs(Number(p.positionAmt))*Number(p.markPrice||p.entryPrice),0);
    if(!Number.isFinite(exposure)||exposure+value>MAX_TOTAL_NOTIONAL){const e=Error("Total demo exposure cap");e.sizeBlocked=true;throw e;}
    const available=Number(account.availableBalance??account.assets?.find(x=>x.asset==="USDT")?.availableBalance);
    if(!Number.isFinite(available)||available<value)throw Error("Insufficient available demo balance");
    const positionSide=mode.dualSidePosition===true||mode.dualSidePosition==="true"?side:"BOTH";
    const params={symbol,side:side==="LONG"?"BUY":"SELL",positionSide,type:"MARKET",quantity};
    let attempted=false;
    try{
      await request("/fapi/v1/order/test",params,true,"POST");
      if(automatic){
        if(!exchange.enabled)return null;
        const fresh=await request("/fapi/v1/ticker/bookTicker",{symbol});
        const current={bid:Number(fresh.bidPrice),ask:Number(fresh.askPrice),at:Date.now()},sig=signals.get(symbol);
        if(!exchange.enabled||!sig||sig.signal!==side||entryBlock(sig,current,Date.now(),shockUntil.get(symbol)||0))return null;
        if(Number(quantity)*Math.max(current.bid,current.ask)>MAX_NOTIONAL)return null;
      }
      attempted=true;
      const order=await submitMarket(params);
      if(order.status!=="FILLED"||!positive(Number(order.executedQty)))throw Error("Entry fill not confirmed");
      const rows=await positions(symbol),p=rows.find(x=>signSide(x)===side);
      if(!p||!positive(Number(p.entryPrice)))throw Error("Entry position not confirmed");
      const entry=Number(p.entryPrice);
      const stop=triggerFor(m,entry,side,SETTINGS.stopPercent,true),target=triggerFor(m,entry,side,SETTINGS.targetPercent,false);
      const closeSide=side==="LONG"?"SELL":"BUY";
      const ids=[];
      for(const [type,triggerPrice] of [["STOP_MARKET",stop],["TAKE_PROFIT_MARKET",target]]){
        const clientAlgoId=id();
        const a=await request("/fapi/v1/algoOrder",{algoType:"CONDITIONAL",symbol,side:closeSide,positionSide,type,triggerPrice,closePosition:"true",workingType:"MARK_PRICE",clientAlgoId},true,"POST");
        if(!a.algoId)throw Error("Protective order not confirmed");
        ids.push(clientAlgoId);
      }
      const active=await algos(symbol);
      if(!ids.every(x=>active.some(o=>o.clientAlgoId===x)))throw Error("Protective orders not both active");
      exchange.owned.set(symbol,{side,openedAt:Date.now(),entry,quantity:Math.abs(Number(p.positionAmt)),orderId:order.orderId,exchangeTime:Number(order.updateTime)||Date.now(),stop,target,ids});
      exchange.lastOrder={symbol,side,orderId:order.orderId,status:order.status,quantity,entry,stop,target,action:"OPEN",at:Date.now()};
      return exchange.lastOrder;
    }catch(e){
      if(attempted){
        safetyDisable();exchange.stopReason="ORDER_SAFETY";e.readRetry=false;
        try{await closeExchange(symbol,side);}
        catch(c){throw Error(e.message+"; emergency close unconfirmed: "+c.message+"; inspect Binance now");}
      }
      throw e;
    }
  }
  async function exchangeTask(fn,background=false){
    if(exchange.busy)throw Error("Exchange busy; retry after current request");
    exchange.busy=true;
    try{const result=await fn();exchange.lastError=null;exchange.failures=0;exchange.retryAt=0;return result;}
    catch(e){
      exchange.lastError=e.message;
      if(e.lossLimit){exchange.enabled=false;exchange.stopReason="LOSS_LIMIT";}
      else if(background&&e.readRetry&&exchange.stopReason!=="ORDER_SAFETY"){
        exchange.failures++;exchange.retryAt=Date.now()+Math.min(120000,5000*2**Math.min(exchange.failures,4));
        console.warn("[demo] Read retry scheduled",String(e.code??"network"));
      }else{
        if(background||exchange.stopReason==="ORDER_SAFETY"){safetyDisable();exchange.stopReason=exchange.stopReason||"SAFETY_ERROR";}
        console.warn("[demo] Request blocked",String(e.code??"validation"),String(e.message).slice(0,180));
      }
      throw e;
    }
    finally{exchange.busy=false;}
  }
  async function exchangeCycle(){
    if(exchange.busy||Date.now()<exchange.retryAt||(!exchange.enabled&&!exchange.owned.size&&!exchange.bootPending&&exchange.stopReason!=="LOSS_LIMIT"))return;
    try{await exchangeTask(async()=>{
      const now=Date.now(),day=new Date(now).toISOString().slice(0,10);
      if(exchange.bootPending){
        if(now<exchange.bootAt||!lastCycle||now-lastCycle>30000||lastError)return;
        try{await recoverPositions();exchange.bootPending=false;exchange.enabled=desired&&storageHealthy&&exchange.daily>-SETTINGS.lossLimit;exchange.stopReason=exchange.enabled?null:!storageHealthy?"STATE_STORAGE":!desired?"MANUAL_STOP":"LOSS_LIMIT";}
        catch(e){if(!e.readRetry)exchange.bootPending=false;throw e;}
      }
      if(day!==exchange.day){
        await syncDaily();exchange.day=day;
        if(exchange.stopReason==="LOSS_LIMIT"&&desired&&storageHealthy&&exchange.bootReconciled&&exchange.daily>-SETTINGS.lossLimit){exchange.enabled=true;exchange.stopReason=null;}
      }
      if(!exchange.enabled&&!exchange.owned.size){exchange.lastCycle=now;return;}
      const actual=await positions();
      for(const [symbol,p] of exchange.owned){
        const x=actual.find(y=>y.symbol===symbol&&signSide(y)===p.side);
        if(!x){
          await cancelOwned(symbol);await settle(symbol,p);exchange.owned.delete(symbol);exchange.lastClose.set(symbol,now);
          continue;
        }
        if(Math.abs(Math.abs(Number(x.positionAmt))-p.quantity)>Math.max(1e-9,p.quantity*1e-6)){
          exchange.enabled=false;throw Error("External change to managed position; inspect Binance");
        }
        const active=await algos(symbol);
        const protection=active.filter(o=>p.ids.includes(o.clientAlgoId)&&String(o.closePosition)==="true"&&o.side===(p.side==="LONG"?"SELL":"BUY")&&o.positionSide===(x.positionSide||"BOTH"));
        if(protection.length!==2||!protection.some(o=>(o.orderType||o.type)==="STOP_MARKET")||!protection.some(o=>(o.orderType||o.type)==="TAKE_PROFIT_MARKET")){safetyDisable();exchange.stopReason="ORDER_SAFETY";await closeExchange(symbol,p.side);continue;}
        if(await profitableAfterTime(symbol,p,now))await closeExchange(symbol,p.side);
      }
      if(exchange.daily<=-SETTINGS.lossLimit){exchange.enabled=false;exchange.stopReason="LOSS_LIMIT";}
      if(exchange.enabled&&lastCycle&&now-lastCycle<30000&&!lastError){
        const ranked=SYMBOLS.filter(symbol=>signals.has(symbol)).sort((a,b)=>(signals.get(b).score||0)-(signals.get(a).score||0));
        for(const symbol of ranked){
          if(!exchange.enabled||exchange.owned.size>=AUTO_MAX||actual.length>=AUTO_MAX)break;
          const sig=signals.get(symbol),q=quotes.get(symbol);
          if(!sig||!q||!["LONG","SHORT"].includes(sig.signal)||now-sig.candleTime>180000||now-q.at>12000||
             exchange.owned.has(symbol)||actual.some(p=>p.symbol===symbol)||(!FAST_DEMO&&exchange.lastCandle.get(symbol)===sig.candleTime)||
             now-(exchange.lastClose.get(symbol)??-Infinity)<SETTINGS.cooldownMs)continue;
          if(entryBlock(sig,q,Date.now(),shockUntil.get(symbol)||0))continue;
          if(skipped.get(symbol)?.candleTime===sig.candleTime)continue;
          let opened;try{opened=await openExchange(symbol,sig.signal,true);}catch(e){if(e.sizeBlocked){skipped.set(symbol,{candleTime:sig.candleTime,reason:"SIZE_CAP"});continue;}if(e.lossLimit)break;throw e;}
          if(opened){exchange.lastCandle.set(symbol,sig.candleTime);skipped.delete(symbol);break;}
        }
      }
      exchange.lastCycle=Date.now();
      if(now-exchange.lastHeartbeat>=60000){exchange.lastHeartbeat=now;console.info("[demo] Background heartbeat",JSON.stringify({enabled:exchange.enabled,managed:exchange.owned.size,marketHealthy:!lastError}));}
    },true);}catch(e){/* exchangeTask records errors and handles safe retries */}
  }
  async function cycle(){
    if(busy||Date.now()<marketRetryAt)return;busy=true;
    try{
      const book=await Promise.all(SYMBOLS.map(async symbol=>[symbol,await request("/fapi/v1/ticker/bookTicker",{symbol})]));
      const now=Date.now();
      for(const [symbol,b] of book){const bid=Number(b.bidPrice),ask=Number(b.askPrice);if(!positive(bid)||!positive(ask)||ask<bid)throw Error("Invalid market quote");const prev=quotes.get(symbol);
        if(prev&&now-prev.at<=15000){const mid=(bid+ask)/2,old=(prev.bid+prev.ask)/2;if(positive(old)&&Math.abs(mid-old)/old*100>FILTER.maxQuoteJumpPct)shockUntil.set(symbol,now+FILTER.shockPauseMs);}
        quotes.set(symbol,{bid,ask,at:now});}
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
  const timer=setInterval(()=>{void cycle();void exchangeCycle();},SETTINGS.cycleMs);timer.unref();void cycle();
  app.use("/api/futures-demo",(req,res,next)=>{res.set("Cache-Control","no-store");next();});
  app.get("/futures",(req,res)=>{res.set("Cache-Control","no-store");res.sendFile(path.join(__dirname,"futures.html"));});
  app.get("/api/futures-demo/status",(req,res)=>{
    const now=Date.now();
    res.json({success:true,network:"Binance USD-M Futures Demo",mode:"PAPER_SIMULATION",orderExecution:false,
      sessionOnly:true,settings:{...SETTINGS,maxNotional:MAX_NOTIONAL,maxTotalNotional:MAX_TOTAL_NOTIONAL,maxAutoPositions:AUTO_MAX},storageHealthy,fastDemo:FAST_DEMO,auto:{enabled:exchange.enabled,starting:exchange.bootPending,lastCycle:exchange.lastCycle,retrying:Date.now()<exchange.retryAt,stopReason:exchange.stopReason},volatilityFilter:FILTER,selfTest:testResult,lastCycle,lastError,marketHealthy:lastCycle!==null&&now-lastCycle<30000&&!lastError,
      signals:SYMBOLS.map(symbol=>{const q=quotes.get(symbol),s=signals.get(symbol);const blocked=entryBlock(s,q,now,shockUntil.get(symbol)||0);return {symbol,...(s||{signal:"HOLD"}),signal:blocked?"HOLD":s.signal,entryBlocked:blocked||s?.qualityReason||(skipped.get(symbol)?.candleTime===s?.candleTime?skipped.get(symbol)?.reason:null)||null,bid:q&&now-q.at<=12000?q.bid:null,ask:q&&now-q.at<=12000?q.ask:null};}),...paper.snapshot(quotes,now)});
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

  function exchangeState(){return {network:"Binance USD-M Futures Demo",mode:"EXCHANGE_DEMO",orderExecution:true,enabled:exchange.enabled,busy:exchange.busy,lastOrder:exchange.lastOrder,lastClosed:exchange.lastClosed??null,sessionNetPnl:exchange.daily,lastError:exchange.lastError,lastCycle:exchange.lastCycle,managed:[...exchange.owned.keys()],maxNotional:MAX_NOTIONAL,storageHealthy,fastDemo:FAST_DEMO,retrying:Date.now()<exchange.retryAt,stopReason:exchange.stopReason};}
  function responseError(res,e){res.status(409).json({success:false,code:e.code??null,error:e.message});}
  app.get("/api/futures-demo/exchange/status",guard,async(req,res)=>{
    try{const a=await request("/fapi/v3/account",{},true),p=await positions(),u=a.assets?.find(x=>x.asset==="USDT");
      res.json({success:true,...exchangeState(),walletBalance:u?.walletBalance??null,availableBalance:u?.availableBalance??null,positions:p.map(x=>({symbol:x.symbol,side:signSide(x),quantity:x.positionAmt,entry:x.entryPrice,unrealizedPnl:x.unRealizedProfit,managed:exchange.owned.has(x.symbol)}))});
    }catch(e){responseError(res,e);}
  });
  app.get("/api/futures-demo/exchange/history",guard,async(req,res)=>{try{res.json({success:true,...await closedHistory()});}catch(e){responseError(res,e);}});
  app.post("/api/futures-demo/exchange/open",guard,async(req,res)=>{
    if(req.body.confirm!=="BINANCE_DEMO_ONLY")return res.status(400).json({success:false,error:"Demo confirmation required"});
    try{const o=await exchangeTask(()=>openExchange(req.body.symbol,req.body.side));res.json({success:true,...exchangeState(),order:o});}catch(e){responseError(res,e);}
  });
  app.post("/api/futures-demo/exchange/close",guard,async(req,res)=>{
    const {symbol,side,confirm}=req.body;
    if(confirm!=="BINANCE_DEMO_ONLY"||!SYMBOLS.includes(symbol)||!["LONG","SHORT"].includes(side))return res.status(400).json({success:false,error:"Invalid close request"});
    try{await exchangeTask(()=>closeExchange(symbol,side));res.json({success:true,...exchangeState()});}catch(e){responseError(res,e);}
  });
  app.post("/api/futures-demo/exchange/start",guard,async(req,res)=>{
    if(req.body.confirm!=="BINANCE_DEMO_ONLY")return res.status(400).json({success:false,error:"Demo confirmation required"});
    try{await exchangeTask(async()=>{if(exchange.bootPending)throw Error("Startup reconciliation pending");if(lastError||!lastCycle||Date.now()-lastCycle>30000)throw Error("Market data unavailable");await syncDaily();if(exchange.daily<=-SETTINGS.lossLimit)throw Error("Session loss limit reached");if(exchange.owned.size)throw Error("Unreconciled positions; inspect Binance");const a=await request("/fapi/v3/account",{},true);if(a.canTrade===false)throw Error("Account cannot trade");if((await positions()).length)throw Error("Close existing positions before starting automatic demo mode");persistIntent(true);exchange.enabled=true;exchange.bootPending=false;exchange.bootReconciled=true;exchange.stopReason=null;exchange.retryAt=0;});res.json({success:true,...exchangeState()});}catch(e){responseError(res,e);}
  });
  app.post("/api/futures-demo/exchange/stop",guard,(req,res)=>{exchange.enabled=false;exchange.stopReason="MANUAL_STOP";try{persistIntent(false);res.json({success:true,...exchangeState()});}catch(e){responseError(res,e);}});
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
      const sized=sizeFor(m,price),qty=Number(sized.quantity);
      const positionSide=mode.dualSidePosition===true||mode.dualSidePosition==="true"?req.body.side:"BOTH";
      await request("/fapi/v1/order/test",{symbol,side,positionSide,type:"MARKET",quantity:sized.quantity},true,"POST");
      res.json({success:true,mode:"VALIDATION_ONLY",symbol,side:req.body.side,quantity:sized.quantity,estimatedNotional:qty*price,orderExecution:false});
    }catch(e){res.status(502).json({success:false,code:e.code??null,error:e.message,orderExecution:false});}
    finally{testBusy=false;}
  });
}
module.exports={mount,selfTest,createPaper,analyze,rsi,pnl,volatility,entryBlock};