// Baleias × varejo: compara quanto as maiores contas (top traders, por tamanho de posição) estão compradas
// com quanto o conjunto de todas as contas está comprado, em várias corretoras, mais as maiores carteiras da
// Hyperliquid (posições reais, públicas). Usado pelo relatório (relatorio.js) e pela página Futuros.
// Delta = % comprado das baleias − % comprado do varejo, em pontos percentuais (p.p.).
// OKX não entra: a corretora não libera essas proporções para sites (bloqueio de navegador).
(function(){
"use strict";
const FAPI = "https://fapi.binance.com", GATE = "https://api.gateio.ws/api/v4", BYBIT = "https://api.bybit.com", BITGET = "https://api.bitget.com";
const B4 = 4 * 36e5, bal = t => Math.floor(t / B4) * B4;
const pctDeRazao = r => r == null || !isFinite(r) ? null : r / (1 + r) * 100;   // long/short 2,5 → 71,4% comprado
async function json(url, corpo){
  const r = await fetch(url, corpo ? {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(corpo)} : undefined);
  if (!r.ok) throw new Error(new URL(url).host + " " + r.status); return r.json();
}
const talvez = p => p.catch(() => null);

// ---------- corretoras ----------
async function corretoras(s){
  const base = s.replace("USDT", "");
  const [bAc, bTp, bOi, gS, yAc, tAc, k] = await Promise.all([
    talvez(json(FAPI + "/futures/data/globalLongShortAccountRatio?symbol=" + s + "&period=4h&limit=180")),
    talvez(json(FAPI + "/futures/data/topLongShortPositionRatio?symbol=" + s + "&period=4h&limit=180")),
    talvez(json(FAPI + "/fapi/v1/openInterest?symbol=" + s)),
    talvez(json(GATE + "/futures/usdt/contract_stats?contract=" + base + "_USDT&interval=4h&limit=180")),
    talvez(json(BYBIT + "/v5/market/account-ratio?category=linear&symbol=" + s + "&period=4h&limit=1")),
    talvez(json(BITGET + "/api/v2/mix/market/account-long-short?symbol=" + s + "&period=4h")),
    talvez(json(FAPI + "/fapi/v1/klines?symbol=" + s + "&interval=4h&limit=180"))
  ]);
  const preco = new Map((k || []).map(x => [+x[0], +x[4]]));
  const pAgora = k && k.length ? +k[k.length - 1][4] : null;
  // séries por bloco de 4h: {t → {v (varejo %), b (baleias %)}}
  const serieB = new Map();
  for (const x of Array.isArray(bAc) ? bAc : []) { const t = bal(+x.timestamp); serieB.set(t, Object.assign(serieB.get(t) || {}, {v: +x.longAccount * 100})); }
  for (const x of Array.isArray(bTp) ? bTp : []) { const t = bal(+x.timestamp); serieB.set(t, Object.assign(serieB.get(t) || {}, {b: +x.longAccount * 100})); }
  const serieG = new Map();
  let gUlt = null;
  for (const x of Array.isArray(gS) ? gS.slice().sort((a, b) => a.time - b.time) : []) {
    const v = pctDeRazao(+x.lsr_account), b = pctDeRazao(+x.top_lsr_size);
    if (v != null && b != null) serieG.set(bal(x.time * 1000), {v, b});
    gUlt = x;
  }
  const ultimo = m => { const ks = [...m.keys()].filter(t => m.get(t).v != null && m.get(t).b != null).sort((a, b) => a - b); return ks.length ? m.get(ks[ks.length - 1]) : null; };
  const ex = {};
  const bU = ultimo(serieB);
  if (bU) ex.Binance = {varejo: bU.v, baleias: bU.b, delta: bU.b - bU.v, oiUsd: bOi && pAgora ? +bOi.openInterest * pAgora : null, serie: serieB};
  const gU = ultimo(serieG);
  if (gU) ex.Gate = {varejo: gU.v, baleias: gU.b, delta: gU.b - gU.v, oiUsd: gUlt ? +gUlt.open_interest_usd : null, serie: serieG};
  const so = {};   // só varejo (essas corretoras não publicam top traders)
  const y = yAc && yAc.result && yAc.result.list && yAc.result.list[0]; if (y) so.Bybit = +y.buyRatio * 100;
  const tl = tAc && tAc.data && tAc.data.length ? tAc.data[tAc.data.length - 1] : null; if (tl) so.Bitget = pctDeRazao(+tl.longShortAccountRatio);
  // média ponderada pelo open interest (em US$) e a série histórica correspondente
  const com = Object.entries(ex).filter(([, e]) => e.oiUsd > 0);
  const peso = com.length ? com : Object.entries(ex).map(([n, e]) => [n, Object.assign({}, e, {oiUsd: 1})]);
  const pond = f => { let a = 0, p = 0; for (const [, e] of peso) { const v = f(e); if (v != null) { a += v * e.oiUsd; p += e.oiUsd; } } return p ? a / p : null; };
  const media = peso.length ? {varejo: pond(e => e.varejo), baleias: pond(e => e.baleias), delta: pond(e => e.delta)} : null;
  const tempos = new Set(); for (const [, e] of peso) for (const t of e.serie.keys()) tempos.add(t);
  const hist = [...tempos].sort((a, b) => a - b).map(t => {
    let a = 0, p = 0; for (const [, e] of peso) { const x = e.serie.get(t); if (x && x.v != null && x.b != null) { a += (x.b - x.v) * e.oiUsd; p += e.oiUsd; } }
    return p ? {t, d: a / p, p: preco.get(t) ?? null} : null;
  }).filter(Boolean);
  let pctl = null;
  if (media && hist.length >= 20) pctl = hist.filter(x => x.d <= media.delta).length / hist.length * 100;
  for (const e of Object.values(ex)) delete e.serie;
  return {ex, so, media, pctl, hist};
}

// ---------- Hyperliquid: maiores carteiras (posições reais) ----------
let cacheHL = {};
async function hyperliquid(base, n = 30){
  const c = cacheHL[base]; if (c && Date.now() - c.t < 10 * 6e4) return c.v;
  // o ranking completo é um arquivo grande (vários MB): a lista das maiores carteiras muda pouco,
  // então fica guardada no aparelho por 12 h e só as posições (30 consultas pequenas) são buscadas a cada vez
  let cart = null;
  try { const g = JSON.parse(localStorage.getItem("liqmap-hl-baleias") || "null"); if (g && Date.now() - g.t < 12 * 36e5 && g.cart.length) cart = g.cart.slice(0, n); } catch (e) {}
  if (!cart) {
    const lb = await json("https://stats-data.hyperliquid.xyz/Mainnet/leaderboard");
    cart = (lb.leaderboardRows || []).filter(r => +r.accountValue >= 1e6).sort((a, b) => +b.accountValue - +a.accountValue).slice(0, 60).map(r => r.ethAddress);
    try { localStorage.setItem("liqmap-hl-baleias", JSON.stringify({t: Date.now(), cart})); } catch (e) {}
    cart = cart.slice(0, n);
  }
  let longUsd = 0, shortUsd = 0, nL = 0, nS = 0, lidas = 0;
  const fila = cart.slice();
  await Promise.all(Array.from({length: 10}, async () => {
    while (fila.length) {
      const a = fila.shift();
      try {
        const st = await json("https://api.hyperliquid.xyz/info", {type: "clearinghouseState", user: a}); lidas++;
        for (const p of st.assetPositions || []) {
          if (p.position.coin !== base) continue;
          const v = Math.abs(+p.position.positionValue), szi = +p.position.szi;
          if (szi > 0) { longUsd += v; nL++; } else if (szi < 0) { shortUsd += v; nS++; }
        }
      } catch (e) {}
    }
  }));
  if (!lidas) throw new Error("Hyperliquid sem resposta");
  const v = {lidas, longUsd, shortUsd, liquido: longUsd - shortUsd, nL, nS};
  cacheHL[base] = {t: Date.now(), v}; return v;
}

function leitura(pctl, delta){
  if (pctl == null) return "";
  const varejoMais = delta != null && delta < 0;
  if (pctl <= 15) return varejoMais
    ? "varejo bem mais comprado que as baleias (extremo de 30 dias): costuma anteceder varreduras para baixo"
    : "baleias ainda mais compradas, mas com a menor vantagem sobre o varejo em 30 dias (baleias reduzindo)";
  if (pctl >= 85) return varejoMais
    ? "o varejo segue mais comprado, mas a diferença é das menores em 30 dias (baleias aumentando em relação ao varejo)"
    : "baleias bem mais compradas que o varejo (extremo de 30 dias): costuma anteceder altas forçadas (short squeeze)";
  return "dentro da faixa normal dos últimos 30 dias";
}

window.Baleias = {corretoras, hyperliquid, leitura, pctDeRazao};
})();
