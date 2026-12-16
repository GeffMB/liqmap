// Painel de fundo do site (página fundo.html e relatório do gráfico). O cálculo em si fica em relatorio-core.js
// (RelCore.fundo), o mesmo que o bot do Telegram usa; aqui só ficam as fontes que o navegador alcança (Binance Futuros).
// Precisa de relatorio-core.js carregado antes.
(function(){
"use strict";
const MOEDAS = {BTCUSDT: {nome: "BTC", cm: "btc", etf: "etfBtc"}, ETHUSDT: {nome: "ETH", cm: "eth", etf: "etfEth"}};
const num = (x, d = 2) => (+x).toLocaleString("pt-BR", {minimumFractionDigits: d, maximumFractionDigits: d});
const pct = (x, d = 1) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d).replace(".", ",") + "%";
const usd = x => { const a = Math.abs(x), s = x < 0 ? "−" : "+"; return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + "B" : a >= 1e6 ? (a / 1e6).toFixed(1) + "M" : (a / 1e3).toFixed(0) + "K"); };
const pr = p => p >= 1000 ? num(p, 0) : num(p, 2);
async function json(url){ const r = await fetch(url); if (!r.ok) throw new Error(new URL(url, location.href).host + " " + r.status); return r.json(); }

// fontes do navegador: funding e open interest direto da Binance Futuros; fluxos.json do próprio site
function depsSite(s, flx){
  return {
    funding: async () => (await json("https://fapi.binance.com/fapi/v1/fundingRate?symbol=" + s + "&limit=9")).map(x => +x.fundingRate * 100),
    fundingFonte: "Binance",
    oi30: async () => (await json("https://fapi.binance.com/futures/data/openInterestHist?symbol=" + s + "&period=1d&limit=30")).map(x => +x.sumOpenInterest),
    oiFonte: "Binance",
    flx: flx !== undefined ? flx : json("fluxos.json?t=" + Math.floor(Date.now() / 6e5)).catch(() => null),
    // gatilho "à vista liderando": compra a mercado dos futuros por dia (o à vista vem das velas diárias da Binance)
    futDia: json("https://fapi.binance.com/fapi/v1/klines?symbol=" + s + "&interval=1d&limit=10").catch(() => null),
    dem: json("demanda.json?t=" + h).catch(() => null), acum: json("acumulacao.json?t=" + h).catch(() => null),
    fdados: json("fundo-dados.json?t=" + h).catch(() => null), calib: json("fundo-calib.json?t=" + h).catch(() => null),
    ant: lerEstado(s)
  };
}
const h = Math.floor(Date.now() / 36e5);
// estado anterior de cada item (para a folga das faixas): guardado neste navegador
function lerEstado(s){ try { return JSON.parse(localStorage.getItem("liqmap-fundo-est-" + s) || "{}"); } catch (e) { return {}; } }
function salvarEstado(s, est){ try { localStorage.setItem("liqmap-fundo-est-" + s, JSON.stringify(est)); } catch (e) {} }
async function contasLong(s){ try { const j = await json("https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=" + s + "&period=1h&limit=1"); return +j[0].longAccount * 100; } catch (e) { return null; } }
async function calcular(s, flx){
  const d = depsSite(s, flx); d.flx = await d.flx; d.contasLong = await contasLong(s);
  const r = await window.RelCore.fundo(s, d);
  if (r && r.est) salvarEstado(s, Object.assign({}, d.ant, r.est));
  return r;
}

window.FundoCalc = {MOEDAS, calcular, depsSite, pr, pct, usd, num, hashRibbons: (...a) => window.RelCore.hashRibbons(...a)};
})();
