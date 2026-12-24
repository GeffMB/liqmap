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

// O texto é montado por relatorio-core.js (RelCore.montar), o MESMO código do bot do Telegram.
// Aqui ficam só as fontes que o navegador alcança (Binance Futuros direto) e o que só o site tem (linhas, mapa do gráfico).
const kl = k => k.map(x => ({t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], q: +x[7], b: +x[10]}));
function carregar(src, global){ return new Promise((res, rej) => { if (window[global]) return res(window[global]);
  const sc = document.createElement("script"); sc.src = src; sc.onload = () => res(window[global]); sc.onerror = () => rej(new Error("não carregou " + src)); document.head.append(sc); }); }
const coreP = () => carregar("relatorio-core.js?v=12", "RelCore");

// ---------- segunda fonte: os mesmos números por outras corretoras (via vigia do Cloudflare + Coinalyze) ----------
const URL_VIGIA = "https://liqmap-vigia.gefersonmarques.workers.dev";
// aberto pelo botão do bot no celular (?rel=ETHUSDT&k=…): a chave vem no link. Com ela o site busca no Worker a
// segunda fonte e os dados pessoais que no PC vêm da sincronização (linhas do gráfico, carteiras e relatório anterior).
const REL_K = (() => { const k = new URLSearchParams(location.search).get("k"); return k && /^[0-9a-f]{40}$/.test(k) ? k : null; })();
const relDadosP = {};
function relDados(s){ if (!REL_K) return Promise.resolve(null);
  return relDadosP[s] = relDadosP[s] || fetch(`${URL_VIGIA}/reldados?s=${s}&k=${REL_K}`).then(r => r.ok ? r.json() : null).catch(() => null); }
