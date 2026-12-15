// Relatório em texto de tudo que o LiqMap mostra, para colar numa conversa com IA no lugar de prints.
// Carregado pelo gráfico (index.html) só quando se clica em "📋 Relatório"; usa os dados que já estão na página.
(function(){
"use strict";
const DIA = 864e5;
const f2 = (x, d = 2) => x == null || !isFinite(x) ? "—" : (+x).toLocaleString("pt-BR", {minimumFractionDigits: d, maximumFractionDigits: d});
const pc = (x, d = 1) => x == null || !isFinite(x) ? "—" : (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d).replace(".", ",") + "%";
const us = (x, sinal) => { if (x == null || !isFinite(x)) return "—"; const a = Math.abs(x), s = x < 0 ? "−" : sinal ? "+" : "";
  return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + " bi" : a >= 1e6 ? (a / 1e6).toFixed(1) + " mi" : a >= 1e3 ? (a / 1e3).toFixed(0) + " mil" : a.toFixed(0)).replace(".", ","); };
const P = p => p == null || !isFinite(p) ? "—" : pr(p);   // preço no formato do gráfico
const dataHora = t => new Date(t).toLocaleString("pt-BR", {day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"});
const dataCurta = t => new Date(t).toLocaleString("pt-BR", {day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"});
async function J(url){ const r = await fetch(url); if (!r.ok) throw new Error(new URL(url, location.href).host + " " + r.status); return r.json(); }
const ok = p => p.catch(() => null);

// ---------- indicadores ----------
function ema(a, n){ const k = 2 / (n + 1), out = []; let e = null, s = 0; a.forEach((x, i) => { if (i < n) { s += x; if (i === n - 1) e = s / n; } else e = x * k + e * (1 - k); out.push(e); }); return out; }
function sma(a, n){ if (a.length < n) return null; let s = 0; for (let i = a.length - n; i < a.length; i++) s += a[i]; return s / n; }
function rsiW(c, n = 14){ if (c.length <= n) return null; let g = 0, p = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], a = Math.max(d, 0), b = Math.max(-d, 0);
  if (i <= n) { g += a / n; p += b / n; } else { g = (g * (n - 1) + a) / n; p = (p * (n - 1) + b) / n; } } return p === 0 ? 100 : 100 - 100 / (1 + g / p); }
function macd(c){
  const r = ema(c, 12), l = ema(c, 26), m = []; c.forEach((_, i) => { if (r[i] != null && l[i] != null) m.push(r[i] - l[i]); });
  if (m.length < 10) return null;
  const s = ema(m, 9), h = m.map((x, i) => s[i] == null ? null : x - s[i]).filter(x => x != null);
  const u = h[h.length - 1], a = h[h.length - 2], linha = m[m.length - 1], sinal = s[s.length - 1];
  let cruz = ""; for (let i = h.length - 3; i < h.length; i++) if (i > 0 && h[i - 1] < 0 && h[i] >= 0) cruz = "cruzou o sinal para cima recentemente"; else if (i > 0 && h[i - 1] > 0 && h[i] <= 0) cruz = "cruzou o sinal para baixo recentemente";
  return {linha, sinal, hist: u, subindo: u > a, cruz};
}
const kl = k => k.map(x => ({t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], q: +x[7], b: +x[10]}));
function linhaTF(nome, v){
  if (!v || v.length < 30) return `- ${nome}: sem dados`;
  const c = v.map(x => x.c), p = c[c.length - 1];
  const e9 = ema(c, 9).pop(), e21 = ema(c, 21).pop(), s200 = sma(c, 200), r = rsiW(c), m = macd(c);
  const pos = (x) => x == null ? "" : p >= x ? " (preço acima)" : " (preço abaixo)";
  const zr = r == null ? "" : r >= 70 ? " sobrecomprado" : r <= 30 ? " sobrevendido" : "";
  const mt = m ? `MACD ${f2(m.linha, 2)} / sinal ${f2(m.sinal, 2)} / hist. ${f2(m.hist, 2)} (${m.subindo ? "subindo" : "caindo"}${m.linha < 0 ? ", abaixo de zero" : ", acima de zero"}${m.cruz ? ", " + m.cruz : ""})` : "MACD —";
  return `- ${nome}: MME 9 ${P(e9)}${pos(e9)} | MME 21 ${P(e21)}${pos(e21)} | MMS 200 ${s200 ? P(s200) + pos(s200) : "— (menos de 200 candles)"} | IFR 14 ${f2(r, 1)}${zr} | ${mt}`;
}
// perfil de volume simples: POC e área de valor (70%)
function perfil(v){
  if (!v || v.length < 20) return null;
  let lo = Infinity, hi = -Infinity; for (const k of v) { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); }
  const N = 120, w = (hi - lo) / N || 1, vol = new Float64Array(N);
  for (const k of v) { const a = Math.max(0, Math.floor((k.l - lo) / w)), z = Math.min(N - 1, Math.floor((k.h - lo) / w)); for (let b = a; b <= z; b++) vol[b] += k.q / (z - a + 1); }
  let poc = 0; for (let b = 1; b < N; b++) if (vol[b] > vol[poc]) poc = b;
  const tot = vol.reduce((a, x) => a + x, 0); let a = poc, z = poc, s = vol[poc];
  while (s < tot * 0.7 && (a > 0 || z < N - 1)) { const da = a > 0 ? vol[a - 1] : -1, dz = z < N - 1 ? vol[z + 1] : -1; if (dz >= da) s += vol[++z]; else s += vol[--a]; }
  return {poc: lo + (poc + 0.5) * w, vah: lo + (z + 1) * w, val: lo + a * w};
}
const saldo = (v, n) => { let s = 0; for (const k of v.slice(-n)) s += 2 * k.b - k.q; return s; };

// ---------- segunda fonte: os mesmos números por outras corretoras (via vigia do Cloudflare + Coinalyze) ----------
const URL_VIGIA = "https://liqmap-vigia.gefersonmarques.workers.dev";
async function segundaFonte(base){
  const tg = cfg.telegram;
  if (!tg || !tg.token) return {erro: "conecte o Telegram em Ajustes para ativar a segunda fonte"};
  if (!["BTC", "ETH", "SOL", "XRP"].includes(base)) return {erro: "sem segunda fonte para " + base};
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("liqmap-conferir:" + tg.token));
  const k = [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 25000);
  try { const r = await fetch(`${URL_VIGIA}/conferir?m=${base}&k=${k}`, {signal: ctl.signal}); const j = await r.json(); if (!r.ok) return {erro: j.erro || "HTTP " + r.status}; return j; }
  catch (e) { return {erro: e.name === "AbortError" ? "a segunda fonte demorou demais" : "segunda fonte fora do ar (" + e.message + ")"}; }
  finally { clearTimeout(to); }
}
function secaoConferencia(sf, x){
  const L = ["10) CONFERÊNCIA COM SEGUNDA FONTE (outras corretoras; diminui a margem de erro)"];
  if (!sf || sf.erro) { L.push("- indisponível: " + ((sf && sf.erro) || "sem resposta")); return L; }
  const ic = n => n === 2 ? "✅" : n === 1 ? "⚠️" : "❌", placar = [];
  const item = (nota, txt) => { placar.push(nota); L.push(`- ${ic(nota)} ${txt}`); };
  // preço
  const ps = Object.entries({"Kraken spot": sf.preco && sf.preco.kraken, "Hyperliquid": sf.preco && sf.preco.hyperliquid}).filter(([, v]) => v);
  if (x.preco && ps.length) { const dm = Math.max(...ps.map(([, v]) => Math.abs((v / x.preco - 1) * 100)));
    item(dm < 0.3 ? 2 : dm < 1 ? 1 : 0, `Preço: Binance ${P(x.preco)} · ` + ps.map(([k, v]) => `${k} ${P(v)} (${pc((v / x.preco - 1) * 100, 2)})`).join(" · ")); }
  // funding
  const fs = Object.entries(sf.funding || {}).filter(([, v]) => v != null && isFinite(v));
  if (fs.length) { const vs = fs.map(([, v]) => v).sort((a, b) => a - b), med = vs[Math.floor(vs.length / 2)];
    const txt = fs.map(([k, v]) => `${k} ${f2(v, 4)}%`).join(" · ");
    if (x.fund != null) { const mesmoSinal = Math.sign(x.fund) === Math.sign(med) || Math.abs(x.fund) < 0.002 || Math.abs(med) < 0.002, perto = Math.abs(x.fund - med) <= 0.006;
      item(mesmoSinal && perto ? 2 : mesmoSinal ? 1 : 0, `Funding (média 3 dias, por 8h): site/Binance ${f2(x.fund, 4)}% · fontes: ${txt} → mediana ${f2(med, 4)}%`); }
    else L.push(`- Funding (por 8h): ${txt}`); }
  // open interest
  if (sf.oi && sf.oi.var24 != null) { const v2 = sf.oi.var24, por = Object.entries(sf.oi.por || {}).map(([k, v]) => `${k} ${pc(v.var24, 1)}`).join(" · ");
    if (x.oi24 != null) { const a = x.oi24usd != null ? x.oi24usd : x.oi24, mesma = Math.sign(a) === Math.sign(v2) || (Math.abs(a) < 1 && Math.abs(v2) < 1);
      item(mesma ? 2 : Math.abs(a - v2) < 3 ? 1 : 0, `Open interest 24h (em dólar): site/Binance ${pc(a, 2)}${x.oi24usd != null ? ` (em ETH/BTC: ${pc(x.oi24, 2)})` : ""} · somado das corretoras ${pc(v2, 2)} (${us(sf.oi.usd)}; ${por})`); }
    else L.push(`- Open interest somado: ${us(sf.oi.usd)} · 24h ${pc(v2, 2)} (${por})`); }
  // liquidações
  if (sf.liq) { const f = q => { const t = q.l + q.s; return `${us(t)}${t ? ` (${Math.round(q.l / t * 100)}% longs)` : ""}`; };
    L.push(`- ℹ️ Liquidações reais (${sf.liq.fonte}): 1h ${f(sf.liq.h1)} · 4h ${f(sf.liq.h4)} · 24h ${f(sf.liq.h24)}` + (x.lq ? ` — o site registrou ${us(x.lq.l + x.lq.s)} em 24h só com a página aberta` : "")); }
  // mapa
  if (sf.mapa && x.mapa && x.mapa.shorts) {
    const confere = (zSite, lista) => lista.some(z => (zSite.preco >= z.de * 0.99 && zSite.preco <= z.ate * 1.01) || Math.abs(zSite.preco / z.pico - 1) < 0.015);
    const ac = x.mapa.shorts.filter(z => z.dist > 0 && z.dist <= 20).sort((a, b) => a.dist - b.dist)[0], ab = x.mapa.longs.filter(z => z.dist < 0 && z.dist >= -20).sort((a, b) => b.dist - a.dist)[0];
    const ok2 = [ac && confere(ac, sf.mapa.acima), ab && confere(ab, sf.mapa.abaixo)].filter(v => v != null);
    if (ac || ab) item(ok2.every(Boolean) ? 2 : ok2.some(Boolean) ? 1 : 0, `Mapa — zona mais próxima: ${ac ? `acima ${P(ac.preco)} ${confere(ac, sf.mapa.acima) ? "confirmada" : "NÃO aparece na 2ª fonte"}` : ""}${ac && ab ? " · " : ""}${ab ? `abaixo ${P(ab.preco)} ${confere(ab, sf.mapa.abaixo) ? "confirmada" : "NÃO aparece na 2ª fonte"}` : ""}`);
    L.push(`  2ª fonte (modelo do LiqMap com dados da Gate): acima ${sf.mapa.acima.map(z => `${P(z.pico)} (${pc(z.dist)}, força ${z.forca}%)`).join("; ") || "—"} | abaixo ${sf.mapa.abaixo.map(z => `${P(z.pico)} (${pc(z.dist)}, força ${z.forca}%)`).join("; ") || "—"}`);
    if (sf.mapa.acima5 != null && x.mapa.s5 + x.mapa.l5 > 0) { const ladoSite = x.mapa.s5 > x.mapa.l5 ? "acima" : "abaixo", lado2 = sf.mapa.acima5 > 50 ? "acima" : "abaixo";
      item(ladoSite === lado2 ? 2 : 1, `Liquidez até ±5%: site mais ${ladoSite} (${Math.round(x.mapa.s5 / (x.mapa.s5 + x.mapa.l5) * 100)}% acima) · 2ª fonte mais ${lado2} (${Math.round(sf.mapa.acima5)}% acima)`); } }
  // painel de fundo
  if (sf.fundo && x.fundoN != null) item(Math.abs(sf.fundo.n - x.fundoN) <= 1 ? 2 : 1, `Painel de fundo: site ${x.fundoN}/${x.fundoT || 10} · 2ª fonte ${sf.fundo.n}/${(sf.fundo.itens || []).length || 10}` + (sf.fundo.n !== x.fundoN ? " (diferença vem de funding/OI de outras corretoras ou de dado faltando)" : ""));
  const ok = placar.filter(n => n === 2).length, at = placar.filter(n => n === 1).length, er = placar.filter(n => n === 0).length;
  L.push(`- RESULTADO: ${ok} ✅ conferem · ${at} ⚠️ diferem um pouco · ${er} ❌ divergem` + (at + er ? " → trate os itens ⚠️/❌ com mais cautela na análise." : " → dados consistentes entre as fontes."));
  if (sf.fontes && sf.fontes.length) L.push(`  Fontes da conferência: ${sf.fontes.join("; ")}; Gate; Hyperliquid; Kraken.`);
  return L;
}

