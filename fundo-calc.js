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
    flx: flx !== undefined ? flx : json("fluxos.json?t=" + Math.floor(Date.now() / 6e5)).catch(() => null)
  };
}
async function calcular(s, flx){
  const d = depsSite(s, flx); d.flx = await d.flx;
  return window.RelCore.fundo(s, d);
}

window.FundoCalc = {MOEDAS, calcular, depsSite, pr, pct, usd, num, hashRibbons: (...a) => window.RelCore.hashRibbons(...a)};
})();
