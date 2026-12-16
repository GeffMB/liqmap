// Molde único do relatório do LiqMap: o MESMO código monta o texto no site (relatorio.js) e no bot do
// Telegram (cloudflare/vigia-worker.js). Cada lado só busca os dados nas fontes que alcança e entrega um
// objeto D; daqui sai o texto. No worker este arquivo é copiado entre os marcadores RELCORE pelo script
// ferramentas/montar-worker.py — edite AQUI, nunca a cópia dentro do worker.
//
// D (tudo opcional; o que faltar vira "indisponível" ou a linha some):
//   origem "site"|"bot", base "ETH", simb "ETHUSDT", agora (ms), notas [texto]
//   preco, spot, basis (%), H1/H4/D1 (velas dos futuros {t,o,h,l,c,q,b}; q = volume em US$, b = parte comprada a mercado),
//   H1n/D1t (velas para níveis e tendência quando as dos futuros forem curtas), W1/SH1/SD1/SH4 (à vista),
//   M (velas curtas dos futuros) + mMin (minutos por vela), oiSerie [{t,q}] (moedas), oiQ, mk (preço para o OI em US$),
//   oiD [{t,q,v}] (1 por dia, 30 dias), oi24 / oi24usd (%), funding {atual, med3} (% por 8h), ls {ratio, pct}, top {ratio, pct},
//   bal {media, ex, so, pctl, leitura}, hl {lidas, longUsd, shortUsd, nL, nS, quando}, oiPer [linhas], liqLocal {l, s},
//   urpd (urpd.json) + pBtc, linhas [{p, alerta, nota}], zonas (nº), usarMapa, mapa {shorts, longs, s5, l5, acima5, fonte},
//   ant (foto do relatório anterior), flx (fluxos.json), dem (demanda.json), fundo {out}, eventos [], sf (conferência),
//   ex {livro, ordensHL, carteiras, retornos} (de RelCore.extras), acum (acumulacao.json)
const RelCore = (function(){
"use strict";
const DIA = 864e5, TZ = "America/Sao_Paulo";
const f2 = (x, d = 2) => x == null || !isFinite(x) ? "—" : (+x).toLocaleString("pt-BR", {minimumFractionDigits: d, maximumFractionDigits: d});
const pc = (x, d = 1) => x == null || !isFinite(x) ? "—" : (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d).replace(".", ",") + "%";
const us = (x, sinal) => { if (x == null || !isFinite(x)) return "—"; const a = Math.abs(x), s = x < 0 ? "−" : sinal ? "+" : "";
  return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + " bi" : a >= 1e6 ? (a / 1e6).toFixed(1) + " mi" : a >= 1e3 ? (a / 1e3).toFixed(0) + " mil" : a.toFixed(0)).replace(".", ","); };
const P = p => p == null || !isFinite(p) ? "—" : f2(p, p >= 1000 ? 1 : p >= 100 ? 2 : p >= 1 ? 3 : 4);
const dataHora = t => new Date(t).toLocaleString("pt-BR", {timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"});
const dataCurta = t => new Date(t).toLocaleString("pt-BR", {timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"});
const diaMes = (t, tz = TZ) => new Date(t).toLocaleDateString("pt-BR", {timeZone: tz, day: "2-digit", month: "2-digit"});
const ok = p => p.catch(() => null);
async function J(url, ms = 15000){
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null, to = ctl ? setTimeout(() => ctl.abort(), ms) : null;
  try { const r = await fetch(url, ctl ? {signal: ctl.signal} : {}); if (!r.ok) throw new Error(new URL(url).host + " " + r.status); return await r.json(); }
  finally { if (to) clearTimeout(to); }
}
async function hlInfo(corpo){
  const r = await fetch("https://api.hyperliquid.xyz/info", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(corpo)});
  if (!r.ok) throw new Error("Hyperliquid " + r.status); return r.json();
}

// ---------- indicadores ----------
function ema(a, n){ const k = 2 / (n + 1), out = []; let e = null, s = 0; a.forEach((x, i) => { if (i < n) { s += x; if (i === n - 1) e = s / n; } else e = x * k + e * (1 - k); out.push(e); }); return out; }
function sma(a, n){ if (a.length < n) return null; let s = 0; for (let i = a.length - n; i < a.length; i++) s += a[i]; return s / n; }
function rsi(c, n = 14){ if (c.length <= n) return null; let g = 0, p = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], a = Math.max(d, 0), b = Math.max(-d, 0);
  if (i <= n) { g += a / n; p += b / n; } else { g = (g * (n - 1) + a) / n; p = (p * (n - 1) + b) / n; } } return p === 0 ? 100 : 100 - 100 / (1 + g / p); }
function macd(c){
  const r = ema(c, 12), l = ema(c, 26), m = []; c.forEach((_, i) => { if (r[i] != null && l[i] != null) m.push(r[i] - l[i]); });
  if (m.length < 10) return null;
  const s = ema(m, 9), h = m.map((x, i) => s[i] == null ? null : x - s[i]).filter(x => x != null);
  const u = h[h.length - 1], a = h[h.length - 2], linha = m[m.length - 1], sinal = s[s.length - 1];
  let cruz = ""; for (let i = h.length - 3; i < h.length; i++) if (i > 0 && h[i - 1] < 0 && h[i] >= 0) cruz = "cruzou o sinal para cima recentemente"; else if (i > 0 && h[i - 1] > 0 && h[i] <= 0) cruz = "cruzou o sinal para baixo recentemente";
  return {linha, sinal, hist: u, subindo: u > a, cruz};
}
// velas da Binance ([t, o, h, l, c, v, T, q, n, vb, qb]) → {t, o, h, l, c, q (US$), b (US$ comprado a mercado)}
const kl = k => k.map(x => ({t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], q: +x[7], b: +x[10]}));
function linhaTF(nome, v){
  if (!v || v.length < 30) return `- ${nome}: sem dados`;
  const c = v.map(x => x.c), p = c[c.length - 1];
  const e9 = ema(c, 9).pop(), e21 = ema(c, 21).pop(), s200 = sma(c, 200), r = rsi(c), m = macd(c);
  const pos = x => x == null ? "" : p >= x ? " (preço acima)" : " (preço abaixo)";
  const zr = r == null ? "" : r >= 70 ? " sobrecomprado" : r <= 30 ? " sobrevendido" : "";
  const mt = m ? `MACD ${f2(m.linha, 2)} / sinal ${f2(m.sinal, 2)} / hist. ${f2(m.hist, 2)} (${m.subindo ? "subindo" : "caindo"}${m.linha < 0 ? ", abaixo de zero" : ", acima de zero"}${m.cruz ? ", " + m.cruz : ""})` : "MACD —";
  return `- ${nome}: MME 9 ${P(e9)}${pos(e9)} | MME 21 ${P(e21)}${pos(e21)} | MMS 200 ${s200 ? P(s200) + pos(s200) : "— (menos de 200 candles)"} | IFR 14 ${f2(r, 1)}${zr} | ${mt}`;
}
// perfil de volume simples: POC e área de valor (70%)
function perfil(v){
  if (!v || v.length < 10) return null;
  let lo = Infinity, hi = -Infinity; for (const k of v) { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); }
  const N = 120, w = (hi - lo) / N || 1, vol = new Float64Array(N);
  for (const k of v) { const a = Math.max(0, Math.floor((k.l - lo) / w)), z = Math.min(N - 1, Math.floor((k.h - lo) / w)); for (let b = a; b <= z; b++) vol[b] += (k.q || 1) / (z - a + 1); }
  let poc = 0; for (let b = 1; b < N; b++) if (vol[b] > vol[poc]) poc = b;
  const tot = vol.reduce((a, x) => a + x, 0); let a = poc, z = poc, s = vol[poc];
  while (s < tot * 0.7 && (a > 0 || z < N - 1)) { const da = a > 0 ? vol[a - 1] : -1, dz = z < N - 1 ? vol[z + 1] : -1; if (dz >= da) s += vol[++z]; else s += vol[--a]; }
  return {poc: lo + (poc + 0.5) * w, vah: lo + (z + 1) * w, val: lo + a * w};
}
// POCs de cada dia (ou semana) que o preço ainda não voltou a tocar (dias em horário UTC, semanas começando na segunda)
function pocsNus(v, seg, n, tipo){
  if (!v || !v.length) return [];
  const grupos = new Map(), desl = seg === 7 * 86400 ? 4 * 86400 : 0;
  for (const k of v) { const g = Math.floor((k.t / 1000 - desl) / seg) * seg + desl; if (!grupos.has(g)) grupos.set(g, []); grupos.get(g).push(k); }
  const ks = [...grupos.keys()].sort((a, b) => a - b).slice(-n - 1, -1), out = [];
  for (const g of ks) { const pf = perfil(grupos.get(g)); if (!pf) continue;
    const depois = v.filter(k => k.t / 1000 >= g + seg);
    if (depois.length && !depois.some(k => k.l <= pf.poc && k.h >= pf.poc)) out.push({tipo, ini: g * 1000, preco: pf.poc}); }
  return out;
}
const saldo = (v, n) => { let s = 0; for (const k of v.slice(-n)) s += 2 * k.b - k.q; return s; };
const STATUS = (dp, doi, min) => { const lim = 0.025 * Math.sqrt(min / 5), p = dp > lim * 1.5 ? 1 : dp < -lim * 1.5 ? -1 : 0, o = doi > lim ? 1 : doi < -lim ? -1 : 0;
  return p > 0 && o > 0 ? "Compradores entrando" : p < 0 && o > 0 ? "Vendedores entrando" : p > 0 && o < 0 ? "Shorts fechando" : p < 0 && o < 0 ? "Longs saindo"
    : p > 0 ? "Alta sem alavancagem (spot puxando)" : p < 0 ? "Queda sem alavancagem (spot puxando)" : o > 0 ? "Posições acumulando" : o < 0 ? "Desalavancando" : "Neutro"; };
const leituraBaleias = (pctl, delta) => pctl == null ? "" : pctl >= 90 ? (delta >= 0 ? "baleias bem mais compradas que o varejo (extremo de 30 dias): costuma anteceder altas forçadas (short squeeze)" : "o varejo segue mais comprado, mas a diferença é das menores em 30 dias (baleias aumentando em relação ao varejo)")
  : pctl <= 10 ? "varejo muito mais comprado que as baleias (extremo de 30 dias): costuma anteceder quedas (longs do varejo como combustível)" : "dentro da faixa normal dos últimos 30 dias";