// Último relatório de cada moeda guardado também no Gist de sincronização (arquivo próprio), para a seção 6c
// comparar com o relatório anterior mesmo quando ele foi gerado em outro aparelho (celular x PC).
const REL_ARQ = "liqmap-relatorio.json";
function relSyncCfg(){ try { const c = JSON.parse(localStorage.getItem("liqmapSyncCfg") || "null"); return c && c.token && c.gist ? c : null; } catch (e) { return null; } }
async function relGist(c, op = {}){
  const r = await fetch("https://api.github.com/gists/" + c.gist, Object.assign({}, op, {headers: {"Authorization": "Bearer " + c.token, "Accept": "application/vnd.github+json", "Content-Type": "application/json"}}));
  if (!r.ok) throw new Error("GitHub " + r.status); return r.json();
}
async function lerUltNuvem(){
  const c = relSyncCfg(); if (!c) return null;
  try {
    const g = await Promise.race([relGist(c), new Promise((_, n) => setTimeout(() => n(new Error("tempo")), 6000))]);
    const f = g.files && g.files[REL_ARQ]; if (!f) return {};
    const txt = f.truncated && f.raw_url ? await (await fetch(f.raw_url)).text() : f.content;
    const m = JSON.parse(txt || "{}"); return m && typeof m === "object" ? m : {};
  } catch (e) { return null; }
}
function salvarUltNuvem(mapa){ const c = relSyncCfg(); if (c) relGist(c, {method: "PATCH", body: JSON.stringify({files: {[REL_ARQ]: {content: JSON.stringify(mapa)}}})}).catch(() => {}); }

