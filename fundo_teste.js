// Teste do Painel de fundo com o histórico (roda no GitHub, .github/workflows/fundo-teste.yml).
// Reconstrói, dia a dia, a Zona e o Gatilho com o MESMO código do site e do bot (RelCore.avaliarFundo, com a folga
// das faixas), mede o que aconteceu com o preço 30/60/90 dias depois, calcula o peso de cada item pela vantagem
// sobre a média e grava fundo-calib.json (pesos + estatística por leitura), que o site e o bot leem.
// Fontes gratuitas: CoinMetrics (preço desde 2010/2015, MVRV, hashrate), alternative.me (medo desde 2018),
// data.binance.vision (velas à vista e dos futuros com compra a mercado, funding, open interest e contas compradas)
// e os arquivos do próprio LiqMap (demanda, acumulação, STH-SOPR e ETFs — estes com histórico mais curto).
"use strict";
const fs = require("fs"), vm = require("vm"), {execFileSync} = require("child_process");
vm.runInThisContext(fs.readFileSync("relatorio-core.js", "utf8") + "\n;globalThis.RelCore = RelCore;");
const R = globalThis.RelCore, DIA = 864e5;
const espera = ms => new Promise(r => setTimeout(r, ms));
async function J(url, t = 3){ for (let k = 0; k < t; k++) { try { const r = await fetch(url, {headers: {"User-Agent": "LiqMap teste"}}); if (r.ok) return r.json(); if (r.status === 404) return null; } catch (e) {} await espera(1500 * (k + 1)); } return null; }
async function zipCsv(url){ for (let k = 0; k < 3; k++) { try { const r = await fetch(url); if (r.status === 404) return null; if (!r.ok) throw 0;
  const tmp = "/tmp/z" + Math.random().toString(36).slice(2) + ".zip"; fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  const txt = execFileSync("unzip", ["-p", tmp]).toString(); fs.unlinkSync(tmp); return txt.trim().split("\n").filter(l => /^\d/.test(l)).map(l => l.split(",")); } catch (e) { await espera(1000 * (k + 1)); } } return null; }
async function emLotes(itens, n, f){ const out = []; for (let i = 0; i < itens.length; i += n) out.push(...await Promise.all(itens.slice(i, i + n).map(f))); return out; }
const ymd = t => new Date(t).toISOString().slice(0, 10), dia0 = t => Math.floor(t / DIA) * DIA;
const meses = (de, ate) => { const o = []; const d = new Date(de); d.setUTCDate(1); while (d.getTime() <= ate) { o.push(d.toISOString().slice(0, 7)); d.setUTCMonth(d.getUTCMonth() + 1); } return o; };

async function cm(ativo, metricas, desde){
  let url = `https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=${ativo}&metrics=${metricas}&frequency=1d&page_size=10000&start_time=${desde}`, out = [];
  while (url) { const j = await J(url); if (!j) break; out = out.concat(j.data || []); url = j.next_page_url; }
  return out;
}
async function binanceVision(tipo, simb, desde){
  // tipo: "spot/monthly/klines/{S}/1d", "futures/um/monthly/klines/{S}/1d", "futures/um/monthly/fundingRate/{S}"
  const ms = meses(desde, Date.now() - 32 * DIA), base = "https://data.binance.vision/data/" + tipo.replace("{S}", simb) + "/";
  const nome = m => tipo.includes("fundingRate") ? `${simb}-fundingRate-${m}.zip` : `${simb}-1d-${m}.zip`;
  const lotes = await emLotes(ms, 8, m => zipCsv(base + nome(m)));
  let linhas = lotes.filter(Boolean).flat();
  // mês corrente: diário (últimos ~32 dias)
  if (!tipo.includes("fundingRate")) { const dd = []; for (let t = dia0(Date.now() - 32 * DIA); t < dia0(Date.now()); t += DIA) dd.push(ymd(t));
    const b2 = "https://data.binance.vision/data/" + tipo.replace("monthly", "daily").replace("{S}", simb) + "/";
    const ds = await emLotes(dd, 8, d => zipCsv(b2 + `${simb}-1d-${d}.zip`)); linhas = linhas.concat(ds.filter(Boolean).flat()); }
  return linhas;
}
async function metricas(simb, desde){
  const dd = []; for (let t = dia0(Math.max(desde, Date.parse("2021-12-01"))); t < dia0(Date.now()); t += DIA) dd.push(ymd(t));
  const base = `https://data.binance.vision/data/futures/um/daily/metrics/${simb}/`;
  const res = await emLotes(dd, 16, async d => { const l = await zipCsv(base + `${simb}-metrics-${d}.zip`); if (!l || !l.length) return null;
    const u = l[l.length - 1]; return [d, +u[2], +u[6] || null]; });   // create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,...
  return res.filter(Boolean);
}

