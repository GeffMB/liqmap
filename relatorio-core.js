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
  // 2º nó: o maior pico local afastado do POC (pelo menos 10 faixas ≈ 8% da faixa de preço) e separado por um vale.
  // Se tiver 85% ou mais do volume do POC, os dois contam como nós e a área de valor cresce a partir dos DOIS
  // (sem isso, quando os picos trocam de posição a área de valor inteira pula de lugar)
  let n2 = -1;
  for (let b = 0; b < N; b++) { if (Math.abs(b - poc) < 10) continue;
    if ((b > 0 && vol[b - 1] > vol[b]) || (b < N - 1 && vol[b + 1] > vol[b])) continue;
    let vale = Infinity; for (let c = Math.min(b, poc); c <= Math.max(b, poc); c++) vale = Math.min(vale, vol[c]);
    if (vale > vol[b] * 0.8) continue;
    if (n2 < 0 || vol[b] > vol[n2]) n2 = b; }
  const duplo = n2 >= 0 && vol[n2] >= vol[poc] * 0.85;
  const tot = vol.reduce((a, x) => a + x, 0); let a = duplo ? Math.min(poc, n2) : poc, z = duplo ? Math.max(poc, n2) : poc, s = 0;
  for (let b = a; b <= z; b++) s += vol[b];
  while (s < tot * 0.7 && (a > 0 || z < N - 1)) { const da = a > 0 ? vol[a - 1] : -1, dz = z < N - 1 ? vol[z + 1] : -1; if (dz >= da) s += vol[++z]; else s += vol[--a]; }
  return {poc: lo + (poc + 0.5) * w, vah: lo + (z + 1) * w, val: lo + a * w,
    no2: duplo ? lo + (n2 + 0.5) * w : null, no2pct: duplo ? vol[n2] / vol[poc] * 100 : null};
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

