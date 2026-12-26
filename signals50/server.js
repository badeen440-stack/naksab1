"use strict";
const http=require("node:http");
const BASE="https://fapi.binance.com";
const CFG={count:50,cycle:180000,concurrency:5,fee:.0005,slippage:.0002,maxSpread:.0008};
const ALLOWED=new Set(["/fapi/v1/exchangeInfo","/fapi/v1/ticker/24hr","/fapi/v1/klines","/fapi/v1/ticker/bookTicker","/fapi/v1/time"]);
const positive=x=>Number.isFinite(x)&&x>0;
const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
function ema(a,n){let p=a[0];return a.map(x=>(p+=(x-p)*2/(n+1)));}
function rsi(a,n=14){let g=0,l=0;for(let i=1;i<=n;i++){let d=a[i]-a[i-1];g+=Math.max(d,0)/n;l+=Math.max(-d,0)/n;}for(let i=n+1;i<a.length;i++){let d=a[i]-a[i-1];g=(g*(n-1)+Math.max(d,0))/n;l=(l*(n-1)+Math.max(-d,0))/n;}return l===0?(g===0?50:100):100-100/(1+g/l);}
function bars(rows,period,now){
  if(!Array.isArray(rows))throw Error("invalid candles");
  const a=rows.filter(x=>Array.isArray(x)&&Number(x[6])<now).map(x=>({at:Number(x[0]),end:Number(x[6]),open:Number(x[1]),high:Number(x[2]),low:Number(x[3]),close:Number(x[4]),volume:Number(x[7])})).slice(-120);
  if(a.length<100||a.some((x,i)=>![x.open,x.high,x.low,x.close].every(positive)||x.high<Math.max(x.open,x.close)||x.low>Math.min(x.open,x.close)||!Number.isFinite(x.volume)||x.volume<0||x.end-x.at!==period-1||(i>0&&x.at-a[i-1].at!==period))||now-a.at(-1).end>period+15000)throw Error("stale or incomplete candles");
  return a;
}
function indicators(a){
 const p=a.map(x=>x.close),e20=ema(p,20),e50=ema(p,50),f=ema(p,12),s=ema(p,26),m=f.map((x,i)=>x-s[i]),sig=ema(m,9);
 const tr=a.slice(1).map((x,i)=>Math.max(x.high-x.low,Math.abs(x.high-a[i].close),Math.abs(x.low-a[i].close)));
 const atr=mean(tr.slice(-14)),v=mean(a.slice(-21,-1).map(x=>x.volume)),last=p.slice(-11),travel=last.slice(1).reduce((sum,x,i)=>sum+Math.abs(x-last[i]),0);
 return {close:p.at(-1),ema20:e20.at(-1),ema50:e50.at(-1),slope:e20.at(-1)-e20.at(-4),rsi:rsi(p),hist:m.at(-1)-sig.at(-1),atr,volRatio:v>0?a.at(-1).volume/v:0,efficiency:travel>0?Math.abs(last.at(-1)-last[0])/travel:0};
}
function levels(side,entry,atr,swing,tick){
 const d=side==="LONG"?1:-1,round=(x,up)=>Number(((up?Math.ceil(x/tick-1e-8):Math.floor(x/tick+1e-8))*tick).toPrecision(12));
 const stop=round(d===1?Math.min(swing-.2*atr,entry-atr):Math.max(swing+.2*atr,entry+atr),d===-1);
 const lo=round(entry-.12*atr,false),hi=round(entry+.12*atr,true),worst=d===1?hi:lo;
 const risk=d*(worst-stop),cost=worst*2*(CFG.fee+CFG.slippage);
 if(![stop,lo,hi,worst,risk].every(positive)||risk/worst<.002||risk/worst>.02)return null;
 const tp1=round(worst+d*(2.2*(risk+cost)+cost),d===1),tp2=round(worst+d*(3*(risk+cost)+cost),d===1);
 if(![tp1,tp2].every(positive))return null;
 const rr=(d*(tp1-worst)-cost)/(risk+cost);
 return {entryLow:lo,entryHigh:hi,stop,target1:tp1,target2:tp2,estimatedNetRR:rr,riskPct:100*risk/worst};
}
function evaluate(a,b,c,book,tick,now){
 const i=indicators(a),j=indicators(b),k=indicators(c);
 const bid=Number(book.bidPrice),ask=Number(book.askPrice),mid=(bid+ask)/2;
 const hold=reason=>({side:"HOLD",reason,price:positive(mid)?mid:null,rsi:i.rsi});
 if(![bid,ask,tick,i.atr].every(positive)||ask<bid||(ask-bid)/mid>CFG.maxSpread)return hold("فرق الأسعار مرتفع أو البيانات غير صالحة");
 if(i.atr/i.close>.012||i.efficiency<.28)return hold("تذبذب مرتفع أو اتجاه غير واضح");
 const trend=(x,d)=>d*(x.ema20-x.ema50)>0&&d*x.slope>0&&d*(x.close-x.ema20)>0;
 const d=[1,-1].find(d=>[i,j,k].every(x=>trend(x,d)));
 if(!d)return hold("لا يوجد توافق اتجاه 5m / 15m / 1h");
 if(!(d===1?i.rsi>=52&&i.rsi<=68:i.rsi>=32&&i.rsi<=48)||d*i.hist<=0||d*j.hist<=0)return hold("الزخم غير مؤكد أو الحركة ممتدة");
 if(i.volRatio<1.15)return hold("حجم التداول لا يؤكد الحركة");
 if(Math.abs(mid-i.close)>.2*i.atr||Math.abs(i.close-i.ema20)>2*i.atr)return hold("السعر ابتعد عن منطقة الدخول");
 const side=d===1?"LONG":"SHORT",swing=d===1?Math.min(...a.slice(-6).map(x=>x.low)):Math.max(...a.slice(-6).map(x=>x.high));
 const plan=levels(side,i.close,i.atr,swing,tick);
 if(!plan||plan.estimatedNetRR<2)return hold("مسافة وقف أو نسبة عائد غير مناسبة");
 const current=d===1?ask:bid;
 if(current<plan.entryLow||current>plan.entryHigh)return hold("السعر خارج منطقة الدخول");
 const barrier=d===1?Math.max(...b.slice(-20,-1).map(x=>x.high)):Math.min(...b.slice(-20,-1).map(x=>x.low));
 if(d*(barrier-current)>0&&d*(barrier-plan.target1)<0)return hold("دعم أو مقاومة قبل الهدف الأول");
 const score=Math.min(100,70+Math.min(12,(i.volRatio-1)*12)+Math.min(10,i.efficiency*12)+Math.min(8,Math.abs(j.ema20-j.ema50)/j.close*1600));
 return {...plan,side,price:current,rsi:i.rsi,score:Math.round(score),volumeRatio:i.volRatio,spreadPct:100*(ask-bid)/mid,asOf:now,validFor:Math.max(0,Math.min(180000,a.at(-1).end+315000-now)),reason:"توافق الاتجاه والزخم والحجم"};
}
let blockedUntil=0;
async function get(p,params={}){
 if(!ALLOWED.has(p))throw Error("read-only endpoint required");
 if(Date.now()<blockedUntil)throw Error("API rate-limit backoff");
 const u=new URL(BASE+p);u.search=new URLSearchParams(params);
 const r=await fetch(u,{method:"GET",signal:AbortSignal.timeout(9000),redirect:"error"});
 if(r.status===429||r.status===418){const seconds=Number(r.headers.get("retry-after"));blockedUntil=Date.now()+Math.max(60000,Number.isFinite(seconds)?seconds*1000:60000);}
 if(!r.ok)throw Error("Market HTTP "+r.status);
 const j=await r.json();if(j?.code<0)throw Error("Market API "+j.code);return j;
}
let state={status:"starting",scanned:0,total:0,updated:null,rows:[],error:null},busy=false,quoteBusy=false;
const quotes=new Map();
const preliminaryTest={status:"UNVALIDATED",sample:"BTC, ETH, SOL, DOGE",period:"2026-12-21 / 2026-12-26",trades:14,wins:6,losses:8,winRate:42.857,netR:0.06712};
function quoteInZone(s,q,now){
  if(!q||now-q.at>25000)return false;
  const b=Number(q.bidPrice),a=Number(q.askPrice),p=s.side==="LONG"?a:b;
  return positive(b)&&positive(a)&&a>=b&&(a-b)/((a+b)/2)<=CFG.maxSpread&&p>=s.entryLow&&p<=s.entryHigh;
}
async function refreshQuotes(){
 if(quoteBusy)return;quoteBusy=true;
 try{
  const active=state.rows.filter(x=>["LONG","SHORT"].includes(x.side)&&x.expiresAt>Date.now());
  for(let i=0;i<active.length;i+=CFG.concurrency){
   await Promise.all(active.slice(i,i+CFG.concurrency).map(async s=>{
     try{const q=await get("/fapi/v1/ticker/bookTicker",{symbol:s.symbol});quotes.set(s.symbol,{...q,at:Date.now()});}
     catch{quotes.delete(s.symbol);}
   }));
  }
 }finally{quoteBusy=false;}
}
async function scan(){
 if(busy)return;busy=true;state={...state,status:"scanning"};
 try{
  const [info,tickers,clock]=await Promise.all([get("/fapi/v1/exchangeInfo"),get("/fapi/v1/ticker/24hr"),get("/fapi/v1/time")]);
  if(!Array.isArray(info.symbols)||!Array.isArray(tickers)||!positive(Number(clock.serverTime)))throw Error("Incomplete market list");
  const offset=Number(clock.serverTime)-Date.now(),marketNow=()=>Date.now()+offset;
  const bySymbol=new Map(info.symbols.filter(x=>x.contractType==="PERPETUAL"&&x.quoteAsset==="USDT"&&x.status==="TRADING").map(x=>[x.symbol,x]));
  const top=tickers.filter(t=>bySymbol.has(t.symbol)&&positive(Number(t.quoteVolume))).sort((a,b)=>Number(b.quoteVolume)-Number(a.quoteVolume)).slice(0,CFG.count);
  const rows=[];
  for(let n=0;n<top.length;n+=CFG.concurrency){
   const result=await Promise.all(top.slice(n,n+CFG.concurrency).map(async t=>{
    const symbol=t.symbol,base={symbol,quoteVolume:Number(t.quoteVolume)};
    try{
     const [a,b,c]=await Promise.all(["5m","15m","1h"].map(interval=>get("/fapi/v1/klines",{symbol,interval,limit:121})));
     const q=await get("/fapi/v1/ticker/bookTicker",{symbol});quotes.set(symbol,{...q,at:Date.now()});
     const now=marketNow(),tick=Number(bySymbol.get(symbol).filters.find(x=>x.filterType==="PRICE_FILTER")?.tickSize);
     const result=evaluate(bars(a,300000,now),bars(b,900000,now),bars(c,3600000,now),q,tick,now);
     return {...base,...result,expiresAt:Date.now()+(result.validFor||0)};
    }catch(e){return {...base,side:"ERROR",reason:e.message};}
   }));rows.push(...result);
  }
  const scanned=rows.filter(x=>x.side!=="ERROR").length;
  state={status:scanned===CFG.count?"ready":scanned?"partial":"unavailable",scanned,total:top.length,updated:Date.now(),rows,error:null};
  console.log("[signals] scan",JSON.stringify({scanned,total:top.length,qualified:rows.filter(x=>["LONG","SHORT"].includes(x.side)).length}));
 }catch(e){state={status:"unavailable",scanned:0,total:0,updated:Date.now(),rows:[],error:e.message};console.error("[signals] scan error",e.message);}
 finally{busy=false;}
}
function snapshot(){
 const now=Date.now(),fresh=Boolean(state.updated&&now-state.updated<CFG.cycle*2);
 const rows=state.rows.map(x=>{
  if(!["LONG","SHORT"].includes(x.side))return x;
  const q=quotes.get(x.symbol);
  if(!fresh||x.expiresAt<=now||!quoteInZone(x,q,now))return {symbol:x.symbol,side:"HOLD",reason:!fresh||x.expiresAt<=now?"انتهت صلاحية الإشارة":"السعر خارج المنطقة أو لم يتم التحقق منه حديثاً",quoteVolume:x.quoteVolume};
  return {...x,price:Number(x.side==="LONG"?q.askPrice:q.bidPrice),quoteCheckedAt:q.at};
 });
 const opportunities=rows.filter(x=>["LONG","SHORT"].includes(x.side)).sort((a,b)=>b.score-a.score).slice(0,5);
 return {...state,rows,opportunities,mode:"RESEARCH_ONLY",validation:preliminaryTest,fresh,scoreMeaning:"Indicator alignment, not success probability",costAssumption:CFG.fee+CFG.slippage};
}
function client(){
 const $=id=>document.getElementById(id),el=(tag,text,cls)=>{const a=document.createElement(tag);if(text!=null)a.textContent=text;if(cls)a.className=cls;return a;};
 const fmt=n=>Number.isFinite(n)?n.toLocaleString("en-US",{maximumSignificantDigits:10}):"--";
 const side=x=>x==="LONG"?"LONG · شراء":x==="SHORT"?"SHORT · بيع":x==="ERROR"?"غير متاح":"HOLD · انتظار";
 const cl=x=>x==="LONG"?"long":x==="SHORT"?"short":"muted";let loading=false;
 async function refresh(){
  if(loading)return;loading=true;
  try{
   const r=await fetch("/api/signals",{cache:"no-store",signal:AbortSignal.timeout(8000)}),d=await r.json();if(!r.ok)throw Error("HTTP "+r.status);
   $("state").textContent="تحليل "+d.scanned+" / 50 · "+({ready:"محدث",partial:"بيانات جزئية",scanning:"جاري المسح",starting:"جاري البدء",unavailable:"غير متاح"}[d.status]||d.status);
   $("stamp").textContent=d.updated?"آخر مسح: "+new Date(d.updated).toLocaleString("ar-SA")+(d.fresh?"":" · البيانات غير حديثة"):"بانتظار أول مسح";
   const box=$("opps");box.replaceChildren();
   if(!d.opportunities.length)box.append(el("p",d.error?"تعذر جلب بيانات السوق.":"لا توجد فرصة مؤهلة الآن."));
   for(const x of d.opportunities){
    const a=el("article"),h=el("h2",x.symbol+" · "+side(x.side),cl(x.side)),g=el("div",null,"grid");a.append(h);
    for(const [label,val] of [["منطقة الدخول",fmt(x.entryLow)+" – "+fmt(x.entryHigh)],["وقف الخسارة",fmt(x.stop)],["الهدف الأول",fmt(x.target1)],["الهدف الثاني",fmt(x.target2)],["العائد/المخاطرة تقديرياً",fmt(x.estimatedNetRR)+" : 1"],["توافق المؤشرات",x.score+" / 100"]]){
     const cell=el("div");cell.append(el("small",label),el("strong",val));g.append(cell);
    }
    a.append(g,el("p",x.reason+" · صالح حتى "+new Date(x.expiresAt).toLocaleTimeString("ar-SA")));box.append(a);
   }
   const body=$("rows");body.replaceChildren();for(const x of d.rows){const tr=el("tr");tr.append(el("td",x.symbol),el("td",side(x.side),cl(x.side)),el("td",x.reason));body.append(tr);}
  }catch(e){$("state").textContent="تعذر الاتصال";$("opps").replaceChildren();$("rows").replaceChildren();}finally{loading=false;}
 }
 $("refresh").onclick=refresh;refresh();setInterval(refresh,15000);
}
const HTML='<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101621"><title>Futures Signals 50</title><style>*{box-sizing:border-box}body{background:#101621;color:#e9eef8;font:15px system-ui;margin:0;padding:16px;max-width:850px;margin-inline:auto}h1{color:#eac06c}h2{font-size:18px}p{line-height:1.6;color:#bac8d8}article,section{background:#1b2535;border:1px solid #35445b;border-radius:12px;padding:13px;margin:10px 0}strong{direction:ltr;display:inline-block}.long{color:#46e0a0}.short{color:#ff8a89}.muted{color:#9baec6}.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.grid div{background:#111b29;padding:10px;border-radius:8px}small{display:block;color:#a7b5c6}button{background:#eac06c;color:#131924;border:0;border-radius:9px;padding:12px;font-weight:bold}summary{cursor:pointer}table{border-collapse:collapse;width:100%;font-size:13px}td,th{padding:9px 4px;border-bottom:1px solid #364356;text-align:right}td:first-child{direction:ltr;text-align:left}</style><h1>Futures Signals 50</h1><p>ماسح Binance USDⓈ-M · تحليل فقط، لا ينفذ أوامر.</p><section><b id="state">جاري الفحص</b><p id="stamp"></p><button id="refresh">تحديث العرض</button></section><section><b style="color:#eac06c">نسخة اختبارية · الدقة غير مثبتة</b><p>عينة تاريخية أولية: 14 صفقة، 6 رابحة و8 خاسرة. لا تعتمد عليها لتداول أموال حقيقية. النتائج بعد تكلفة تقديرية ودون تمويل.</p></section><h2>أفضل 5 فرص بحثية مؤهلة</h2><div id="opps"></div><section><details><summary>جميع العملات الخمسين</summary><table><thead><tr><th>العملة</th><th>الإشارة</th><th>السبب</th></tr></thead><tbody id="rows"></tbody></table></details></section><p>درجات المؤشرات ليست احتمالات نجاح. التكاليف تقديرية ولا تشمل التمويل. قد تتغير الأسعار قبل التنفيذ. الاختبار التاريخي الأولي غير كافٍ لإثبات دقة الاستراتيجية.</p><script>('+client.toString()+')()</script></html>';
function start(){const app=http.createServer((req,res)=>{res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");if(req.method!=="GET"){res.writeHead(405);return res.end();}if(req.url==="/api/signals"){res.setHeader("Content-Type","application/json; charset=utf-8");return res.end(JSON.stringify(snapshot()));}if(req.url==="/"){res.setHeader("Content-Type","text/html; charset=utf-8");return res.end(HTML);}res.writeHead(404);res.end();});app.listen(Number(process.env.PORT)||8080,"0.0.0.0",()=>console.log("Futures Signals 50 ready"));void scan();setInterval(scan,CFG.cycle);setInterval(refreshQuotes,10000);}
function selfTest(){const assert=require("node:assert/strict"),now=Date.now(),t=300000;
 const make=(step,period)=>Array.from({length:120},(_,i)=>{const close=100+i*step,at=now-(120-i)*period;return [at,close,close+.1,close-.1,close,1,at+period-1,1000];});
 const a=bars(make(.1,t),t,now);
 assert.equal(a.length,120);assert.equal(rsi(Array(40).fill(10)),50);assert.equal(rsi(Array.from({length:40},(_,i)=>i+1)),100);
 const L=levels("LONG",100,.4,99.5,.01),S=levels("SHORT",100,.4,100.5,.01);
 assert(L.stop<L.entryLow&&L.target1>L.entryHigh&&L.target2>L.target1&&L.estimatedNetRR>=2);
 assert(S.stop>S.entryHigh&&S.target1<S.entryLow&&S.target2<S.target1&&S.estimatedNetRR>=2);
 assert.equal(evaluate(a,a,a,{bidPrice:90,askPrice:100},.01,now).side,"HOLD");
 assert.equal(evaluate(a,a,a,{bidPrice:a.at(-1).close,askPrice:a.at(-1).close},.01,now).side,"HOLD");
 assert.throws(()=>bars(make(.1,t).slice(0,50),t,now));
 assert.equal(ALLOWED.has("/fapi/v1/order"),false);
 assert.equal(quoteInZone({side:"LONG",entryLow:99,entryHigh:101},{bidPrice:100,askPrice:100.01,at:now},now),true);
 assert.equal(quoteInZone({side:"LONG",entryLow:99,entryHigh:101},{bidPrice:102,askPrice:102.01,at:now},now),false);
 assert.equal(quoteInZone({side:"SHORT",entryLow:99,entryHigh:101},{bidPrice:100,askPrice:100.01,at:now-26000},now),false);
 return {passed:true,cases:12};
}
module.exports={evaluate,levels,bars,indicators,selfTest};
if(require.main===module){console.log(selfTest());start();}