function serieMapa(arr){ const m = new Map(); for (const [d, v] of arr) if (v != null && isFinite(v)) m.set(d, v); return m; }
const ret = (px, d, n) => { const a = px.get(d), b = px.get(ymd(Date.parse(d) + n * DIA)); return a && b ? (b / a - 1) * 100 : null; };

async function testar(moeda){
  const s = moeda + "USDT", cmA = moeda.toLowerCase(), ehBTC = moeda === "BTC";
  console.log("==", moeda, "baixando dados…");
  const precoCM = await cm(cmA, "PriceUSD,CapMVRVCur" + (ehBTC ? ",HashRate" : ""), ehBTC ? "2013-01-01" : "2015-08-08");
  const px = serieMapa(precoCM.map(x => [x.time.slice(0, 10), +x.PriceUSD])), mv = serieMapa(precoCM.map(x => [x.time.slice(0, 10), x.CapMVRVCur != null ? +x.CapMVRVCur : null]));
  const hashS = ehBTC ? precoCM.filter(x => x.HashRate != null).map(x => [Date.parse(x.time), +x.HashRate / 1e6]) : null;   // TH/s → EH/s
  const btcPx = ehBTC ? px : serieMapa((await cm("btc", "PriceUSD", "2013-01-01")).map(x => [x.time.slice(0, 10), +x.PriceUSD]));
  const fg = serieMapa(((await J("https://api.alternative.me/fng/?limit=0")) || {data: []}).data.map(x => [ymd(+x.timestamp * 1000), +x.value]));
  const spotK = await binanceVision("spot/monthly/klines/{S}/1d", s, Date.parse("2017-08-01"));
  const futK = await binanceVision("futures/um/monthly/klines/{S}/1d", s, Date.parse("2019-09-01"));
  const fund = await binanceVision("futures/um/monthly/fundingRate/{S}", s, Date.parse("2019-09-01"));
  const met = await metricas(s, Date.parse("2021-12-01"));
  const tms = v => { v = +v; return v > 1e14 ? Math.floor(v / 1000) : v; };   // a Binance passou a usar microssegundos em 2025
  const liqDia = k => serieMapa(k.map(x => [ymd(tms(x[0])), 2 * +x[10] - +x[7]]));
  const spN = liqDia(spotK), fuN = liqDia(futK);
  const fundD = new Map(); for (const x of fund) { const d = ymd(tms(x[0])); if (!fundD.has(d)) fundD.set(d, []); fundD.get(d).push(+x[2] * 100); }
  const oiM = serieMapa(met.map(x => [x[0], x[1]])), lsM = serieMapa(met.map(x => [x[0], x[2] ? x[2] / (1 + x[2]) * 100 : null]));
  console.log(moeda, "preço", px.size, "MVRV", mv.size, "medo", fg.size, "velas à vista", spN.size, "futuros", fuN.size, "funding", fundD.size, "OI", oiM.size);
  const site = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return null; } };
  const dem = site("demanda.json"), acum = site("acumulacao.json"), fdd = site("fundo-dados.json"), flx = site("fluxos.json");
  const demM = dem ? dem.serie.map(x => [x[0], x[1]]) : [], soprA = fdd && fdd.sthSopr || [], etfD = flx && flx[ehBTC ? "etfBtc" : "etfEth"] ? flx[ehBTC ? "etfBtc" : "etfEth"].dias.filter(x => x.total != null) : [];
  const dias = [...px.keys()].sort().filter(d => d >= "2018-02-01" && Date.parse(d) <= Date.now() - 2 * DIA);
  const todasDatas = [...px.keys()].sort(), pos = new Map(todasDatas.map((d, i) => [d, i])), fech = todasDatas.map(d => px.get(d)), fechB = [...btcPx.keys()].sort();
  let ant = {}; const linhas = [];
  for (const d of dias) {
    const i = pos.get(d), t = Date.parse(d), inp = {};
    const c = fech.slice(Math.max(0, i - 399), i + 1), sem = []; for (let j = i; j >= 0 && sem.length < 500; j -= 7) sem.unshift(fech[j]);
    const p = fech[i];
    if (mv.has(d)) { const v = mv.get(d); inp.mvrv = {v, v0: v, rp: null, dt: d, velho: false}; }
    if (sem.length >= 200) { const m200 = sem.slice(-200).reduce((a, x) => a + x, 0) / 200; let btcD = null;
      if (!ehBTC) { const sb = []; const ib = fechB.indexOf(d); for (let j = ib; j >= 0 && sb.length < 200; j -= 7) sb.unshift(btcPx.get(fechB[j])); if (sb.length >= 200) btcD = (sb[sb.length - 1] / (sb.reduce((a, x) => a + x, 0) / 200) - 1) * 100; }
      inp.m200 = {d: (p / m200 - 1) * 100, m: m200, preco: p, btcD}; }
    if (c.length >= 30 && sem.length >= 30) inp.ifr = {rd: R.kl ? rsiL(c) : null, rw: rsiL(sem)};
    if (fg.has(d)) { const w = []; for (let k = 0; k < 7; k++) { const v = fg.get(ymd(t - k * DIA)); if (v != null) w.push(v); } inp.medo = {v: fg.get(d), med7: w.reduce((a, x) => a + x, 0) / w.length}; }
    if (hashS) { const h = hashS.filter(x => x[0] <= t && x[0] > t - 200 * DIA); if (h.length >= 90) { const r = R.hashRibbons(h); if (r) inp.hash = r; } }
    if (ehBTC) { const sr = soprA.filter(x => x[0] <= d).slice(-7); if (sr.length === 7 && Date.parse(sr[6][0]) > t - 3 * DIA) inp.sopr = {v7: sr.reduce((a, x) => a + x[1], 0) / 7, v: sr[6][1], dt: sr[6][0], velho: false};
      const dj = demM.findIndex(x => x[0] === d); if (dj >= 7) inp.demanda = {d30: demM[dj][1], d30a7: demM[dj - 7][1], dt: d, velho: false};
      if (acum) { const sa = {serie: acum.serie.filter(x => x[0] <= d)}; if (sa.serie.length && sa.serie[sa.serie.length - 1][0] === d) { const a = R.acumUltimo(sa); if (a) inp.acum = a; } } }
    { const s7 = [], f7 = []; for (let k = 0; k < 7; k++) { const dd = ymd(t - k * DIA); s7.push(spN.get(dd)); f7.push(fuN.get(dd)); }
      if (s7.every(v => v != null)) inp.spot = {sp7: s7.reduce((a, x) => a + x, 0), sp1: s7[0], f7: f7.every(v => v != null) ? f7.reduce((a, x) => a + x, 0) : null, f1: f7[0] ?? null}; }
    { const fs3 = []; for (let k = 0; k < 3; k++) { const v = fundD.get(ymd(t - k * DIA)); if (v) fs3.push(...v); } if (fs3.length >= 6) inp.funding = {m: fs3.reduce((a, x) => a + x, 0) / fs3.length}; }
    { const w = []; for (let k = 0; k < 30; k++) { const v = oiM.get(ymd(t - k * DIA)); if (v != null) w.push(v); } if (w.length >= 25 && oiM.has(d)) inp.oi = {d: (oiM.get(d) / Math.max(...w) - 1) * 100, dias: w.length}; if (lsM.has(d)) inp.contasLong = lsM.get(d); }
    { const e = etfD.filter(x => x.data <= d).slice(-5); if (e.length === 5 && Date.parse(e[4].data) > t - 5 * DIA) { const u = e[4]; inp.etf = {soma: e.reduce((a, x) => a + x.total, 0), pos: e.filter(x => x.total > 0).length, ult: u.total, ult2: e.slice(-2).every(x => x.total > 0), dt: u.data, pend: [], status: "ok"}; } }
    if (c.length >= 60) inp.macd = macdL(c);
    const r = R.avaliarFundo(inp, s, ant, null); ant = Object.assign({}, ant, r.est);
    linhas.push({d, z: r.zona.pct, g: r.gat.pct, zn: r.zona.n, gn: r.gat.n, cat: r.leitura.cat, st: Object.fromEntries(r.out.map(x => [x.id, x.st])), r30: ret(px, d, 30), r60: ret(px, d, 60), r90: ret(px, d, 90)});
  }
  return {linhas, inicio: dias[0]};
}
// IFR e MACD iguais aos do core (cópias simples para o teste)
function rsiL(c, n = 14){ if (c.length <= n) return null; let g = 0, p = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], a = Math.max(d, 0), b = Math.max(-d, 0);
  if (i <= n) { g += a / n; p += b / n; } else { g = (g * (n - 1) + a) / n; p = (p * (n - 1) + b) / n; } } return p === 0 ? 100 : 100 - 100 / (1 + g / p); }