// ---------- painel de fundo (mesmo cálculo no site e no bot) ----------
// deps: {funding(): [% por 8h…] | null, fundingFonte, oi30(): [moedas por dia…] | null, oiFonte, flx (fluxos.json)}
const MOEDAS_FUNDO = {BTCUSDT: {nome: "BTC", cm: "btc", etf: "etfBtc"}, ETHUSDT: {nome: "ETH", cm: "eth", etf: "etfEth"}};
const usdM = x => { const a = Math.abs(x), s = x < 0 ? "−" : "+"; return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + "B" : a >= 1e6 ? (a / 1e6).toFixed(1) + "M" : (a / 1e3).toFixed(0) + "K"); };
const prF = p => p >= 1000 ? f2(p, 0) : f2(p, 2);
async function hashSerie(){
  try { const d = await J("https://mempool.space/api/v1/mining/hashrate/6m");
    const s = (d.hashrates || []).map(x => [x.timestamp * 1000, x.avgHashrate / 1e18]).filter(x => x[1] > 0);
    if (s.length >= 60) return {s, fonte: "mempool.space"}; } catch (e) {}
  const d = await J("https://api.blockchain.info/charts/hash-rate?timespan=200days&format=json&cors=true");
  const s = (d.values || []).map(x => [x.x * 1000, x.y / 1e6]).filter(x => x[1] > 0);
  if (s.length < 60) throw new Error("hashrate com poucos dados"); return {s, fonte: "blockchain.com"};
}
function hashRibbons(serie){
  const s = serie.slice().sort((a, b) => a[0] - b[0]);
  const media = (i, dias) => { const t0 = s[i][0] - dias * DIA; let soma = 0, n = 0; for (let j = i; j >= 0 && s[j][0] > t0; j--) { soma += s[j][1]; n++; } return soma / n; };
  const ini = s.findIndex(x => x[0] >= s[0][0] + 60 * DIA); if (ini < 0) return null;
  const r = []; for (let i = ini; i < s.length; i++) r.push({t: s[i][0], m30: media(i, 30), m60: media(i, 60)});
  const u = r[r.length - 1], cap = u.m30 < u.m60;
  let cruz = null; for (let i = r.length - 1; i > 0; i--) { const a = r[i - 1].m30 < r[i - 1].m60, b = r[i].m30 < r[i].m60; if (a !== b) { cruz = {t: r[i].t, paraCima: a && !b}; break; } }
  const dias = cruz ? Math.round((u.t - cruz.t) / DIA) : null, diasHist = Math.round((u.t - r[0].t) / DIA);
  const st = !cap && cruz && cruz.paraCima && dias <= 30 ? 2 : cap ? 1 : 0;
  const valor = st === 2 ? "fim da capitulação há " + dias + " dia" + (dias === 1 ? "" : "s")
    : cap ? "mineradores em capitulação " + (cruz ? "há " + dias + " dia" + (dias === 1 ? "" : "s") : "há mais de " + diasHist + " dias")
    : "sem capitulação" + (cruz && cruz.paraCima ? " (saiu há " + dias + " dias)" : "");
  return {st, valor, m30: u.m30, m60: u.m60, dif: (u.m30 / u.m60 - 1) * 100};
}
const META_FUNDO = {
  "MVRV abaixo de 1": ["✅ ≤ 1,00 · ⚠️ ≤ 1,30", "Preço de mercado ≤ preço médio pago por todos: a maioria dos investidores está no prejuízo. Historicamente só acontece perto de fundos."],
  "Preço perto da média de 200 semanas": ["✅ até +5% · ⚠️ até +20%", s => s === "BTCUSDT" ? "A média de ~4 anos (um ciclo inteiro) foi o piso de praticamente todos os fundos do BTC." : "No ETH ela é uma referência mais fraca: foi rompida para baixo nos fundos de 2018 e 2022. Vale olhar junto com a do BTC (ao lado), que costuma puxar o mercado."],
  "IFR (RSI) sobrevendido": ["✅ diário ≤ 30 ou semanal ≤ 35 · ⚠️ diário ≤ 40 ou semanal ≤ 45", "Vendas esticadas demais: o diário abaixo de 30 ou o semanal abaixo de 35 marcam exaustão vendedora."],
  "MACD diário virando para cima": ["✅ abaixo de zero e virando (cruzou o sinal ou 2 dias subindo) · ⚠️ 1 dia subindo", "Abaixo de zero e com o histograma subindo: a força vendedora está perdendo fôlego, costuma anteceder a virada."],
  "Funding neutro ou negativo": ["✅ ≤ 0 · ⚠️ ≤ 0,005% (neutro é 0,01%)", "Funding negativo = vendidos pagando para manter o short: o mercado está pessimista e alavancado na venda, combustível para alta."],
  "Alavancagem limpa (open interest caiu)": ["✅ caiu 15% ou mais · ⚠️ caiu 8% ou mais", "Depois de uma limpeza de posições (liquidações), sobra menos combustível para quedas forçadas."],
  "Medo extremo": ["✅ ≤ 25 · ⚠️ ≤ 40", "Fundos costumam se formar quando quase todo mundo está com medo (\"compre quando há sangue nas ruas\")."],
  "ETFs voltando a comprar": ["✅ 5 dias positivos no total e último dia positivo · ⚠️ um dos dois", "Dinheiro institucional (BlackRock, Fidelity…) voltando a entrar costuma marcar o fim da pressão vendedora."],
  "Stablecoins crescendo": ["✅ acima de +0,5% · ⚠️ acima de 0%", "Mais dólares digitais emitidos = dinheiro novo esperando para comprar cripto."],
  "Moedas saindo das corretoras": ["✅ saída de moedas em 7 dias · ⚠️ saída só nas últimas 24h", "Saída líquida de moedas (BTC, ETH…) das corretoras = gente tirando para guardar (acumulação), menos oferta disponível para venda. Stablecoins ficam de fora: dólar digital entrando é dinheiro para comprar, sinal positivo."],
  "Mineradores saindo da capitulação (Hash Ribbons)": ["✅ média de 30 dias voltou acima da de 60 nos últimos 30 dias · ⚠️ capitulação em curso", s => (s === "BTCUSDT" ? "" : "O ETH não tem mineração: vale o sinal do BTC, que puxa o mercado. ") + "Quando o BTC fica abaixo do custo de produção, mineradores desligam máquinas e vendem reservas (capitulação: média de 30 dias do hashrate abaixo da de 60). A volta da média de 30 dias para cima marca o fim dessa venda forçada e foi um dos sinais de compra mais confiáveis do BTC."]
};
async function fundo(s, deps = {}){
  const M = MOEDAS_FUNDO[s]; if (!M) return null;
  const vis = "https://data-api.binance.vision/api/v3/klines?symbol=", velas = k => k.map(x => ({t: +x[0], c: +x[4]}));
  const er = p => p.catch(e => e instanceof Error ? e : new Error(String(e)));
  const [kd, kw, fund, oi, fng, flx, mvrv, hash, kb] = await Promise.all([
    deps.dia ? Promise.resolve(deps.dia) : er(J(vis + s + "&interval=1d&limit=400")), deps.sem ? Promise.resolve(deps.sem) : er(J(vis + s + "&interval=1w&limit=500")),
    er(Promise.resolve(deps.funding ? deps.funding() : null)), er(Promise.resolve(deps.oi30 ? deps.oi30() : null)),
    er(J("https://api.alternative.me/fng/?limit=7")), er(Promise.resolve(deps.flx || null)),
    er(J("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=" + M.cm + "&metrics=CapMVRVCur,PriceUSD&frequency=1d&page_size=100&start_time=" + new Date(Date.now() - 20 * DIA).toISOString().slice(0, 10))),
    er(hashSerie()), s !== "BTCUSDT" ? er(J(vis + "BTCUSDT&interval=1w&limit=200")) : Promise.resolve(null)]);
  const erro = x => x instanceof Error || x == null;
  const out = [], add = o => out.push(o);
  const falta = (nome, e) => add({nome, valor: "—", detalhe: "fonte indisponível agora" + (e instanceof Error && e.message ? " (" + e.message + ")" : ""), st: -1});
  const vv = x => x[0] && x[0].t != null ? x.map(k => ({t: k.t, c: k.c})) : velas(x);   // aceita velas já prontas ({t, c}) ou da Binance
  const D = erro(kd) ? null : vv(kd), W = erro(kw) ? null : vv(kw), preco = D ? D[D.length - 1].c : null;
  { const nome = "MVRV abaixo de 1", pts = erro(mvrv) ? [] : (mvrv.data || []).filter(x => x.CapMVRVCur != null);
    if (!pts.length) falta(nome, mvrv);
    else { const u = pts[pts.length - 1], v0 = +u.CapMVRVCur, pu = +u.PriceUSD, dt = new Date(u.time).toLocaleDateString("pt-BR", {timeZone: "UTC"});
      const rp = pu > 0 && v0 > 0 ? pu / v0 : null, v = rp && preco ? preco / rp : v0;
      add({nome, valor: rp && preco ? "~" + f2(v) + " agora" : f2(v), detalhe: rp && preco ? `estimado com o preço atual · preço realizado ≈ $${f2(rp, 0)} · último dado da CoinMetrics ${f2(v0)} em ${dt}` : "dado de " + dt, st: v <= 1 ? 2 : v <= 1.3 ? 1 : 0}); } }
  { const nome = "Preço perto da média de 200 semanas";
    if (!W || W.length < 200 || !preco) falta(nome, kw);
    else { const m = sma(W.map(x => x.c), 200), d = (preco / m - 1) * 100;
      let extra = ""; if (kb && !erro(kb)) { const b = velas(kb).map(x => x.c); if (b.length >= 200) extra = " · BTC: " + pc((b[b.length - 1] / sma(b, 200) - 1) * 100) + " da média dele"; }
      add({nome, valor: pc(d) + " da média", detalhe: "média 200 sem. " + prF(m) + " · preço " + prF(preco) + extra, st: d <= 5 ? 2 : d <= 20 ? 1 : 0}); } }
  { const nome = "IFR (RSI) sobrevendido";
    if (!D || !W) falta(nome, erro(kd) ? kd : kw);
    else { const rd = rsi(D.map(x => x.c)), rw = rsi(W.map(x => x.c));
      add({nome, valor: "diário " + f2(rd, 1) + " · semanal " + f2(rw, 1), detalhe: "IFR 14", st: rd <= 30 || rw <= 35 ? 2 : rd <= 40 || rw <= 45 ? 1 : 0}); } }
  { const nome = "MACD diário virando para cima";
    if (!D) falta(nome, kd);
    else { const c = D.map(x => x.c), r = ema(c, 12), l = ema(c, 26), m = c.map((_, i) => r[i] != null && l[i] != null ? r[i] - l[i] : null).filter(x => x != null);
      const sg = ema(m, 9), h = m.map((x, i) => sg[i] == null ? null : x - sg[i]).filter(x => x != null).map((hh, i, arr) => ({h: hh, m: m[m.length - arr.length + i]})), u = h.slice(-4);
      const subindo = n => u.slice(-n - 1).every((x, i, a) => i === 0 || x.h > a[i - 1].h);
      const cruzou = u.some((x, i) => i > 0 && u[i - 1].h < 0 && x.h >= 0) && u[u.length - 1].m < 0, ab0 = u[u.length - 1].m < 0;
      const st = ab0 && (cruzou || (u[u.length - 1].h < 0 && subindo(2))) ? 2 : ab0 && subindo(1) ? 1 : 0;
      add({nome, valor: "hist. " + (u[u.length - 1].h >= 0 ? "+" : "") + f2(u[u.length - 1].h, 2), detalhe: "linha MACD " + (ab0 ? "abaixo" : "acima") + " de zero" + (cruzou ? " · cruzou o sinal" : subindo(2) ? " · histograma subindo há 2+ dias" : subindo(1) ? " · histograma subiu hoje" : " · histograma caindo"), st}); } }
  { const nome = "Funding neutro ou negativo";
    if (erro(fund) || !fund.length) falta(nome, fund);
    else { const m = fund.reduce((a, x) => a + x, 0) / fund.length;
      add({nome, valor: (m < 0 ? "−" : "") + Math.abs(m).toFixed(4).replace(".", ",") + "%", detalhe: "média dos últimos 3 dias (" + (deps.fundingFonte || "Binance") + "), por 8h", st: m <= 0 ? 2 : m <= 0.005 ? 1 : 0}); } }
  { const nome = "Alavancagem limpa (open interest caiu)";
    if (erro(oi) || !oi.length) falta(nome, oi);
    else { const pico = Math.max(...oi), d = (oi[oi.length - 1] / pico - 1) * 100;
      add({nome, valor: pc(d) + " do pico", detalhe: "open interest em moedas vs. o maior dos últimos 30 dias (" + (deps.oiFonte || "Binance") + ")", st: d <= -15 ? 2 : d <= -8 ? 1 : 0}); } }
  { const nome = "Medo extremo";
    if (erro(fng) || !fng.data) falta(nome, fng);
    else { const v = +fng.data[0].value, med = fng.data.reduce((a, x) => a + +x.value, 0) / fng.data.length;
      add({nome, valor: v + " / 100", detalhe: "média de 7 dias " + Math.round(med) + " · índice de cripto em geral", st: v <= 25 ? 2 : v <= 40 ? 1 : 0}); } }
  { const nome = "ETFs voltando a comprar", e = !erro(flx) && flx[M.etf] ? flx[M.etf].dias.filter(x => x.total != null) : [];
    if (e.length < 5) falta(nome, flx);
    else { const u = e.slice(-5), soma = u.reduce((a, x) => a + x.total, 0), ult = u[u.length - 1].total;
      add({nome, valor: usdM(soma * 1e6) + " em 5 dias", detalhe: "último pregão (" + u[u.length - 1].data.split("-").reverse().slice(0, 2).join("/") + "): " + usdM(ult * 1e6), st: soma > 0 && ult > 0 ? 2 : soma > 0 || ult > 0 ? 1 : 0}); } }
  { const nome = "Stablecoins crescendo", sr = !erro(flx) && flx.stables ? flx.stables.serie : [];
    if (sr.length < 8) falta(nome, flx);
    else { const a = sr[sr.length - 8][1], b = sr[sr.length - 1][1], d = (b / a - 1) * 100;
      add({nome, valor: pc(d, 2) + " em 7 dias", detalhe: "oferta total " + usdM(b).replace("+", ""), st: d > 0.5 ? 2 : d > 0 ? 1 : 0}); } }
  { const nome = "Moedas saindo das corretoras";
    const todas = !erro(flx) && flx.cex ? flx.cex.filter(c => (c.d7_mo ?? c.d7) != null) : [];
    const foraAtual = todas.filter(c => c.instavel && c.instavel.d1).map(c => c.nome), cx = todas.filter(c => !(c.instavel && (c.instavel.d1 || c.instavel.d7)));
    if (!cx.length) falta(nome, flx);
    else { const s7 = cx.reduce((a, c) => a + (c.d7_mo ?? c.d7), 0), s1 = cx.reduce((a, c) => a + (c.d1_mo ?? c.d1 ?? 0), 0), st7 = cx.reduce((a, c) => a + (c.d7_st || 0), 0), temDiv = cx.some(c => c.d7_mo != null);
      add({nome, valor: usdM(s7) + " em 7 dias", detalhe: cx.length + " maiores corretoras, " + (temDiv ? "só moedas · stablecoins à parte: " + usdM(st7) : "todas as moedas") + " · 24h: " + usdM(s1)
        + (foraAtual.length ? " · ⚠️ " + foraAtual.join(", ") + (foraAtual.length > 1 ? " ficaram" : " ficou") + " fora da leitura atual (puxe outro relatório mais tarde)" : ""), st: s7 < 0 ? 2 : s1 < 0 ? 1 : 0}); } }
  { const nome = "Mineradores saindo da capitulação (Hash Ribbons)", h = erro(hash) ? null : hashRibbons(hash.s);
    if (!h) falta(nome, hash);
    else add({nome, valor: h.valor, detalhe: "hashrate do BTC, média 30 dias " + f2(h.m30, 0) + " EH/s · 60 dias " + f2(h.m60, 0) + " EH/s (" + pc(h.dif) + ") · " + hash.fonte, st: h.st}); }
  for (const x of out) { const m = META_FUNDO[x.nome]; if (m) { x.regra = m[0]; x.porque = typeof m[1] === "function" ? m[1](s) : m[1]; } }
  return {out, preco};
}

