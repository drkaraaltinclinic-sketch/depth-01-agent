/**
 * DEPTH-01 — The Order-Book Eye
 * Source: Hyperliquid l2Book (free). Reads real bids/asks for top markets.
 * Computes: spread, depth at ±0.5/1/2%, book imbalance, liquidity walls,
 * and SLIPPAGE FORECASTS for $10k/$50k/$250k market orders.
 * The execution-quality sense: SUPREME LEADER asks it "what will this order cost me?"
 */

const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const fetch = require('node-fetch');
const http = require('http');
const cors = require('cors');
const path = require('path');

const PORT = process.env.PORT || 3014;
const GECKO_URL = process.env.GECKO_URL || 'wss://gecko-01-agent-production.up.railway.app/?agent=DEPTH-01';
const HL_API = process.env.HL_API || 'https://api.hyperliquid.xyz/info';
const MAX_ASSETS = parseInt(process.env.MAX_ASSETS || '12');
const CYCLE_MS = parseInt(process.env.CYCLE_MS || '120000');          // 2 min
const WALL_X = parseFloat(process.env.WALL_X || '8');                 // wall = level > 8× median level
const IMB_ALERT = parseFloat(process.env.IMB_ALERT || '0.4');
const SIZES = [10000, 50000, 250000];

const state = {
  startTime: Date.now(), geckoConnected: false, cycleCount: 0, alertCount: 0,
  books: {},           // coin → analysis
  alerted: {}, errors: [],
};
const fmtB = n => n >= 1e9 ? `$${(n/1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n/1e6).toFixed(1)}M` : `$${Math.round(n/1000)}K`;

async function hl(body) {
  const res = await fetch(HL_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeout: 15000 });
  if (!res.ok) throw new Error(`HL ${res.status}`);
  return res.json();
}

// Walk the book: how much does a market order of $size slip vs mid?
function slippage(levels, size, mid) {
  let remaining = size, cost = 0, filled = 0;
  for (const l of levels) {
    const px = parseFloat(l.px), lvlUsd = parseFloat(l.sz) * px;
    const take = Math.min(remaining, lvlUsd);
    cost += take * px / px; // usd spent
    filled += take / px;    // coins acquired
    remaining -= take;
    if (remaining <= 0) break;
  }
  if (remaining > 0) return null; // book too thin for this size
  const avgPx = size / filled;
  return Math.abs((avgPx - mid) / mid) * 10000; // bps
}

function analyze(coin, book) {
  const bids = (book.levels?.[0] || []).map(l => ({ px: parseFloat(l.px), sz: parseFloat(l.sz) }));
  const asks = (book.levels?.[1] || []).map(l => ({ px: parseFloat(l.px), sz: parseFloat(l.sz) }));
  if (!bids.length || !asks.length) return null;
  const bestBid = bids[0].px, bestAsk = asks[0].px, mid = (bestBid + bestAsk) / 2;
  const spreadBps = ((bestAsk - bestBid) / mid) * 10000;

  const depthWithin = (levels, pct, side) => levels
    .filter(l => side === 'bid' ? l.px >= mid * (1 - pct) : l.px <= mid * (1 + pct))
    .reduce((a, l) => a + l.sz * l.px, 0);
  const bid1 = depthWithin(bids, 0.01, 'bid'), ask1 = depthWithin(asks, 0.01, 'ask');
  const imbalance = (bid1 + ask1) ? +((bid1 - ask1) / (bid1 + ask1)).toFixed(3) : 0;

  // Walls: single level > WALL_X × median level (within 2% of mid)
  const near = [...bids.filter(l => l.px >= mid * 0.98).map(l => ({ ...l, side: 'BID' })),
                ...asks.filter(l => l.px <= mid * 1.02).map(l => ({ ...l, side: 'ASK' }))];
  const usds = near.map(l => l.sz * l.px).sort((a, b) => a - b);
  const median = usds[Math.floor(usds.length / 2)] || 1;
  const walls = near.map(l => ({ side: l.side, px: l.px, usd: l.sz * l.px, distPct: +(((l.px - mid) / mid) * 100).toFixed(2) }))
    .filter(w => w.usd > median * WALL_X && w.usd > 25000)
    .sort((a, b) => b.usd - a.usd).slice(0, 4);

  const slip = {};
  SIZES.forEach(s => {
    slip[`buy${s/1000}k`] = slippage(asks.map(l => ({ px: l.px, sz: l.sz })), s, mid);
    slip[`sell${s/1000}k`] = slippage(bids.map(l => ({ px: l.px, sz: l.sz })), s, mid);
  });

  // Liquidity score: depth + spread quality
  const liqScore = Math.round(Math.min(100,
    Math.min(60, ((bid1 + ask1) / 2e6) * 60) + Math.max(0, 40 - spreadBps * 4)));

  return {
    coin, mid: +mid.toPrecision(6), spreadBps: +spreadBps.toFixed(2),
    bid1Usd: bid1, ask1Usd: ask1,
    depth05: depthWithin(bids, 0.005, 'bid') + depthWithin(asks, 0.005, 'ask'),
    depth1: bid1 + ask1,
    depth2: depthWithin(bids, 0.02, 'bid') + depthWithin(asks, 0.02, 'ask'),
    imbalance, imbLabel: imbalance > 0.15 ? 'BID_HEAVY' : imbalance < -0.15 ? 'ASK_HEAVY' : 'BALANCED',
    walls, slip, liqScore,
    band: liqScore >= 70 ? 'DEEP' : liqScore >= 40 ? 'OK' : 'THIN',
    updated: new Date().toISOString(),
  };
}