// ===== Painel de fundo em duas partes (dez/2026) =====
// ZONA (valor) responde "está barato?"; GATILHO (fluxo) responde "a virada começou?". Itens de CONTEXTO aparecem,
// mas não entram na nota. Cada item tem peso (ajustado pelo teste com o histórico em fundo-calib.json, quando existir),
// faixa com folga (só sai de ✅/⚠️ se passar do limite com margem: evita oscilar por centésimos — precisa do estado
// anterior em deps.ant) e fica "?" (fora da conta) quando a fonte falha ou o dado está incompleto/velho.
// avaliarFundo() é puro (sem buscar nada): o mesmo código roda no site, no bot e no teste histórico (fundo_teste.js).
const MOEDAS_FUNDO = {BTCUSDT: {nome: "BTC", cm: "btc", etf: "etfBtc"}, ETHUSDT: {nome: "ETH", cm: "eth", etf: "etfEth"}};
const usdM = x => { const a = Math.abs(x), s = x < 0 ? "−" : "+"; return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + "B" : a >= 1e6 ? (a / 1e6).toFixed(1) + "M" : (a / 1e3).toFixed(0) + "K"); };
const prF = p => p >= 1000 ? f2(p, 0) : f2(p, 2);
const btcN = v => v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("pt-BR") + " BTC";
async function hashSerie(){
  try { const d = await J("https://mempool.space/api/v1/mining/hashrate/6m");
    const s = (d.hashrates || []).map(x => [x.timestamp * 1000, x.avgHashrate / 1e18]).filter(x => x[1] > 0);
    if (s.length >= 60) return {s, fonte: "mempool.space"}; } catch (e) {}
  const d = await J("https://api.blockchain.info/charts/hash-rate?timespan=200days&format=json&cors=true");
  const s = (d.values || []).map(x => [x.x * 1000, x.y / 1e6]).filter(x => x[1] > 0);
  if (s.length < 60) throw new Error("hashrate com poucos dados"); return {s, fonte: "blockchain.com"};
}
// Hash Ribbons: capitulação = média de 30 dias do hashrate abaixo da de 60. Devolve o estado atual e o último cruzamento.
function hashRibbons(serie){
  const s = serie.slice().sort((a, b) => a[0] - b[0]);
  const media = (i, dias) => { const t0 = s[i][0] - dias * DIA; let soma = 0, n = 0; for (let j = i; j >= 0 && s[j][0] > t0; j--) { soma += s[j][1]; n++; } return soma / n; };
  const ini = s.findIndex(x => x[0] >= s[0][0] + 60 * DIA); if (ini < 0) return null;
  const r = []; for (let i = ini; i < s.length; i++) r.push({t: s[i][0], m30: media(i, 30), m60: media(i, 60)});
  const u = r[r.length - 1], cap = u.m30 < u.m60;
  let cruz = null; for (let i = r.length - 1; i > 0; i--) { const a = r[i - 1].m30 < r[i - 1].m60, b = r[i].m30 < r[i].m60; if (a !== b) { cruz = {t: r[i].t, paraCima: a && !b}; break; } }
  const dias = cruz ? Math.round((u.t - cruz.t) / DIA) : null, diasHist = Math.round((u.t - r[0].t) / DIA);
  const st = !cap && cruz && cruz.paraCima && dias <= 30 ? 2 : cap ? 1 : 0;   // (formato antigo, mantido para quem ainda usa)
  const valor = !cap && cruz && cruz.paraCima && dias <= 30 ? "fim da capitulação há " + dias + " dia" + (dias === 1 ? "" : "s")
    : cap ? "mineradores em capitulação " + (cruz ? "há " + dias + " dia" + (dias === 1 ? "" : "s") : "há mais de " + diasHist + " dias")
    : "sem capitulação" + (cruz && cruz.paraCima ? " (saiu há " + dias + " dias)" : "");
  return {st, valor, cap, dias, diasHist, paraCima: !!(cruz && cruz.paraCima), m30: u.m30, m60: u.m60, dif: (u.m30 / u.m60 - 1) * 100};
}
// faixa com folga. menor = "quanto menor, melhor" (ex.: MVRV). ok/perto = limites de ✅/⚠️; fo = folga para SAIR do estado anterior.
function faixa(v, ok, perto, fo, ant, menor = true){
  if (!menor) return faixa(-v, -ok, -perto, fo, ant, true);
  let st = v <= ok ? 2 : v <= perto ? 1 : 0;
  if (ant === 2 && st < 2 && v <= ok + fo) st = 2;
  else if (ant >= 1 && st === 0 && v <= perto + fo) st = 1;
  return st;
}
const eBTC = s => s === "BTCUSDT", c0 = M => M.nome.toLowerCase();
// cada item: id, nome, grupo(s), peso(s), regra, porque, aval(inp, ant, s) → {st 2/1/0/-1, valor, detalhe}
const ITENS_FUNDO = [
  // ---------- ZONA: está barato? ----------
  {id: "mvrv", nome: "MVRV abaixo de 1", grupo: () => "zona", peso: () => 2, regra: "✅ ≤ 1,00 · ⚠️ ≤ 1,30 (sai do ✅ só acima de 1,05)",
    porque: "Preço de mercado ≤ preço médio pago por todos: a maioria dos investidores está no prejuízo. Historicamente só acontece perto de fundos.",
    aval: (x, a) => { const m = x.mvrv; if (!m || m.erro) return null; if (m.velho) return {st: -1, valor: f2(m.v), detalhe: "dado da CoinMetrics de " + m.dt + " (atrasado demais: fora da conta)"};
      return {st: faixa(m.v, 1, 1.3, 0.05, a), valor: m.rp ? "~" + f2(m.v) + " agora" : f2(m.v), detalhe: m.rp ? `estimado com o preço atual · preço realizado ≈ $${f2(m.rp, 0)} · último dado da CoinMetrics ${f2(m.v0)} em ${m.dt}` : "dado de " + m.dt}; }},
  {id: "m200", nome: "Preço perto da média de 200 semanas", grupo: () => "zona", peso: s => eBTC(s) ? 2 : 1, regra: "✅ até +5% · ⚠️ até +20% (folga de 3 p.p.)",
    porque: s => eBTC(s) ? "A média de ~4 anos (um ciclo inteiro) foi o piso de praticamente todos os fundos do BTC." : "No ETH é uma referência mais fraca (rompida nos fundos de 2018 e 2022), por isso pesa menos. Vale olhar junto com a do BTC.",
    aval: (x, a) => { const m = x.m200; if (!m || m.erro) return null; return {st: faixa(m.d, 5, 20, 3, a), valor: pc(m.d) + " da média", detalhe: "média 200 sem. " + prF(m.m) + " · preço " + prF(m.preco) + (m.btcD != null ? " · BTC: " + pc(m.btcD) + " da média dele" : "")}; }},
  {id: "ifrw", nome: "IFR semanal sobrevendido", grupo: () => "zona", peso: () => 1, regra: "✅ semanal ≤ 35 · ⚠️ ≤ 45 (folga de 3)",
    porque: "O IFR semanal abaixo de 35 marca exaustão vendedora de meses — característica de fundo de ciclo (o diário, mais rápido, entra no detalhe).",
    aval: (x, a) => { const r = x.ifr; if (!r || r.erro || r.rw == null) return null; return {st: faixa(r.rw, 35, 45, 3, a), valor: "semanal " + f2(r.rw, 1), detalhe: "IFR 14 · diário " + f2(r.rd, 1)}; }},
  {id: "medo", nome: "Medo extremo", grupo: () => "zona", peso: () => 1, regra: "✅ média de 7 dias ≤ 25 · ⚠️ ≤ 40 (folga de 5)",
    porque: "Fundos se formam quando quase todo mundo está com medo. Usa a média de 7 dias para não oscilar com um dia isolado.",
    aval: (x, a) => { const f = x.medo; if (!f || f.erro) return null; return {st: faixa(f.med7, 25, 40, 5, a), valor: Math.round(f.med7) + " / 100 (7 dias)", detalhe: "hoje " + f.v + " · índice de cripto em geral"}; }},
  {id: "hashcap", nome: "Capitulação dos mineradores (Hash Ribbons)", grupo: s => eBTC(s) ? "zona" : "contexto", peso: () => 1, regra: "✅ em capitulação ou saiu há até 60 dias · ⚠️ médias quase cruzando (diferença ≤ 1%)",
    porque: s => (eBTC(s) ? "" : "Dado do BTC (o ETH não tem mineração): só contexto, fora da nota. ") + "Mineradores vendendo reservas para pagar a operação (média de 30 dias do hashrate abaixo da de 60) acontece em preços deprimidos — zona de fundo.",
    aval: (x) => { const h = x.hash; if (!h || h.erro) return null; const st = h.cap || (h.paraCima && h.dias <= 60) ? 2 : Math.abs(h.dif) <= 1 ? 1 : 0;
      return {st, valor: h.valor, detalhe: "hashrate do BTC, média 30 dias " + f2(h.m30, 0) + " EH/s · 60 dias " + f2(h.m60, 0) + " EH/s (" + pc(h.dif) + ")" + (h.fonte ? " · " + h.fonte : "")}; }},
  {id: "sopr", nome: "Prejuízo realizado (STH-SOPR)", grupo: s => eBTC(s) ? "zona" : "contexto", peso: () => 1, regra: "✅ média de 7 dias ≤ 0,985 · ⚠️ abaixo de 1,00 (folga de 0,005)",
    porque: s => (eBTC(s) ? "" : "Dado do BTC: só contexto para o ETH. ") + "STH-SOPR abaixo de 1 = quem comprou nos últimos ~5 meses está vendendo no PREJUÍZO (capitulação de quem chegou por último). Fundos costumam vir com essa venda forçada.",
    aval: (x, a) => { const r = x.sopr; if (!r || r.erro) return null; if (r.velho) return {st: -1, valor: f2(r.v7, 3), detalhe: "dado de " + r.dt + " (atrasado: fora da conta)"};
      return {st: faixa(r.v7, 0.985, 0.9999, 0.005, a), valor: f2(r.v7, 3) + " (7 dias)", detalhe: "último " + f2(r.v, 3) + " em " + r.dt + " · BGeometrics"}; }},
  // ---------- GATILHO: a virada começou? ----------
  {id: "demanda", nome: "Demanda aparente de 30 dias virando", grupo: s => eBTC(s) ? "gatilho" : "contexto", peso: () => 2, regra: "✅ positiva e maior que há 7 dias · ⚠️ positiva ou subindo (mantém ✅ enquanto positiva)",
    porque: s => (eBTC(s) ? "" : "Dado do BTC: só contexto para o ETH. ") + "Compra real absorvendo a oferta das moedas antigas. A volta da janela de 30 dias para o positivo costuma anteceder as recuperações.",
    aval: (x, a) => { const d = x.demanda; if (!d || d.erro) return null; if (d.velho) return {st: -1, valor: btcN(d.d30), detalhe: "dado de " + d.dt + " (atrasado: fora da conta)"};
      const pos = d.d30 > 0, sobe = d.d30 > d.d30a7; let st = pos && sobe ? 2 : pos || sobe ? 1 : 0; if (a === 2 && pos) st = 2;
      return {st, valor: btcN(d.d30) + " em 30 dias", detalhe: "há 7 dias " + btcN(d.d30a7) + " (" + (sobe ? "subindo" : "caindo") + ") · " + d.dt}; }},
  {id: "acum", nome: "Acumulação das grandes carteiras acima da média", grupo: s => eBTC(s) ? "gatilho" : "contexto", peso: () => 1, regra: "✅ variação de 30 dias positiva e acima da média de 30 dias · ⚠️ só acima da média",
    porque: s => (eBTC(s) ? "" : "Dado do BTC: só contexto para o ETH. ") + "Carteiras de 10 a 10 mil BTC juntando moedas em ritmo acelerando (o cruzamento acima da média é o sinal que a CryptoQuant usa). Pode ter ruído de reorganização de custódia.",
    aval: (x, a) => { const c = x.acum; if (!c || c.erro || c.m30 == null) return null; const acima = c.v30 > c.m30 - (a >= 1 ? Math.abs(c.m30) * 0.05 : 0);
      return {st: acima && c.v30 > 0 ? 2 : acima ? 1 : 0, valor: btcN(c.v30) + " em 30 dias", detalhe: "média de 30 dias " + btcN(c.m30) + " · " + c.dt + (c.ruido ? " · ⚠️ possível reorganização de custódia" : "")}; }},
  {id: "spot", nome: "À vista liderando os futuros", grupo: () => "gatilho", peso: () => 2, regra: "✅ 7 dias: compra a mercado no à vista positiva e maior que a dos futuros · ⚠️ um dos dois (ou só as últimas 24h)",
    porque: "Compra de moeda de verdade (à vista) puxando, e não alavancagem: é o que sustenta uma virada. Alta só nos futuros costuma ser devolvida.",
    aval: (x) => { const f = x.spot; if (!f || f.erro || f.sp7 == null) return null; const a1 = f.sp7 > 0, a2 = f.f7 == null || f.sp7 > f.f7, b1 = f.sp1 != null && f.sp1 > 0 && (f.f1 == null || f.sp1 > f.f1);
      return {st: a1 && a2 ? 2 : a1 || a2 || b1 ? 1 : 0, valor: "à vista " + us(f.sp7, true) + " em 7 dias", detalhe: "futuros " + (f.f7 != null ? us(f.f7, true) : "—") + " · 24h: à vista " + (f.sp1 != null ? us(f.sp1, true) : "—") + " × futuros " + (f.f1 != null ? us(f.f1, true) : "—") + (f.fonte ? " · " + f.fonte : "")}; }},
  {id: "alav", nome: "Alavancagem limpa", grupo: () => "gatilho", peso: () => 1, regra: "✅ open interest 15%+ abaixo do pico de 30 dias e varejo saindo · ⚠️ 8%+ abaixo (folga de 2 p.p.)",
    porque: "Depois de uma limpeza de posições sobra menos combustível para quedas forçadas. Se o varejo ainda está muito comprado (65%+ das contas), a limpeza não terminou.",
    aval: (x, a) => { const o = x.oi; if (!o || o.erro || o.d == null) return null; let st = faixa(o.d, -15, -8, 2, a); const v = x.contasLong;
      const lotado = v != null && v >= 65; if (lotado && st === 2) st = 1;
      return {st, valor: pc(o.d) + " do pico", detalhe: "open interest vs. o maior de " + (o.dias || 30) + " dias" + (o.fonte ? " (" + o.fonte + ")" : "") + (v != null ? " · contas compradas " + Math.round(v) + "%" + (lotado ? " (varejo ainda comprado)" : "") : "")}; }},
  {id: "funding", nome: "Funding neutro ou negativo", grupo: () => "gatilho", peso: () => 1, regra: "✅ média de 3 dias ≤ 0 · ⚠️ ≤ 0,005% (folga de 0,002 p.p.; neutro é 0,01%)",
    porque: "Funding negativo = vendidos pagando para manter o short: pessimismo alavancado na venda, combustível para alta.",
    aval: (x, a) => { const f = x.funding; if (!f || f.erro || f.m == null) return null; return {st: faixa(f.m, 0, 0.005, 0.002, a), valor: (f.m < 0 ? "−" : "") + Math.abs(f.m).toFixed(4).replace(".", ",") + "%", detalhe: "média de 3 dias, por 8h" + (f.fonte ? " (" + f.fonte + ")" : "")}; }},
  {id: "etf", nome: "ETFs comprando por vários pregões", grupo: () => "gatilho", peso: () => 1, regra: "✅ 5 pregões positivos no total, 3+ dias de entrada e o último positivo · ⚠️ total positivo ou os 2 últimos positivos",
    porque: "Dinheiro institucional voltando de forma consistente. É um sinal atrasado (confirma a virada, raramente antecipa), por isso pesa pouco.",
    aval: (x, a) => { const e = x.etf; if (!e || e.erro) return null; if (e.status && e.status !== "ok") return {st: -1, valor: "—", detalhe: "fonte com problema agora (fora da conta)"};
      let st = e.soma > 0 && e.pos >= 3 && e.ult > 0 ? 2 : e.soma > 0 || e.ult2 ? 1 : 0; if (a === 2 && st < 2 && e.soma > 0 && e.pos >= 3) st = 2;
      return {st, valor: usdM(e.soma * 1e6) + " em 5 pregões", detalhe: e.pos + " de 5 dias de entrada · último (" + e.dt + "): " + usdM(e.ult * 1e6) + (e.pend && e.pend.length ? " · ⚠️ " + e.pend.join(", ") + " ainda não informou" : "")}; }},
  {id: "macd", nome: "MACD diário virando para cima", grupo: () => "gatilho", peso: () => 1, regra: "✅ abaixo de zero e virando (cruzou o sinal ou 2 dias subindo) · ⚠️ 1 dia subindo",
    porque: "Abaixo de zero e com o histograma subindo: a força vendedora perdendo fôlego, costuma anteceder a virada.",
    aval: (x) => { const m = x.macd; if (!m || m.erro) return null; const st = m.ab0 && (m.cruzou || (m.h < 0 && m.sub2)) ? 2 : m.ab0 && m.sub1 ? 1 : 0;
      return {st, valor: "hist. " + (m.h >= 0 ? "+" : "") + f2(m.h, 2), detalhe: "linha MACD " + (m.ab0 ? "abaixo" : "acima") + " de zero" + (m.cruzou ? " · cruzou o sinal" : m.sub2 ? " · histograma subindo há 2+ dias" : m.sub1 ? " · histograma subiu hoje" : " · histograma caindo")}; }},
  {id: "corr", nome: "Moedas saindo das corretoras", grupo: () => "gatilho", peso: () => 1, regra: "✅ saída da moeda em 7 dias · ⚠️ saída só nas últimas 24h · ? se alguma corretora grande ficou fora da leitura ou se o saldo de 7 dias está concentrado numa corretora só (custódia)",
    porque: "Gente tirando a moeda para guardar (acumulação): menos oferta à venda. Usa só a própria moeda (BTC ou ETH); stablecoins ficam à parte.",
    aval: (x) => { const c = x.corr; if (!c || c.erro) return null; if (c.fora && c.fora.length) return {st: -1, valor: usdM(c.s7) + " em 7 dias", detalhe: c.fora.join(", ") + " fora da leitura atual (dado incompleto: fora da conta até a próxima atualização)"};
      if (c.conc) return {st: -1, valor: usdM(c.s7) + " em 7 dias", detalhe: Math.round(c.conc.share) + "% do saldo numa só corretora (" + c.conc.nome + "): provável custódia, fica fora da conta"};
      return {st: c.s7 < 0 ? 2 : c.s1 < 0 ? 1 : 0, valor: usdM(c.s7) + " em 7 dias", detalhe: c.n + " corretoras, só " + c.moeda + " · 24h: " + usdM(c.s1) + (c.semF && c.semF.length ? " · sem " + c.semF.join(", ") + " (leitura instável)" : "")}; }},
  // ---------- CONTEXTO (não entra na nota) ----------
  {id: "stable", nome: "Stablecoins crescendo", grupo: () => "contexto", peso: () => 0, regra: "✅ acima de +0,5% em 7 dias · ⚠️ acima de 0% (folga de 0,1 p.p.)",
    porque: "Dinheiro novo esperando para comprar cripto. Contexto de liquidez: muda devagar e não marca o momento da virada.",
    aval: (x, a) => { const t = x.stable; if (!t || t.erro) return null; return {st: faixa(t.d7, 0.5, 0, 0.1, a, false), valor: pc(t.d7, 2) + " em 7 dias", detalhe: "oferta total " + usdM(t.total).replace("+", "")}; }}
];
// pontuação: ✅ vale o peso inteiro, ⚠️ metade; "?" fica fora do total
function pontuarFundo(out){
  const g = nome => { const it = out.filter(x => x.grupo === nome), val = it.filter(x => x.st >= 0);
    const pts = val.reduce((a, x) => a + x.peso * (x.st === 2 ? 1 : x.st === 1 ? 0.5 : 0), 0), max = val.reduce((a, x) => a + x.peso, 0);
    return {n: val.filter(x => x.st === 2).length, meio: val.filter(x => x.st === 1).length, t: val.length, sem: it.length - val.length, total: it.length, pts, max, pct: max ? pts / max : null}; };
  return {zona: g("zona"), gat: g("gatilho")};
}
// leitura pela % de pontos (com peso) da Zona e do Gatilho
const catFundo = (z, g) => (z ?? 0) >= 0.6 ? ((g ?? 0) >= 0.5 ? "fundo" : (g ?? 0) >= 0.3 ? "virando" : "barato") : (z ?? 0) >= 0.35 ? "atencao" : "longe";
function leituraFundo(zona, gat, out, calib, s){
  const cat = catFundo(zona.pct, gat.pct);
  const txt = {fundo: "barato e com a virada em andamento", virando: "barato e a virada começando — falta confirmar", barato: "barato, mas sem sinal de virada ainda",
    atencao: "ficando barato (zona de atenção)", longe: "longe da zona de fundo"}[cat];
  const falta = out.filter(x => x.grupo === "gatilho" && x.st >= 0 && x.st < 2).sort((a, b) => b.peso - a.peso || a.st - b.st).slice(0, 3).map(x => x.nome.toLowerCase());
  let hist = null;
  const cb = calib && calib.moedas && calib.moedas[MOEDAS_FUNDO[s] ? MOEDAS_FUNDO[s].nome : ""];
  if (cb && cb.faixas) { const f = cb.faixas.find(q => q.cat === cat); if (f && f.n >= 20) hist = f; }
  return {cat, txt, falta, hist};
}
function avaliarFundo(inp, s, ant = {}, calib = null){
  const pc0 = calib && calib.moedas && calib.moedas[MOEDAS_FUNDO[s] ? MOEDAS_FUNDO[s].nome : ""];
  const out = [];
  for (const it of ITENS_FUNDO) {
    let r = null; try { r = it.aval(inp, ant[it.id], s); } catch (e) { r = null; }
    const erro = inp[it.id === "ifrw" ? "ifr" : it.id === "alav" ? "oi" : it.id === "hashcap" ? "hash" : it.id];
    if (!r) r = {st: -1, valor: "—", detalhe: "fonte indisponível agora" + (erro && erro.erro ? " (" + erro.erro + ")" : "")};
    const peso = pc0 && pc0.pesos && pc0.pesos[it.id] != null ? pc0.pesos[it.id] : it.peso(s);
    out.push(Object.assign({id: it.id, nome: it.nome, grupo: it.grupo(s), peso: it.grupo(s) === "contexto" ? 0 : peso, regra: it.regra, porque: typeof it.porque === "function" ? it.porque(s) : it.porque}, r));
  }
  const {zona, gat} = pontuarFundo(out), leitura = leituraFundo(zona, gat, out, calib, s);
  const est = Object.fromEntries(out.filter(x => x.st >= 0).map(x => [x.id, x.st]));
  return {out, zona, gat, leitura, est};
}
// texto curto do placar: "Zona 5/6 ✅ · Gatilho 1/7 ✅"
const placarFundo = f => `Zona ${f.zona.n}/${f.zona.t} ✅` + (f.zona.meio ? ` (+${f.zona.meio} ⚠️)` : "") + ` · Gatilho ${f.gat.n}/${f.gat.t} ✅` + (f.gat.meio ? ` (+${f.gat.meio} ⚠️)` : "")
  + (f.zona.sem + f.gat.sem ? ` · ${f.zona.sem + f.gat.sem} sem dado` : "");