function emaL(a, n){ const k = 2 / (n + 1), out = []; let e = null, s = 0; a.forEach((x, i) => { if (i < n) { s += x; if (i === n - 1) e = s / n; } else e = x * k + e * (1 - k); out.push(e); }); return out; }
function macdL(c){ const r = emaL(c, 12), l = emaL(c, 26), m = c.map((_, i) => r[i] != null && l[i] != null ? r[i] - l[i] : null).filter(x => x != null);
  const sg = emaL(m, 9), h = m.map((x, i) => sg[i] == null ? null : x - sg[i]).filter(x => x != null).map((hh, i, arr) => ({h: hh, m: m[m.length - arr.length + i]})), u = h.slice(-4);
  const sub = n => u.slice(-n - 1).every((x, i, a) => i === 0 || x.h > a[i - 1].h);
  return {h: u[u.length - 1].h, ab0: u[u.length - 1].m < 0, cruzou: u.some((x, i) => i > 0 && u[i - 1].h < 0 && x.h >= 0) && u[u.length - 1].m < 0, sub1: sub(1), sub2: sub(2)}; }

const med = a => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
const episodios = (ls, f) => { let n = 0, dentro = false, ult = null; for (const x of ls) { const ok = f(x); if (ok && (!dentro || (ult && Date.parse(x.d) - Date.parse(ult) > 30 * DIA))) n++; if (ok) ult = x.d; dentro = ok; } return n; };
function estat(ls, f, k = "r90"){ const a = ls.filter(x => x[k] != null && f(x)); if (!a.length) return {n: 0};
  return {n: a.length, episodios: episodios(ls.filter(x => x[k] != null), f), alta: a.filter(x => x[k] > 0).length / a.length * 100, ret: med(a.map(x => x[k])), pior: Math.min(...a.map(x => x[k]))}; }