async function gerar(){
  const s = cfg.simbolo, base = s.replace("USDT", ""), agora = Date.now();
  const nuvemP = lerUltNuvem();   // em paralelo com o resto dos dados
  const sfP = segundaFonte(base).catch(e => ({erro: e.message}));
  const fapi = "https://fapi.binance.com", spot = "https://data-api.binance.vision";
  const [m1, oi5, oiD] = await Promise.all([
    ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=1m&limit=1500`)),
    ok(J(`${fapi}/futures/data/openInterestHist?symbol=${s}&period=5m&limit=300`)),
    ok(J(`${fapi}/futures/data/openInterestHist?symbol=${s}&period=1d&limit=30`))
  ]);
  // baleias × varejo (arquivo baleias.js, carregado sob demanda), em paralelo com o resto
  const carregaBal = new Promise((res, rej) => { if (window.Baleias) return res(window.Baleias);
    const sc = document.createElement("script"); sc.src = "baleias.js?v=4"; sc.onload = () => res(window.Baleias); sc.onerror = rej; document.head.append(sc); });
  const balP = ok(carregaBal.then(B => B.corretoras(s)));
  const hlP = ["BTC", "ETH", "SOL", "XRP"].includes(base) ? ok(carregaBal.then(B => Promise.race([B.hyperliquid(base), new Promise((_, n) => setTimeout(() => n(new Error("tempo")), 25000))]))) : Promise.resolve(null);
  const spotFluxoP = Promise.all([ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=1h&limit=200`)), ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=1d&limit=40`)), ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=4h&limit=181`))]);
  const [h1, h4, d1, w1, prem, fund, oiAg, oiH, lsC, lsT, tk, spotP, fundo] = await Promise.all([
    ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=1h&limit=500`)), ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=4h&limit=500`)),
    ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=1d&limit=500`)), ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=1w&limit=1000`)),
    ok(J(`${fapi}/fapi/v1/premiumIndex?symbol=${s}`)), ok(J(`${fapi}/fapi/v1/fundingRate?symbol=${s}&limit=9`)),
    ok(J(`${fapi}/fapi/v1/openInterest?symbol=${s}`)), ok(J(`${fapi}/futures/data/openInterestHist?symbol=${s}&period=1h&limit=25`)),
    ok(J(`${fapi}/futures/data/globalLongShortAccountRatio?symbol=${s}&period=5m&limit=1`)), ok(J(`${fapi}/futures/data/topLongShortPositionRatio?symbol=${s}&period=5m&limit=1`)),
    ok(J(`${fapi}/futures/data/takerlongshortRatio?symbol=${s}&period=1h&limit=24`)), ok(J(`${spot}/api/v3/ticker/price?symbol=${s}`)),
    (s === "BTCUSDT" || s === "ETHUSDT") ? ok(new Promise((res, rej) => {
      const fim = () => window.FundoCalc.calcular(s).then(res, rej);
      if (window.FundoCalc) fim(); else { const sc = document.createElement("script"); sc.src = "fundo-calc.js?v=3"; sc.onload = fim; sc.onerror = rej; document.head.append(sc); }
    })) : null
  ]);
  const H1 = h1 && kl(h1), H4 = h4 && kl(h4), D1 = d1 && kl(d1), W1 = w1 && kl(w1);
  // as velas do gráfico só valem se forem desta moeda: trocando BTC → ETH e gerando o relatório antes de o gráfico recarregar,
  // as velas ainda seriam do BTC (aconteceu em 04/12 às 11:22). Confere com o 1h baixado agora para esta moeda.
  const pVel = velas.length ? velas[velas.length - 1].close : null, pH1 = H1 ? H1[H1.length - 1].c : null;
  const preco = pVel && (!pH1 || Math.abs(pVel / pH1 - 1) < 0.05) ? pVel : pH1;
  // o mapa de liquidações é global do gráfico: congela agora (só se for desta moeda), porque a seção 10 roda depois de esperar a 2ª fonte
  // e, gerando relatórios em sequência, o gráfico já pode ter trocado de moeda (aconteceu em 05/12: zona do ETH no relatório do BTC)
  const mapaR = mapa && mapa.shorts && (!mapa.simb || mapa.simb === s) ? mapa : null;
  const L = [];
  L.push(`RELATÓRIO LIQMAP — ${base} (${s}, Binance Futuros perpétuo) — ${dataHora(agora)} (horário de Brasília)`);
  L.push(`Gerado automaticamente pelo site LiqMap com dados públicos (Binance, CoinMetrics, alternative.me, Farside, DefiLlama). Use como dados de mercado no lugar de prints.`);
  L.push("");

  // 1. preço
  L.push("1) PREÇO");
  const sp = spotP ? +spotP.price : null, mk = prem ? +prem.markPrice : null, ix = prem ? +prem.indexPrice : null;
  L.push(`- Futuro: ${P(preco)} | Spot: ${P(sp)} | basis (futuro vs índice): ${mk && ix ? pc((mk / ix - 1) * 100, 3) : "—"}`);
  if (H1) { const c = H1.map(x => x.c), v24 = H1.slice(-24);
    L.push(`- Variação: 1h ${pc((c[c.length - 1] / c[c.length - 2] - 1) * 100, 2)} · 4h ${pc((c[c.length - 1] / c[c.length - 5] - 1) * 100, 2)} · 24h ${pc((c[c.length - 1] / c[c.length - 25] - 1) * 100, 2)}` + (D1 ? ` · 7 dias ${pc((D1[D1.length - 1].c / D1[D1.length - 8].c - 1) * 100, 1)} · 30 dias ${pc((D1[D1.length - 1].c / D1[D1.length - 31].c - 1) * 100, 1)}` : ""));
    L.push(`- Máxima / mínima 24h: ${P(Math.max(...v24.map(x => x.h)))} / ${P(Math.min(...v24.map(x => x.l)))}` + (D1 ? ` · máxima / mínima 30 dias: ${P(Math.max(...D1.slice(-30).map(x => x.h)))} / ${P(Math.min(...D1.slice(-30).map(x => x.l)))}` : "")); }
  L.push("");

  // 2. tendência
  L.push("2) TENDÊNCIA E MOMENTO (médias, IFR e MACD por tempo gráfico; MACD 12/26/9)");
  L.push(linhaTF("1 hora", H1)); L.push(linhaTF("4 horas", H4)); L.push(linhaTF("Diário", D1)); L.push(linhaTF("Semanal (spot)", W1));
  if (W1 && W1.length >= 200) { const m = sma(W1.map(x => x.c), 200); L.push(`- Média de 200 semanas: ${P(m)} → preço ${pc((preco / m - 1) * 100)} em relação a ela`); }
  if (W1 && W1.length >= 350) { const m = sma(W1.map(x => x.c), 350); L.push(`- Média de 350 semanas: ${P(m)} → preço ${pc((preco / m - 1) * 100)} em relação a ela (média de ciclo bem longa; historicamente perto dos fundos mais profundos)`); }
  else if (W1) L.push(`- Média de 350 semanas: sem histórico suficiente (${W1.length} de 350 semanas)`);
  L.push("");

  // 3. níveis
  L.push("3) NÍVEIS IMPORTANTES");
  // URPD do Bitcoin: a que preço as moedas foram compradas (BGeometrics, 1 vez por dia)
  try {
    const u = await J("urpd.json?t=" + Math.floor(Date.now() / 36e5)), pBtc = base === "BTC" ? preco : (await J(`${spot}/api/v3/ticker/price?symbol=BTCUSDT`)).price * 1;
    const F = u.faixas.map(f => ({de: f[0], ate: f[1], btc: f[2]})), tot = F.reduce((a, f) => a + f.btc, 0); let luc = 0;
    for (const f of F) luc += f.ate <= pBtc ? f.btc : f.de >= pBtc ? 0 : f.btc * (pBtc - f.de) / (f.ate - f.de);
    const fx = f => `$${f.de.toLocaleString("pt-BR")}–${f.ate.toLocaleString("pt-BR")} (${Math.round(f.btc).toLocaleString("pt-BR")} BTC, ${pc(((f.de + f.ate) / 2 / pBtc - 1) * 100)})`;
    const ab = F.filter(f => f.ate <= pBtc && f.ate >= pBtc * 0.75).sort((a, b) => b.btc - a.btc).slice(0, 3), ac = F.filter(f => f.de >= pBtc && f.de <= pBtc * 1.25).sort((a, b) => b.btc - a.btc).slice(0, 3);
    L.push(`- URPD do Bitcoin (${u.data.split("-").reverse().join("/")}, preço de custo das moedas): ${(luc / tot * 100).toFixed(1).replace(".", ",")}% da oferta em lucro com BTC a $${Math.round(pBtc).toLocaleString("pt-BR")}`);
    if (ab.length) L.push(`  Maiores concentrações de custo ABAIXO (suportes): ${ab.map(fx).join("; ")}`);
    if (ac.length) L.push(`  Maiores concentrações de custo ACIMA (resistências: quem está no prejuízo tende a vender no zero a zero): ${ac.map(fx).join("; ")}`);
  } catch (e) {}
  const vp = perfil(H1 && H1.slice(-24 * 30));
  if (vp) L.push(`- Perfil de volume (30 dias, 1h): POC ${P(vp.poc)} | topo da área de valor (VAH) ${P(vp.vah)} | fundo (VAL) ${P(vp.val)} — preço ${preco >= vp.vah ? "acima da área de valor" : preco <= vp.val ? "abaixo da área de valor" : "dentro da área de valor"}`);
  try {
    if ((!perfis || perfisSimb !== s) && typeof carregarPerfis === "function") await carregarPerfis();
    const nus = (perfis || []).map(p => ({...p, d: (p.preco / preco - 1) * 100})).sort((a, b) => Math.abs(a.d) - Math.abs(b.d)).slice(0, 8);
    if (nus.length) L.push("- POCs nus (ainda não tocados, costumam atrair o preço): " + nus.map(p => `${p.tipo === "S" ? "semana" : "dia"} ${new Date(p.ini).toLocaleDateString("pt-BR", {day: "2-digit", month: "2-digit"})} em ${P(p.preco)} (${pc(p.d)})`).join("; "));
  } catch (e) {}
  const hs = (desenhos || []).filter(d => (d.tipo === "horizontal" || d.tipo === "raioH") && d.pts && d.pts[0]);
  if (hs.length) L.push("- Minhas linhas no gráfico: " + hs.sort((a, b) => b.pts[0].p - a.pts[0].p).map(d => `${P(d.pts[0].p)} (${pc((d.pts[0].p / preco - 1) * 100)})${d.alerta ? " [alerta ligado]" : ""}${d.nota ? ` "${d.nota}"` : ""}`).join("; "));
  const zs = (desenhos || []).filter(d => d.tipo === "zonaLiq" || d.tipo === "retangulo");
  if (zs.length) L.push(`- Zonas desenhadas: ${zs.length}`);
  L.push("");

  // 4. mapa de liquidações
  const usarMapa = typeof cfg === "undefined" || cfg.relMapa !== false;
  let idxMapa = null;
  L.push("4) MAPA DE LIQUIDAÇÕES (estimativa do LiqMap a partir do open interest e da alavancagem)");
  if (!usarMapa) L.push("- desligado em Ajustes → Relatório: use outro mapa de liquidações (ex.: CoinAnk) para os níveis");
  else if (mapaR) {
    const fmt = z => `${P(z.preco)} (${pc(z.dist)}) ${us(z.valor)}`;
    L.push("- Maiores zonas ACIMA do preço (liquidam SHORTS se o preço subir): " + (mapaR.shorts.filter(z => z.dist > 0 && z.dist <= 25).map(fmt).join("; ") || "nenhuma relevante até +25%"));
    L.push("- Maiores zonas ABAIXO do preço (liquidam LONGS se o preço cair): " + (mapaR.longs.filter(z => z.dist < 0 && z.dist >= -25).map(fmt).join("; ") || "nenhuma relevante até −25%"));
    L.push(mapaR.s5 + mapaR.l5 > 0
      ? `- Total estimado a até 5% do preço: shorts ${us(mapaR.s5)} acima · longs ${us(mapaR.l5)} abaixo → ${mapaR.s5 > mapaR.l5 * 1.15 ? "mais combustível para alta (short squeeze)" : mapaR.l5 > mapaR.s5 * 1.15 ? "mais combustível para queda (cascata de longs)" : "equilibrado"}`
      : "- A até 5% do preço não há zona de liquidação relevante (já foram limpas): o preço está numa área sem combustível próximo de nenhum dos lados");
    idxMapa = L.length;
  } else L.push("- mapa ainda não calculado nesta tela (ligue o mapa de liquidação no gráfico)");
  L.push("");

  // 5. fluxo
  L.push("5) FLUXO DE AGRESSÃO (Binance, futuros e à vista: compra a mercado − venda a mercado)");
  if (H1) L.push(`- Saldo: 1h ${us(saldo(H1, 1), true)} · 4h ${us(saldo(H1, 4), true)} · 24h ${us(saldo(H1, 24), true)} · 7 dias ${us(saldo(H1, 168), true)}`);
  if (tk && tk.length) { const b = tk.reduce((a, x) => a + +x.buyVol, 0), v = tk.reduce((a, x) => a + +x.sellVol, 0); L.push(`- Compra ÷ venda a mercado 24h: ${f2(b / v, 3)} (${b >= v ? "compradores mais agressivos" : "vendedores mais agressivos"})`); }
  try { const lq = JSON.parse(localStorage.getItem("liqmap-liqs-" + s) || "[]").filter(x => agora - x.t < DIA);
    if (lq.length) { const lo = lq.filter(x => x.l).reduce((a, x) => a + x.u, 0), sh = lq.filter(x => !x.l).reduce((a, x) => a + x.u, 0);
      L.push(`- Liquidações reais registradas pelo LiqMap em 24h (parcial, só com o site aberto): longs ${us(lo)} · shorts ${us(sh)}`); } } catch (e) {}
  // spot × futuros: quem está comprando de verdade? (mesma leitura da página Futuros → Fluxo)
  try {
    const [sh1, sd1, sh4] = await spotFluxoP, SH1 = sh1 && kl(sh1), SD1 = sd1 && kl(sd1), SH4 = sh4 && kl(sh4);
    if (H1 && SH1) {
      const dir = (f, sp) => f < 0 && sp < 0 ? "saída alinhada (os dois vendendo)" : f > 0 && sp > 0 ? "entrada alinhada (os dois comprando)" : f < 0 && sp > 0 ? "SPOT ABSORVENDO (futuros vendem, à vista compra → acumulação real)" : "FUTUROS PUXANDO (futuros compram, à vista vende → alta frágil, só alavancagem)";
      const per = [["1h", saldo(H1, 1), saldo(SH1, 1)], ["4h", saldo(H1, 4), saldo(SH1, 4)], ["24h", saldo(H1, 24), saldo(SH1, 24)], ["7 dias", saldo(H1, 168), saldo(SH1, 168)]];
      if (D1 && SD1 && SD1.length >= 30) per.push(["30 dias", saldo(D1, 30), saldo(SD1, 30)]);
      L.push("- Spot × futuros (saldo comprador − vendedor a mercado na Binance):");
      for (const [nome, f, sp] of per) L.push(`  ${nome}: futuros ${us(f, true)} · spot ${us(sp, true)} → ${dir(f, sp)}`);
      const div = per.filter(([n]) => n === "24h" || n === "7 dias" || n === "30 dias").filter(([, f, sp]) => Math.sign(f) !== Math.sign(sp));
      if (div.length) { const [n, f, sp] = div[div.length - 1];
        L.push(`  ⚠️ DIVERGÊNCIA em ${div.map(x => x[0]).join(", ")}: ` + (sp > 0 ? `o mercado à vista COMPRA (${us(sp, true)} em ${n}) enquanto os futuros vendem (${us(f, true)}). Sinal POSITIVO: compra real absorvendo a venda alavancada — costuma aparecer em fundos/acumulação.` : `os futuros COMPRAM (${us(f, true)} em ${n}) enquanto o mercado à vista vende (${us(sp, true)}). Sinal de CUIDADO: alta sustentada só por alavancagem, sem compra real.`)); }
      else L.push("  Sem divergência entre spot e futuros nos períodos de 24h, 7 e 30 dias (os dois apontam o mesmo lado).");
      // tamanho da venda (ou compra) recente comparado com os últimos 30 dias, em barras de 4h (como o gráfico da página Futuros)
      if (H4 && SH4 && H4.length >= 180 && SH4.length >= 180) {
        const net = k => 2 * k.b - k.q, F = H4.slice(-181, -1).concat(H4.slice(-1)), Sx = SH4.slice(-181);
        const ext = (v, sinal) => { let m = null; for (const k of v) { const x = net(k); if (m == null || sinal * x > sinal * m.x) m = {x, t: k.t}; } return m; };
        const dia = t => new Date(t).toLocaleDateString("pt-BR", {day: "2-digit", month: "2-digit", timeZone: "America/Sao_Paulo"});
        const rec = v => v.slice(-6), ant = v => v.slice(0, -6);
        const fV = ext(rec(F), -1), sV = ext(rec(Sx), -1), fM = ext(ant(F), -1), sM = ext(ant(Sx), -1);
        const fC = ext(rec(F), 1), sC = ext(rec(Sx), 1), fMC = ext(ant(F), 1), sMC = ext(ant(Sx), 1);
        const pr = (a, b) => b && b.x ? Math.round(a.x / b.x * 100) : 0;
        if (fV.x < 0 || sV.x < 0) {
          const rf = fV.x < 0 ? pr(fV, fM) : 0, rs = sV.x < 0 ? pr(sV, sM) : 0;
          const leitura = rf >= 40 && rs < 20 ? "venda concentrada nos futuros (varredura de alavancagem), sem pânico no à vista"
            : rf >= 40 && rs >= 40 ? "venda forte nos dois (pânico ou capitulação de verdade)"
            : rs >= 40 && rf < 20 ? "venda do à vista (dinheiro de verdade saindo) sem alavancagem"
            : "vendas dentro do normal dos últimos 30 dias";
          L.push(`  Maior venda em 4h nas últimas 24h × maior dos 30 dias: futuros ${us(Math.min(fV.x, 0), true)} (${rf}% da maior, ${us(fM.x, true)} em ${dia(fM.t)}) · à vista ${us(Math.min(sV.x, 0), true)} (${rs}% da maior, ${us(sM.x, true)} em ${dia(sM.t)}) → ${leitura}.`);
        }
        if (fC.x > 0 || sC.x > 0) {
          const rf = fC.x > 0 ? pr(fC, fMC) : 0, rs = sC.x > 0 ? pr(sC, sMC) : 0;
          if (rf >= 40 || rs >= 40) L.push(`  Maior compra em 4h nas últimas 24h × maior dos 30 dias: futuros ${us(Math.max(fC.x, 0), true)} (${rf}%) · à vista ${us(Math.max(sC.x, 0), true)} (${rs}%) → ${rs >= 40 ? "compra forte no à vista (dinheiro de verdade entrando)" : "compra puxada pelos futuros"}.`);
        }
      }
    }
  } catch (e) {}
  L.push("");

  // 6. derivativos
  L.push("6) DERIVATIVOS (Binance)");
  if (prem) L.push(`- Funding atual: ${f2(+prem.lastFundingRate * 100, 4)}% por 8h` + (fund && fund.length ? ` · média 3 dias ${f2(fund.reduce((a, x) => a + +x.fundingRate, 0) / fund.length * 100, 4)}%` : "") + " (neutro ≈ 0,0100%; negativo = vendidos pagando)");
  if (oiAg && mk) { const q = +oiAg.openInterest; let v24 = null; if (oiH && oiH.length) v24 = (q / +oiH[0].sumOpenInterest - 1) * 100;
    L.push(`- Open interest: ${us(q * mk)} (${f2(q, 0)} ${base}) · variação 24h em moedas ${pc(v24, 2)}`); }
  if (lsC && lsC[0]) L.push(`- Long/short de contas: ${f2(+lsC[0].longShortRatio, 2)} (${Math.round(+lsC[0].longAccount * 100)}% das contas compradas)` + (lsT && lsT[0] ? ` · top traders (posições): ${f2(+lsT[0].longShortRatio, 2)}` : ""));
  { // baleias × varejo
    const [bal, hl] = await Promise.all([balP, hlP]);
    const pp = x => (x > 0 ? "+" : x < 0 ? "−" : "") + f2(Math.abs(x), 1) + " p.p.";
    if (bal && bal.media) {
      const nomes = Object.keys(bal.ex);
      L.push(`- Baleias × varejo (${nomes.join(" + ")}${nomes.length > 1 ? ", ponderado pelo open interest" : ""}): baleias ${Math.round(bal.media.baleias)}% compradas · varejo ${Math.round(bal.media.varejo)}% → delta ${pp(bal.media.delta)}`
        + (bal.pctl != null ? ` · percentil 30 dias ${Math.round(bal.pctl)}% → ${window.Baleias.leitura(bal.pctl, bal.media.delta)}` : ""));
      const por = nomes.map(n => `${n} ${pp(bal.ex[n].delta)}`).concat(Object.entries(bal.so).filter(([, v]) => v != null).map(([n, v]) => `varejo ${n} ${Math.round(v)}% comprado`));
      if (por.length > 1) L.push("  Por corretora: " + por.join(" · "));
    }
    if (hl && hl.longUsd + hl.shortUsd > 0) L.push(`- Baleias da Hyperliquid (${hl.lidas} maiores carteiras, acima de US$ 1 mi): compradas ${us(hl.longUsd)} (${hl.nL}) · vendidas ${us(hl.shortUsd)} (${hl.nS}) → líquido ${us(hl.liquido, true)} (${hl.liquido >= 0 ? "baleias compradas" : "baleias vendidas"})`);
    else if (hl) L.push(`- Baleias da Hyperliquid (${hl.lidas} maiores carteiras): nenhuma com posição em ${base} agora`);
    else if (["BTC", "ETH", "SOL", "XRP"].includes(base)) {
      // sem resposta ao vivo: usa o resumo que o robô de fluxos calcula a cada 2 h
      const fx = await ok(J("fluxos.json?t=" + Math.floor(Date.now() / 6e5))), hb = fx && fx.hlBaleias && fx.hlBaleias.moedas && fx.hlBaleias.moedas[base];
      if (hb && Date.now() / 1000 - fx.hlBaleias.t < 6 * 3600) { const lq = hb.long - hb.short, hr = new Date(fx.hlBaleias.t * 1000).toLocaleTimeString("pt-BR", {hour: "2-digit", minute: "2-digit"});
        L.push(`- Baleias da Hyperliquid (${fx.hlBaleias.lidas} maiores carteiras, resumo das ${hr}): compradas ${us(hb.long)} (${hb.nL}) · vendidas ${us(hb.short)} (${hb.nS}) → líquido ${us(lq, true)} (${lq >= 0 ? "baleias compradas" : "baleias vendidas"})`); }
      else L.push("- Baleias da Hyperliquid: sem resposta a tempo (tente gerar o relatório de novo)");
    }
  }
  L.push("");

  // 6b. futuros por período (mesma lógica da página Futuros) e alavancagem
  const M1 = m1 && kl(m1), oiQ = oiAg ? +oiAg.openInterest : null;
  const serieOI = oi5 ? oi5.map(x => ({t: +x.timestamp, q: +x.sumOpenInterest})).sort((a, b) => a.t - b.t) : [];
  const oiEm = t => { let r = null; for (const x of serieOI) { if (x.t <= t) r = x; else break; } return r; };
  const STATUS = (dp, doi, min) => { const lim = 0.025 * Math.sqrt(min / 5), p = dp > lim * 1.5 ? 1 : dp < -lim * 1.5 ? -1 : 0, o = doi > lim ? 1 : doi < -lim ? -1 : 0;
    return p > 0 && o > 0 ? "Compradores entrando" : p < 0 && o > 0 ? "Vendedores entrando" : p > 0 && o < 0 ? "Shorts fechando" : p < 0 && o < 0 ? "Longs saindo"
      : p > 0 ? "Alta sem alavancagem (spot puxando)" : p < 0 ? "Queda sem alavancagem (spot puxando)" : o > 0 ? "Posições acumulando" : o < 0 ? "Desalavancando" : "Neutro"; };
  const statusDe = {};
  let pctlAlav = null;
  if (M1 && oiQ) {
    L.push("6b) FUTUROS POR PERÍODO (Binance; status = preço × open interest; agressão = % do volume comprado a mercado)");
    for (const [nome, min] of [["5m", 5], ["15m", 15], ["30m", 30], ["1h", 60], ["4h", 240], ["12h", 720], ["24h", 1440]]) {
      const n = min, Lx = M1.length - 1; if (Lx - n < 0) continue;
      const dp = (M1[Lx].c / M1[Lx - n].c - 1) * 100;
      let vol = 0, comp = 0; for (let i = Lx - n + 1; i <= Lx; i++) { vol += M1[i].q; comp += M1[i].b; }
      const ref = oiEm(Date.now() - min * 6e4), doi = ref ? (oiQ / ref.q - 1) * 100 : 0;
      const st = STATUS(dp, doi, min); statusDe[nome] = st;
      L.push(`- ${nome}: preço ${pc(dp, 2)} · open interest ${pc(doi, 2)} (${us(ref ? (oiQ - ref.q) * preco : null, true)}) · agressão ${f2(vol ? comp / vol * 100 : 50, 1)}% compradora · volume ${us(vol)} → ${st}`);
    }
    if (oiD && oiD.length) { const d = oiD.map(x => +x.sumOpenInterest); pctlAlav = d.filter(x => x <= oiQ).length / d.length * 100;
      L.push(`- Alavancagem: open interest acima de ${Math.round(pctlAlav)}% das leituras dos últimos 30 dias → ${pctlAlav >= 85 ? "LOTADA (risco de cascata de liquidações)" : pctlAlav >= 50 ? "elevada" : "normal"}`);
      // em dólar (como o gráfico de 30 dias da página Futuros): quanto já limpou desde o pico e quanto falta até a mínima do período
      const dv = oiD.map(x => ({v: +x.sumOpenInterestValue, t: +x.timestamp})).filter(x => x.v > 0);
      if (dv.length >= 10 && mk) { const atualV = oiQ * mk, pico = dv.reduce((a, x) => x.v > a.v ? x : a), min = dv.reduce((a, x) => x.v < a.v ? x : a);
        const dia = t => new Date(t).toLocaleDateString("pt-BR", {day: "2-digit", month: "2-digit", timeZone: "UTC"});
        L.push(`  Open interest em dólar: ${us(atualV)} · ${pc((atualV / pico.v - 1) * 100, 1)} do pico de 30 dias (${us(pico.v)} em ${dia(pico.t)}) · ${pc((atualV / min.v - 1) * 100, 1)} da mínima de 30 dias (${us(min.v)} em ${dia(min.t)})`
          + (atualV / min.v - 1 <= 0.05 ? " → limpeza perto da do fundo do período" : " → ainda acima da limpeza do fundo do período")); } }
    if (lsT && lsT[0]) L.push(`- Top traders comprados (por tamanho de posição): ${Math.round(+lsT[0].longAccount * 100)}%` + (lsC && lsC[0] ? ` · contas compradas: ${Math.round(+lsC[0].longAccount * 100)}%` : ""));
    // o mesmo open interest por período nas outras corretoras (Bybit, OKX, Bitget, Hyperliquid), vindo do vigia
    const sf6 = await sfP; if (sf6 && Array.isArray(sf6.oiPer) && sf6.oiPer.length) L.push(...sf6.oiPer);
    // mapas divergentes: avisa na própria seção 4 (a 2ª fonte vê o combustível do outro lado)
    if (idxMapa != null && sf6 && sf6.mapa && sf6.mapa.acima5 != null && mapaR.s5 + mapaR.l5 > 0) {
      const ladoSite = mapaR.s5 > mapaR.l5 ? "acima" : "abaixo", lado2 = sf6.mapa.acima5 > 50 ? "acima" : "abaixo";
      if (ladoSite !== lado2) { L.splice(idxMapa, 0, `- ⚠️ Mapas divergem: o LiqMap vê mais combustível ${ladoSite} e a 2ª fonte ${lado2} → não há ímã claro; confira num mapa externo (ex.: CoinAnk) antes de usar estas zonas.`); idxMapa = null; }
    }
    L.push("");
  }

  // 6c. o que mudou desde o último relatório desta moeda
  const agoraSnap = {t: agora, s, preco, funding: prem ? +prem.lastFundingRate * 100 : null, alav: pctlAlav, top: lsT && lsT[0] ? +lsT[0].longAccount * 100 : null,
    contas: lsC && lsC[0] ? +lsC[0].longAccount * 100 : null, oiUsd: oiQ && mk ? oiQ * mk : null, ag1h: statusDe["1h"] || null};
  const nuvem = await nuvemP;
  try {
    let loc = null; try { loc = JSON.parse(localStorage.getItem("liqmap-rel-ult-" + s) || "null"); } catch (e) {}
    // usa o relatório mais recente entre este aparelho e a nuvem
    // ignora foto de outra moeda ou com preço absurdo (gravada com as velas erradas)
    const valida = x => x && x.t && (!x.s || x.s === s) && (!x.preco || !preco || Math.abs(Math.log(preco / x.preco)) < Math.log(1.5));
    const ant = [loc, nuvem && nuvem[s]].filter(valida).sort((a, b) => b.t - a.t)[0] || null;
    if (ant && agora - ant.t > 3 * 6e4 && agora - ant.t < 7 * DIA) {
      const hh = new Date(ant.t).toLocaleString("pt-BR", {day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"});
      L.push(`6c) O QUE MUDOU DESDE O ÚLTIMO RELATÓRIO (${hh} → agora)`);
      const lin = (nome, a, b, fmt, dif) => { if (a == null || b == null) return; L.push(`- ${nome}: ${fmt(a)} → ${fmt(b)}${dif ? " (" + dif(a, b) + ")" : ""}`); };
      lin("Preço", ant.preco, agoraSnap.preco, P, (a, b) => pc((b / a - 1) * 100, 2));
      lin("Alavancagem (percentil 30 dias)", ant.alav, agoraSnap.alav, x => Math.round(x) + "%", (a, b) => (b - a >= 0 ? "+" : "−") + Math.abs(Math.round(b - a)) + " p.p.");
      lin("Funding", ant.funding, agoraSnap.funding, x => (x < 0 ? "−" : "+") + Math.abs(x).toFixed(4).replace(".", ",") + "%", (a, b) => b < 0 && a >= 0 ? "virou negativo: vendidos pagando" : b >= 0 && a < 0 ? "virou positivo: comprados pagando" : Math.abs(b - a) < 0.0005 ? "estável" : b > a ? "subiu" : "caiu");
      lin("Top traders comprados", ant.top, agoraSnap.top, x => Math.round(x) + "%", (a, b) => b > a + 1 ? "grandes aumentando longs" : b < a - 1 ? "grandes reduzindo longs" : "estável");
      lin("Contas compradas", ant.contas, agoraSnap.contas, x => Math.round(x) + "%");
      lin("Open interest (Binance)", ant.oiUsd, agoraSnap.oiUsd, x => us(x), (a, b) => pc((b / a - 1) * 100, 1));
      if (ant.ag1h && agoraSnap.ag1h) L.push(`- Status 1h: ${ant.ag1h} → ${agoraSnap.ag1h}`);
      L.push("");
    }
    localStorage.setItem("liqmap-rel-ult-" + s, JSON.stringify(agoraSnap));
  } catch (e) {}
  if (nuvem) { nuvem[s] = agoraSnap; salvarUltNuvem(nuvem); }

  // 7. fluxo de dinheiro (ETFs, stablecoins e corretoras; os futuros estão na seção 5)
  const flx = await ok(J("fluxos.json?t=" + Math.floor(Date.now() / 6e5)));
  if (flx) {
    L.push("7) FLUXO DE DINHEIRO (dinheiro de verdade, fora os futuros: ETFs, stablecoins e corretoras)");
    const dataBR = d => d.split("-").reverse().slice(0, 2).join("/");
    const etf = {};
    for (const [k, nome] of (s === "ETHUSDT" ? [["etfEth", "ETH"], ["etfBtc", "BTC"]] : [["etfBtc", "BTC"], ["etfEth", "ETH"]])) {
      const e = flx[k] && flx[k].dias ? flx[k].dias.filter(x => x.total != null) : [];
      if (e.length < 5) continue;
      const ult = e[e.length - 1], s5 = e.slice(-5).reduce((a, x) => a + x.total, 0), s21 = e.slice(-21).reduce((a, x) => a + x.total, 0);
      const pos = e.slice(-5).filter(x => x.total > 0).length;
      const maior = Object.entries(ult.fundos || {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
      etf[nome] = s5;
      L.push(`- ETFs de ${nome} (EUA): último pregão (${dataBR(ult.data)}) ${us(ult.total * 1e6, true)} · 5 pregões ${us(s5 * 1e6, true)} (${pos} de 5 dias positivos) · 21 pregões ${us(s21 * 1e6, true)}`
        + (maior && maior[1] ? ` · maior movimento no último pregão: ${maior[0]} ${us(maior[1] * 1e6, true)}` : ""));
      { const f5 = {}; for (const d of e.slice(-5)) for (const [f, v] of Object.entries(d.fundos || {})) if (v != null) f5[f] = (f5[f] || 0) + v;
        const ord = Object.entries(f5).sort((a, b) => b[1] - a[1]), comp = ord[0], vend = ord[ord.length - 1];
        if (comp && vend && (comp[1] > 0 || vend[1] < 0)) L.push(`  5 pregões por fundo: maior comprador ${comp[1] > 0 ? `${comp[0]} ${us(comp[1] * 1e6, true)}` : "nenhum"} · maior vendedor ${vend[1] < 0 ? `${vend[0]} ${us(vend[1] * 1e6, true)}` : "nenhum"}`
          + (comp[1] > 0 && vend[1] < 0 && Math.sign(s5) !== 0 && Math.abs(s5) < Math.min(comp[1], -vend[1]) ? " → o total quase zerado esconde fundos em direções opostas" : "")); }
      const pc0 = flx[k].parcial;
      if (pc0 && pc0.data > ult.data) L.push(`  (pregão de ${dataBR(pc0.data)} ainda parcial: ${us(pc0.total * 1e6, true)} até agora, faltam ${pc0.faltam.join(", ")}; não entra nas somas)`);
    }
    const sr = (flx.stables && flx.stables.serie) || [];
    let st7 = null;
    if (sr.length >= 31) {
      const b = sr[sr.length - 1][1], ant = n => sr[sr.length - 1 - n][1];
      st7 = (b / ant(7) - 1) * 100;
      L.push(`- Stablecoins (oferta total ${us(b)}): 24h ${us(b - ant(1), true)} · 7 dias ${us(b - ant(7), true)} (${pc(st7, 2)}) · 30 dias ${us(b - ant(30), true)} (${pc((b / ant(30) - 1) * 100, 1)})`);
    }
    const cx = flx.cex || [];
    let exMoeda = null;
    if (cx.length) {
      // soma das corretoras, sem as janelas marcadas como instáveis (leitura incompleta do DefiLlama)
      // corretora com leitura de 24h instável = leitura atual incompleta: fica fora de todas as janelas (24h, 7 e 30 dias usam a mesma leitura atual)
      const foraJ = (c, j) => !!(c.instavel && (c.instavel[j] || c.instavel.d1));
      const soma = k => { const j = k.split("_")[0]; let t = 0; const fora = []; for (const c of cx) { if (foraJ(c, j)) { fora.push(c.nome); continue; } t += c[k] || 0; } return [t, fora]; };
      const foraAtual = cx.filter(c => c.instavel && c.instavel.d1).map(c => c.nome);
      const qtd = (q, m) => (q > 0 ? "+" : q < 0 ? "−" : "") + Math.abs(q).toLocaleString("pt-BR", {maximumFractionDigits: 0}) + " " + m;
      const porMoeda = cx.some(c => c.d7_btc_q != null);
      for (const j of ["d7", "d1"]) {
        const [mo, fora] = soma(j + "_mo"), [st] = soma(j + "_st");
        let txt = `- Corretoras (${cx.length} maiores), ${j === "d7" ? "7 dias" : "24h"}: `;
        if (porMoeda) {
          const [bq] = soma(j + "_btc_q"), [bu] = soma(j + "_btc"), [eq] = soma(j + "_eth_q"), [eu] = soma(j + "_eth");
          txt += `BTC ${qtd(bq, "BTC")} (${us(bu, true)}) · ETH ${qtd(eq, "ETH")} (${us(eu, true)}) · `;
          if (j === "d7") exMoeda = s === "ETHUSDT" ? eq : bq;
        } else if (j === "d7") exMoeda = mo;
        const foraOutros = fora.filter(n => !foraAtual.includes(n));
        L.push(txt + `todas as moedas ${us(mo, true)} · stablecoins ${us(st, true)}` + (foraOutros.length ? ` [sem ${foraOutros.join(", ")}: dado instável nesta janela]` : ""));
      }
      if (foraAtual.length) L.push(`  ⚠️ ${foraAtual.join(", ")} ${foraAtual.length > 1 ? "ficaram" : "ficou"} fora da leitura atual (dado incompleto na fonte) — os números acima estão sem ${foraAtual.length > 1 ? "elas" : "ela"}. Puxe outro relatório mais tarde para ficar mais preciso.`);
      L.push("  Leitura: moeda ENTRANDO na corretora = mais oferta para venda; SAINDO = gente guardando. Stablecoin entrando = dinheiro para comprar.");
    }
    // demanda aparente do Bitcoin (estilo CryptoQuant): moedas novas − variação do estoque parado há 1 ano+
    let demPos = null;
    try {
      const dm = await J("demanda.json?t=" + Math.floor(Date.now() / 36e5)), sd = dm.serie, u = sd[sd.length - 1], a30 = sd[sd.length - 31];
      const bt = v => v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("pt-BR") + " BTC";
      let desde = null; for (let i = sd.length - 1; i > 0; i--) if (Math.sign(sd[i][1]) !== Math.sign(sd[i - 1][1])) { desde = sd[i][0]; break; }
      const min1a = Math.min(...sd.slice(-365).map(x => x[2]).filter(v => v != null)), max1a = Math.max(...sd.slice(-365).map(x => x[2]).filter(v => v != null));
      demPos = u[1] > 0;
      L.push(`- Demanda aparente do Bitcoin (${u[0].split("-").reverse().join("/")}): 30 dias ${bt(u[1])}` + (desde ? ` (${u[1] >= 0 ? "positiva" : "negativa"} desde ${desde.split("-").reverse().join("/")})` : "") +
        ` · 1 ano ${bt(u[2])} (há 30 dias ${bt(a30[2])}; média de 90 dias ${bt(u[4])}; faixa de 1 ano ${bt(min1a)} a ${bt(max1a)})`);
      L.push(`  Leitura: ${u[2] < 0 ? (u[1] > 0 ? "1 ano negativo mas 30 dias já positivo: demanda voltando — historicamente aparece perto de fundos" : "1 ano e 30 dias negativos: demanda fraca, moedas ficando paradas (fase de baixa); fundo costuma vir quando o de 30 dias volta ao verde") : (u[1] < 0 ? "1 ano positivo mas 30 dias negativo: demanda perdendo força — atenção a topo" : "demanda positiva nas duas janelas: mercado absorvendo a oferta (fase de alta)")}${u[2] != null && u[4] != null ? (u[2] > u[4] ? "; 1 ano acima da média de 90 dias (melhorando)" : "; 1 ano abaixo da média de 90 dias (piorando)") : ""}.`);
    } catch (e) {}
    // resumo: quantas fontes mostram dinheiro entrando no ativo do relatório
    const sinais = [[etf[base], v => v > 0, "ETFs de " + base], [st7, v => v > 0, "stablecoins"], [exMoeda, v => v < 0, "corretoras (" + base + (exMoeda < 0 ? " saindo" : " entrando") + ")"],
      [demPos, v => v, "demanda aparente do BTC (30 dias)"]].filter(x => x[0] != null);
    if (sinais.length) {
      const sim = sinais.filter(x => x[1](x[0])).map(x => x[2]), nao = sinais.filter(x => !x[1](x[0])).map(x => x[2]);
      L.push(`- Resumo: ${sim.length} de ${sinais.length} fontes mostram dinheiro entrando` + (sim.length ? ` (${sim.join(", ")})` : "") + (nao.length ? `; contra: ${nao.join(", ")}` : "") + ". Agressão nos futuros: ver seção 5.");
    }
    L.push("");
  }

  // 8. painel de fundo
  if (fundo && fundo.out) {
    const n = fundo.out.filter(x => x.st === 2).length, m = fundo.out.filter(x => x.st === 1).length;
    L.push(`8) PAINEL DE FUNDO: ${n}/${fundo.out.length} ✅` + (m ? ` (+${m} ⚠️ chegando perto)` : "") + ` — ${n >= 7 ? "sinais fortes de fundo" : n >= 4 ? "zona de atenção" : "longe de um fundo"}`);
    for (const x of fundo.out) L.push(`- ${x.st === 2 ? "✅" : x.st === 1 ? "⚠️" : x.st === 0 ? "✖" : "?"} ${x.nome}: ${x.valor} (${x.detalhe})`);
    L.push("");
  }

  // 9. agenda
  const evs = (typeof eventos !== "undefined" ? eventos : []).filter(e => e.t > agora).sort((a, b) => a.t - b.t);
  const janela = evs.filter(e => e.t < agora + 10 * DIA);
  const altos = janela.filter(e => e.impacto === "High").slice(0, 8), medios = janela.filter(e => e.impacto !== "High").slice(0, 6);
  const fmtEv = e => `- ${dataCurta(e.t)}: ${e.titulo}` + (e.previsao ? ` (previsão ${e.previsao}` + (e.anterior ? `, anterior ${e.anterior}` : "") + ")" : "");
  L.push("9) AGENDA (EUA, horário de Brasília)");
  L.push("Alto impacto, próximos 10 dias:");
  L.push(altos.length ? altos.map(fmtEv).join("\n") : (evs.length ? "- nenhum nos próximos 10 dias" : "- agenda indisponível (eventos.json não carregou)"));
  // quanto o preço já andou antes do próximo evento de alto impacto (o mercado costuma precificar antes)
  { const ev = altos[0], H = H1 || [];
    const em = hrs => { const alvo = agora - hrs * 36e5; for (let i = H.length - 1; i >= 0; i--) if (H[i].t <= alvo) return H[i].c; return null; };
    const a3 = em(72), a7 = em(168);
    if (ev && preco && a3) {
      const v3 = (preco / a3 - 1) * 100, v7 = a7 ? (preco / a7 - 1) * 100 : null, sv = v => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1).replace(".", ",") + "%";
      const leitura = Math.abs(v3) >= 5 ? `movimento forte de ${v3 > 0 ? "alta" : "queda"} antes do evento: parte da notícia pode já estar no preço (risco de "${v3 > 0 ? "vender" : "comprar"} a notícia" — um resultado só em linha tende a ter reação contrária)`
        : Math.abs(v3) >= 2 ? `movimento moderado de ${v3 > 0 ? "alta" : "queda"} antes do evento: parte pode já estar no preço`
        : "preço quase parado antes do evento: a reação tende a acontecer no próprio evento";
      L.push(`Antes do próximo evento de alto impacto (${dataCurta(ev.t)}, ${ev.titulo}): preço variou ${sv(v3)} em 3 dias` + (v7 != null ? ` e ${sv(v7)} em 7 dias` : "") + ` → ${leitura}.`);
    } }
  if (medios.length) { L.push("Médio impacto, próximos 10 dias:"); L.push(medios.map(fmtEv).join("\n")); }
  // a próxima decisão do Fed aparece sempre, mesmo fora da janela
  const fomc = evs.find(e => e.orig === "FOMC Statement");
  if (fomc && !altos.includes(fomc)) L.push(`Próxima decisão de juros do Fed (FOMC): ${dataCurta(fomc.t)} (em ${Math.ceil((fomc.t - agora) / DIA)} dias)`);
  L.push("");
  try {
    let lq = null; try { const a = JSON.parse(localStorage.getItem("liqmap-liqs-" + s) || "[]").filter(x => agora - x.t < DIA); if (a.length) lq = {l: a.filter(x => x.l).reduce((t, x) => t + x.u, 0), s: a.filter(x => !x.l).reduce((t, x) => t + x.u, 0)}; } catch (e) {}
    const fundM = fund && fund.length ? fund.reduce((a, x) => a + +x.fundingRate, 0) / fund.length * 100 : null;
    const oi24 = oiAg && oiH && oiH.length ? (+oiAg.openInterest / +oiH[0].sumOpenInterest - 1) * 100 : null;
    // em dólar também: a 2ª fonte (Coinalyze) soma em dólar, então a comparação tem de ser na mesma unidade
    const oi24usd = oiAg && oiH && oiH.length && +oiH[0].sumOpenInterestValue && preco ? (+oiAg.openInterest * preco / +oiH[0].sumOpenInterestValue - 1) * 100 : null;
    const fundoN = fundo && fundo.out ? fundo.out.filter(x => x.st === 2).length : null, fundoT = fundo && fundo.out ? fundo.out.length : 10;
    L.push(...secaoConferencia(await sfP, {preco, fund: fundM, oi24, oi24usd, lq, mapa: usarMapa ? mapaR : null, fundoN, fundoT}));
  } catch (e) { L.push("10) CONFERÊNCIA COM SEGUNDA FONTE: erro (" + e.message + ")"); }
  L.push("");
  L.push("Observação: estimativas e indicadores técnicos; não é recomendação de investimento.");
  return L.join("\n");
}

// ---------- janela ----------
function janela(){
  let m = document.getElementById("relModal");
  if (m) return m;
  m = document.createElement("div"); m.id = "relModal";
  m.style.cssText = "position:fixed;inset:0;background:rgba(19,23,34,.45);z-index:50;display:flex;align-items:center;justify-content:center;padding:16px";
  m.innerHTML = `<div style="background:#fff;border-radius:10px;width:min(860px,100%);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.3)">
    <div style="display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid #e0e3eb"><b style="font-size:15px">📋 Relatório para a IA</b>
      <select id="relMoeda" title="Moeda do relatório" style="padding:5px 8px;border:1px solid #e0e3eb;border-radius:6px;font:inherit;background:#f0f3fa;cursor:pointer"></select>
      <span id="relSt" style="color:#787b86;font-size:12px"></span><span style="flex:1"></span>
      <button id="relCopiar" style="background:#2962ff;color:#fff;border:0;border-radius:6px;padding:7px 14px;font:inherit;font-weight:600;cursor:pointer">Copiar</button>
      <button id="relBaixar" style="background:#f0f3fa;border:1px solid #e0e3eb;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer">Baixar .txt</button>
      <button id="relFechar" style="background:none;border:0;font-size:20px;cursor:pointer;color:#787b86">✕</button></div>
    <textarea id="relTxt" readonly style="flex:1;min-height:55vh;border:0;padding:14px 16px;font:12.5px/1.55 ui-monospace,Consolas,monospace;resize:none;outline:none;color:#131722"></textarea>
    <div style="padding:8px 16px;color:#787b86;font-size:11.5px;border-top:1px solid #e0e3eb">Escolha a moeda (ou “Todas”) e clique em Copiar. Para montar o relatório de outra moeda o gráfico muda para ela, porque o mapa de liquidações e os níveis vêm do gráfico.</div></div>`;
  document.body.append(m);
  const sel = m.querySelector("#relMoeda");
  for (const sm of SIMBOLOS) sel.append(new Option(sm.replace("USDT", ""), sm));
  sel.append(new Option("Todas as moedas", "todas"));
  sel.addEventListener("change", () => window.abrirRelatorio(sel.value));
  m.addEventListener("click", e => { if (e.target === m) m.style.display = "none"; });
  m.querySelector("#relFechar").onclick = () => m.style.display = "none";
  m.querySelector("#relCopiar").onclick = async () => { const t = m.querySelector("#relTxt"); try { await navigator.clipboard.writeText(t.value); } catch (e) { t.select(); document.execCommand("copy"); } m.querySelector("#relSt").textContent = "copiado ✓"; };
  m.querySelector("#relBaixar").onclick = () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([m.querySelector("#relTxt").value], {type: "text/plain;charset=utf-8"}));
    a.download = "liqmap-" + cfg.simbolo + "-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-") + ".txt"; a.click(); };
  return m;
}
// troca o gráfico para a moeda e espera o mapa dela ficar pronto
async function irPara(s){
  if (cfg.simbolo !== s) trocar({simbolo: s});
  const ini = Date.now();
  while (Date.now() - ini < 40000) {
    if (cfg.simbolo === s && mapa && mapa.simb === s && velas.length && !ocupado) return true;
    await new Promise(r => setTimeout(r, 300));
  }
  return cfg.simbolo === s;
}
let rodando = 0;
window.abrirRelatorio = async function(qual){
  const m = janela(); m.style.display = "flex";
  const st = m.querySelector("#relSt"), tx = m.querySelector("#relTxt"), sel = m.querySelector("#relMoeda");
  qual = qual || cfg.simbolo; sel.value = qual;
  const eu = ++rodando, original = cfg.simbolo;
  const lista = qual === "todas" ? SIMBOLOS.slice() : [qual];
  const partes = [];
  try {
    for (const [i, s] of lista.entries()) {
      st.textContent = lista.length > 1 ? `montando ${s.replace("USDT", "")} (${i + 1} de ${lista.length})…` : "montando…";
      tx.value = (partes.length ? partes.join("\n\n" + "=".repeat(60) + "\n\n") + "\n\n" : "") + "Juntando os dados de " + s + "…";
      await irPara(s);
      if (eu !== rodando) return;   // outra escolha no meio do caminho
      partes.push(await gerar());
    }
    tx.value = partes.join("\n\n" + "=".repeat(60) + "\n\n");
    st.textContent = "pronto · " + new Date().toLocaleTimeString("pt-BR", {hour: "2-digit", minute: "2-digit"});
    if (qual === "todas" && cfg.simbolo !== original) trocar({simbolo: original});   // volta para a moeda que estava aberta
  } catch (e) { tx.value = "Não foi possível montar o relatório: " + e.message; st.textContent = "erro"; }
};
})();