// ---------- informações das outras páginas (livro, ordens da Hyperliquid, carteiras, retornos) ----------
// Tudo vem de fontes que o site e o bot alcançam (Binance à vista, Hyperliquid), então os dois mostram o mesmo.
async function livro(simb, preco){
  const d = await J(`https://data-api.binance.vision/api/v3/depth?symbol=${simb}&limit=5000`);
  const bids = (d.bids || []).map(([p, q]) => [+p, +q * +p]), asks = (d.asks || []).map(([p, q]) => [+p, +q * +p]);
  if (!bids.length || !asks.length) return null;
  const meio = (bids[0][0] + asks[0][0]) / 2, ate = (lista, pct) => lista.filter(([p]) => Math.abs(p / meio - 1) * 100 <= pct).reduce((a, [, u]) => a + u, 0);
  const faixas = [1, 2, 5].map(pct => ({pct, compra: ate(bids, pct), venda: ate(asks, pct)}));
  // paredes: agrupa em faixas de 0,25% do preço e pega as maiores de cada lado (até 5%)
  // o preço mostrado é a média (pelo tamanho) das ordens da faixa, então compra fica abaixo e venda acima do preço
  const passo = meio * 0.0025, junta = lista => { const m = new Map(); for (const [p, u] of lista) { if (Math.abs(p / meio - 1) > 0.05) continue; const k = Math.floor(p / passo), x = m.get(k) || {u: 0, pu: 0}; x.u += u; x.pu += p * u; m.set(k, x); }
    return [...m.values()].map(x => ({p: x.pu / x.u, u: x.u})).sort((a, b) => b.u - a.u).slice(0, 3); };
  return {fonte: "Binance à vista", faixas, paredesC: junta(bids), paredesV: junta(asks), meio};
}
async function ordensHL(base){
  const nsf = 3, b = await hlInfo({type: "l2Book", coin: base, nSigFigs: nsf});
  const [bi, as] = b.levels || [[], []], mid = bi.length && as.length ? (+bi[0].px + +as[0].px) / 2 : null;
  if (!mid) return null;
  const top = l => l.map(x => ({p: +x.px, u: +x.px * +x.sz, n: x.n})).filter(x => Math.abs(x.p / mid - 1) <= 0.05).sort((a, b2) => b2.u - a.u).slice(0, 3);
  const soma = l => l.filter(x => Math.abs(+x.px / mid - 1) <= 0.05).reduce((a, x) => a + +x.px * +x.sz, 0);
  return {mid, compra: top(bi), venda: top(as), somaC: soma(bi), somaV: soma(as)};
}
async function carteiras(lista, base){
  const cs = (lista || []).filter(c => !c.del && /^0x[0-9a-f]{40}$/i.test(c.addr)).slice(0, 10);
  if (!cs.length) return {n: 0, pos: []};
  const pos = [];
  await Promise.all(cs.map(async c => { try { const st = await hlInfo({type: "clearinghouseState", user: c.addr});
    for (const a of st.assetPositions || []) { const x = a.position; if (x.coin !== base || !+x.szi) continue;
      pos.push({quem: c.nome || (c.addr.slice(0, 6) + "…" + c.addr.slice(-4)), lado: +x.szi > 0 ? "LONG" : "SHORT", usd: Math.abs(+x.positionValue), entrada: +x.entryPx, pnl: +x.unrealizedPnl, liq: x.liquidationPx ? +x.liquidationPx : null}); } } catch (e) {} }));
  return {n: cs.length, pos: pos.sort((a, b) => b.usd - a.usd)};
}
async function retornos(simb){
  const k = await J(`https://data-api.binance.vision/api/v3/klines?symbol=${simb}&interval=1M&limit=1000`);
  const ms = k.map(x => ({t: +x[0], o: +x[1], c: +x[4]})), porMes = {};
  for (const x of ms.slice(0, -1)) { const m = new Date(x.t).getUTCMonth(); (porMes[m] = porMes[m] || []).push((x.c / x.o - 1) * 100); }
  const u = ms[ms.length - 1], mesAt = new Date(u.t).getUTCMonth(), est = m => { const v = (porMes[m] || []).slice().sort((a, b) => a - b); if (!v.length) return null;
    return {n: v.length, media: v.reduce((a, x) => a + x, 0) / v.length, mediana: v[Math.floor(v.length / 2)], pos: v.filter(x => x > 0).length}; };
  return {mesAt, atual: (u.c / u.o - 1) * 100, este: est(mesAt), prox: est((mesAt + 1) % 12)};
}
async function extras(o){
  const [lv, oh, ca, re] = await Promise.all([ok(livro(o.simb, o.preco)), o.hl !== false ? ok(ordensHL(o.base)) : null, ok(carteiras(o.carteiras, o.base)), ok(retornos(o.simb))]);
  return {livro: lv, ordensHL: oh, carteiras: ca, retornos: re};
}