(async () => {
  const saida = {gerado: new Date().toISOString(), metodo: "dia a dia desde fev/2018 com o mesmo código do painel (RelCore.avaliarFundo) e a folga das faixas; 'alta90' = % dos dias em que o preço estava mais alto 90 dias depois", moedas: {}};
  for (const moeda of ["BTC", "ETH"]) {
    const {linhas, inicio} = await testar(moeda), base = estat(linhas, () => true);
    const ids = R.ITENS_FUNDO.map(x => x.id), pesos = {}, itens = {};
    for (const id of ids) {
      const it = R.ITENS_FUNDO.find(x => x.id === id), grupo = it.grupo(moeda + "USDT"); if (grupo === "contexto") continue;
      const val = linhas.filter(x => x.st[id] >= 0), ok = estat(val, x => x.st[id] === 2), nao = estat(val, x => x.st[id] === 0), b = estat(val, () => true);
      itens[id] = {grupo, diasComDado: val.length, desde: val.length ? val[0].d : null, ok, nao, base: b};
      // peso pela vantagem do ✅ sobre a média do próprio período com dado (pontos percentuais de "mais alto em 90 dias")
      if (ok.n >= 60 && ok.episodios >= 3 && val.length >= 730) { const v = ok.alta - b.alta; pesos[id] = v >= 20 ? 3 : v >= 10 ? 2 : v >= 0 ? 1 : 0.5; itens[id].vantagem = v; }
      else itens[id].semAmostra = true;   // menos de 2 anos de dado ou poucos ✅: fica com o peso padrão
    }
    // reavalia com os pesos calibrados para a estatística por leitura
    const calib = {moedas: {[moeda]: {pesos}}};
    const {linhas: l2} = await reavaliar(moeda, linhas, calib);
    const faixas = ["fundo", "virando", "barato", "atencao", "longe"].map(cat => Object.assign({cat, desde: inicio.split("-").reverse().slice(1).join("/")}, (() => { const e = estat(l2, x => x.cat === cat); return {n: e.n, episodios: e.episodios, alta90: e.alta, ret90: e.ret, pior90: e.pior}; })()));
    const grade = []; for (const zm of [0.35, 0.6, 0.8]) for (const gm of [0, 0.3, 0.5, 0.7]) { const e = estat(l2, x => x.z >= zm && x.g >= gm); grade.push({zonaMin: zm, gatMin: gm, n: e.n, episodios: e.episodios, alta90: e.alta, ret90: e.ret, pior90: e.pior}); }
    saida.moedas[moeda] = {desde: inicio, base90: base, pesos, itens, faixas, grade, hoje: l2[l2.length - 1] && {d: l2[l2.length - 1].d, cat: l2[l2.length - 1].cat, z: l2[l2.length - 1].z, g: l2[l2.length - 1].g, st: l2[l2.length - 1].st}};
    console.log(moeda, "base: mais alto em 90 dias em", base.alta.toFixed(1) + "% dos dias");
    for (const [id, x] of Object.entries(itens)) console.log("  ", id.padEnd(8), x.grupo.padEnd(8), "dias c/ dado", x.diasComDado, "✅", x.ok.n, "ep", x.ok.episodios, "alta90 ✅", x.ok.alta != null ? x.ok.alta.toFixed(0) + "%" : "—", "× média", x.base.alta != null ? x.base.alta.toFixed(0) + "%" : "—", "→ peso", pesos[id] ?? "(padrão)");
    for (const f of faixas) console.log("   leitura", f.cat.padEnd(8), "dias", f.n, "episódios", f.episodios, "alta90", f.alta90 != null ? f.alta90.toFixed(0) + "%" : "—", "mediana", f.ret90 != null ? f.ret90.toFixed(1) + "%" : "—", "pior", f.pior90 != null ? f.pior90.toFixed(1) + "%" : "—");
    fs.writeFileSync(`/tmp/fundo-${moeda}.json`, JSON.stringify(l2));
  }
  saida.naoTestados = ["corr (moedas nas corretoras: sem histórico gratuito)", "stable (contexto)"];
  fs.writeFileSync("fundo-calib.json", JSON.stringify(saida));
  console.log("fundo-calib.json salvo");
})();
async function reavaliar(moeda, linhas, calib){
  // refaz a pontuação de cada dia com os pesos novos, usando os estados (st) já calculados
  const s = moeda + "USDT";
  return {linhas: linhas.map(x => { const out = R.ITENS_FUNDO.map(it => ({id: it.id, nome: it.nome, grupo: it.grupo(s), st: x.st[it.id], peso: it.grupo(s) === "contexto" ? 0 : (calib.moedas[moeda].pesos[it.id] ?? it.peso(s))}));
    const {zona, gat} = R.pontuarFundo(out), z = zona.pct ?? 0, g = gat.pct ?? 0, cat = R.catFundo(z, g);
    return Object.assign({}, x, {z, g, cat}); })};
}