async function cycle() {
  state.cycleCount++;
  try {
    const [meta, ctxs] = await hl({ type: 'metaAndAssetCtxs' });
    const top = meta.universe.map((u, i) => ({ coin: u.name, delisted: !!u.isDelisted, vol: parseFloat(ctxs[i]?.dayNtlVlm || 0) }))
      .filter(r => !r.delisted && r.vol > 0).sort((a, b) => b.vol - a.vol).slice(0, MAX_ASSETS);
    for (const t of top) {
      try {
        const book = await hl({ type: 'l2Book', coin: t.coin });
        const prev = state.books[t.coin];
        const a = analyze(t.coin, book);
        if (!a) continue;
        state.books[t.coin] = { ...a, prevDepth1: prev?.depth1 };
        emit('BOOK', 'depth.book', a);

        const fire = (type, msg, rec, sev='MED') => {
          const key = `${type}:${t.coin}`;
          if (state.alerted[key]) return;
          state.alerted[key] = true; setTimeout(() => delete state.alerted[key], 2*3600000);
          state.alertCount++;
          emit('ALERT', 'depth.alert', { type, asset: t.coin, message: msg, recommendation: rec }, sev);
        };
        if (a.walls.length && Math.abs(a.walls[0].distPct) <= 1) {
          const w = a.walls[0];
          fire('WALL_DETECTED', `${t.coin}: ${fmtB(w.usd)} ${w.side} wall at ${w.px} (${w.distPct > 0 ? '+' : ''}${w.distPct}%)`,
            w.side === 'ASK' ? 'Sell wall overhead — resistance; breakout through it = strong signal' : 'Bid wall below — support; loss of it = weakness');
        }
        if (Math.abs(a.imbalance) >= IMB_ALERT) {
          fire('BOOK_IMBALANCE', `${t.coin}: book ${a.imbalance > 0 ? '+' : ''}${(a.imbalance*100).toFixed(0)}% ${a.imbLabel}`,
            a.imbalance > 0 ? 'Bids dominate near price — short-term upward pressure' : 'Asks dominate — short-term downward pressure');
        }
        if (prev?.depth1 && a.depth1 < prev.depth1 * 0.5 && prev.depth1 > 200000) {
          fire('LIQUIDITY_DROP', `${t.coin}: 1% depth halved (${fmtB(prev.depth1)} → ${fmtB(a.depth1)})`,
            'Market makers pulling — volatility incoming, widen stops or stand aside', 'HIGH');
        }
        await new Promise(r => setTimeout(r, 600));
      } catch (e) { state.errors.push({ time: new Date().toISOString(), coin: t.coin, message: e.message }); state.errors = state.errors.slice(-12); }
    }
    const thin = Object.values(state.books).filter(b => b.band === 'THIN').length;
    emit('SYS', 'depth.cycle.complete', { cycle: state.cycleCount, books: Object.keys(state.books).length, thin, walls: Object.values(state.books).reduce((a, b) => a + b.walls.length, 0) });
  } catch (err) {
    state.errors.push({ time: new Date().toISOString(), message: err.message }); state.errors = state.errors.slice(-12);
    emit('ERROR', 'depth.error', { message: err.message }, 'HIGH');
  }
}