async function segundaFonte(base){
  const tg = cfg.telegram;
  if ((!tg || !tg.token) && !REL_K) return {erro: "conecte o Telegram em Ajustes para ativar a segunda fonte"};
  if (!["BTC", "ETH", "SOL", "XRP"].includes(base)) return {erro: "sem segunda fonte para " + base};
  let k = REL_K;
  if (tg && tg.token) { const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("liqmap-conferir:" + tg.token));
    k = [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 40); }
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 25000);
  try { const r = await fetch(`${URL_VIGIA}/conferir?m=${base}&k=${k}`, {signal: ctl.signal}); const j = await r.json(); if (!r.ok) return {erro: j.erro || "HTTP " + r.status}; return j; }
  catch (e) { return {erro: e.name === "AbortError" ? "a segunda fonte demorou demais" : "segunda fonte fora do ar (" + e.message + ")"}; }
  finally { clearTimeout(to); }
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
  const RC = await coreP();
  const nuvemP = lerUltNuvem();   // em paralelo com o resto dos dados
  const sfP = segundaFonte(base).catch(e => ({erro: e.message}));
  const fapi = "https://fapi.binance.com", spot = "https://data-api.binance.vision";
  const acumP = ok(J("acumulacao.json?t=" + Math.floor(Date.now() / 36e5)));
  const alavP = ok(J("alavancagem.json?t=" + Math.floor(Date.now() / 36e5)));
  const flxP = ok(J("fluxos.json?t=" + Math.floor(Date.now() / 6e5)));
  const balP = ok(carregar("baleias.js?v=4", "Baleias").then(B => B.corretoras(s)));
  const hlP = ["BTC", "ETH", "SOL", "XRP"].includes(base) ? ok(carregar("baleias.js?v=4", "Baleias").then(B => Promise.race([B.hyperliquid(base), new Promise((_, n) => setTimeout(() => n(new Error("tempo")), 25000))]))) : Promise.resolve(null);
  const fundoP = (s === "BTCUSDT" || s === "ETHUSDT") ? ok(carregar("fundo-calc.js?v=5", "FundoCalc").then(async F => F.calcular(s, await flxP))) : Promise.resolve(null);
  let cart = []; try { cart = JSON.parse(localStorage.getItem("liqmap-carteiras") || "[]"); } catch (e) {}
  if (!cart.length && REL_K) { const rd = await relDados(cfg.simbolo); if (rd && Array.isArray(rd.carteiras)) cart = rd.carteiras; }
  const [m1, oi5, oiD, h1, h4, d1, w1, sh1, sd1, sh4, prem, fund, oiAg, oiH, lsC, lsT, spotP, urpd, dem, pBtcJ] = await Promise.all([
    ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=1m&limit=1500`)), ok(J(`${fapi}/futures/data/openInterestHist?symbol=${s}&period=5m&limit=300`)),
    ok(J(`${fapi}/futures/data/openInterestHist?symbol=${s}&period=1d&limit=30`)),
    ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=1h&limit=1000`)), ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=4h&limit=500`)),
    ok(J(`${fapi}/fapi/v1/klines?symbol=${s}&interval=1d&limit=500`)), ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=1w&limit=1000`)),
    ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=1h&limit=200`)), ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=1d&limit=40`)), ok(J(`${spot}/api/v3/klines?symbol=${s}&interval=4h&limit=181`)),
    ok(J(`${fapi}/fapi/v1/premiumIndex?symbol=${s}`)), ok(J(`${fapi}/fapi/v1/fundingRate?symbol=${s}&limit=9`)),
    ok(J(`${fapi}/fapi/v1/openInterest?symbol=${s}`)), ok(J(`${fapi}/futures/data/openInterestHist?symbol=${s}&period=1h&limit=25`)),
    ok(J(`${fapi}/futures/data/globalLongShortAccountRatio?symbol=${s}&period=5m&limit=1`)), ok(J(`${fapi}/futures/data/topLongShortPositionRatio?symbol=${s}&period=5m&limit=1`)),
    ok(J(`${spot}/api/v3/ticker/price?symbol=${s}`)), ok(J("urpd.json?t=" + Math.floor(Date.now() / 36e5))), ok(J("demanda.json?t=" + Math.floor(Date.now() / 36e5))),
    base === "BTC" ? null : ok(J(`${spot}/api/v3/ticker/price?symbol=BTCUSDT`))
  ]);
  const H1 = h1 && kl(h1);
  // as velas do gráfico só valem se forem desta moeda (trocando BTC → ETH antes de o gráfico recarregar, ainda seriam do BTC)
  const pVel = velas.length ? velas[velas.length - 1].close : null, pH1 = H1 ? H1[H1.length - 1].c : null;
  const preco = pVel && (!pH1 || Math.abs(pVel / pH1 - 1) < 0.05) ? pVel : pH1;
  // mapa do relatório: calculado aqui, sempre com velas de 1h dos últimos 29 dias e o open interest de agora.
  // O do gráfico depende do tempo gráfico escolhido (em 1D/1S ele vira diário: a máxima do dia apagava os shorts
  // abertos depois dela e o dia de hoje ficava de fora) e só é refeito de tempos em tempos.
  let mapaRel = null;
  if (typeof montarMapa === "function" && typeof buscarOI === "function" && !(typeof DEMO !== "undefined" && DEMO) && h1 && h1.length > 200) try {
    const kh = kl(h1).slice(-29 * 24);
    const oiH = await buscarOI(s, "1h", kh[0].t, kh[kh.length - 1].t + 36e5);
    const u5 = oi5 && oi5.length ? oi5.reduce((a, x) => +x.timestamp > +a.timestamp ? x : a) : null;
    if (oiH.size > 200) { mapaRel = montarMapa(kh, oiH, "1h", cfg.filtro, cfg.pesos, u5 ? +u5.sumOpenInterestValue : null); mapaRel.simb = s; }
  } catch (e) { mapaRel = null; }
  // reserva: o mapa global do gráfico (só se for desta moeda)
  const mapaR = mapaRel || (mapa && mapa.shorts && (!mapa.simb || mapa.simb === s) ? mapa : null);
  const exP = RC.extras({simb: s, base, preco, carteiras: cart});
  const mk = prem ? +prem.markPrice : null, ix = prem ? +prem.indexPrice : null, oiQ = oiAg ? +oiAg.openInterest : null;
  const [bal, hl0, flx, fundo, ex, sf, nuvem, acum] = await Promise.all([balP, hlP, flxP, fundoP, exP, sfP, nuvemP, acumP]);
  let hl = hl0 ? {lidas: hl0.lidas, longUsd: hl0.longUsd, shortUsd: hl0.shortUsd, nL: hl0.nL, nS: hl0.nS} : null;
  if (!hl && flx && flx.hlBaleias && flx.hlBaleias.moedas && flx.hlBaleias.moedas[base] && Date.now() / 1000 - flx.hlBaleias.t < 6 * 3600) {
    const hb = flx.hlBaleias.moedas[base]; hl = {lidas: flx.hlBaleias.lidas, longUsd: hb.long, shortUsd: hb.short, nL: hb.nL, nS: hb.nS, quando: "resumo das " + new Date(flx.hlBaleias.t * 1000).toLocaleTimeString("pt-BR", {hour: "2-digit", minute: "2-digit"})}; }
  let liqLocal = null; try { const a = JSON.parse(localStorage.getItem("liqmap-liqs-" + s) || "[]").filter(x => agora - x.t < 864e5); if (a.length) liqLocal = {l: a.filter(x => x.l).reduce((t, x) => t + x.u, 0), s: a.filter(x => !x.l).reduce((t, x) => t + x.u, 0)}; } catch (e) {}
  // foto anterior: a mais recente entre este aparelho e a nuvem (ignora outra moeda ou preço absurdo)
  let loc = null; try { loc = JSON.parse(localStorage.getItem("liqmap-rel-ult-" + s) || "null"); } catch (e) {}
  const valida = x => x && x.t && (!x.s || x.s === s) && (!x.preco || !preco || Math.abs(Math.log(preco / x.preco)) < Math.log(1.5));
  const rd = REL_K ? await relDados(s) : null;   // celular aberto pelo bot: linhas e relatório anterior vêm do Worker
  const ant = [loc, nuvem && nuvem[s], rd && rd.ult].filter(valida).sort((a, b) => b.t - a.t)[0] || null;
  // linhas da moeda do relatório: lidas da chave dela (a lista na memória pode ser de outra moeda)
  let desS = desenhos;
  if (typeof desSimb !== "undefined" && desSimb && desSimb !== s) { try { desS = JSON.parse(localStorage.getItem("liqmap-des-" + s) || "[]"); } catch (e) { desS = []; } }
  const desRel0 = (desS && desS.length) || !rd || !Array.isArray(rd.desenhos) ? (desS || []) : rd.desenhos.filter(d => !d.del);
  // linha a mais de 4× (ou menos de ¼) do preço não é desta moeda (ex.: linha do ETH na lista do BTC): fica de fora
  const longe = d => preco > 0 && (d.pts || []).some(q => q && q.p > 0 && Math.abs(Math.log(q.p / preco)) > Math.log(4));
  const desRel = desRel0.filter(d => !longe(d)), linhasFora = desRel0.length - desRel.length;
  const hs = (desRel || []).filter(d => (d.tipo === "horizontal" || d.tipo === "raioH") && d.pts && d.pts[0]);
  const D = {origem: "site", base, simb: s, agora, preco, spot: spotP ? +spotP.price : null, basis: mk && ix ? (mk / ix - 1) * 100 : null,
    H1, H4: h4 && kl(h4), D1: d1 && kl(d1), W1: w1 && kl(w1), SH1: sh1 && kl(sh1), SD1: sd1 && kl(sd1), SH4: sh4 && kl(sh4),
    M: m1 && kl(m1), mMin: 1, oiSerie: oi5 ? oi5.map(x => ({t: +x.timestamp, q: +x.sumOpenInterest})).sort((a, b) => a.t - b.t) : [], oiQ, mk,
    oiD: oiD ? oiD.map(x => ({t: +x.timestamp, q: +x.sumOpenInterest, v: +x.sumOpenInterestValue})) : null,
    oi24: oiQ && oiH && oiH.length ? (oiQ / +oiH[0].sumOpenInterest - 1) * 100 : null,
    oi24usd: oiQ && oiH && oiH.length && +oiH[0].sumOpenInterestValue && preco ? (oiQ * preco / +oiH[0].sumOpenInterestValue - 1) * 100 : null,
    funding: prem ? {atual: +prem.lastFundingRate * 100, med3: fund && fund.length ? fund.reduce((a, x) => a + +x.fundingRate, 0) / fund.length * 100 : null} : null,
    ls: lsC && lsC[0] ? {ratio: +lsC[0].longShortRatio, pct: +lsC[0].longAccount * 100} : null,
    top: lsT && lsT[0] ? {ratio: +lsT[0].longShortRatio, pct: +lsT[0].longAccount * 100} : null,
    bal: bal && bal.media ? Object.assign({}, bal, {leitura: bal.pctl != null && window.Baleias ? window.Baleias.leitura(bal.pctl, bal.media.delta) : null}) : null,
    hl, oiPer: sf && Array.isArray(sf.oiPer) ? sf.oiPer : null, liqLocal,
    urpd, pBtc: base === "BTC" ? preco : pBtcJ ? +pBtcJ.price : null,
    linhas: hs.map(d => ({p: d.pts[0].p, alerta: d.alerta, nota: d.nota})), zonas: (desRel || []).filter(d => d.tipo === "zonaLiq" || d.tipo === "retangulo").length,
    usarMapa: typeof cfg === "undefined" || cfg.relMapa !== false,
    mapa: mapaR ? {shorts: mapaR.shorts, longs: mapaR.longs, s5: mapaR.s5, l5: mapaR.l5, fonte: "site"} : null,
    ant, flx, dem, fundo, eventos: typeof eventos !== "undefined" ? eventos : [], sf, ex, acum,
    alav: await alavP.then(a => a && a[base] ? Object.assign({calib: a.calib && a.calib[base], atualizadoCZ: a.atualizadoCZ}, a[base]) : null)};
  let {texto, snap} = RC.montar(D);
  if (linhasFora) {   // avisa no próprio relatório (seção 3) que linhas de outra moeda foram deixadas de fora
    const av = `  ⚠️ ${linhasFora} linha(s) longe demais do preço de ${base} (provavelmente de outra moeda) ficaram fora desta lista; abra o gráfico de ${base} para conferir.`;
    texto = /\n- Minhas linhas no gráfico:[^\n]*/.test(texto) ? texto.replace(/(\n- Minhas linhas no gráfico:[^\n]*)/, "$1\n" + av)
      : texto.replace("\n\n4) MAPA", "\n- Minhas linhas no gráfico: nenhuma desta moeda\n" + av + "\n\n4) MAPA");
  }
  try { localStorage.setItem("liqmap-rel-ult-" + s, JSON.stringify(snap)); } catch (e) {}
  if (nuvem) { nuvem[s] = snap; salvarUltNuvem(nuvem); }
  else if (REL_K) fetch(`${URL_VIGIA}/reldados?s=${s}&k=${REL_K}`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(snap)}).catch(() => {});
  return texto;
}

