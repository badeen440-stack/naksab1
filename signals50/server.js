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
let quotesUpdated=null,quoteError=null;
async function refreshQuotes(){
 if(quoteBusy)return;quoteBusy=true;
 try{
  const all=await get("/fapi/v1/ticker/bookTicker");
  if(!Array.isArray(all)||!all.length)throw Error("Incomplete quotes");
  const at=Date.now();let count=0;
  for(const q of all){const b=Number(q.bidPrice),a=Number(q.askPrice);if(q.symbol&&positive(b)&&positive(a)&&a>=b){quotes.set(q.symbol,{...q,at});count++;}}
  if(!count)throw Error("Invalid quotes");
  quotesUpdated=at;quoteError=null;
 }catch(e){quoteError=e.message;}
 finally{quoteBusy=false;}
}
async function scan(){
 if(busy)return;busy=true;state={...state,status:"scanning"};
 try{
  const [info,tickers,clock]=await Promise.all([get("/fapi/v1/exchangeInfo"),get("/fapi/v1/ticker/24hr"),get("/fapi/v1/time")]);
  if(!Array.isArray(info.symbols)||!Array.isArray(tickers)||!positive(Number(clock.serverTime)))throw Error("Incomplete market list");
  const offset=Number(clock.serverTime)-Date.now(),marketNow=()=>Date.now()+offset;
  const bySymbol=new Map(info.symbols.filter(x=>x.contractType==="PERPETUAL"&&x.quoteAsset==="USDT"&&x.status==="TRADING").map(x=>[x.symbol,x]));
  const top=tickers.filter(t=>bySymbol.has(t.symbol)&&positive(Number(t.quoteVolume))).sort((a,b)=>Number(b.quoteVolume)-Number(a.quoteVolume)).slice(0,CFG.count);
  if(!state.rows.length){state={...state,total:top.length,rows:top.map(t=>({symbol:t.symbol,quoteVolume:Number(t.quoteVolume),change24h:Number(t.priceChangePercent),side:"PENDING",reason:"جاري تحليل المؤشرات"}))};}
  const rows=[];
  for(let n=0;n<top.length;n+=CFG.concurrency){
   const result=await Promise.all(top.slice(n,n+CFG.concurrency).map(async t=>{
    const symbol=t.symbol,base={symbol,quoteVolume:Number(t.quoteVolume),change24h:Number(t.priceChangePercent)};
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
  const q=quotes.get(x.symbol),bid=Number(q?.bidPrice),ask=Number(q?.askPrice);
  const valid=Boolean(q&&now-q.at<=15000&&positive(bid)&&positive(ask)&&ask>=bid);
  const live={livePrice:valid?(bid+ask)/2:null,quoteCheckedAt:valid?q.at:null};
  if(!["LONG","SHORT"].includes(x.side))return {...x,...live};
  if(!fresh||x.expiresAt<=now||!valid||!quoteInZone(x,q,now))return {...x,...live,side:"HOLD",reason:!fresh||x.expiresAt<=now?"انتهت صلاحية الإشارة":"السعر خارج منطقة الدخول أو لم يتم التحقق منه حديثاً"};
  return {...x,...live,price:x.side==="LONG"?ask:bid};
 });
 const opportunities=rows.filter(x=>["LONG","SHORT"].includes(x.side)).sort((a,b)=>b.score-a.score).slice(0,4);
 return {...state,rows,opportunities,quotesUpdated,quoteError,mode:"RESEARCH_ONLY",validation:preliminaryTest,fresh,scoreMeaning:"Indicator alignment, not success probability",costAssumption:CFG.fee+CFG.slippage};
}
const HTML="<!doctype html><html lang=\"ar\" dir=\"rtl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><meta name=\"theme-color\" content=\"#080f1e\"><meta name=\"apple-mobile-web-app-capable\" content=\"yes\"><title>Futures Signals 50 | تحليل السوق</title><style>\n:root{color-scheme:dark;--bg:#080f1e;--panel:#111d30;--edge:#22334a;--text:#eff5ff;--muted:#9badc5;--green:#37e5a1;--red:#ff7187;--gold:#f5c76d}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top right,#17314c 0,transparent 45%),var(--bg);color:var(--text);font:15px -apple-system,BlinkMacSystemFont,Arial,sans-serif;line-height:1.55;padding:18px 14px max(24px,env(safe-area-inset-bottom));}main{max-width:950px;margin:auto}header{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:18px}.brand{display:flex;align-items:center;gap:10px}.logo{border-radius:14px;background:linear-gradient(145deg,#58efc0,#25a8be);width:44px;height:44px;display:grid;place-items:center;color:#062638;font-size:26px;font-weight:900}.eyebrow{font-size:11px;letter-spacing:1.4px;color:#82cbe7;direction:ltr}h1{margin:0;font-size:22px;line-height:1.2;direction:ltr}h2{font-size:19px;margin:0}small,.muted{color:var(--muted);font-size:12px}button,input{font:inherit}button{cursor:pointer;border:1px solid var(--edge);border-radius:10px;background:#1b2c43;color:var(--text);padding:9px 12px}button:active{transform:scale(.98)}.panel,.opportunity,.marketrow{background:linear-gradient(150deg,#152339,#101a2b);border:1px solid var(--edge);border-radius:15px}.panel{padding:14px;margin:12px 0}.status{font-size:13px;font-weight:700}.online,.long{color:var(--green)}.offline,.short,.error{color:var(--red)}.neutral{color:var(--gold)}.meta{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0 0}.meta div{display:flex;flex-direction:column}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:12px 0 24px}.metric{background:#101d30;border:1px solid var(--edge);border-radius:13px;padding:12px 10px}.metric strong{font-size:23px;display:block;direction:ltr}.sectionhead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:22px 0 12px}.sectionhead span{color:var(--gold);font-size:12px}.topgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:10px}.opportunity{padding:14px;border-top:3px solid var(--green);min-width:0}.opportunity.short{border-top-color:var(--red)}.coinhead,.coinname,.score{display:flex;align-items:center;justify-content:space-between;gap:8px}.coinname{justify-content:flex-start;min-width:0}.coinname b{direction:ltr;overflow-wrap:anywhere;color:var(--text)}.rank,.coinicon{display:grid;place-items:center;width:32px;height:32px;flex-shrink:0;background:#223d55;color:#a9dff0;border-radius:10px;font-weight:700;direction:ltr}.pill{display:inline-block;border-radius:8px;padding:4px 8px;background:#ffffff0b;font-size:12px;font-weight:700;white-space:nowrap}.pill.long{background:#123d35}.pill.short{background:#422635}.pill.neutral{background:#382f20}.price{display:flex;gap:6px;align-items:baseline;direction:ltr;justify-content:flex-end;margin:14px 0 9px}.price strong{font-size:25px;font-variant-numeric:tabular-nums;color:var(--text)}.score{font-size:12px;color:var(--muted)}.track{height:5px;background:#27374b;border-radius:8px;margin:7px 0 13px;overflow:hidden}.fill{height:100%;background:var(--green)}.fill.short{background:var(--red)}.levels{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:9px}.levels div{padding:8px;background:#0b1423;border-radius:9px;min-width:0}.levels small,.levels strong{display:block}.levels strong{direction:ltr;font-size:13px;overflow-wrap:anywhere;color:var(--text);font-variant-numeric:tabular-nums}.levels strong.long{color:var(--green)}.levels strong.short{color:var(--red)}.filters{display:flex;gap:6px;overflow:auto;margin:10px 0}.filters button{white-space:nowrap;font-size:12px;flex:1}.filters .active{background:#b4d9f0;color:#0b1729;border-color:#b4d9f0;font-weight:bold}input{width:100%;border:1px solid var(--edge);background:#0d1727;color:var(--text);padding:12px;border-radius:11px;outline:none}input:focus{border-color:#80cfe7}.marketrow{padding:10px;display:grid;grid-template-columns:minmax(0,1.12fr) minmax(0,1fr) minmax(0,.86fr);gap:6px;align-items:center;margin:7px 0}.marketrow .coinname small,.marketprice small,.marketstatus small{display:block}.marketprice{text-align:center;direction:ltr;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.marketprice b{font-size:14px}.marketstatus{text-align:left}.reason{grid-column:1/-1;color:var(--muted);font-size:11px;border-top:1px solid #253449;padding-top:6px}.empty{padding:22px;text-align:center;color:var(--muted);background:#101c2d;border:1px dashed #31445e;border-radius:13px}.foot{font-size:12px;color:var(--muted);line-height:1.7}.foot b{color:var(--gold)}#warning{color:var(--red);overflow-wrap:anywhere}@media(max-width:370px){body{padding-inline:9px}.coinicon{display:none}.marketrow{padding:8px}.pill{padding:4px 5px}}\n</style></head><body><main><header><div class=\"brand\"><div class=\"logo\">↗</div><div><div class=\"eyebrow\">MARKET INTELLIGENCE</div><h1>Futures Signals 50</h1></div></div><button id=\"refresh\">↻ تحديث</button></header><section class=\"panel\"><div class=\"coinhead\"><b id=\"status\" class=\"status offline\">● جاري الاتصال</b><small>Binance · USDⓈ-M</small></div><div class=\"meta\"><div><small>آخر تحديث للأسعار · كل 3 ثوانٍ</small><b id=\"quoteTime\">—</b></div><div><small>آخر تحليل · كل 3 دقائق</small><b id=\"scanTime\">—</b></div></div><small id=\"scanState\">جاري التحليل</small><div id=\"warning\"></div></section><div class=\"metrics\"><div class=\"metric\"><small>العملات المحللة</small><strong id=\"scanCount\">—</strong></div><div class=\"metric\"><small>إشارات شراء</small><strong id=\"longCount\" class=\"long\">—</strong></div><div class=\"metric\"><small>إشارات بيع</small><strong id=\"shortCount\" class=\"short\">—</strong></div></div><div class=\"sectionhead\"><h2>أقوى 4 فرص مؤهلة</h2><span>TOP SIGNALS</span></div><div class=\"topgrid\" id=\"opps\"><div class=\"empty\">جاري تحميل الفرص…</div></div><div class=\"sectionhead\"><h2>مراقبة العملات</h2><small id=\"rowCount\">50 عملة</small></div><input id=\"search\" type=\"search\" placeholder=\"ابحث عن BTC أو ETH…\" autocomplete=\"off\"><div class=\"filters\"><button data-filter=\"ALL\" class=\"active\">الكل</button><button data-filter=\"LONG\">شراء</button><button data-filter=\"SHORT\">بيع</button><button data-filter=\"HOLD\">انتظار</button></div><div id=\"rows\"><div class=\"empty\">جاري تحميل السوق…</div></div><section class=\"panel foot\"><b>تحليل فقط · لا ينفذ صفقات</b><p>الأسعار المعروضة هي منتصف أفضل عرض وطلب، وتتغير كل 3 ثوانٍ عند توفر الاتصال. تغير 24 ساعة يؤخذ من آخر مسح. الإشارات تعتمد على شموع مغلقة 5m / 15m / 1h. درجة التوافق ليست احتمال نجاح. الاختبار الأولي: 6 رابحة من 14 صفقة (غير كافٍ لإثبات الدقة). التكاليف تقديرية ولا تشمل التمويل.</p></section></main><script>(function client(){\n const $=id=>document.getElementById(id);\n const el=(tag,value,cls)=>{const e=document.createElement(tag);if(value!=null)e.textContent=value;if(cls)e.className=cls;return e;};\n const fmt=n=>typeof n===\"number\"&&Number.isFinite(n)?n.toLocaleString(\"en-US\",{maximumSignificantDigits:10}):\"—\";\n const pct=n=>typeof n===\"number\"&&Number.isFinite(n)?(n>0?\"+\":\"\")+n.toFixed(2)+\"%\":\"—\";\n const time=n=>n?new Date(n).toLocaleTimeString(\"ar-SA\"):\"—\";\n const dir=x=>x.side===\"LONG\"?\"long\":x.side===\"SHORT\"?\"short\":x.side===\"ERROR\"?\"error\":\"neutral\";\n const signal=x=>x.side===\"LONG\"?(x.score>=85?\"شراء قوي\":\"شراء\"):x.side===\"SHORT\"?(x.score>=85?\"بيع قوي\":\"بيع\"):x.side===\"ERROR\"?\"غير متاح\":x.side===\"PENDING\"?\"جاري التحليل\":\"انتظار\";\n let data=null,busy=false,filter=\"ALL\";\n function render(){\n  if(!data)return;\n  const d=data,now=Date.now(),fresh=Boolean(d.quotesUpdated&&now-d.quotesUpdated<=15000);\n  const marketRows=d.rows||[],opps=fresh&&d.fresh?(d.opportunities||[]):[];\n  const counts={LONG:opps.length?marketRows.filter(x=>x.side===\"LONG\").length:0,SHORT:opps.length?marketRows.filter(x=>x.side===\"SHORT\").length:0};\n  $(\"scanCount\").textContent=d.scanned+\" / 50\";\n  $(\"longCount\").textContent=counts.LONG;$(\"shortCount\").textContent=counts.SHORT;\n  $(\"status\").className=\"status \"+(fresh?\"online\":\"offline\");\n  $(\"status\").textContent=fresh?\"● أسعار متصلة\":\"● بيانات الأسعار غير حديثة\";\n  $(\"quoteTime\").textContent=time(d.quotesUpdated);\n  $(\"scanTime\").textContent=time(d.updated);\n  $(\"scanState\").textContent=({ready:\"التحليل مكتمل\",scanning:\"جاري المسح\",partial:\"تحليل جزئي\",starting:\"جاري البدء\",unavailable:\"التحليل غير متاح\"}[d.status]||d.status);\n  const top=$(\"opps\");top.replaceChildren();\n  if(!opps.length)top.append(el(\"div\",\"لا توجد فرصة مؤهلة حاليًا. لن تظهر توصية شراء أو بيع دون تحقق الشروط.\",\"empty\"));\n  opps.slice(0,4).forEach((x,i)=>{\n   const card=el(\"article\",null,\"opportunity \"+dir(x)),head=el(\"div\",null,\"coinhead\"),name=el(\"div\",null,\"coinname\");\n   name.append(el(\"span\",String(i+1),\"rank\"),el(\"b\",x.symbol));head.append(name,el(\"span\",signal(x),\"pill \"+dir(x)));card.append(head);\n   const price=el(\"div\",null,\"price\");price.append(el(\"strong\",fmt(x.livePrice)),el(\"small\",\"USDT\"));card.append(price);\n   const score=el(\"div\",null,\"score\");score.append(el(\"span\",\"توافق المؤشرات\"),el(\"b\",x.score+\" / 100\"));card.append(score);\n   const bar=el(\"div\",null,\"track\"),fill=el(\"div\",null,\"fill \"+dir(x));fill.style.width=Math.max(0,Math.min(100,x.score))+\"%\";bar.append(fill);card.append(bar);\n   const grid=el(\"div\",null,\"levels\");\n   for(const [label,val,cls] of [[\"منطقة الدخول\",fmt(x.entryLow)+\" – \"+fmt(x.entryHigh),\"\"],[\"وقف الخسارة\",fmt(x.stop),\"short\"],[\"الهدف الأول\",fmt(x.target1),\"long\"],[\"الهدف الثاني\",fmt(x.target2),\"long\"],[\"العائد / المخاطرة\",fmt(x.estimatedNetRR)+\" : 1\",\"\"],[\"RSI\",fmt(x.rsi),\"\"]]){\n    const cell=el(\"div\");cell.append(el(\"small\",label),el(\"strong\",val,cls));grid.append(cell);\n   }\n   card.append(grid,el(\"small\",\"صالح حتى \"+time(x.expiresAt),\"muted\"));top.append(card);\n  });\n  const list=$(\"rows\");list.replaceChildren();\n  const query=$(\"search\").value.trim().toUpperCase();\n  const rows=marketRows.filter(x=>(!query||x.symbol.includes(query))&&(filter===\"ALL\"||x.side===filter));\n  $(\"rowCount\").textContent=rows.length+\" عملة\";\n  for(const x of rows){\n   const row=el(\"article\",null,\"marketrow\"),left=el(\"div\",null,\"coinname\"),symbol=el(\"div\");\n   const base=x.symbol.replace(/USDT$/,\"\");\n   symbol.append(el(\"b\",base),el(\"small\",x.symbol));left.append(el(\"span\",base.slice(0,2),\"coinicon\"),symbol);\n   const middle=el(\"div\",null,\"marketprice\");middle.append(el(\"b\",fresh?fmt(x.livePrice):\"—\"),el(\"small\",pct(x.change24h),x.change24h>0?\"long\":x.change24h<0?\"short\":\"muted\"));\n   const right=el(\"div\",null,\"marketstatus\");right.append(el(\"span\",signal(x),\"pill \"+dir(x)),el(\"small\",Number.isFinite(x.rsi)?\"RSI \"+x.rsi.toFixed(1):\"—\"));\n   row.append(left,middle,right);const reason=el(\"div\",x.reason||\"\",\"reason\");row.append(reason);list.append(row);\n  }\n  if(!rows.length)list.append(el(\"div\",\"لا توجد نتائج مطابقة أو لم يكتمل المسح.\",\"empty\"));\n  $(\"warning\").textContent=d.error?\"تعذر تحليل السوق: \"+d.error:d.quoteError?\"آخر طلب أسعار تعذر: \"+d.quoteError:\"\";\n }\n async function refresh(){\n  if(busy)return;busy=true;\n  try{\n   const r=await fetch(\"/api/signals\",{cache:\"no-store\",signal:AbortSignal.timeout(8000)});\n   if(!r.ok)throw Error(\"HTTP \"+r.status);\n   data=await r.json();render();\n  }catch(e){data=null;$(\"status\").className=\"status offline\";$(\"status\").textContent=\"● تعذر الاتصال\";$(\"opps\").replaceChildren(el(\"div\",\"الفرص غير متاحة حتى عودة الاتصال.\",\"empty\"));$(\"rows\").replaceChildren(el(\"div\",\"البيانات غير متاحة.\",\"empty\"));$(\"scanCount\").textContent=\"—\";$(\"longCount\").textContent=\"—\";$(\"shortCount\").textContent=\"—\";$(\"quoteTime\").textContent=\"—\";$(\"scanTime\").textContent=\"—\";$(\"scanState\").textContent=\"غير متصل\";}\n  finally{busy=false;}\n }\n $(\"refresh\").onclick=refresh;$(\"search\").oninput=render;\n for(const b of document.querySelectorAll(\"[data-filter]\"))b.onclick=()=>{filter=b.dataset.filter;for(const n of document.querySelectorAll(\"[data-filter]\"))n.classList.toggle(\"active\",n===b);render();};\n document.addEventListener(\"visibilitychange\",()=>{if(!document.hidden)refresh();});\n refresh();setInterval(refresh,3000);\n})()</script></body></html>";
function start(){
 const app=http.createServer((req,res)=>{
  res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");
  if(!["GET","HEAD"].includes(req.method)){res.writeHead(405);return res.end();}
  let path;try{path=new URL(req.url,"http://localhost").pathname;}catch{res.writeHead(400);return res.end();}
  const send=(type,body)=>{res.writeHead(200,{"Content-Type":type,"Content-Length":Buffer.byteLength(body)});res.end(req.method==="HEAD"?undefined:body);};
  if(path==="/api/signals")return send("application/json; charset=utf-8",JSON.stringify(snapshot()));
  if(path==="/"||path==="/index.html"||path==="/dashboard")return send("text/html; charset=utf-8",HTML);
  res.writeHead(404,{"Content-Type":"text/plain; charset=utf-8"});res.end("Not found");
 });
 app.listen(Number(process.env.PORT)||8080,"0.0.0.0",()=>console.log("Futures Signals 50 dashboard ready"));
 void refreshQuotes();void scan();setInterval(scan,CFG.cycle);setInterval(refreshQuotes,3000);
}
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