// ---------- seção 10: conferência com a segunda fonte ----------
function secaoConferencia(sf, x){
  const L = ["10) CONFERÊNCIA COM SEGUNDA FONTE (outras corretoras; diminui a margem de erro)"];
  if (!sf || sf.erro) { L.push("- indisponível: " + ((sf && sf.erro) || "sem resposta")); return L; }
  const ic = n => n === 2 ? "✅" : n === 1 ? "⚠️" : "❌", placar = [];
  const item = (nota, txt) => { placar.push(nota); L.push(`- ${ic(nota)} ${txt}`); };
  const ps = Object.entries({"Kraken spot": sf.preco && sf.preco.kraken, "Hyperliquid": sf.preco && sf.preco.hyperliquid}).filter(([, v]) => v);
  if (x.preco && ps.length) { const dm = Math.max(...ps.map(([, v]) => Math.abs((v / x.preco - 1) * 100)));
    item(dm < 0.3 ? 2 : dm < 1 ? 1 : 0, `Preço: Binance ${P(x.preco)} · ` + ps.map(([k, v]) => `${k} ${P(v)} (${pc((v / x.preco - 1) * 100, 2)})`).join(" · ")); }
  const fs = Object.entries(sf.funding || {}).filter(([, v]) => v != null && isFinite(v));
  if (fs.length) { const vs = fs.map(([, v]) => v).sort((a, b) => a - b), med = vs[Math.floor(vs.length / 2)], txt = fs.map(([k, v]) => `${k} ${f2(v, 4)}%`).join(" · ");
    if (x.fund != null) { const mesmo = Math.sign(x.fund) === Math.sign(med) || Math.abs(x.fund) < 0.002 || Math.abs(med) < 0.002, perto = Math.abs(x.fund - med) <= 0.006;
      item(mesmo && perto ? 2 : mesmo ? 1 : 0, `Funding (média 3 dias, por 8h): Binance ${f2(x.fund, 4)}% · fontes: ${txt} → mediana ${f2(med, 4)}%`); }
    else L.push(`- Funding (por 8h): ${txt}`); }
  if (sf.oi && sf.oi.var24 != null) { const v2 = sf.oi.var24, por = Object.entries(sf.oi.por || {}).map(([k, v]) => `${k} ${pc(v.var24, 1)}`).join(" · ");
    if (x.oi24 != null) { const a = x.oi24usd != null ? x.oi24usd : x.oi24, mesma = Math.sign(a) === Math.sign(v2) || (Math.abs(a) < 1 && Math.abs(v2) < 1);
      item(mesma ? 2 : Math.abs(a - v2) < 3 ? 1 : 0, `Open interest 24h (em dólar): Binance ${pc(a, 2)}${x.oi24usd != null ? ` (em ${x.base}: ${pc(x.oi24, 2)})` : ""} · somado das corretoras ${pc(v2, 2)} (${us(sf.oi.usd)}; ${por})`); }
    else L.push(`- Open interest somado: ${us(sf.oi.usd)} · 24h ${pc(v2, 2)} (${por})`); }
  if (sf.liq) { const f = q => { const t = q.l + q.s; return `${us(t)}${t ? ` (${Math.round(q.l / t * 100)}% longs)` : ""}`; };
    L.push(`- ℹ️ Liquidações reais (${sf.liq.fonte}): 1h ${f(sf.liq.h1)} · 4h ${f(sf.liq.h4)} · 24h ${f(sf.liq.h24)}` + (x.lq ? ` — o site registrou ${us(x.lq.l + x.lq.s)} em 24h só com a página aberta` : "")); }
  if (sf.mapa && x.mapa && x.mapa.shorts && x.mapa.fonte !== "gate") {
    const confere = (zs, lista) => lista.some(z => (zs.preco >= z.de * 0.99 && zs.preco <= z.ate * 1.01) || Math.abs(zs.preco / z.pico - 1) < 0.015);
    const ac = x.mapa.shorts.filter(z => z.dist > 0 && z.dist <= 20).sort((a, b) => a.dist - b.dist)[0], ab = x.mapa.longs.filter(z => z.dist < 0 && z.dist >= -20).sort((a, b) => b.dist - a.dist)[0];
    const ok2 = [ac && confere(ac, sf.mapa.acima), ab && confere(ab, sf.mapa.abaixo)].filter(v => v != null);
    if (ac || ab) item(ok2.every(Boolean) ? 2 : ok2.some(Boolean) ? 1 : 0, `Mapa — zona mais próxima: ${ac ? `acima ${P(ac.preco)} ${confere(ac, sf.mapa.acima) ? "confirmada" : "NÃO aparece na 2ª fonte"}` : ""}${ac && ab ? " · " : ""}${ab ? `abaixo ${P(ab.preco)} ${confere(ab, sf.mapa.abaixo) ? "confirmada" : "NÃO aparece na 2ª fonte"}` : ""}`);
    if (sf.mapa.acima5 != null && x.mapa.s5 + x.mapa.l5 > 0) { const ls = x.mapa.s5 > x.mapa.l5 ? "acima" : "abaixo", l2 = sf.mapa.acima5 > 50 ? "acima" : "abaixo";
      item(ls === l2 ? 2 : 1, `Liquidez até ±5%: LiqMap mais ${ls} (${Math.round(x.mapa.s5 / (x.mapa.s5 + x.mapa.l5) * 100)}% acima) · 2ª fonte mais ${l2} (${Math.round(sf.mapa.acima5)}% acima)`); } }
  if (sf.mapa) L.push(`  2ª fonte (modelo do LiqMap com dados da Gate): acima ${sf.mapa.acima.map(z => `${P(z.pico)} (${pc(z.dist)}, força ${z.forca}%)`).join("; ") || "—"} | abaixo ${sf.mapa.abaixo.map(z => `${P(z.pico)} (${pc(z.dist)}, força ${z.forca}%)`).join("; ") || "—"}`);
  if (sf.fundo && x.fundoN != null) item(Math.abs(sf.fundo.n - x.fundoN) <= 1 ? 2 : 1, `Painel de fundo: relatório ${x.fundoN}/${x.fundoT || 11} · 2ª fonte ${sf.fundo.n}/${(sf.fundo.itens || []).length || 11}` + (sf.fundo.n !== x.fundoN ? " (diferença vem de funding/OI de outras corretoras ou de dado faltando)" : ""));
  const a = placar.filter(n => n === 2).length, b = placar.filter(n => n === 1).length, c = placar.filter(n => n === 0).length;
  L.push(`- RESULTADO: ${a} ✅ conferem · ${b} ⚠️ diferem um pouco · ${c} ❌ divergem` + (b + c ? " → trate os itens ⚠️/❌ com mais cautela na análise." : " → dados consistentes entre as fontes."));
  if (sf.fontes && sf.fontes.length) L.push(`  Fontes da conferência: ${sf.fontes.join("; ")}; Gate; Hyperliquid; Kraken.`);
  return L;
}


// seção 15: acumulação das grandes carteiras de BTC (mesma conta da página Acumulação; padrão sem as de 10 mil+)
function secaoAcumulacao(A){
  const L = ["15) ACUMULAÇÃO DAS GRANDES CARTEIRAS DE BTC (página Acumulação; carteiras de 10 a 10 mil BTC)"];
  if (!A || !A.serie || A.serie.length < 70) { L.push("- indisponível agora"); return L; }
  const ult = [], D = A.serie.map(x => x.map((v, j) => { if (j && v != null) ult[j] = v; return j ? (v != null ? v : ult[j]) : v; }))
    .map(x => ({d: x[0], soma: x[1] + x[2] + x[3], c: [x[1], x[2], x[3], x[4]], etf: x[5]}));
  D.forEach((x, i) => { const a = D[i - 30]; x.v30 = a ? x.soma - a.soma : null; x.e30 = a && x.etf != null && a.etf != null ? x.etf - a.etf : null; });
  D.forEach((x, i) => { const w = D.slice(Math.max(0, i - 29), i + 1).map(q => q.v30).filter(v => v != null); x.m30 = w.length >= 20 ? w.reduce((a, b) => a + b, 0) / w.length : null; });
  const bt = v => v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("pt-BR") + " BTC";
  const u = D[D.length - 1], u7 = D[D.length - 8], p = n => D[D.length - 1 - n], ano = D.slice(-365).map(x => x.v30).filter(v => v != null);
  const mn = Math.min(...ano), mx = Math.max(...ano), dt = u.d.split("-").reverse().join("/");
  L.push(`- 30 dias (${dt}): ${bt(u.v30)} → ${u.v30 >= 0 ? "acumulação (juntando BTC)" : "distribuição (saindo BTC)"} · média de 30 dias ${bt(u.m30)} → ${u.m30 == null ? "" : u.v30 > u.m30 ? (u.v30 >= 0 ? "compra acelerando (sinal construtivo, comum perto de fundos)" : "saída perdendo força (melhorando)") : (u.v30 >= 0 ? "ainda acumulando, mais devagar" : "saída acelerando (fraqueza)")}`);
  L.push(`  Há 7 dias a variação de 30 dias era ${bt(u7.v30)} (${u.v30 - u7.v30 >= 0 ? "melhorando" : "piorando"}) · faixa do último ano: ${bt(mn)} a ${bt(mx)}` + (u.v30 <= mn + (mx - mn) * 0.1 ? " → perto da pior leitura do ano" : u.v30 >= mx - (mx - mn) * 0.1 ? " → perto da melhor leitura do ano" : ""));
  const nm = ["10–100", "100–1 mil", "1 mil–10 mil", "10 mil+ (corretoras/custódia)"];
  L.push("  Por faixa (7 dias / 30 dias): " + nm.map((n, j) => `${n} ${bt(u.c[j] - p(7).c[j])} / ${bt(u.c[j] - p(30).c[j])}`).join(" · ") + ` · ETFs à vista ${bt(u.etf - p(7).etf)} / ${bt(u.etf - p(30).etf)}`);
  const dg = u.c[3] - p(30).c[3], d100 = u.c[1] - p(30).c[1];
  if (Math.abs(dg) > 50000 && Math.sign(dg) !== Math.sign(d100)) L.push(`  ⚠️ As carteiras de 10 mil+ andaram ${bt(dg)} enquanto as de 100–1 mil andaram ${bt(d100)}: parte do movimento pode ser corretora/custodiante reorganizando carteiras, não venda de verdade.`);
  return L;
}