// ---------- janela ----------
function janela(){
  let m = document.getElementById("relModal");
  if (m) return m;
  m = document.createElement("div"); m.id = "relModal";
  m.style.cssText = "position:fixed;inset:0;background:rgba(19,23,34,.45);z-index:50;display:flex;align-items:center;justify-content:center;padding:16px";
  m.innerHTML = `<div style="background:#fff;border-radius:10px;width:min(860px,100%);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.3)">
    <div style="display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid #e0e3eb;flex-wrap:wrap"><b style="font-size:15px">📋 Relatório para a IA</b>
      <select id="relMoeda" title="Moeda do relatório" style="padding:5px 8px;border:1px solid #e0e3eb;border-radius:6px;font:inherit;background:#f0f3fa;cursor:pointer"></select>
      <span id="relSt" style="color:#787b86;font-size:12px"></span><span style="flex:1"></span>
      <button id="relCopiar" style="background:#2962ff;color:#fff;border:0;border-radius:6px;padding:7px 14px;font:inherit;font-weight:600;cursor:pointer">Copiar</button>
      <button id="relCompart" hidden style="background:#fff;color:#2962ff;border:1px solid #2962ff;border-radius:6px;padding:6px 12px;font:inherit;font-weight:600;cursor:pointer">Compartilhar</button>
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
  if (navigator.share) { const b = m.querySelector("#relCompart"); b.hidden = false;   // celular: manda direto para o Claude, WhatsApp etc.
    b.onclick = () => navigator.share({title: "Relatório LiqMap " + cfg.simbolo, text: m.querySelector("#relTxt").value}).catch(() => {}); }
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