// série da acumulação (mesma conta da página e da seção 15): v30 e média de 30 dias das carteiras de 10 a 10 mil BTC
function acumUltimo(A){
  if (!A || !A.serie || A.serie.length < 70) return null;
  const ult = [], D = A.serie.map(x => x.map((v, j) => { if (j && v != null) ult[j] = v; return j ? (v != null ? v : ult[j]) : v; })).map(x => ({d: x[0], soma: x[1] + x[2] + x[3], g: x[4], c100: x[2]}));
  D.forEach((x, i) => { const a = D[i - 30]; x.v30 = a ? x.soma - a.soma : null; });
  D.forEach((x, i) => { const w = D.slice(Math.max(0, i - 29), i + 1).map(q => q.v30).filter(v => v != null); x.m30 = w.length >= 20 ? w.reduce((a, b) => a + b, 0) / w.length : null; });
  const u = D[D.length - 1], a30 = D[D.length - 31], dg = u.g - a30.g, d100 = u.c100 - a30.c100;
  return {v30: u.v30, m30: u.m30, dt: u.d.split("-").reverse().join("/"), ruido: Math.abs(dg) > 50000 && Math.sign(dg) !== Math.sign(d100), t: Date.parse(u.d)};
}
// líquido comprado a mercado (US$) a partir de velas cruas da Binance (x[7] volume em US$, x[10] parte comprada)
const liqVelas = (k, n) => { if (!Array.isArray(k) || k.length < n || !Array.isArray(k[0]) || k[k.length - 1][10] == null) return null; return k.slice(-n).reduce((a, x) => a + 2 * +x[10] - +x[7], 0); };
// deps: {fngJ, mvrvJ (pode trazer btc e eth juntos), hashS {s, fonte} — já buscados, para não repetir consultas;
//        funding(): [% por 8h] | null, fundingFonte, oi30(): [moedas por dia] | null, oiPico {d, dias, fonte}, oiFonte, flx, dem, acum, fdados,
//        dia/sem (velas {t,c} já prontas), spotFut {sp7, f7, sp1, f1, fonte} | futDia (velas cruas dos futuros 1d), contasLong (%), ant {id: st}, calib, urlBase}
async function fundo(s, deps = {}){
  const M = MOEDAS_FUNDO[s]; if (!M) return null;
  const vis = "https://data-api.binance.vision/api/v3/klines?symbol=", velas = k => k.map(x => ({t: +x[0], c: +x[4]}));
  const er = p => Promise.resolve(p).catch(e => e instanceof Error ? e : new Error(String(e)));
  const arq = (v, nome) => v !== undefined ? v : deps.urlBase ? J(deps.urlBase + nome + "?t=" + Math.floor(Date.now() / 36e5)).catch(() => null) : null;
  const [kd, kw, fund, oi, fng, flx, mvrv, hash, kb, dem, acum, fdd, calib, futD] = await Promise.all([
    deps.dia ? Promise.resolve(deps.dia) : er(J(vis + s + "&interval=1d&limit=400")), deps.sem ? Promise.resolve(deps.sem) : er(J(vis + s + "&interval=1w&limit=500")),
    er(deps.funding ? deps.funding() : null), er(deps.oi30 ? deps.oi30() : null),
    deps.fngJ !== undefined ? er(deps.fngJ) : er(J("https://api.alternative.me/fng/?limit=7")), er(deps.flx || null),
    deps.mvrvJ !== undefined ? er(deps.mvrvJ) : er(J("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=" + M.cm + "&metrics=CapMVRVCur,PriceUSD&frequency=1d&page_size=100&start_time=" + new Date(Date.now() - 20 * DIA).toISOString().slice(0, 10))),
    deps.hashS !== undefined ? er(deps.hashS) : er(hashSerie()), s !== "BTCUSDT" ? er(J(vis + "BTCUSDT&interval=1w&limit=200")) : Promise.resolve(null),
    er(arq(deps.dem, "demanda.json")), er(arq(deps.acum, "acumulacao.json")), er(arq(deps.fdados, "fundo-dados.json")), er(arq(deps.calib, "fundo-calib.json")),
    deps.spotFut || deps.dia ? Promise.resolve(deps.futDia || null) : er(deps.futDia || null)]);
  const erro = x => x instanceof Error || x == null, msg = x => ({erro: x instanceof Error ? x.message : "sem dado"});
  const vv = x => x[0] && x[0].t != null ? x.map(k => ({t: k.t, c: k.c})) : velas(x);
  const D = erro(kd) ? null : vv(kd), W = erro(kw) ? null : vv(kw), preco = D ? D[D.length - 1].c : null, agora = Date.now();
  const inp = {};
  { const pts = erro(mvrv) ? [] : (mvrv.data || []).filter(x => x.CapMVRVCur != null && (!x.asset || x.asset === M.cm));
    if (!pts.length) inp.mvrv = msg(mvrv);
    else { const u = pts[pts.length - 1], v0 = +u.CapMVRVCur, pu = +u.PriceUSD, rp = pu > 0 && v0 > 0 ? pu / v0 : null;
      inp.mvrv = {v: rp && preco ? preco / rp : v0, v0, rp: rp && preco ? rp : null, dt: new Date(u.time).toLocaleDateString("pt-BR", {timeZone: "UTC"}), velho: agora - Date.parse(u.time) > 6 * DIA}; } }
  if (W && W.length >= 200 && preco) { const m = sma(W.map(x => x.c), 200); let btcD = null;
    if (kb && !erro(kb)) { const b = velas(kb).map(x => x.c); if (b.length >= 200) btcD = (b[b.length - 1] / sma(b, 200) - 1) * 100; }
    inp.m200 = {d: (preco / m - 1) * 100, m, preco, btcD}; } else inp.m200 = msg(kw);
  inp.ifr = D && W ? {rd: rsi(D.map(x => x.c)), rw: rsi(W.map(x => x.c))} : msg(erro(kd) ? kd : kw);
  if (D) { const c = D.map(x => x.c), r = ema(c, 12), l = ema(c, 26), m = c.map((_, i) => r[i] != null && l[i] != null ? r[i] - l[i] : null).filter(x => x != null);
    const sg = ema(m, 9), h = m.map((x, i) => sg[i] == null ? null : x - sg[i]).filter(x => x != null).map((hh, i, arr) => ({h: hh, m: m[m.length - arr.length + i]})), u = h.slice(-4);
    const subindo = n => u.slice(-n - 1).every((x, i, a) => i === 0 || x.h > a[i - 1].h);
    inp.macd = {h: u[u.length - 1].h, ab0: u[u.length - 1].m < 0, cruzou: u.some((x, i) => i > 0 && u[i - 1].h < 0 && x.h >= 0) && u[u.length - 1].m < 0, sub1: subindo(1), sub2: subindo(2)}; }
  else inp.macd = msg(kd);
  inp.funding = !erro(fund) && fund.length ? {m: fund.reduce((a, x) => a + x, 0) / fund.length, fonte: deps.fundingFonte || "Binance"} : msg(fund);
  if (deps.oiPico) inp.oi = deps.oiPico; else inp.oi = !erro(oi) && oi.length ? {d: (oi[oi.length - 1] / Math.max(...oi) - 1) * 100, dias: oi.length, fonte: deps.oiFonte || "Binance"} : msg(oi);
  if (deps.contasLong != null) inp.contasLong = deps.contasLong;
  inp.medo = !erro(fng) && fng.data ? {v: +fng.data[0].value, med7: fng.data.reduce((a, x) => a + +x.value, 0) / fng.data.length} : msg(fng);
  { const e = !erro(flx) && flx[M.etf] ? flx[M.etf].dias.filter(x => x.total != null) : [];
    if (e.length < 5) inp.etf = msg(flx);
    else { const u = e.slice(-5), ul = u[u.length - 1];
      inp.etf = {soma: u.reduce((a, x) => a + x.total, 0), pos: u.filter(x => x.total > 0).length, ult: ul.total, ult2: u.slice(-2).every(x => x.total > 0), dt: ul.data.split("-").reverse().slice(0, 2).join("/"), pend: ul.pend || [], status: flx.status ? flx.status[M.etf] : "ok"}; } }
  { const sr = !erro(flx) && flx.stables ? flx.stables.serie : [];
    inp.stable = sr.length >= 8 ? {d7: (sr[sr.length - 1][1] / sr[sr.length - 8][1] - 1) * 100, total: sr[sr.length - 1][1]} : msg(flx); }
  { // corretora com leitura instável fica de fora da soma; se as de fora forem grandes (20%+ dos ativos), o item vira "?"
    const todas = !erro(flx) && flx.cex ? flx.cex.filter(c => c["d7_" + c0(M)] != null) : [], k = c0(M), inst = c => c.instavel && (c.instavel.d1 || c.instavel.d7);
    const cx = todas.filter(c => !inst(c)), foraC = todas.filter(inst), tot = todas.reduce((a, c) => a + (c.ativos || 0), 0), pf = tot ? foraC.reduce((a, c) => a + (c.ativos || 0), 0) / tot : 0;
    const cc7 = !erro(flx) && flx.cex ? concCorr(flx.cex, k, "d7") : null;
    inp.corr = cx.length ? {s7: cx.reduce((a, c) => a + c["d7_" + k], 0), s1: cx.reduce((a, c) => a + (c["d1_" + k] || 0), 0), n: cx.length, fora: pf >= 0.2 ? foraC.map(c => c.nome) : [], semF: foraC.map(c => c.nome), moeda: M.nome,
      conc: cc7 && cc7.concentrado ? {nome: cc7.top.nome, share: cc7.share} : null} : msg(flx); }
  { const h = erro(hash) ? null : hashRibbons(hash.s); inp.hash = h ? Object.assign(h, {fonte: hash.fonte}) : msg(hash); }
  { const sr = !erro(fdd) && fdd.sthSopr ? fdd.sthSopr : [];
    if (sr.length < 7) inp.sopr = msg(fdd);
    else { const u = sr.slice(-7), dt = u[u.length - 1][0]; inp.sopr = {v7: u.reduce((a, x) => a + x[1], 0) / 7, v: u[u.length - 1][1], dt: dt.split("-").reverse().join("/"), velho: agora - Date.parse(dt) > 10 * DIA}; } }
  { const sr = !erro(dem) && dem.serie ? dem.serie : [];
    if (sr.length < 10) inp.demanda = msg(dem);
    else { const u = sr[sr.length - 1], a7 = sr[sr.length - 8]; inp.demanda = {d30: u[1], d30a7: a7[1], dt: u[0].split("-").reverse().join("/"), velho: agora - Date.parse(u[0]) > 5 * DIA}; } }
  { const a = erro(acum) ? null : acumUltimo(acum); inp.acum = a ? (agora - a.t > 5 * DIA ? {erro: "dado atrasado"} : a) : msg(acum); }
  if (deps.spotFut) inp.spot = deps.spotFut;
  else { const sp7 = liqVelas(kd, 7), sp1 = liqVelas(kd, 1), f7 = liqVelas(futD, 7), f1 = liqVelas(futD, 1);
    inp.spot = sp7 != null ? {sp7, sp1, f7, f1, fonte: "Binance"} : {erro: "sem velas à vista com compra a mercado"}; }
  const r = avaliarFundo(inp, s, deps.ant || {}, erro(calib) ? null : calib);
  return Object.assign(r, {preco, inp});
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
// =====================================================================================
// ALAVANCAGEM SOMADA DAS CORRETORAS (alavancagem.json, gerado pelo GitHub com a Coinalyze):
// em vez de "open interest da Binance acima de X% dos últimos 30 dias" (que pula de 80% para 90% com 1-2% de
// mudança e volta a "lotada" horas depois de qualquer limpeza), junta 4 peças numa nota de 0 a 5:
//   tamanho (open interest em moedas ÷ oferta da moeda, comparado com 90 dias), ritmo de reconstrução depois da
//   última limpeza, alavancagem sendo montada sem o preço andar (7 dias) e funding (lado pagando caro).
// O MESMO cálculo roda no teste histórico (alav_teste.js), que mede se a nota prevê movimentos grandes.
// =====================================================================================
const ALAV_PAD = {limpeza: 0.07, cortes: [1.75, 3], folga: 0.25};
const NIVEIS_ALAV = ["limpa", "normal", "carregada", "perigosa"];
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
// serie: [{d (dia UTC), c, h, l, oiC (contratos em moedas, somado), f (funding médio % por 8h), sp (oferta)}]; i = índice de "agora"
function alavEm(serie, i, cfg = {}, antNivel = null){
  const C = Object.assign({}, ALAV_PAD, cfg), x = serie[i];
  if (!x || !x.oiC) return null;
  const raz = y => y && y.oiC ? (y.sp ? y.oiC / y.sp * 100 : y.oiC) : null, r0 = raz(x);
  const jan = serie.slice(Math.max(0, i - 89), i + 1).map(raz).filter(v => v != null);
  if (jan.length < 30) return null;
  const pctl = jan.filter(v => v <= r0).length / jan.length * 100;
  // última limpeza: a maior queda do open interest em até 5 dias, nos últimos 30 dias
  let limp = null;
  for (let k = Math.max(5, i - 30); k <= i; k++) { const y = serie[k]; if (!y.oiC) continue;
    let mx = 0; for (let j = k - 5; j < k; j++) if (serie[j] && serie[j].oiC > mx) mx = serie[j].oiC;
    const q = mx ? 1 - y.oiC / mx : 0; if (q >= C.limpeza && (!limp || q > limp.q)) limp = {q, k, d: y.d, de: mx}; }
  // depois da limpeza, o ponto mais baixo até agora é o fundo da limpeza
  if (limp) { let mn = limp.k; for (let k = limp.k; k <= i; k++) if (serie[k].oiC && serie[k].oiC < serie[mn].oiC) mn = k;
    limp.min = serie[mn].oiC; limp.dMin = serie[mn].d; limp.dias = i - mn;
    limp.recon = x.oiC / limp.min - 1; limp.frac = clamp((x.oiC - limp.min) / (limp.de - limp.min), 0, 2); }
  const a7 = serie[i - 7], oi7 = a7 && a7.oiC ? x.oiC / a7.oiC - 1 : null, px7 = a7 && a7.c ? x.c / a7.c - 1 : null;
  const fs = serie.slice(Math.max(0, i - 2), i + 1).map(y => y.f).filter(v => v != null), f3 = fs.length ? fs.reduce((a, b) => a + b, 0) / fs.length : null;
  const sP = clamp(pctl / 42.5, 0, 2);
  const sR = limp && limp.dias <= 10 ? clamp(limp.frac, 0, 1) * (limp.dias <= 5 ? 1 : 0.7) : 0;
  const sB = oi7 == null ? 0 : px7 != null && Math.abs(px7) < 0.05 ? clamp(oi7 / 0.10, 0, 1) : clamp(oi7 / 0.20, 0, 1) * 0.5;
  const sF = f3 == null ? 0 : f3 >= 0.01 ? clamp((f3 - 0.01) / 0.015, 0, 1) : f3 < 0 ? clamp(-f3 / 0.01, 0, 1) : 0;
  const nota = sP + sR + sB + sF;
  const limpaAgora = pctl <= 25 || (pctl <= 60 && limp && i - limp.k <= 7 && limp.frac < 0.34);
  let n = limpaAgora ? 0 : nota < C.cortes[0] ? 1 : nota < C.cortes[1] ? 2 : 3;
  // folga: só troca de nível quando a nota passa do corte com margem (evita trocar a cada relatório)
  const a = NIVEIS_ALAV.indexOf(antNivel);
  if (a >= 1 && n >= 1 && Math.abs(n - a) === 1 && !limpaAgora) { const corte = C.cortes[Math.min(n, a) - 1]; if (Math.abs(nota - corte) < C.folga) n = a; }
  return {nivel: NIVEIS_ALAV[n], n, nota, partes: {sP, sR, sB, sF}, pctl, razao: r0, temOferta: !!x.sp, limp, oi7, px7, f3, oiC: x.oiC, d: x.d};
}
// "lotada de quem?": funding, contas, top traders, baleias × varejo e mapa até ±5%
function ladoAlav(D, f3){
  const v = [], add = (nome, lado) => v.push({nome, lado});
  if (f3 != null) add("funding", f3 >= 0.012 ? "L" : f3 < 0 ? "S" : "");
  if (D.ls && D.ls.pct != null) add("contas", D.ls.pct >= 65 ? "L" : D.ls.pct <= 45 ? "S" : "");
  if (D.top && D.top.pct != null) add("top traders", D.top.pct >= 60 ? "L" : D.top.pct <= 45 ? "S" : "");
  if (D.bal && D.bal.media && D.bal.media.delta != null) add("baleias × varejo", D.bal.media.delta <= -5 ? "L" : D.bal.media.delta >= 5 ? "S" : "");
  if (D.mapa && D.mapa.s5 != null && D.mapa.l5 != null && D.usarMapa !== false) add("mapa ±5%", D.mapa.l5 > D.mapa.s5 * 1.3 ? "L" : D.mapa.s5 > D.mapa.l5 * 1.3 ? "S" : "");
  const nL = v.filter(x => x.lado === "L").length, nS = v.filter(x => x.lado === "S").length;
  const lado = nL >= 3 && nL - nS >= 2 ? "LONGS" : nS >= 3 && nS - nL >= 2 ? "SHORTS" : "equilibrado";
  return {lado, nL, nS, total: v.length, v};
}
// linhas do relatório; devolve também o resultado para a foto (6c) e o painel de fundo
function secaoAlav(D, A){
  const s = A && A.serie; if (!Array.isArray(s) || s.length < 40) return null;
  const serie = s.map(x => Object.assign({}, x)), hoje = Math.floor(D.agora / 864e5), preco = D.preco;
  // leitura ao vivo: soma das corretoras da 2ª fonte (mesmos contratos da Coinalyze) no lugar do dia de hoje
  let aoVivo = false;
  if (D.sf && D.sf.oi && D.sf.oi.usd && preco) { const oiC = D.sf.oi.usd / preco, u = serie[serie.length - 1];
    const novo = {d: hoje, c: preco, h: preco, l: preco, oiC, f: u.f, sp: u.sp};
    if (u.d === hoje) Object.assign(u, {c: preco, oiC}); else if (u.d === hoje - 1 || u.d < hoje) serie.push(novo); aoVivo = true; }
  const fsf = D.sf && D.sf.funding ? Object.values(D.sf.funding).filter(v => v != null && isFinite(v)).sort((a, b) => a - b) : [];
  if (fsf.length >= 3) serie[serie.length - 1].f = fsf[Math.floor(fsf.length / 2)];
  const cal = A.calib || null, r = alavEm(serie, serie.length - 1, cal && cal.cortes ? {cortes: cal.cortes} : {}, D.ant && D.ant.alavNivel);
  if (!r) return null;
  const ult = s[s.length - 1], idade = (D.agora - (A.atualizadoCZ ? A.atualizadoCZ * 1000 : ult.d * 864e5)) / 36e5;
  if (!aoVivo && idade > 36) return null;   // série velha (o GitHub não atualizou): melhor não mostrar
  const nomes = (A.corretoras || []).filter((x, i, a) => a.indexOf(x) === i).join(", ");
  const L = [], NOME = {limpa: "LIMPA", normal: "NORMAL", carregada: "CARREGADA", perigosa: "PERIGOSA"};
  const expl = {limpa: "alavancagem baixa ou recém-limpa: movimentos tendem a ser menos violentos",
    normal: "nada fora do comum", carregada: "acima do normal, mas sem os sinais de excesso juntos (sozinha, no histórico quase não muda a chance de movimento forte)",
    perigosa: "grande, montada rápido e/ou com um lado pagando caro: no histórico, cascatas de liquidação ficaram bem mais frequentes"};
  L.push(`- Alavancagem (somada: ${nomes || "corretoras da Coinalyze"}${aoVivo ? ", leitura de agora" : idade < 1 ? ", atualizada há menos de 1h" : `, leitura de ${Math.round(idade)}h atrás`}): ${NOME[r.nivel]} — nota ${f2(r.nota, 1)} de 5 → ${expl[r.nivel]}`);
  L.push(`  Tamanho: ${r.temOferta ? `${f2(r.razao, 2)}% da oferta de ${D.base} em contratos abertos` : "contratos abertos (em moedas)"} · acima de ${Math.round(r.pctl)}% dos últimos 90 dias`);
  if (r.limp) { const lp = r.limp, rap = lp.dias <= 5 && lp.frac >= 0.66 ? "reconstrução RÁPIDA (a limpeza já foi quase toda reposta)" : lp.frac >= 0.66 ? "já reposta quase toda, mas devagar" : lp.frac >= 0.34 ? "reposta em parte" : "ainda pouco reposta (efeito da limpeza continua)";
    L.push(`  Última limpeza: open interest −${f2(lp.q * 100, 1)}% até ${diaMes(lp.dMin * 864e5, "UTC")} · desde então ${pc(lp.recon * 100, 1)} em ${lp.dias} dia${lp.dias === 1 ? "" : "s"} (repôs ${Math.round(Math.min(lp.frac, 1.5) * 100)}% do que saiu) → ${rap}`); }
  else L.push(`  Última limpeza: nenhuma queda de ${Math.round(ALAV_PAD.limpeza * 100)}%+ do open interest nos últimos 30 dias → alavancagem acumulando sem ser testada`);
  if (r.oi7 != null) L.push(`  7 dias: open interest ${pc(r.oi7 * 100, 1)} com preço ${pc(r.px7 * 100, 1)} → ` + (r.oi7 >= 0.05 && Math.abs(r.px7) < 0.05 ? "alavancagem sendo montada sem o preço sair do lugar (combustível acumulando)"
    : r.oi7 >= 0.05 ? "posições novas acompanhando o movimento" : r.oi7 <= -0.05 ? "posições sendo fechadas (desalavancando)" : "sem mudança relevante"));
  if (r.f3 != null) L.push(`  Qualidade: funding ${fsf.length >= 3 ? "mediano das corretoras" : "médio"} ${f2(r.f3, 4)}% por 8h → ` + (r.f3 >= 0.02 ? "comprados pagando CARO: alavancagem direcional na compra (é a que vira cascata)"
    : r.f3 >= 0.012 ? "comprados pagando um pouco acima do normal" : r.f3 < 0 ? "vendidos pagando: alavancagem direcional na venda (combustível para short squeeze)"
    : "neutro: boa parte do open interest pode ser proteção (hedge) e arbitragem de fundos, que não vira cascata"));
  const hl = A.hl; if (Array.isArray(hl) && hl.length >= 2) { const u = hl[hl.length - 1], an = hl.filter(x => u[0] - x[0] >= 20 * 3600).pop();
    if (an && an[1]) L.push(`  Hyperliquid (DEX, fora da soma): open interest ${pc((u[1] / an[1] - 1) * 100, 1)} em ${Math.round((u[0] - an[0]) / 3600)}h`); }
  const ld = ladoAlav(D, r.f3);
  if (ld.total >= 3) L.push(`  Lotada de quem? ${ld.lado === "equilibrado" ? "EQUILIBRADO" : ld.lado} (${ld.nL} sinais de longs × ${ld.nS} de shorts em ${ld.total}: ${ld.v.map(x => `${x.nome} ${x.lado === "L" ? "long" : x.lado === "S" ? "short" : "neutro"}`).join(", ")}) → `
    + (ld.lado === "LONGS" ? "se vier cascata, quem sofre são os comprados (a queda acelera)" : ld.lado === "SHORTS" ? "se vier cascata, quem sofre são os vendidos (a alta acelera: short squeeze)" : "sem lado claramente apertado"));
  // o que o histórico diz da DIREÇÃO quando a alavancagem está alta e um lado paga funding
  const dh = cal && cal.dir && r.n >= 2 ? (r.f3 >= 0.012 ? ["comprados pagando funding alto", cal.dir.fundingAlto] : r.f3 < 0 ? ["vendidos pagando funding", cal.dir.fundingNeg] : null) : null;
  if (dh && dh[1] && dh[1].n >= 30 && dh[1].queda1 != null) L.push(`  Direção no histórico: com alavancagem carregada/perigosa e ${dh[0]}, a queda de ${cal.dirPct}% veio ANTES da alta de ${cal.dirPct}% em ${Math.round(dh[1].queda1)}% das vezes (${dh[1].n} dias)`
    + (dh[1].queda1 <= 40 ? " → na maioria das vezes o preço subiu primeiro" : dh[1].queda1 >= 60 ? " → na maioria das vezes o preço caiu primeiro" : " → sem direção clara"));
  const h = cal && cal.niveis && cal.niveis[r.nivel];
  if (h && h.n >= 30 && cal.base) L.push(`  Histórico (desde ${cal.desde}, dia a dia): com nível ${r.nivel} (${h.n} dias), o ${D.base} andou ${cal.mov}%+ para algum lado em 7 dias em ${Math.round(h.mov)}% das vezes (média ${Math.round(cal.base.mov)}%)`
    + (h.casc != null && cal.base.casc != null ? ` e teve cascata de liquidações (2× o normal) em ${Math.round(h.casc)}% (média ${Math.round(cal.base.casc)}%)` : ""));
  return {L, r, lado: ld};
}
// movimento das corretoras concentrado numa só (custódia / carteira interna) ou espalhado (investidores)?
// cx: lista de corretoras (fluxos.json), moeda "btc" | "eth", j "d1" | "d7"
function concCorr(cx, moeda, j){
  const inst = c => c.instavel && (c.instavel[j] || c.instavel.d1);
  const rows = (cx || []).filter(c => !inst(c) && c[`${j}_${moeda}_q`] != null).map(c => ({nome: c.nome, q: c[`${j}_${moeda}_q`], u: c[`${j}_${moeda}`] || 0, q7: c[`d7_${moeda}_q`], q1: c[`d1_${moeda}_q`]}));
  if (rows.length < 3) return null;
  rows.sort((a, b) => Math.abs(b.q) - Math.abs(a.q));
  const net = rows.reduce((a, x) => a + x.q, 0), netU = rows.reduce((a, x) => a + x.u, 0), bruto = rows.reduce((a, x) => a + Math.abs(x.q), 0), top = rows[0];
  const mesmo = rows.filter(x => Math.sign(x.q) === Math.sign(net) && x.q !== 0), somaMesmo = mesmo.reduce((a, x) => a + Math.abs(x.q), 0);
  const relevante = Math.abs(netU) >= 30e6;
  const concentrado = relevante && Math.sign(top.q) === Math.sign(net) && Math.abs(top.q) >= 0.7 * Math.abs(net) && Math.abs(top.q) >= 0.5 * bruto;
  const espalhado = relevante && !concentrado && mesmo.length >= 3 && somaMesmo && Math.abs(mesmo[0].q) / somaMesmo <= 0.4;
  // a maior corretora fez o caminho inverso nos dias anteriores (saiu e voltou / entrou e saiu)?
  let voltou = null;
  if (j === "d1" && concentrado && top.q7 != null && top.q1) { const antes = top.q7 - top.q1; if (Math.sign(antes) === -Math.sign(top.q1) && Math.abs(antes) >= 0.5 * Math.abs(top.q1)) voltou = {nome: top.nome, antes, q1: top.q1, q7: top.q7}; }
  return {rows, net, netU, top, share: net ? top.q / net * 100 : null, concentrado, espalhado, voltou, relevante};
}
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
  if (sf.fundo && sf.fundo.zona && x.fundoN) { const a = x.fundoN, b = sf.fundo, dif = Math.abs(a.z - b.zona.n) + Math.abs(a.g - b.gat.n);
    item(dif <= 1 ? 2 : 1, `Painel de fundo: relatório zona ${a.z}/${a.zt} · gatilho ${a.g}/${a.gt} · 2ª fonte zona ${b.zona.n}/${b.zona.t} · gatilho ${b.gat.n}/${b.gat.t}` + (dif ? " (diferença vem de funding/OI/fluxo de outras corretoras ou de dado faltando)" : "")); }
  const a = placar.filter(n => n === 2).length, b = placar.filter(n => n === 1).length, c = placar.filter(n => n === 0).length;
  L.push(`- RESULTADO: ${a} ✅ conferem · ${b} ⚠️ diferem um pouco · ${c} ❌ divergem` + (b + c ? " → trate os itens ⚠️/❌ com mais cautela na análise." : " → dados consistentes entre as fontes."));
  if (sf.fontes && sf.fontes.length) L.push(`  Fontes da conferência: ${sf.fontes.join("; ")}; Gate; Hyperliquid; Kraken.`);
  if (sf.erroCZ) L.push(`  ⚠️ A Coinalyze não respondeu desta vez (${sf.erroCZ}): funding, open interest e liquidações de Bybit/OKX/Bitget ficaram de fora (e a linha "Open interest por corretora" da 6b some). Puxe o relatório de novo em 1 a 2 minutos.`);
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
  if (vp && preco) L.push(`- Perfil de volume (30 dias, 1h): POC ${P(vp.poc)}${vp.no2 ? ` · 2º nó ${P(vp.no2)} (${Math.round(vp.no2pct)}% do volume do POC)` : ""} | topo da área de valor (VAH) ${P(vp.vah)} | fundo (VAL) ${P(vp.val)} — preço ${preco >= vp.vah ? "acima da área de valor" : preco <= vp.val ? "abaixo da área de valor" : "dentro da área de valor"}${vp.no2 ? `\n  ⚠️ Dois picos de volume quase do mesmo tamanho: o POC pode alternar entre ${P(Math.min(vp.poc, vp.no2))} e ${P(Math.max(vp.poc, vp.no2))} de um relatório para outro. Trate os dois como nós importantes; a área de valor já considera os dois (por isso não pula).` : ""}`);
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
  const statusDe = {}; let pctlAlav = null, pctlAlavUsd = null;
  let AV = null; try { AV = D.alav ? secaoAlav(D, D.alav) : null; } catch (e) { AV = null; }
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
      const faixaAlav = p => p >= 85 ? "LOTADA (risco de cascata de liquidações)" : p >= 50 ? "elevada" : "normal";
      if (AV) { L.push(...AV.L); L.push(`  Só Binance, 30 dias (leitura antiga): open interest acima de ${Math.round(pctlAlav)}% das leituras → ${faixaAlav(pctlAlav).split(" (")[0]}`); }
      else L.push(`- Alavancagem: open interest acima de ${Math.round(pctlAlav)}% das leituras dos últimos 30 dias → ${faixaAlav(pctlAlav)}`);
      const dv = D.oiD.filter(x => x.v > 0);
      if (dv.length >= 10 && D.mk) { const at = oiQ * D.mk, pico = dv.reduce((a, x) => x.v > a.v ? x : a), mn = dv.reduce((a, x) => x.v < a.v ? x : a);
        pctlAlavUsd = dv.filter(x => x.v <= at).length / dv.length * 100;
        // as duas leituras lado a lado: em moedas (quantos contratos estão abertos — é o que vira liquidação) e em dólar
        // (o que a maioria dos gráficos e posts mostra; cai junto com o preço mesmo sem ninguém fechar posição)
        L.push(`  Mesma conta em dólar: open interest acima de ${Math.round(pctlAlavUsd)}% das leituras dos últimos 30 dias → ${faixaAlav(pctlAlavUsd).split(" (")[0]} (em moedas: ${Math.round(pctlAlav)}% → ${faixaAlav(pctlAlav).split(" (")[0]})`
          + (Math.abs(pctlAlav - pctlAlavUsd) >= 30 ? (pctlAlav > pctlAlavUsd ? " → a queda do preço baixou o valor em dólar, mas o número de contratos continua alto: o risco de cascata segue o de moedas" : " → o valor em dólar subiu com o preço, mas o número de contratos não: alavancagem real menor do que parece em dólar") : " → as duas leituras concordam"));
        L.push(`  Open interest em dólar: ${us(at)} · ${pc((at / pico.v - 1) * 100, 1)} do pico de 30 dias (${us(pico.v)} em ${diaMes(pico.t, "UTC")}) · ${pc((at / mn.v - 1) * 100, 1)} da mínima de 30 dias (${us(mn.v)} em ${diaMes(mn.t, "UTC")})`
          + (at / mn.v - 1 <= 0.05 ? " → limpeza perto da do fundo do período" : " → ainda acima da limpeza do fundo do período")); } }
    else if (AV) L.push(...AV.L);
    if (D.top || D.ls) L.push(`- Top traders comprados (por tamanho de posição): ${D.top ? Math.round(D.top.pct) + "%" : "indisponível no bot"}` + (D.ls ? ` · contas compradas: ${Math.round(D.ls.pct)}%` : ""));
    if (D.oiPer && D.oiPer.length) L.push(...D.oiPer);
    L.push("");
  }
  else if (AV) { L.push("6b) ALAVANCAGEM (somada das corretoras)"); L.push(...AV.L); L.push(""); }

  // 6c. o que mudou desde o último relatório (do site ou do bot)
  const snap = {t: agora, s, preco, funding: D.funding ? D.funding.atual : null, alav: pctlAlav, alavUsd: pctlAlavUsd, top: D.top ? D.top.pct : null, contas: D.ls ? D.ls.pct : null,
    oiUsd: D.oiQ && D.mk ? D.oiQ * D.mk : null, ag1h: statusDe["1h"] || null, origem: D.origem,
    alavNivel: AV ? AV.r.nivel : null, alavNota: AV ? AV.r.nota : null, alavLado: AV ? AV.lado.lado : null};
  const ant = D.ant;
  if (ant && agora - ant.t > 3 * 6e4 && agora - ant.t < 7 * DIA) {
    L.push(`6c) O QUE MUDOU DESDE O ÚLTIMO RELATÓRIO (${dataCurta(ant.t)}${ant.origem === "bot" ? ", bot" : ant.origem === "site" ? ", site" : ""} → agora)`);
    const lin = (nome, a, b, fmt, dif) => { if (a == null || b == null) return; L.push(`- ${nome}: ${fmt(a)} → ${fmt(b)}${dif ? " (" + dif(a, b) + ")" : ""}`); };
    lin("Preço", ant.preco, snap.preco, P, (a, b) => pc((b / a - 1) * 100, 2));
    if (ant.alavNivel && snap.alavNivel) L.push(`- Alavancagem somada: ${ant.alavNivel} (nota ${f2(ant.alavNota, 1)}) → ${snap.alavNivel} (nota ${f2(snap.alavNota, 1)})${ant.alavLado && snap.alavLado && ant.alavLado !== snap.alavLado ? ` · lado apertado: ${ant.alavLado} → ${snap.alavLado}` : ""}`);
    lin("Alavancagem (percentil 30 dias)", ant.alav, snap.alav, x => Math.round(x) + "%", (a, b) => (b - a >= 0 ? "+" : "−") + Math.abs(Math.round(b - a)) + " p.p.");
    lin("Alavancagem em dólar (percentil 30 dias)", ant.alavUsd, snap.alavUsd, x => Math.round(x) + "%", (a, b) => (b - a >= 0 ? "+" : "−") + Math.abs(Math.round(b - a)) + " p.p.");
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
      { const mo = s === "ETHUSDT" ? "eth" : "btc", MO = mo.toUpperCase(), q = v => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toLocaleString("pt-BR", {maximumFractionDigits: 0});
        for (const j of ["d1", "d7"]) { const k = concCorr(cx, mo, j); if (!k) continue; const per = j === "d1" ? "24h" : "7 dias";
          L.push(`  Por corretora (${MO}, ${per}): ` + k.rows.slice(0, 6).map(x => `${x.nome} ${q(x.q)}`).join(" · ") + (k.rows.length > 6 ? ` · outras ${q(k.rows.slice(6).reduce((a, x) => a + x.q, 0))}` : ""));
          if (k.concentrado) L.push(`  ⚠️ ${Math.round(k.share)}% do saldo de ${per} numa só corretora (${k.top.nome})${k.rows.slice(1).some(x => Math.sign(x.q) === -Math.sign(k.top.q) && Math.abs(x.q) > Math.abs(k.top.q) * 0.02) ? ", com as outras no sentido contrário" : ""} → provável custódia ou carteira interna da corretora, não investidores (não dá para ver se foi uma única transferência: a fonte mostra saldos, não transações)`);
          else if (k.espalhado) L.push(`  Movimento espalhado (${k.rows.filter(x => Math.sign(x.q) === Math.sign(k.net)).length} corretoras no mesmo sentido, nenhuma com mais de 40%) → mais provável que sejam investidores ${k.net > 0 ? "depositando" : "sacando"}`);
          if (k.voltou) L.push(`  ${k.voltou.nome}: ${q(k.voltou.q1)} ${MO} em 24h, mas ${q(k.voltou.antes)} nos 6 dias antes (7 dias: ${q(k.voltou.q7)}) → ${k.voltou.q1 > 0 ? "saiu e voltou" : "entrou e saiu"}: cara de reorganização de carteiras, não de compra ou venda`); } }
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
  if (fd && fd.out && fd.zona) {
    const ic = x => x.st === 2 ? "✅" : x.st === 1 ? "⚠️" : x.st === 0 ? "✖" : "?";
    L.push(`8) PAINEL DE FUNDO: ${placarFundo(fd)} → ${fd.leitura.txt}`);
    L.push(`  Zona = "está barato?" (valor) · Gatilho = "a virada começou?" (fluxo). Pontos com peso: zona ${f2(fd.zona.pts, 1)} de ${f2(fd.zona.max, 0)} · gatilho ${f2(fd.gat.pts, 1)} de ${f2(fd.gat.max, 0)}; "?" = fonte com problema, fica fora da conta.`);
    if (fd.leitura.falta.length && fd.leitura.cat !== "longe") L.push(`  Para confirmar a virada, falta: ${fd.leitura.falta.join("; ")}.`);
    if (fd.leitura.hist) { const h = fd.leitura.hist; L.push(`  Histórico (teste desde ${h.desde}): em ${h.n} dias com essa leitura, o ${base === "ETH" ? "ETH" : "BTC"} estava mais alto 90 dias depois em ${Math.round(h.alta90)}% das vezes (mediana ${pc(h.ret90)}; pior ${pc(h.pior90)}).`); }
    for (const [g, tit] of [["zona", "Zona (está barato?)"], ["gatilho", "Gatilho (a virada começou?)"], ["contexto", "Contexto (fora da nota)"]]) {
      const it = fd.out.filter(x => x.grupo === g); if (!it.length) continue;
      L.push(tit + ":"); for (const x of it) L.push(`- ${ic(x)} ${x.nome}${x.peso > 1 ? " (peso " + x.peso + ")" : ""}: ${x.valor} (${x.detalhe})`); }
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
  const fundoN = fd && fd.zona ? {z: fd.zona.n, g: fd.gat.n, zt: fd.zona.t, gt: fd.gat.t} : null;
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

return {montar, fundo, alavEm, ladoAlav, NIVEIS_ALAV, avaliarFundo, pontuarFundo, catFundo, placarFundo, ITENS_FUNDO, acumUltimo, extras, kl, hashRibbons, leituraBaleias, P, pc, us, f2, MOEDAS_FUNDO};
})();
if (typeof window !== "undefined") window.RelCore = RelCore;