// ---------- o relatório ----------
function montar(D){
  const L = [], s = D.simb, base = D.base, agora = D.agora || Date.now(), preco = D.preco;
  const H1 = D.H1, H4 = D.H4, D1 = D.D1, W1 = D.W1, HN = D.H1n || H1, DT = D.D1t || D1, bot = D.origem === "bot";
  L.push(`RELATÓRIO LIQMAP — ${base} (${s}, Binance Futuros perpétuo) — ${dataHora(agora)} (horário de Brasília)`);
  L.push(`Gerado ${bot ? "pelo bot do Telegram" : "pelo site"} LiqMap com dados públicos (Binance, Coinalyze, CoinMetrics, alternative.me, Farside, DefiLlama, Hyperliquid). Use como dados de mercado no lugar de prints.`);
  if (D.notas && D.notas.length) L.push("Neste relatório: " + D.notas.join("; ") + ".");
  L.push("");

  // 1. preço
  L.push("1) PREÇO");
  L.push(`- Futuro: ${P(preco)} | Spot: ${P(D.spot)} | basis (futuro vs índice): ${D.basis != null ? pc(D.basis, 3) : "—"}`);
  if (H1 && H1.length > 25) {
    // variações pelo horário (não pela posição da vela): se a fonte pular uma vela, a conta não desloca
    const ult = H1[H1.length - 1], pAt = preco || ult.c, fech = (v, t) => { let r = null; for (const k of v) { if (k.t + (v === H1 ? 36e5 : DIA) <= t + 1) r = k.c; else break; } return r; };
    // janela medida a partir de AGORA: "4h" = preço de fechamento mais recente de pelo menos 4h atrás (não 3h e pouco)
    const fim = Math.min(agora, ult.t + 36e5), vh = h => { const c = fech(H1, fim - h * 36e5); return c ? pc((pAt / c - 1) * 100, 2) : "—"; };
    const vd = d => { const c = DT && fech(DT, fim - d * DIA); return c ? pc((pAt / c - 1) * 100, 1) : "—"; };
    const v24 = H1.filter(k => k.t >= fim - 24 * 36e5);
    L.push(`- Variação: 1h ${vh(1)} · 4h ${vh(4)} · 24h ${vh(24)}` + (DT && DT.length > 31 ? ` · 7 dias ${vd(7)} · 30 dias ${vd(30)}` : ""));
    L.push(`- Máxima / mínima 24h: ${P(Math.max(...v24.map(x => x.h)))} / ${P(Math.min(...v24.map(x => x.l)))}` + (DT && DT.length >= 30 ? ` · máxima / mínima 30 dias: ${P(Math.max(...DT.slice(-30).map(x => x.h)))} / ${P(Math.min(...DT.slice(-30).map(x => x.l)))}` : "")); }
  L.push("");

  // 2. tendência
  L.push("2) TENDÊNCIA E MOMENTO (médias, IFR e MACD por tempo gráfico; MACD 12/26/9)");
  L.push(linhaTF("1 hora", HN)); L.push(linhaTF("4 horas", H4)); L.push(linhaTF("Diário", DT)); L.push(linhaTF("Semanal (spot)", W1));
  if (W1 && W1.length >= 200 && preco) { const m = sma(W1.map(x => x.c), 200); L.push(`- Média de 200 semanas: ${P(m)} → preço ${pc((preco / m - 1) * 100)} em relação a ela`); }
  if (W1 && W1.length >= 350 && preco) { const m = sma(W1.map(x => x.c), 350); L.push(`- Média de 350 semanas: ${P(m)} → preço ${pc((preco / m - 1) * 100)} em relação a ela (média de ciclo bem longa; historicamente perto dos fundos mais profundos)`); }
  else if (W1) L.push(`- Média de 350 semanas: sem histórico suficiente (${W1.length} de 350 semanas)`);
  L.push("");

  // 3. níveis
  L.push("3) NÍVEIS IMPORTANTES");
  if (D.urpd && D.pBtc) { try {
    const u = D.urpd, pBtc = D.pBtc, F = u.faixas.map(f => ({de: f[0], ate: f[1], btc: f[2]})), tot = F.reduce((a, f) => a + f.btc, 0); let luc = 0;
    for (const f of F) luc += f.ate <= pBtc ? f.btc : f.de >= pBtc ? 0 : f.btc * (pBtc - f.de) / (f.ate - f.de);
    const fx = f => `$${f.de.toLocaleString("pt-BR")}–${f.ate.toLocaleString("pt-BR")} (${Math.round(f.btc).toLocaleString("pt-BR")} BTC, ${pc(((f.de + f.ate) / 2 / pBtc - 1) * 100)})`;
    const ab = F.filter(f => f.ate <= pBtc && f.ate >= pBtc * 0.75).sort((a, b) => b.btc - a.btc).slice(0, 3), ac = F.filter(f => f.de >= pBtc && f.de <= pBtc * 1.25).sort((a, b) => b.btc - a.btc).slice(0, 3);
    L.push(`- URPD do Bitcoin (${u.data.split("-").reverse().join("/")}, preço de custo das moedas): ${(luc / tot * 100).toFixed(1).replace(".", ",")}% da oferta em lucro com BTC a $${Math.round(pBtc).toLocaleString("pt-BR")}`);
    if (ab.length) L.push(`  Maiores concentrações de custo ABAIXO (suportes): ${ab.map(fx).join("; ")}`);
    if (ac.length) L.push(`  Maiores concentrações de custo ACIMA (resistências: quem está no prejuízo tende a vender no zero a zero): ${ac.map(fx).join("; ")}`);
  } catch (e) {} }
  const vp = perfil(HN && HN.slice(-24 * 30));
  if (vp && preco) L.push(`- Perfil de volume (30 dias, 1h): POC ${P(vp.poc)} | topo da área de valor (VAH) ${P(vp.vah)} | fundo (VAL) ${P(vp.val)} — preço ${preco >= vp.vah ? "acima da área de valor" : preco <= vp.val ? "abaixo da área de valor" : "dentro da área de valor"}`);
  if (preco) { const nus = [...pocsNus(HN && HN.slice(-24 * 31), 86400, 30, "dia"), ...pocsNus(H4, 7 * 86400, 12, "semana")]
      .map(x => Object.assign(x, {d: (x.preco / preco - 1) * 100})).sort((a, b) => Math.abs(a.d) - Math.abs(b.d)).slice(0, 8);
    if (nus.length) L.push("- POCs nus (ainda não tocados, costumam atrair o preço): " + nus.map(p => `${p.tipo} ${diaMes(p.ini + 432e5, "UTC")} em ${P(p.preco)} (${pc(p.d)})`).join("; ")); }
  if (D.linhas && D.linhas.length && preco) L.push("- Minhas linhas no gráfico: " + D.linhas.slice().sort((a, b) => b.p - a.p).map(d => `${P(d.p)} (${pc((d.p / preco - 1) * 100)})${d.alerta ? " [alerta ligado]" : ""}${d.nota ? ` "${d.nota}"` : ""}`).join("; "));
  if (D.zonas) L.push(`- Zonas desenhadas: ${D.zonas}`);
  L.push("");

  // 4. mapa de liquidações
  const mapa = D.mapa, sf = D.sf && !D.sf.erro ? D.sf : null;
  L.push("4) MAPA DE LIQUIDAÇÕES (" + (mapa && mapa.fonte === "gate" ? "estimativa: modelo do LiqMap com open interest e velas da Gate, 30 dias" : "estimativa do LiqMap a partir do open interest e da alavancagem") + ")");
  if (D.usarMapa === false) L.push("- desligado em Ajustes → Relatório: use outro mapa de liquidações (ex.: CoinAnk) para os níveis");
  else if (mapa && mapa.shorts) {
    const fmt = z => `${P(z.preco)} (${pc(z.dist)}) ` + (z.valor != null ? us(z.valor) : `força ${z.forca}%`);
    L.push("- Maiores zonas ACIMA do preço (liquidam SHORTS se o preço subir): " + (mapa.shorts.filter(z => z.dist > 0 && z.dist <= 25).map(fmt).join("; ") || "nenhuma relevante até +25%"));
    L.push("- Maiores zonas ABAIXO do preço (liquidam LONGS se o preço cair): " + (mapa.longs.filter(z => z.dist < 0 && z.dist >= -25).map(fmt).join("; ") || "nenhuma relevante até −25%"));
    if (mapa.s5 != null && mapa.s5 + mapa.l5 > 0) L.push(`- Total estimado a até 5% do preço: shorts ${us(mapa.s5)} acima · longs ${us(mapa.l5)} abaixo → ${mapa.s5 > mapa.l5 * 1.15 ? "mais combustível para alta (short squeeze)" : mapa.l5 > mapa.s5 * 1.15 ? "mais combustível para queda (cascata de longs)" : "equilibrado"}`);
    else if (mapa.acima5 != null) L.push(`- Até ±5% do preço: ${Math.round(mapa.acima5)}% da liquidez acima × ${Math.round(100 - mapa.acima5)}% abaixo → ${mapa.acima5 > 57 ? "mais combustível para alta (short squeeze)" : mapa.acima5 < 43 ? "mais combustível para queda (cascata de longs)" : "equilibrado"}`);
    else L.push("- A até 5% do preço não há zona de liquidação relevante (já foram limpas): o preço está numa área sem combustível próximo de nenhum dos lados");
    if (mapa.fonte !== "gate" && sf && sf.mapa && sf.mapa.acima5 != null && mapa.s5 + mapa.l5 > 0) { const ls = mapa.s5 > mapa.l5 ? "acima" : "abaixo", l2 = sf.mapa.acima5 > 50 ? "acima" : "abaixo";
      if (ls !== l2) L.push(`- ⚠️ Mapas divergem: o LiqMap vê mais combustível ${ls} e a 2ª fonte ${l2} → não há ímã claro; confira num mapa externo (ex.: CoinAnk) antes de usar estas zonas.`); }
  } else L.push("- mapa indisponível agora");
  L.push("");

  // 5. fluxo
  L.push("5) FLUXO DE AGRESSÃO (Binance, futuros e à vista: compra a mercado − venda a mercado)");
  if (H1 && H1.length > 24) {
    L.push(`- Saldo: 1h ${us(saldo(H1, 1), true)} · 4h ${us(saldo(H1, 4), true)} · 24h ${us(saldo(H1, 24), true)} · 7 dias ${us(saldo(H1, 168), true)}`);
    const u = H1.slice(-24), b = u.reduce((a, x) => a + x.b, 0), v = u.reduce((a, x) => a + x.q - x.b, 0);
    if (v > 0) L.push(`- Compra ÷ venda a mercado 24h: ${f2(b / v, 3)} (${b >= v ? "compradores mais agressivos" : "vendedores mais agressivos"})`); }
  if (D.liqLocal) L.push(`- Liquidações reais registradas pelo LiqMap em 24h (parcial, só com o site aberto): longs ${us(D.liqLocal.l)} · shorts ${us(D.liqLocal.s)}`);
  const SH1 = D.SH1, SD1 = D.SD1, SH4 = D.SH4;
  if (H1 && SH1) {
    const dir = (f, sp) => Math.abs(sp) < Math.abs(f) * 0.05 ? (f < 0 ? "futuros vendendo, à vista praticamente parado" : "futuros comprando, à vista praticamente parado")
      : Math.abs(f) < Math.abs(sp) * 0.05 ? (sp < 0 ? "à vista vendendo, futuros praticamente parados" : "à vista comprando, futuros praticamente parados")
      : f < 0 && sp < 0 ? "saída alinhada (os dois vendendo)" : f > 0 && sp > 0 ? "entrada alinhada (os dois comprando)" : f < 0 && sp > 0 ? "SPOT ABSORVENDO (futuros vendem, à vista compra → acumulação real)" : "FUTUROS PUXANDO (futuros compram, à vista vende → alta frágil, só alavancagem)";
    const per = [["1h", saldo(H1, 1), saldo(SH1, 1)], ["4h", saldo(H1, 4), saldo(SH1, 4)], ["24h", saldo(H1, 24), saldo(SH1, 24)], ["7 dias", saldo(H1, 168), saldo(SH1, 168)]];
    if (D1 && SD1 && D1.length >= 30 && SD1.length >= 30) per.push(["30 dias", saldo(D1, 30), saldo(SD1, 30)]);
    L.push("- Spot × futuros (saldo comprador − vendedor a mercado na Binance):");
    for (const [nome, f, sp] of per) L.push(`  ${nome}: futuros ${us(f, true)} · spot ${us(sp, true)} → ${dir(f, sp)}`);
    const div = per.filter(([n]) => n === "24h" || n === "7 dias" || n === "30 dias").filter(([, f, sp]) => Math.sign(f) !== Math.sign(sp));
    if (div.length) { const [n, f, sp] = div[div.length - 1];
      L.push(`  ⚠️ DIVERGÊNCIA em ${div.map(x => x[0]).join(", ")}: ` + (sp > 0 ? `o mercado à vista COMPRA (${us(sp, true)} em ${n}) enquanto os futuros vendem (${us(f, true)}). Sinal POSITIVO: compra real absorvendo a venda alavancada — costuma aparecer em fundos/acumulação.` : `os futuros COMPRAM (${us(f, true)} em ${n}) enquanto o mercado à vista vende (${us(sp, true)}). Sinal de CUIDADO: alta sustentada só por alavancagem, sem compra real.`)); }
    else L.push("  Sem divergência entre spot e futuros nos períodos de 24h, 7 e 30 dias (os dois apontam o mesmo lado).");
    // tamanho da venda (ou compra) recente comparado com os últimos 30 dias, em barras de 4h (como o gráfico da página Futuros)
    if (H4 && SH4 && H4.length >= 180 && SH4.length >= 180) {
      const net = k => 2 * k.b - k.q, F = H4.slice(-181), Sx = SH4.slice(-181);
      const ext = (v, sn) => { let m = null; for (const k of v) { const x = net(k); if (m == null || sn * x > sn * m.x) m = {x, t: k.t}; } return m; };
      const rec = v => v.slice(-6), ant = v => v.slice(0, -6), prc = (a, b) => b && b.x ? Math.round(a.x / b.x * 100) : 0;
      const fV = ext(rec(F), -1), sV = ext(rec(Sx), -1), fM = ext(ant(F), -1), sM = ext(ant(Sx), -1), fC = ext(rec(F), 1), sC = ext(rec(Sx), 1), fMC = ext(ant(F), 1), sMC = ext(ant(Sx), 1);
      if (fV.x < 0 || sV.x < 0) { const rf = fV.x < 0 ? prc(fV, fM) : 0, rs = sV.x < 0 ? prc(sV, sM) : 0;
        const leit = rf >= 40 && rs < 20 ? "venda concentrada nos futuros (varredura de alavancagem), sem pânico no à vista" : rf >= 40 && rs >= 40 ? "venda forte nos dois (pânico ou capitulação de verdade)" : rs >= 40 && rf < 20 ? "venda do à vista (dinheiro de verdade saindo) sem alavancagem" : "vendas dentro do normal dos últimos 30 dias";
        L.push(`  Maior venda em 4h nas últimas 24h × maior dos 30 dias: futuros ${us(Math.min(fV.x, 0), true)} (${rf}% da maior, ${us(fM.x, true)} em ${diaMes(fM.t)}) · à vista ${us(Math.min(sV.x, 0), true)} (${rs}% da maior, ${us(sM.x, true)} em ${diaMes(sM.t)}) → ${leit}.`); }
      if (fC.x > 0 || sC.x > 0) { const rf = fC.x > 0 ? prc(fC, fMC) : 0, rs = sC.x > 0 ? prc(sC, sMC) : 0;
        if (rf >= 40 || rs >= 40) L.push(`  Maior compra em 4h nas últimas 24h × maior dos 30 dias: futuros ${us(Math.max(fC.x, 0), true)} (${rf}%) · à vista ${us(Math.max(sC.x, 0), true)} (${rs}%) → ${rs >= 40 ? "compra forte no à vista (dinheiro de verdade entrando)" : "compra puxada pelos futuros"}.`); }
    }
  }
  L.push("");

  // 6. derivativos
  L.push("6) DERIVATIVOS (Binance)");
  if (D.funding && D.funding.atual != null) L.push(`- Funding atual: ${f2(D.funding.atual, 4)}% por 8h` + (D.funding.med3 != null ? ` · média 3 dias ${f2(D.funding.med3, 4)}%` : "") + " (neutro ≈ 0,0100%; negativo = vendidos pagando)");
  if (D.oiQ && D.mk) L.push(`- Open interest: ${us(D.oiQ * D.mk)} (${f2(D.oiQ, 0)} ${base}) · variação 24h em moedas ${pc(D.oi24, 2)}`);
  if (D.ls) L.push(`- Long/short de contas: ${f2(D.ls.ratio, 2)} (${Math.round(D.ls.pct)}% das contas compradas)` + (D.top ? ` · top traders (posições): ${f2(D.top.ratio, 2)}` : bot ? " · top traders: indisponível no bot (a Binance bloqueia o servidor)" : ""));
  const pp = x => (x > 0 ? "+" : x < 0 ? "−" : "") + f2(Math.abs(x), 1) + " p.p.";
  if (D.bal && D.bal.media) { const b = D.bal, nomes = Object.keys(b.ex);
    L.push(`- Baleias × varejo (${nomes.join(" + ")}${nomes.length > 1 ? ", ponderado pelo open interest" : ""}): baleias ${Math.round(b.media.baleias)}% compradas · varejo ${Math.round(b.media.varejo)}% → delta ${pp(b.media.delta)}`
      + (b.pctl != null ? ` · percentil 30 dias ${Math.round(b.pctl)}% → ${b.leitura || leituraBaleias(b.pctl, b.media.delta)}` : ` (${b.media.delta < 0 ? "varejo mais comprado que as baleias" : "baleias mais compradas que o varejo"})`));
    const por = nomes.map(n => `${n} ${pp(b.ex[n].delta)}`).concat(Object.entries(b.so || {}).filter(([, v]) => v != null).map(([n, v]) => `varejo ${n} ${Math.round(v)}% comprado`));
    if (por.length > 1) L.push("  Por corretora: " + por.join(" · ")); }
  if (D.hl) { const h = D.hl, q = h.quando ? `, ${h.quando}` : "";
    L.push(h.longUsd + h.shortUsd > 0 ? `- Baleias da Hyperliquid (${h.lidas} maiores carteiras, acima de US$ 1 mi${q}): compradas ${us(h.longUsd)} (${h.nL}) · vendidas ${us(h.shortUsd)} (${h.nS}) → líquido ${us(h.longUsd - h.shortUsd, true)} (${h.longUsd >= h.shortUsd ? "baleias compradas" : "baleias vendidas"})`
      : `- Baleias da Hyperliquid (${h.lidas} maiores carteiras${q}): nenhuma com posição em ${base} agora`); }
  L.push("");

  // 6b. futuros por período e alavancagem
  const statusDe = {}; let pctlAlav = null;
  if (D.M && D.M.length > 12 && D.oiQ) {
    const M = D.M, mMin = D.mMin || 1, serie = D.oiSerie || [], oiQ = D.oiQ, pF = M[M.length - 1].c;
    const oiEm = t => { let r = null; for (const x of serie) { if (x.t <= t) r = x; else break; } return r; };
    L.push("6b) FUTUROS POR PERÍODO (Binance; status = preço × open interest; agressão = % do volume comprado a mercado)");
    for (const [nome, min] of [["5m", 5], ["15m", 15], ["30m", 30], ["1h", 60], ["4h", 240], ["12h", 720], ["24h", 1440]]) {
      const n = Math.round(min / mMin), Lx = M.length - 1; if (n < 1 || Lx - n < 0) continue;
      const dp = (M[Lx].c / M[Lx - n].c - 1) * 100; let vol = 0, comp = 0; for (let i = Lx - n + 1; i <= Lx; i++) { vol += M[i].q; comp += M[i].b; }
      const ref = oiEm(M[Lx].t + mMin * 6e4 - min * 6e4), doi = ref ? (oiQ / ref.q - 1) * 100 : 0, st = STATUS(dp, doi, min); statusDe[nome] = st;
      L.push(`- ${nome}: preço ${pc(dp, 2)} · open interest ${pc(doi, 2)} (${us(ref ? (oiQ - ref.q) * pF : null, true)}) · agressão ${f2(vol ? comp / vol * 100 : 50, 1)}% compradora · volume ${us(vol)} → ${st}`);
    }
    if (D.oiD && D.oiD.length >= 5) { const d = D.oiD.map(x => x.q); pctlAlav = d.filter(x => x <= oiQ).length / d.length * 100;
      L.push(`- Alavancagem: open interest acima de ${Math.round(pctlAlav)}% das leituras dos últimos 30 dias → ${pctlAlav >= 85 ? "LOTADA (risco de cascata de liquidações)" : pctlAlav >= 50 ? "elevada" : "normal"}`);
      const dv = D.oiD.filter(x => x.v > 0);
      if (dv.length >= 10 && D.mk) { const at = oiQ * D.mk, pico = dv.reduce((a, x) => x.v > a.v ? x : a), mn = dv.reduce((a, x) => x.v < a.v ? x : a);
        L.push(`  Open interest em dólar: ${us(at)} · ${pc((at / pico.v - 1) * 100, 1)} do pico de 30 dias (${us(pico.v)} em ${diaMes(pico.t, "UTC")}) · ${pc((at / mn.v - 1) * 100, 1)} da mínima de 30 dias (${us(mn.v)} em ${diaMes(mn.t, "UTC")})`
          + (at / mn.v - 1 <= 0.05 ? " → limpeza perto da do fundo do período" : " → ainda acima da limpeza do fundo do período")); } }
    if (D.top || D.ls) L.push(`- Top traders comprados (por tamanho de posição): ${D.top ? Math.round(D.top.pct) + "%" : "indisponível no bot"}` + (D.ls ? ` · contas compradas: ${Math.round(D.ls.pct)}%` : ""));
    if (D.oiPer && D.oiPer.length) L.push(...D.oiPer);
    L.push("");
  }

  // 6c. o que mudou desde o último relatório (do site ou do bot)
  const snap = {t: agora, s, preco, funding: D.funding ? D.funding.atual : null, alav: pctlAlav, top: D.top ? D.top.pct : null, contas: D.ls ? D.ls.pct : null,
    oiUsd: D.oiQ && D.mk ? D.oiQ * D.mk : null, ag1h: statusDe["1h"] || null, origem: D.origem};
  const ant = D.ant;
  if (ant && agora - ant.t > 3 * 6e4 && agora - ant.t < 7 * DIA) {
    L.push(`6c) O QUE MUDOU DESDE O ÚLTIMO RELATÓRIO (${dataCurta(ant.t)}${ant.origem === "bot" ? ", bot" : ant.origem === "site" ? ", site" : ""} → agora)`);
    const lin = (nome, a, b, fmt, dif) => { if (a == null || b == null) return; L.push(`- ${nome}: ${fmt(a)} → ${fmt(b)}${dif ? " (" + dif(a, b) + ")" : ""}`); };
    lin("Preço", ant.preco, snap.preco, P, (a, b) => pc((b / a - 1) * 100, 2));
    lin("Alavancagem (percentil 30 dias)", ant.alav, snap.alav, x => Math.round(x) + "%", (a, b) => (b - a >= 0 ? "+" : "−") + Math.abs(Math.round(b - a)) + " p.p.");
    lin("Funding", ant.funding, snap.funding, x => (x < 0 ? "−" : "+") + Math.abs(x).toFixed(4).replace(".", ",") + "%", (a, b) => b < 0 && a >= 0 ? "virou negativo: vendidos pagando" : b >= 0 && a < 0 ? "virou positivo: comprados pagando" : Math.abs(b - a) < 0.0005 ? "estável" : b > a ? "subiu" : "caiu");
    lin("Top traders comprados", ant.top, snap.top, x => Math.round(x) + "%", (a, b) => b > a + 1 ? "grandes aumentando longs" : b < a - 1 ? "grandes reduzindo longs" : "estável");
    lin("Contas compradas", ant.contas, snap.contas, x => Math.round(x) + "%");
    lin("Open interest (Binance)", ant.oiUsd, snap.oiUsd, x => us(x), (a, b) => pc((b / a - 1) * 100, 1));
    if (ant.ag1h && snap.ag1h) L.push(`- Status 1h: ${ant.ag1h} → ${snap.ag1h}`);
    L.push("");
  }

  // 7. fluxo de dinheiro
  const flx = D.flx, etf = {}; let st7 = null, exMoeda = null, demPos = null;
  if (flx) {
    L.push("7) FLUXO DE DINHEIRO (dinheiro de verdade, fora os futuros: ETFs, stablecoins e corretoras)");
    const dataBR = d => d.split("-").reverse().slice(0, 2).join("/");
    for (const [k, nome] of (s === "ETHUSDT" ? [["etfEth", "ETH"], ["etfBtc", "BTC"]] : [["etfBtc", "BTC"], ["etfEth", "ETH"]])) {
      const e = flx[k] && flx[k].dias ? flx[k].dias.filter(x => x.total != null) : []; if (e.length < 5) continue;
      const ult = e[e.length - 1], s5 = e.slice(-5).reduce((a, x) => a + x.total, 0), s21 = e.slice(-21).reduce((a, x) => a + x.total, 0), pos = e.slice(-5).filter(x => x.total > 0).length;
      const maior = Object.entries(ult.fundos || {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0]; etf[nome] = s5;
      L.push(`- ETFs de ${nome} (EUA): último pregão (${dataBR(ult.data)}) ${us(ult.total * 1e6, true)} · 5 pregões ${us(s5 * 1e6, true)} (${pos} de 5 dias positivos) · 21 pregões ${us(s21 * 1e6, true)}` + (maior && maior[1] ? ` · maior movimento no último pregão: ${maior[0]} ${us(maior[1] * 1e6, true)}` : ""));
      { const f5 = {}; for (const d of e.slice(-5)) for (const [f, v] of Object.entries(d.fundos || {})) if (v != null) f5[f] = (f5[f] || 0) + v;
        const ord = Object.entries(f5).sort((a, b) => b[1] - a[1]), cp = ord[0], vd = ord[ord.length - 1];
        if (cp && vd && (cp[1] > 0 || vd[1] < 0)) L.push(`  5 pregões por fundo: maior comprador ${cp[1] > 0 ? `${cp[0]} ${us(cp[1] * 1e6, true)}` : "nenhum"} · maior vendedor ${vd[1] < 0 ? `${vd[0]} ${us(vd[1] * 1e6, true)}` : "nenhum"}`
          + (cp[1] > 0 && vd[1] < 0 && Math.abs(s5) < Math.min(cp[1], -vd[1]) ? " → o total quase zerado esconde fundos em direções opostas" : "")); }
      if (ult.pend && ult.pend.length) L.push(`  ⚠️ ${ult.pend.join(", ")} ainda não informou o pregão de ${dataBR(ult.data)} (a Farside publica depois; o total desse dia pode mudar)`);
      const pc0 = flx[k].parcial; if (pc0 && pc0.data > ult.data) L.push(`  (pregão de ${dataBR(pc0.data)} ainda parcial: ${us(pc0.total * 1e6, true)} até agora, faltam ${pc0.faltam.join(", ")}; não entra nas somas)`);
    }
    const sr = (flx.stables && flx.stables.serie) || [];
    if (sr.length >= 31) { const b = sr[sr.length - 1][1], an = n => sr[sr.length - 1 - n][1]; st7 = (b / an(7) - 1) * 100;
      L.push(`- Stablecoins (oferta total ${us(b)}): 24h ${us(b - an(1), true)} · 7 dias ${us(b - an(7), true)} (${pc(st7, 2)}) · 30 dias ${us(b - an(30), true)} (${pc((b / an(30) - 1) * 100, 1)})`); }
    const cx = flx.cex || [];
    if (cx.length) {
      const foraJ = (c, j) => !!(c.instavel && (c.instavel[j] || c.instavel.d1));
      const soma = k => { const j = k.split("_")[0]; let t = 0; const fora = []; for (const c of cx) { if (foraJ(c, j)) { fora.push(c.nome); continue; } t += c[k] || 0; } return [t, fora]; };
      const foraAtual = cx.filter(c => c.instavel && c.instavel.d1).map(c => c.nome), porMoeda = cx.some(c => c.d7_btc_q != null);
      const qtd = (q, m) => (q > 0 ? "+" : q < 0 ? "−" : "") + Math.abs(q).toLocaleString("pt-BR", {maximumFractionDigits: 0}) + " " + m;
      for (const j of ["d7", "d1"]) {
        const [mo, fora] = soma(j + "_mo"), [stb] = soma(j + "_st"); let txt = `- Corretoras (${cx.length} maiores), ${j === "d7" ? "7 dias" : "24h"}: `;
        if (porMoeda) { const [bq] = soma(j + "_btc_q"), [bu] = soma(j + "_btc"), [eq] = soma(j + "_eth_q"), [eu] = soma(j + "_eth");
          txt += `BTC ${qtd(bq, "BTC")} (${us(bu, true)}) · ETH ${qtd(eq, "ETH")} (${us(eu, true)}) · `; if (j === "d7") exMoeda = s === "ETHUSDT" ? eq : bq; }
        else if (j === "d7") exMoeda = mo;
        const foraOutros = fora.filter(n => !foraAtual.includes(n));
        L.push(txt + `todas as moedas ${us(mo, true)} · stablecoins ${us(stb, true)}` + (foraOutros.length ? ` [sem ${foraOutros.join(", ")}: dado instável nesta janela]` : ""));
      }
      if (foraAtual.length) L.push(`  ⚠️ ${foraAtual.join(", ")} ${foraAtual.length > 1 ? "ficaram" : "ficou"} fora da leitura atual (dado incompleto na fonte) — os números acima estão sem ${foraAtual.length > 1 ? "elas" : "ela"}. Puxe outro relatório mais tarde para ficar mais preciso.`);
      L.push("  Leitura: moeda ENTRANDO na corretora = mais oferta para venda; SAINDO = gente guardando. Stablecoin entrando = dinheiro para comprar.");
    }
    if (D.dem && D.dem.serie) { try {
      const sd = D.dem.serie, u = sd[sd.length - 1], a30 = sd[sd.length - 31];
      const bt = v => v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("pt-BR") + " BTC";
      let desde = null; for (let i = sd.length - 1; i > 0; i--) if (Math.sign(sd[i][1]) !== Math.sign(sd[i - 1][1])) { desde = sd[i][0]; break; }
      const v1a = sd.slice(-365).map(x => x[2]).filter(v => v != null), min1a = Math.min(...v1a), max1a = Math.max(...v1a); demPos = u[1] > 0;
      L.push(`- Demanda aparente do Bitcoin (${u[0].split("-").reverse().join("/")}): 30 dias ${bt(u[1])}` + (desde ? ` (${u[1] >= 0 ? "positiva" : "negativa"} desde ${desde.split("-").reverse().join("/")})` : "") + ` · 1 ano ${bt(u[2])} (há 30 dias ${bt(a30[2])}; média de 90 dias ${bt(u[4])}; faixa de 1 ano ${bt(min1a)} a ${bt(max1a)})`);
      L.push(`  Leitura: ${u[2] < 0 ? (u[1] > 0 ? "1 ano negativo mas 30 dias já positivo: demanda voltando — historicamente aparece perto de fundos" : "1 ano e 30 dias negativos: demanda fraca, moedas ficando paradas (fase de baixa); fundo costuma vir quando o de 30 dias volta ao verde") : (u[1] < 0 ? "1 ano positivo mas 30 dias negativo: demanda perdendo força — atenção a topo" : "demanda positiva nas duas janelas: mercado absorvendo a oferta (fase de alta)")}${u[2] != null && u[4] != null ? (u[2] > u[4] ? "; 1 ano acima da média de 90 dias (melhorando)" : "; 1 ano abaixo da média de 90 dias (piorando)") : ""}.`);
    } catch (e) {} }
    const sinais = [[etf[base], v => v > 0, "ETFs de " + base], [st7, v => v > 0, "stablecoins"], [exMoeda, v => v < 0, "corretoras (" + base + (exMoeda < 0 ? " saindo" : " entrando") + ")"], [demPos, v => v, "demanda aparente do BTC (30 dias)"]].filter(x => x[0] != null);
    if (sinais.length) { const sim = sinais.filter(x => x[1](x[0])).map(x => x[2]), nao = sinais.filter(x => !x[1](x[0])).map(x => x[2]);
      L.push(`- Resumo: ${sim.length} de ${sinais.length} fontes mostram dinheiro entrando` + (sim.length ? ` (${sim.join(", ")})` : "") + (nao.length ? `; contra: ${nao.join(", ")}` : "") + ". Agressão nos futuros: ver seção 5."); }
    L.push("");
  }

  // 8. painel de fundo
  const fd = D.fundo;
  if (fd && fd.out) { const n = fd.out.filter(x => x.st === 2).length, m = fd.out.filter(x => x.st === 1).length;
    L.push(`8) PAINEL DE FUNDO: ${n}/${fd.out.length} ✅` + (m ? ` (+${m} ⚠️ chegando perto)` : "") + ` — ${n >= 7 ? "sinais fortes de fundo" : n >= 4 ? "zona de atenção" : "longe de um fundo"}`);
    for (const x of fd.out) L.push(`- ${x.st === 2 ? "✅" : x.st === 1 ? "⚠️" : x.st === 0 ? "✖" : "?"} ${x.nome}: ${x.valor} (${x.detalhe})`);
    L.push(""); }

  // 9. agenda
  const evs = (D.eventos || []).filter(e => e.t > agora).sort((a, b) => a.t - b.t), jan = evs.filter(e => e.t < agora + 10 * DIA);
  const altos = jan.filter(e => e.impacto === "High").slice(0, 8), medios = jan.filter(e => e.impacto !== "High").slice(0, 6);
  const fmtEv = e => `- ${dataCurta(e.t)}: ${e.titulo}` + (e.previsao ? ` (previsão ${e.previsao}` + (e.anterior ? `, anterior ${e.anterior}` : "") + ")" : "");
  L.push("9) AGENDA (EUA, horário de Brasília)", "Alto impacto, próximos 10 dias:");
  L.push(altos.length ? altos.map(fmtEv).join("\n") : (evs.length ? "- nenhum nos próximos 10 dias" : "- agenda indisponível (eventos.json não carregou)"));
  { const ev = altos[0], H = H1 || [], em = hrs => { const alvo = agora - hrs * 36e5; for (let i = H.length - 1; i >= 0; i--) if (H[i].t <= alvo) return H[i].c; return null; };
    const a3 = em(72), a7 = em(168);
    if (ev && preco && a3) { const v3 = (preco / a3 - 1) * 100, v7 = a7 ? (preco / a7 - 1) * 100 : null;
      const leit = Math.abs(v3) >= 5 ? `movimento forte de ${v3 > 0 ? "alta" : "queda"} antes do evento: parte da notícia pode já estar no preço (risco de "${v3 > 0 ? "vender" : "comprar"} a notícia" — um resultado só em linha tende a ter reação contrária)`
        : Math.abs(v3) >= 2 ? `movimento moderado de ${v3 > 0 ? "alta" : "queda"} antes do evento: parte pode já estar no preço` : "preço quase parado antes do evento: a reação tende a acontecer no próprio evento";
      L.push(`Antes do próximo evento de alto impacto (${dataCurta(ev.t)}, ${ev.titulo}): preço variou ${pc(v3, 1)} em 3 dias` + (v7 != null ? ` e ${pc(v7, 1)} em 7 dias` : "") + ` → ${leit}.`); } }
  if (medios.length) { L.push("Médio impacto, próximos 10 dias:"); L.push(medios.map(fmtEv).join("\n")); }
  const fomc = evs.find(e => e.orig === "FOMC Statement");
  if (fomc && !altos.includes(fomc)) L.push(`Próxima decisão de juros do Fed (FOMC): ${dataCurta(fomc.t)} (em ${Math.ceil((fomc.t - agora) / DIA)} dias)`);
  L.push("");

  // 10. conferência
  const fundoN = fd && fd.out ? fd.out.filter(x => x.st === 2).length : null;
  L.push(...secaoConferencia(D.sf, {base, preco, fund: D.funding ? D.funding.med3 : null, oi24: D.oi24, oi24usd: D.oi24usd, lq: D.liqLocal, mapa: D.usarMapa === false ? null : mapa, fundoN, fundoT: fd && fd.out ? fd.out.length : 11}));
  L.push("");

  // 11–14. informações das outras páginas
  const ex = D.ex || {};
  L.push("11) LIVRO DE OFERTAS (paredes de compra e venda perto do preço)");
  if (ex.livro) { const b = ex.livro;
    L.push(`- ${b.fonte}: ` + b.faixas.map(f => `até ±${f.pct}%: compra ${us(f.compra)} × venda ${us(f.venda)}`).join(" · "));
    const f5 = b.faixas[b.faixas.length - 1]; if (f5.compra + f5.venda > 0) L.push(`  Até ±5%: ${Math.round(f5.compra / (f5.compra + f5.venda) * 100)}% do livro é de compra → ${f5.compra > f5.venda * 1.2 ? "mais ordens esperando para comprar (suporte no livro)" : f5.venda > f5.compra * 1.2 ? "mais ordens esperando para vender (teto no livro)" : "livro equilibrado"}`);
    const pw = w => `${P(w.p)} (${pc((w.p / b.meio - 1) * 100)}) ${us(w.u)}`;
    L.push(`  Maiores paredes de COMPRA (até −5%): ${b.paredesC.map(pw).join("; ") || "—"}`);
    L.push(`  Maiores paredes de VENDA (até +5%): ${b.paredesV.map(pw).join("; ") || "—"}`);
    L.push("  Obs.: paredes podem ser retiradas a qualquer momento (spoofing); valem mais quando seguram o preço mais de uma vez.");
  } else L.push("- indisponível agora");
  L.push("");
  L.push("12) ORDENS GRANDES NA HYPERLIQUID (livro agregado, até ±5%)");
  if (ex.ordensHL) { const o = ex.ordensHL, f = x => `${P(x.p)} (${pc((x.p / o.mid - 1) * 100)}) ${us(x.u)}${x.n ? ` em ${x.n} ordens` : ""}`;
    L.push(`- Total até ±5%: compra ${us(o.somaC)} × venda ${us(o.somaV)}`);
    L.push(`  Maiores níveis de COMPRA: ${o.compra.map(f).join("; ") || "—"}`, `  Maiores níveis de VENDA: ${o.venda.map(f).join("; ") || "—"}`);
  } else L.push("- indisponível agora (moeda sem mercado na Hyperliquid ou API fora do ar)");
  L.push("");
  L.push("13) CARTEIRAS RASTREADAS (página Carteiras, posições em " + base + " na Hyperliquid)");
  if (ex.carteiras && ex.carteiras.n) { const c = ex.carteiras;
    if (!c.pos.length) L.push(`- nenhuma das ${c.n} carteiras rastreadas tem posição em ${base} agora`);
    else { for (const x of c.pos.slice(0, 8)) L.push(`- ${x.quem}: ${x.lado} ${us(x.usd)} · entrada ${P(x.entrada)} · resultado ${us(x.pnl, true)}${x.liq ? ` · liquida em ${P(x.liq)}` : ""}`);
      const lg = c.pos.filter(x => x.lado === "LONG").reduce((a, x) => a + x.usd, 0), sh = c.pos.filter(x => x.lado === "SHORT").reduce((a, x) => a + x.usd, 0);
      L.push(`  Soma: compradas ${us(lg)} · vendidas ${us(sh)} → ${lg >= sh ? "carteiras rastreadas mais compradas" : "carteiras rastreadas mais vendidas"} (${c.pos.length} posições de ${c.n} carteiras)`); }
  } else L.push(ex.carteiras ? "- nenhuma carteira rastreada (adicione na página Carteiras)" : "- indisponível agora");
  L.push("");
  L.push("14) RETORNOS HISTÓRICOS (sazonalidade, " + base + " à vista na Binance)");
  if (ex.retornos && ex.retornos.este) { const r = ex.retornos, nm = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
    const lin = (m, e) => `${nm[m]}: média ${pc(e.media, 1)} · mediana ${pc(e.mediana, 1)} · positivo em ${e.pos} de ${e.n} anos`;
    L.push(`- ${nm[r.mesAt][0].toUpperCase() + nm[r.mesAt].slice(1)} até agora: ${pc(r.atual, 1)} · histórico de ${lin(r.mesAt, r.este)}`);
    if (r.prox) L.push(`- Próximo mês, ${lin((r.mesAt + 1) % 12, r.prox)}`);
    L.push("  Obs.: poucos anos de histórico; sazonalidade é tendência, não regra.");
  } else L.push("- indisponível agora");
  L.push("");
  L.push(...secaoAcumulacao(D.acum));
  L.push("");
  L.push("Observação: estimativas e indicadores técnicos; não é recomendação de investimento.");
  return {texto: L.join("\n"), snap};
}

return {montar, fundo, extras, kl, hashRibbons, leituraBaleias, P, pc, us, f2, MOEDAS_FUNDO};
})();
if (typeof window !== "undefined") window.RelCore = RelCore;