// ─── App / Bus / GECKO (standard) ─────────────────────────────────────────────
const app = express(); app.use(cors()); app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
function broadcast(e){const p=JSON.stringify({...e,agentId:'DEPTH-01',timestamp:new Date().toISOString()});wss.clients.forEach(c=>{if(c.readyState===WebSocket.OPEN)c.send(p);});}
function emit(type,topic,data,severity='INFO'){broadcast({type,topic,data,severity});console.log(`[${new Date().toISOString()}] [${type}] [${topic}] ${JSON.stringify(data).substring(0,120)}`);}
let geckoWs=null;
function connectGecko(){geckoWs=new WebSocket(GECKO_URL);
  geckoWs.on('open',()=>{state.geckoConnected=true;emit('SYS','depth.gecko.connected',{});});
  geckoWs.on('close',()=>{state.geckoConnected=false;setTimeout(connectGecko,5000);});
  geckoWs.on('error',()=>{});geckoWs.on('message',()=>{});}
connectGecko();
setInterval(()=>{if(geckoWs?.readyState===WebSocket.OPEN){geckoWs.send(JSON.stringify({type:'PING'}));
  const thin=Object.values(state.books).filter(b=>b.band==='THIN').length;
  geckoWs.send(JSON.stringify({type:'STATUS',agentId:'DEPTH-01',stats:{walls:Object.values(state.books).reduce((a,b)=>a+b.walls.length,0),thin,mode:'active'}}));}},15000);
wss.on('connection',ws=>{
  ws.send(JSON.stringify({type:'SYS',topic:'depth.handshake',agentId:'DEPTH-01',timestamp:new Date().toISOString(),
    data:{geckoConnected:state.geckoConnected,books:state.books,
      stats:{uptime:Date.now()-state.startTime,cycles:state.cycleCount,alerts:state.alertCount}}}));
  ws.on('message',raw=>{try{const m=JSON.parse(raw.toString());
    if(m.type==='PING')ws.send(JSON.stringify({type:'PONG',agentId:'DEPTH-01'}));
    if(m.type==='SCAN')cycle();}catch(e){}});});
app.get('/health',(_,res)=>res.json({agent:'DEPTH-01',status:'LIVE',geckoConnected:state.geckoConnected,uptime:Date.now()-state.startTime,cycles:state.cycleCount,alerts:state.alertCount,books:Object.keys(state.books).length,errors:state.errors.slice(-3)}));
app.get('/depth',(_,res)=>res.json({agent:'DEPTH-01',timestamp:new Date().toISOString(),books:state.books}));
app.get('/depth/:coin',(req,res)=>{const b=state.books[req.params.coin.toUpperCase()];if(!b)return res.status(404).json({error:'Not tracked'});res.json(b);});
app.post('/scan',(_,res)=>{cycle();res.json({ok:true});});
server.listen(PORT,()=>{
  console.log('\n╔════════════════════════════════════════════════╗');
  console.log('║   DEPTH-01 — The Order-Book Eye                ║');
  console.log('║   Walls · imbalance · slippage forecasting     ║');
  console.log('╚════════════════════════════════════════════════╝\n');
  console.log(`  HTTP →  http://localhost:${PORT}`);
  console.log(`  Eye  →  top ${MAX_ASSETS} by volume · every ${CYCLE_MS/60000} min\n`);
  cycle(); setInterval(cycle, CYCLE_MS);
});
process.on('SIGTERM',()=>process.exit(0)); process.on('SIGINT',()=>process.exit(0));
