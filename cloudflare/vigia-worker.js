// LiqMap — vigia de alertas 24h (Cloudflare Workers)
//
// Roda a cada minuto (Cron Trigger "* * * * *"). Lê os desenhos com alerta ligado no Gist de
// sincronização do LiqMap, confere os candles de 1 minuto mais recentes e, se o preço tocou o
// nível, avisa o celular pelo ntfy e desliga o alerta no Gist.
// Também confere as carteiras da Hyperliquid rastreadas no site (página Carteiras, com 🔔 ligado) e
// avisa quando abrem, aumentam, reduzem, fecham ou viram uma posição.
//
// Avisa ainda os eventos econômicos dos EUA (eventos.json do repositório): na véspera às 20h, 30 min antes
// e o resultado, conforme as opções do site (Ajustes → Alertas no celular). Versão 5.
//
// Configuração no painel do Cloudflare (Settings → Variables and Secrets):
//   GIST_TOKEN  (Secret)  token do GitHub só com a permissão "gist" (o mesmo da sincronização)
//   GIST_ID     (Text, opcional) id do Gist; sem ele o vigia procura o Gist sozinho a cada execução
//
// Preço: candles de 1 min do mercado à vista. Tenta Binance (data-api.binance.vision); se a Binance
// recusar o servidor do Cloudflare, usa Coinbase e depois Hyperliquid. A diferença entre elas e o
// futuro da Binance costuma ser de poucos centésimos de %.

const ARQ_SYNC = "liqmap-sync.json";
const ARQ_VIGIA = "liqmap-vigia.json";
const ARQ_CART = "liqmap-carteiras-vigia.json";   // última posição vista de cada carteira rastreada
const MUDA_PCT = 0.10, MUDA_USD = 25000;          // "aumentou/reduziu": pelo menos 10% e US$ 25 mil
const JANELA_MAX = 60;  // olha no máximo 60 min para trás (cobre execuções atrasadas ou falhas)
const ARQ_EV = "liqmap-eventos-avisados.json";    // avisos de eventos já enviados (compartilhado com o vigia do GitHub)
const URL_EVENTOS = "https://raw.githubusercontent.com/GeffMB/liqmap/main/eventos.json";

// ---------- validade das chaves e tokens ----------
// Uma vez por dia: tokens do GitHub informam a data de vencimento no cabeçalho "github-authentication-token-expiration";
// as chaves da Coinalyze e da Anthropic não vencem por data, então só confere se ainda são aceitas.
// Avisa o dono no Telegram 30, 14 e 7 dias antes e todos os dias da última semana; e na hora, se alguma for recusada.
const COMO_RENOVAR = {
  GIST_TOKEN: "Crie um token novo só com permissão de gist (github.com/settings/tokens) e troque em 3 lugares: Cloudflare (liqmap-vigia → Settings → Variables and Secrets → GIST_TOKEN → Deploy), GitHub (repositório liqmap → Settings → Secrets and variables → Actions → GIST_TOKEN) e no site (Ajustes → Sincronização, em cada aparelho).",
  GH_ACTIONS_TOKEN: "Crie um token novo em github.com/settings/personal-access-tokens/new (só o repositório liqmap, Actions: Read and write) e troque o segredo GH_ACTIONS_TOKEN na Cloudflare (liqmap-vigia → Settings → Variables and Secrets → Deploy). Confira em /rodar: \"token ok\".",
  COINALYZE_KEY: "Gere uma chave nova em coinalyze.net (conta → API) e troque o segredo COINALYZE_KEY na Cloudflare.",
  ANTHROPIC_API_KEY: "Gere uma chave nova em console.anthropic.com → API Keys e troque o segredo ANTHROPIC_API_KEY na Cloudflare."
};
async function validadeChaves(env){
  const r = {};
  for (const nome of ["GIST_TOKEN", "GH_ACTIONS_TOKEN"]) {
    const tok = env[nome]; if (!tok) { r[nome] = {estado: "não configurado"}; continue; }
    try {
      const res = await fetch("https://api.github.com/rate_limit", {headers: {"Authorization": "Bearer " + tok, "Accept": "application/vnd.github+json", "User-Agent": "liqmap-vigia"}});
      if (res.status === 401) { r[nome] = {estado: "recusado (vencido ou apagado)", dias: -1}; continue; }
      const exp = res.headers.get("github-authentication-token-expiration");
      if (!exp) { r[nome] = {estado: "sem data de vencimento"}; continue; }
      const t = Date.parse(exp.replace(" UTC", "Z").replace(" ", "T"));
      if (!isFinite(t)) { r[nome] = {estado: "vence em " + exp}; continue; }
      const dias = Math.floor((t - Date.now()) / 864e5);
      r[nome] = {estado: "vence em " + new Date(t).toISOString().slice(0, 10).split("-").reverse().join("/") + " (" + dias + " dias)", dias};
    } catch (e) { r[nome] = {estado: "não consegui conferir (" + e.message + ")"}; }
  }
  if (env.COINALYZE_KEY) try {
    const res = await fetch("https://api.coinalyze.net/v1/exchanges", {headers: {"api_key": env.COINALYZE_KEY}});
    r.COINALYZE_KEY = res.status === 401 || res.status === 403 ? {estado: "recusada", dias: -1} : {estado: "aceita (não vence por data)"};
  } catch (e) { r.COINALYZE_KEY = {estado: "não consegui conferir"}; }
  if (env.ANTHROPIC_API_KEY) try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {headers: {"x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01"}});
    r.ANTHROPIC_API_KEY = res.status === 401 || res.status === 403 ? {estado: "recusada", dias: -1} : {estado: "aceita (não vence por data)"};
  } catch (e) { r.ANTHROPIC_API_KEY = {estado: "não consegui conferir"}; }
  return r;
}
function textoChaves(v){
  const linhas = [];
  for (const [n, x] of Object.entries(v)) {
    if (x.dias == null || !(x.dias < 0 || x.dias <= 7 || x.dias === 14 || x.dias === 30)) continue;
    linhas.push((x.dias < 0 ? "❌ " : "⏳ ") + n + ": " + x.estado + "\n   Como renovar: " + COMO_RENOVAR[n]);
  }
  return linhas.length ? "🔑 Chaves do LiqMap precisando de atenção:\n\n" + linhas.join("\n\n") + "\n\nSem isso, partes do site/bot param de atualizar." : null;
}

// ---------- disparo dos robôs do GitHub ----------
// O agendamento do próprio GitHub Actions pula execuções quando os servidores estão cheios (chegou a ficar 20 h sem
// rodar). O Worker roda todo minuto sem falhar, então ele dispara os robôs no horário certo. Precisa do segredo
// GH_ACTIONS_TOKEN (token do GitHub só com "Actions: leitura e escrita" no repositório liqmap).
const REPO_GH = "GeffMB/liqmap";
const ROBOS_GH = [["fluxos.yml", 120, 41], ["eventos.yml", 180, 23], ["relatorio.yml", 60, 5]];   // [arquivo, a cada N minutos, minuto de partida] (UTC)
const ghCab = env => ({"Authorization": "Bearer " + env.GH_ACTIONS_TOKEN, "Accept": "application/vnd.github+json", "User-Agent": "liqmap-vigia", "Content-Type": "application/json"});
async function dispararRobos(env, quando){
  if (!env.GH_ACTIONS_TOKEN) return [];
  const m = quando.getUTCHours() * 60 + quando.getUTCMinutes(), feitos = [];
  for (const [arq, cada, ini] of ROBOS_GH) {
    if (((m - ini) % cada + cada) % cada !== 0) continue;
    const r = await fetch(`https://api.github.com/repos/${REPO_GH}/actions/workflows/${arq}/dispatches`, {method: "POST", headers: ghCab(env), body: JSON.stringify({ref: "main"})});
    feitos.push(arq + " " + r.status); console.log("robô", arq, r.status);
  }
  return feitos;
}
async function conferirTokenGH(env){
  if (!env.GH_ACTIONS_TOKEN) return "sem token (configure o segredo GH_ACTIONS_TOKEN)";
  try { const r = await fetch(`https://api.github.com/repos/${REPO_GH}/actions/workflows/fluxos.yml`, {headers: ghCab(env)}); return r.ok ? "token ok" : "token recusado (" + r.status + ")"; }
  catch (e) { return "erro: " + e.message; }
}

// Limite do plano grátis do Cloudflare: no máximo 50 consultas externas por mensagem do Telegram. O relatório
// completo passou disso e a resposta nem chegava a ser enviada. Aqui, durante uma mensagem do bot: consultas
// repetidas (mesmo endereço) são feitas uma vez só, e perto do limite as consultas opcionais são puladas
// (a seção fica com "—"), guardando espaço para o envio da resposta no Telegram.
const fetchOriginal = globalThis.fetch;
let ORC = null;
// Dados que mudam devagar ficam guardados entre uma mensagem e outra (não gastam consulta): na memória do Worker
// e, para quando o Cloudflare reinicia o Worker (memória vazia), num Gist só do bot (liqmap-bot-guarda.json):
// 1 consulta lê tudo de volta no lugar de ~15.
const GUARDA = new Map(), ARQ_GUARDA = "liqmap-bot-guarda.json";
let GID_GUARDA = null, GUARDA_LIDA = false, GUARDA_NOVO = false;
function tempoGuarda(u){
  if (/geffmb\.github\.io\/liqmap\/fluxos/.test(u)) return 20 * 60e3;
  if (/geffmb\.github\.io|raw\.githubusercontent\.com/.test(u)) return 3 * 36e5;
  if (/coinmetrics|mempool\.space|blockchain\.info/.test(u)) return 6 * 36e5;
  if (/alternative\.me/.test(u)) return 2 * 36e5;
  if (/bar=1Mutc/.test(u)) return 12 * 36e5;
  if (/kraken\.com.*interval=(10080|21600)|bar=1Wutc|interval=1[wM]&/.test(u)) return 30 * 60e3;
  if (/kraken\.com.*interval=1440/.test(u)) return 2 * 60e3;   // a conferência usa o último fechamento como "preço Kraken": não pode ficar velho
  if (/bar=1Dutc|interval=1d&/.test(u)) return 10 * 60e3;
  // velas e estatísticas de 1h da Gate (mapa de liquidações): mudam a cada hora; guardar 10 min evita falhar quando a Gate recusa o servidor
  if (/api\.gateio\.ws\/api\/v4\/futures\/usdt\/(candlesticks|contract_stats)\?.*interval=1h/.test(u)) return 10 * 60e3;
  if (/coinalyze\.net\/v1\/(exchanges|future-markets)/.test(u)) return 0;   // a lista de contratos fica em MEMO_CZ
  return 0;
}
async function lerGuarda(env){
  if (GUARDA_LIDA || !GID_GUARDA) { GUARDA_LIDA = true; return; }
  GUARDA_LIDA = true;
  try { const g = await gh(env, "/gists/" + GID_GUARDA), f = g.files && g.files[ARQ_GUARDA];
    if (!f || f.truncated) return;
    const d = JSON.parse(f.content), ag = Date.now();
    for (const [k, v] of Object.entries(d.itens || {})) if (v.ate > ag && !GUARDA.has(k)) GUARDA.set(k, v);
    if (d.cz && d.cz.m && ag - d.cz.t < 12 * 36e5 && !MEMO_CZ.m) { MEMO_CZ.t = d.cz.t; MEMO_CZ.m = d.cz.m; }
    for (const [c, r] of Object.entries(d.rels || {})) if (!ULT_REL[c] || ULT_REL[c].t < r.t) ULT_REL[c] = r;
  } catch (e) { console.log("guarda: leitura", e.message); }
}
async function salvarGuarda(env){
  if (!GUARDA_NOVO || (!GID_GUARDA && env.GIST_ID)) return;   // com GIST_ID fixo a lista de Gists não é lida: não cria outro
  const ag = Date.now(), itens = {}; let tam = 0;
  for (const [k, v] of [...GUARDA.entries()].sort((a, b) => a[1].corpo.length - b[1].corpo.length)) {
    // o GitHub corta arquivo de Gist acima de ~1 MB na leitura: conta o tamanho já em JSON (aspas escapadas) e para em 650 KB
    const t = JSON.stringify(v).length + k.length; if (v.ate <= ag || tam + t > 650e3) continue; itens[k] = v; tam += t; }
  const rels = Object.fromEntries(Object.entries(ULT_REL).filter(([, r]) => ag - r.t < 24 * 36e5));
  const files = {[ARQ_GUARDA]: {content: JSON.stringify({salvo: ag, itens, cz: MEMO_CZ.m ? MEMO_CZ : null, rels})}};
  try {
    if (GID_GUARDA) await gh(env, "/gists/" + GID_GUARDA, {method: "PATCH", body: {files}});
    else { const g = await gh(env, "/gists", {method: "POST", body: {description: "LiqMap bot: dados guardados (pode apagar; o bot recria)", public: false, files}}); GID_GUARDA = g.id; }
    GUARDA_NOVO = false;
  } catch (e) { console.log("guarda: gravação", e.message); }
}
function fetchOrc(url, op){
  let u = String(url instanceof Request ? url.url : url);
  if (u.includes("api.blockchain.info")) { u = u.replace("&cors=true", ""); url = u; }   // mesma consulta escrita de 2 jeitos
  const tg = u.includes("api.telegram.org"), gh = u.includes("api.github.com");
  const metodo = (op && op.method) || "GET", corpo = op && typeof op.body === "string" ? op.body : op && op.body ? null : "";
  const k = !tg && !gh && corpo !== null && (metodo === "GET" || u.includes("hyperliquid")) ? metodo + " " + u + " " + corpo : null;
  if (k && ORC.memo.has(k)) return ORC.memo.get(k).then(r => r.clone());
  const ttl = k && metodo === "GET" ? tempoGuarda(u) : 0, g = ttl && GUARDA.get(k);
  if (g && g.ate > Date.now()) { const pr = Promise.resolve(new Response(g.corpo, {status: 200, headers: {"content-type": g.tipo}})); ORC.memo.set(k, pr); return pr.then(r => r.clone()); }
  if (!tg && !ORC.livre && ORC.n >= ORC.max) { ORC.pulados++; return Promise.resolve(new Response("{}", {status: 503, statusText: "limite de consultas do Cloudflare"})); }
  ORC.n++;
  const p = fetchOriginal(url, op);
  if (k) { ORC.memo.set(k, p); p.catch(() => ORC && ORC.memo.delete(k));
    if (ttl) p.then(async r => { if (r.ok) { if (GUARDA.size > 60) GUARDA.clear(); GUARDA.set(k, {ate: Date.now() + ttl, corpo: await r.clone().text(), tipo: r.headers.get("content-type") || "application/json"}); GUARDA_NOVO = true; } }).catch(() => {});
    return p.then(r => r.clone()); }
  return p;
}
// Respostas que o robô do GitHub já buscou para o relatório público (a Binance à vista bloqueia o Cloudflare e o limite
// de consultas não dá para tudo): valem só durante a montagem desse relatório. Chave = "GET url" ou "POST url corpo".
let PRE = null;
const PRE_OK = /^(GET https:\/\/data-api\.binance\.vision\/api\/v3\/|GET https:\/\/api\.gateio\.ws\/api\/v4\/futures\/usdt\/|POST https:\/\/api\.hyperliquid\.xyz\/info )/;
const lerPre = pre => new Map(Object.entries(pre && typeof pre === "object" ? pre : {}).filter(([k, v]) => PRE_OK.test(k) && typeof v === "string"));
function doPre(url, op){
  if (url instanceof Request || (op && op.body && typeof op.body !== "string")) return null;
  const v = PRE.get(((op && op.method) || "GET") + " " + url + (op && op.body ? " " + op.body : ""));
  return v === undefined ? null : new Response(v, {headers: {"content-type": "application/json"}});
}
globalThis.fetch = (url, op) => {
  const pronto = PRE && doPre(url, op); if (pronto) return Promise.resolve(pronto);
  if (!ORC) return fetchOriginal(url, op);
  const u = String(url instanceof Request ? url.url : url);
  if (u.startsWith("https://data-api.binance.vision/api/v3/")) return viaBinance(url, op, u);
  return fetchOrc(url, op);
};
// A Binance à vista às vezes bloqueia o servidor do Cloudflare (403). Nesse caso as mesmas consultas são
// respondidas no formato da Binance com dados da OKX e da Kraken (velas, preço e livro de ofertas), e a Binance
// não é tentada de novo por 15 min (cada tentativa gasta uma das 50 consultas).
let BN_BLOQ_ATE = 0, BN_OK_ATE = 0, BN_TESTE = null;
async function viaBinance(url, op, u){
  // enquanto não se sabe se a Binance responde, só 1 consulta testa; as outras esperam o resultado
  if (BN_TESTE && Date.now() > BN_OK_ATE) await BN_TESTE;
  if (Date.now() > BN_BLOQ_ATE) {
    let fim = null; if (Date.now() > BN_OK_ATE && !BN_TESTE) BN_TESTE = new Promise(r => fim = r);
    try {
      const r = await fetchOrc(url, op);
      if (r.ok) { BN_OK_ATE = Date.now() + 5 * 60e3; return r; }
      if (![403, 418, 429, 451].includes(r.status)) return r;
      BN_BLOQ_ATE = Date.now() + 15 * 60e3;
    } finally { if (fim) { BN_TESTE = null; fim(); } }
  }
  try { const alt = await spotAlternativo(new URL(u)); if (alt) return new Response(JSON.stringify(alt), {headers: {"content-type": "application/json"}}); } catch (e) {}
  return new Response("{}", {status: 403, statusText: "Binance bloqueada e reserva indisponível"});
}
async function spotAlternativo(U){
  const p = U.pathname, sym = U.searchParams.get("symbol") || "", base = sym.replace(/USDT$/, ""), okx = base + "-USDT";
  const J = async x => { const r = await fetchOrc(x); if (!r.ok) throw new Error(r.status); return r.json(); };
  if (p.endsWith("/ticker/price")) {   // preço à vista atual pela OKX (a vela semanal da Kraken fica guardada 30 min e o preço sairia velho)
    try { const j = await J(`https://www.okx.com/api/v5/market/ticker?instId=${okx}`); if (j.data && j.data[0]) return {symbol: sym, price: j.data[0].last}; } catch (e) {}
    return null; }   // sem preço velho: o relatório usa o preço da Kraken da conferência
  if (p.endsWith("/depth")) { const d = (await J(`https://www.okx.com/api/v5/market/books-full?instId=${okx}&sz=5000`)).data[0]; return {bids: d.bids.map(x => [x[0], x[1]]), asks: d.asks.map(x => [x[0], x[1]])}; }
  if (!p.endsWith("/klines")) return null;
  const iv = U.searchParams.get("interval"), lim = +(U.searchParams.get("limit") || 500);
  const dur = {"1m": 6e4, "5m": 3e5, "15m": 9e5, "30m": 18e5, "1h": 36e5, "4h": 144e5, "1d": 864e5, "1w": 6048e5, "1M": 2592e6}[iv];
  if (!dur) return null;
  // velas sem o volume comprador (x[10] = null): o relatório não usa estas no fluxo spot × futuros
  const okxK = async () => { const bar = {"1h": "1H", "4h": "4H", "1d": "1Dutc", "1w": "1Wutc", "1M": "1Mutc"}[iv] || iv;
    const j = await J(`https://www.okx.com/api/v5/market/${iv === "1M" ? "history-candles" : "candles"}?instId=${okx}&bar=${bar}&limit=${iv === "1M" ? 100 : 300}`);
    return j.data.slice().reverse().map(x => [+x[0], x[1], x[2], x[3], x[4], x[5], +x[0] + dur - 1, x[7], 0, null, null, "0"]); };
  const krK = async () => { const iK = {"1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440, "1w": 10080, "1M": 10080}[iv]; if (!iK) throw new Error("intervalo");
    const j = await J(`https://api.kraken.com/0/public/OHLC?pair=${base === "BTC" ? "XBT" : base}USD&interval=${iK}`);
    if (j.error && j.error.length) throw new Error(j.error[0]);
    const k = Object.entries(j.result).find(([n]) => n !== "last")[1];
    if (iv === "1M") {   // mês montado com as velas semanais (que o relatório já buscou: não gasta consulta nova)
      const ms = new Map(); for (const x of k) { const d = new Date(x[0] * 1000), ch = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
        const m = ms.get(ch); if (!m) ms.set(ch, [ch, x[1], x[2], x[3], x[4], +x[6], ch + dur - 1, +x[6] * +x[5], 0, null, null, "0"]);
        else { m[2] = String(Math.max(+m[2], +x[2])); m[3] = String(Math.min(+m[3], +x[3])); m[4] = x[4]; m[5] += +x[6]; m[7] += +x[6] * +x[5]; } }
      return [...ms.values()].slice(1);   // o 1º mês pode estar incompleto
    }
    return k.map(x => [x[0] * 1000, x[1], x[2], x[3], x[4], x[6], x[0] * 1000 + dur - 1, String(+x[6] * +x[5]), x[7], null, null, "0"]); };
  // OKX entrega até 300 velas; quando o pedido é maior (semanal, 1h longo), a Kraken (até 720) vem primeiro
  const ordem = lim > 300 || iv === "1w" ? [krK, okxK] : [okxK, krK];
  for (const f of ordem) { try { const v = await f(); if (v && v.length) return v.slice(-lim); } catch (e) {} }
  return null;
}

export default {
  async scheduled(evento, env, ctx) {
    ORC = null;
    ctx.waitUntil(vigiar(env, new Date(evento.scheduledTime)).catch(e => console.log("Erro:", e.message)));
    ctx.waitUntil(dispararRobos(env, new Date(evento.scheduledTime)).catch(e => console.log("Robôs:", e.message)));
    ctx.waitUntil((async () => { const b = await base(env); if (TG) await automaticosBot(env, b, evento.scheduledTime / 1000); })().catch(e => console.log("Bot auto:", e.message)));
  },
  // abrir o endereço do Worker no navegador mostra o status; /rodar força uma verificação agora
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname !== "/tg") ORC = null;
    if (u.pathname.startsWith("/rel/")) {   // página "copiar tudo" do relatório (ver guardarRel)
      const id = u.pathname.slice(5).replace(/[^0-9a-f]/g, ""), achar = () => Object.values(ULT_REL).find(r => r.id === id && Date.now() - r.t < 24 * 36e5);
      let r = id.length === 24 ? achar() : null;
      if (!r && id.length === 24 && env.GIST_TOKEN) { try { await acharGist(env); GUARDA_LIDA = false; await lerGuarda(env); r = achar(); } catch (e) {} }
      if (!r) return new Response("Relatório não encontrado ou vencido (fica guardado por 1 dia). Gere outro no bot.", {status: 404, headers: {"Content-Type": "text/plain; charset=utf-8"}});
      return new Response(paginaRel(r), {headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex"}});
    }
    if (u.pathname === "/dxy") {   // DXY (índice do dólar) para o gráfico do site: velas do Yahoo Finance, com CORS
      const cab = {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "max-age=10"};
      const BASES = {"1m": ["1m", "5d"], "5m": ["5m", "1mo"], "15m": ["15m", "60d"], "1h": ["60m", "1y"], "1d": ["1d", "10y"], "1wk": ["1wk", "max"]};
      const b = BASES[u.searchParams.get("base")] || BASES["1h"];
      try {
        const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=${b[0]}&range=${b[1]}`, {headers: {"User-Agent": "Mozilla/5.0"}, cf: {cacheTtl: 15, cacheEverything: true}});
        if (!r.ok) throw new Error("Yahoo " + r.status);
        const x = (await r.json()).chart.result[0], q = x.indicators.quote[0], vel = [];
        x.timestamp.forEach((t, i) => { if (q.open[i] != null && q.high[i] != null && q.low[i] != null && q.close[i] != null) vel.push([t, +q.open[i].toFixed(3), +q.high[i].toFixed(3), +q.low[i].toFixed(3), +q.close[i].toFixed(3)]); });
        return new Response(JSON.stringify({atualizado: Math.floor(Date.now() / 1000), fonte: "Yahoo Finance (ICE U.S. Dollar Index)", preco: x.meta.regularMarketPrice, ant: x.meta.chartPreviousClose || x.meta.previousClose, velas: vel}), {headers: cab});
      } catch (e) { return new Response(JSON.stringify({erro: e.message}), {status: 502, headers: cab}); }
    }
    // dados pessoais do relatório para o site aberto pelo celular (botão "📱 Relatório completo do site"): as linhas do
    // gráfico, a lista de carteiras e o relatório anterior (seção 6c), que no PC vêm da sincronização. Mesma chave da
    // conferência (só quem tem o token do bot gera). POST grava o relatório novo para a próxima comparação.
    if (u.pathname === "/reldados") {
      const cab = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"};
      if (req.method === "OPTIONS") return new Response(null, {headers: cab});
      try {
        const b = await base(env);
        if (!TG || u.searchParams.get("k") !== await chaveConferir(TG.token)) return new Response(JSON.stringify({erro: "chave inválida"}), {status: 403, headers: cab});
        const s = String(u.searchParams.get("s") || "").toUpperCase(); if (!/^[A-Z]{2,6}USDT$/.test(s)) return new Response(JSON.stringify({erro: "moeda?"}), {status: 400, headers: cab});
        const mapaRel = (await conteudo(b.g, ARQ_REL)) || {};
        if (req.method === "POST") { const snap = await req.json().catch(() => null);
          if (snap && snap.t && snap.s === s) { mapaRel[s] = snap; await gh(env, "/gists/" + b.gid, {method: "PATCH", body: {files: {[ARQ_REL]: {content: JSON.stringify(mapaRel)}}}}); }
          return new Response(JSON.stringify({ok: true}), {headers: cab}); }
        let des = [], cart = []; try { des = JSON.parse(b.dados["liqmap-des-" + s] || "[]"); } catch (e) {} try { cart = JSON.parse(b.dados["liqmap-carteiras"] || "[]"); } catch (e) {}
        return new Response(JSON.stringify({desenhos: des, carteiras: cart, ult: mapaRel[s] || null}), {headers: cab});
      } catch (e) { return new Response(JSON.stringify({erro: e.message}), {status: 500, headers: cab}); }
    }
    if (u.pathname === "/conferir") {   // segunda fonte para o relatório do site
      const cab = {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"};
      try {
        const b = await base(env);
        if (!TG || u.searchParams.get("k") !== await chaveConferir(TG.token)) return new Response(JSON.stringify({erro: "chave inválida (reconecte o Telegram no site)"}), {status: 403, headers: cab});
        const m = String(u.searchParams.get("m") || "BTC").toUpperCase();
        if (!MOEDAS_LIQ.includes(m)) return new Response(JSON.stringify({erro: "moeda sem segunda fonte"}), {status: 400, headers: cab});
        return new Response(JSON.stringify(await conferir(m, b)), {headers: cab});
      } catch (e) { return new Response(JSON.stringify({erro: e.message}), {status: 500, headers: cab}); }
    }
    if (u.pathname === "/oihist") {   // histórico diário de open interest somado das corretoras (Coinalyze) para o alavancagem.json do GitHub
      const cab = {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"};
      try {
        await base(env);
        if (!TG || u.searchParams.get("k") !== await chaveConferir(TG.token)) return new Response(JSON.stringify({erro: "chave inválida"}), {status: 403, headers: cab});
        const m = String(u.searchParams.get("m") || "BTC").toUpperCase();
        if (!MOEDAS_LIQ.includes(m)) return new Response(JSON.stringify({erro: "moeda sem dados"}), {status: 400, headers: cab});
        if (!CZ) return new Response(JSON.stringify({erro: "sem Coinalyze"}), {status: 503, headers: cab});
        return new Response(JSON.stringify(await oiHistorico(m, +u.searchParams.get("desde") || 1577836800)), {headers: cab});
      } catch (e) { return new Response(JSON.stringify({erro: e.message}), {status: 500, headers: cab}); }
    }
    // relatório PÚBLICO de hora em hora (relatorio-eth.txt e relatorio-btc.txt), pedido pelo robô relatorio.yml do GitHub.
    // Vai para a internet: textoRelatorio recebe dados vazios no lugar dos do Gist, então as linhas do gráfico, os alertas
    // e as carteiras rastreadas não têm como entrar. O relatório anterior (6c) vem do robô e o do dono não é tocado.
    if (u.pathname === "/relpub") {
      const cab = {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}, resp = (o, st = 200) => new Response(JSON.stringify(o), {status: st, headers: cab});
      if (req.method !== "POST") return resp({erro: "use POST"}, 405);
      try {
        const p = await req.json().catch(() => ({}));
        ORC = {n: 1, max: 45, memo: new Map(), pulados: 0};   // mesmo limite de consultas do relatório do bot
        const b = await base(env);
        if (!TG || !p || p.k !== await chaveConferir(TG.token)) return resp({erro: "chave inválida"}, 403);
        const m = String(p.m || "").toUpperCase();
        if (m !== "BTC" && m !== "ETH") return resp({erro: "moeda?"}, 400);
        await lerGuarda(env);
        PRE = lerPre(p.pre);
        const r = await textoRelatorio(m, {}, b.bot, {publico: true, preBn: p.preBn === true && PRE.size > 0, ant: p.ant && p.ant.t ? p.ant : null});
        if (ORC) { ORC.livre = true; await salvarGuarda(env); }
        return resp(r);
      } catch (e) { return resp({erro: e.message}, 500); }
      finally { ORC = null; PRE = null; }
    }
    if (u.pathname === "/tg" && req.method === "POST") {
      // mensagens do Telegram: confere o segredo, responde 200 na hora e processa em segundo plano
      let upd; try { upd = await req.json(); } catch (e) { return new Response("ok"); }
      const seg = req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      ORC = {n: 1, max: 45, memo: new Map(), pulados: 0};   // 1 = esta própria mensagem não conta, mas fica margem
      const job = (async () => {
        const b = await base(env);
        if (!TG || seg !== await segredoTG(TG.token)) return;
        const pesado = /relat|fundo|copiar/i.test(String((upd.message && upd.message.text) || (upd.callback_query && upd.callback_query.data) || ""));
        if (pesado) await lerGuarda(env);
        await atenderTelegram(env, upd, b);
        if (pesado && ORC) { ORC.livre = true; await salvarGuarda(env); ORC.livre = false; }   // 1 consulta reservada para guardar
        if (ORC) console.log("bot: consultas", ORC.n, "puladas pelo limite", ORC.pulados);
      })().catch(async e => { console.log("bot", e.message); try { if (TG) await enviar("⚠️ Não consegui responder agora (" + e.message + "). Tente de novo em 1 minuto."); } catch (x) {} });
      // a análise por IA pode passar dos 30 s do segundo plano: nesse caso o Telegram espera a resposta
      const t = (upd.message && upd.message.text) || (upd.callback_query && upd.callback_query.data) || "";
      // a análise por IA e o relatório completo podem passar dos 30 s do segundo plano: nesses casos o Telegram espera a resposta
      if (/^\/?(an[aá]lise|relat[oó]rio)/i.test(t)) await job; else ctx.waitUntil(job);
      return new Response("ok");
    }
    if (u.pathname === "/rodar") {
      try {
        const r = await vigiar(env, new Date(), true);
        if (env.COINALYZE_KEY) { CZ = env.COINALYZE_KEY; try { r.coinalyze = await testeCZ(); } catch (e) { r.coinalyze = "erro: " + e.message; } } else r.coinalyze = "sem chave (COINALYZE_KEY)";
        if (TG) {   // registra o webhook do bot (só muda algo se o endereço/token mudou)
          const b = await base(env), url = u.origin + "/tg", ass = url + "|" + (await segredoTG(TG.token)).slice(0, 8) + "|v10" + (IA ? "ia" : "");
          if (b.bot.webhook !== ass || u.searchParams.has("webhook")) { const w = await configurarWebhook(url); r.bot = w.ok ? "webhook registrado agora" : "erro no webhook: " + w.description; if (w.ok) { b.bot.webhook = ass; await salvarBot(env, b.gid, b.bot); } }
          else r.bot = "webhook ok";
          const info = await tg("getWebhookInfo", {}); if (info.ok) { r.botPendentes = info.result.pending_update_count; if (info.result.last_error_message) r.botUltimoErro = info.result.last_error_message; }
        }
        return json(r);
      }
      catch (e) { return json({erro: e.message}, 500); }
    }
    return json({ok: true, servico: "LiqMap vigia 24h", token: !!env.GIST_TOKEN, dica: "abra /rodar para verificar agora"});
  }
};

const json = (o, st = 200) => new Response(JSON.stringify(o, null, 2), {status: st, headers: {"content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*"}});

async function gh(env, caminho, op = {}) {
  const r = await fetch("https://api.github.com" + caminho, {
    method: op.method || "GET",
    body: op.body ? JSON.stringify(op.body) : undefined,
    headers: {"Authorization": "Bearer " + env.GIST_TOKEN, "Accept": "application/vnd.github+json", "User-Agent": "liqmap-vigia", "Content-Type": "application/json"}
  });
  if (!r.ok) throw new Error("GitHub " + r.status + (r.status === 401 ? " (token inválido ou vencido)" : ""));
  return r.json();
}

let GID_MEMO = null;
async function acharGist(env) {
  if (env.GIST_ID) return env.GIST_ID;
  if (GID_MEMO) return GID_MEMO;
  for (let pg = 1; pg <= 5; pg++) {
    const lista = await gh(env, "/gists?per_page=100&page=" + pg);
    const g = lista.find(x => x.files && x.files[ARQ_SYNC]);
    const gc = lista.find(x => x.files && x.files[ARQ_GUARDA]); if (gc) GID_GUARDA = gc.id;
    if (g) return (GID_MEMO = g.id);
    if (lista.length < 100) break;
  }
  return null;
}

async function conteudo(g, nome) {
  const f = g.files && g.files[nome];
  if (!f) return null;
  const txt = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
  try { return JSON.parse(txt); } catch (e) { return null; }
}

const pr = p => {
  const casas = p >= 1000 ? 1 : p >= 10 ? 2 : 4;
  return p.toLocaleString("pt-BR", {minimumFractionDigits: casas, maximumFractionDigits: casas});
};

// níveis (preço, descrição) do desenho no instante t (segundos)
function niveis(d, t) {
  const pts = d.pts || [], tipo = d.tipo;
  if (!pts.length) return [];
  if (tipo === "horizontal" || tipo === "raioH") return [[pts[0].p, "a linha em " + pr(pts[0].p)]];
  if ((tipo === "zonaLiq" || tipo === "retangulo") && pts.length >= 2) {
    const lo = Math.min(pts[0].p, pts[1].p), hi = Math.max(pts[0].p, pts[1].p);
    return [[lo, "o fundo da zona (" + pr(lo) + ")"], [hi, "o topo da zona (" + pr(hi) + ")"]];
  }
  if (tipo === "posicao" && pts.length >= 3) return [[pts[1].p, "o STOP (" + pr(pts[1].p) + ")"], [pts[2].p, "o ALVO (" + pr(pts[2].p) + ")"]];
  if ((tipo === "linha" || tipo === "raio") && pts.length >= 2) {
    const t0 = pts[0].t, t1 = pts[1].t;
    if (t1 === t0) return [];
    if (tipo === "linha" && (t < Math.min(t0, t1) || t > Math.max(t0, t1))) return [];
    if (tipo === "raio" && (t - t0) * (t1 - t0) < 0) return [];
    const p = pts[0].p + (pts[1].p - pts[0].p) * (t - t0) / (t1 - t0);
    return [[p, (tipo === "raio" ? "a linha do raio" : "a linha de tendência") + " (" + pr(p) + ")"]];
  }
  return [];
}

async function chave(simb, d) {
  const base = JSON.stringify([simb, d.tipo, d.pts, d.alertaDesde || null]);
  const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(base));
  return [...new Uint8Array(h)].slice(0, 8).map(b => b.toString(16).padStart(2, "0")).join("");
}

// candles de 1 min desde "desde" (segundos); devolve {ks, fonte, erros}
async function candles(simb, desde) {
  const base = simb.replace(/USDT$/, ""), erros = [];
  if (simb === "DXY") {   // índice do dólar: não é cripto, vem do Yahoo Finance (velas de 1 min dos últimos 5 dias)
    try {
      const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1m&range=5d", {headers: {"User-Agent": "Mozilla/5.0"}});
      if (!r.ok) throw new Error("HTTP " + r.status);
      const x = (await r.json()).chart.result[0], q = x.indicators.quote[0], ks = [];
      (x.timestamp || []).forEach((t, i) => { if (t >= desde - 60 && q.high[i] != null && q.low[i] != null) ks.push({t, o: +(q.open[i] ?? q.close[i]), h: +q.high[i], l: +q.low[i], c: +(q.close[i] ?? q.open[i])}); });
      return {ks, fonte: "yahoo", erros};   // mercado fechado (fim de semana): lista vazia, sem erro
    } catch (e) { throw new Error("yahoo: " + e.message); }
  }
  const fontes = [
    ["binance", async () => {
      const r = await fetch("https://data-api.binance.vision/api/v3/klines?symbol=" + simb + "&interval=1m&startTime=" + Math.floor(desde) * 1000 + "&limit=120");
      if (!r.ok) throw new Error("HTTP " + r.status);
      return (await r.json()).map(k => ({t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4]}));
    }],
    ["coinbase", async () => {
      const q = "granularity=60&start=" + new Date(desde * 1000).toISOString() + "&end=" + new Date().toISOString();
      const r = await fetch("https://api.exchange.coinbase.com/products/" + base + "-USD/candles?" + q, {headers: {"User-Agent": "liqmap-vigia"}});
      if (!r.ok) throw new Error("HTTP " + r.status);
      return (await r.json()).map(k => ({t: k[0], l: +k[1], h: +k[2], o: +k[3], c: +k[4]})).sort((a, b) => a.t - b.t);
    }],
    ["hyperliquid", async () => {
      const r = await fetch("https://api.hyperliquid.xyz/info", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({type: "candleSnapshot", req: {coin: base, interval: "1m", startTime: Math.floor(desde) * 1000, endTime: Date.now()}})});
      if (!r.ok) throw new Error("HTTP " + r.status);
      return (await r.json()).map(k => ({t: k.t / 1000, o: +k.o, h: +k.h, l: +k.l, c: +k.c}));
    }]
  ];
  for (const [nome, f] of fontes) {
    try { const ks = await f(); if (ks.length) return {ks, fonte: nome, erros}; erros.push(nome + ": vazio"); }
    catch (e) { erros.push(nome + ": " + e.message); }
  }
  throw new Error(erros.join("; "));
}

// Telegram do usuário (bot próprio), lido dos ajustes sincronizados; vale para todos os avisos
let TG = null;
async function ntfy(topico, titulo, txt, link = "https://geffmb.github.io/liqmap/", tags = "bell,chart_with_upwards_trend", alertaLinha = false) {
  if (alertaLinha && TG) {   // alerta das linhas do gráfico: mensagem destacada, sempre com som, e fixada no topo do chat
    if (topico) await fetch("https://ntfy.sh/" + encodeURIComponent(topico) + "?" + new URLSearchParams({title: titulo, priority: "high", tags, click: link}), {method: "POST", body: txt}).catch(() => {});
    await alertaDestacado(TG.chat, "ALERTA DE LINHA", txt, "A linha foi desligada no gráfico. /alertas para ver as que continuam ligadas.");
    return;
  }
  const envios = [];
  if (topico) {
    const q = new URLSearchParams({title: titulo, priority: "high", tags, click: link});
    envios.push(fetch("https://ntfy.sh/" + encodeURIComponent(topico) + "?" + q, {method: "POST", body: txt}));
  }
  if (TG) envios.push(fetch("https://api.telegram.org/bot" + TG.token + "/sendMessage", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({chat_id: TG.chat, text: "🔔 " + titulo + "\n" + txt, disable_web_page_preview: true})}));
  await Promise.all(envios);
}

async function vigiar(env, quando, forcarStatus = false) {
  if (!env.GIST_TOKEN) return {erro: "configure o segredo GIST_TOKEN"};
  const gid = await acharGist(env);
  if (!gid) return {erro: "nenhum Gist do LiqMap (ligue a sincronização no site)"};
  const g = await gh(env, "/gists/" + gid);
  const pac = (await conteudo(g, ARQ_SYNC)) || {};
  const estado = (await conteudo(g, ARQ_VIGIA)) || {};
  const dados = pac.dados || {};
  let cfg = {};
  try { cfg = JSON.parse(dados.liqmap2 || "{}"); } catch (e) {}
  TG = cfg.telegram && cfg.telegram.token && cfg.telegram.chat ? cfg.telegram : null;
  const agora = Date.now() / 1000;
  const disparados = {};
  for (const [k, v] of Object.entries(estado.disparados || {})) if (agora - v < 30 * 86400) disparados[k] = v;

  let mudouSync = false, ativos = 0;
  const desligar = {};   // desenhos cujo alerta o vigia desligou (aplicados sobre uma cópia nova da nuvem na hora de gravar)
  const avisos = [], fontesPreco = {}, errosPreco = {};
  // olha desde a última verificação registrada (com folga), no máximo 60 min
  const desde = Math.max(agora - JANELA_MAX * 60, (estado.ultimo || agora - 600) - 120);
  for (const k of Object.keys(dados)) {
    if (!k.startsWith("liqmap-des-")) continue;
    const simb = k.slice("liqmap-des-".length);
    let desenhos;
    try { desenhos = JSON.parse(dados[k]); } catch (e) { continue; }
    const comAlerta = desenhos.filter(d => d.alerta);
    if (!comAlerta.length) continue;
    ativos += comAlerta.length;
    let ks;
    try { const r = await candles(simb, desde); ks = r.ks; fontesPreco[simb] = r.fonte; if (r.erros.length) errosPreco[simb] = r.erros.join("; "); }
    catch (e) { console.log("Candles", simb, e.message); errosPreco[simb] = e.message; continue; }
    let mudou = false;
    for (const d of comAlerta) {
      const ch = await chave(simb, d);
      if (disparados[ch]) { d.alerta = false; mudou = true; (desligar[k] = desligar[k] || []).push(d); continue; }
      let achou = null;
      const ligado = (d.alertaDesde || 0) / 1000;   // só vale o que aconteceu depois de o alerta ser ligado
      for (const c of ks) {
        if (c.t + 60 < ligado) continue;
        for (const [nv, desc] of niveis(d, c.t + 30)) if (c.l <= nv && nv <= c.h) { achou = [c, desc]; break; }
        if (achou) break;
      }
      if (achou) {
        const [c, desc] = achou;
        const hora = new Date(c.t * 1000).toLocaleTimeString("pt-BR", {timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit"});
        avisos.push(simb + " " + (c.c >= c.o ? "subiu" : "caiu") + " e tocou " + desc + " às " + hora + (d.nota ? " — " + d.nota : ""));
        d.alerta = false; d.disparadoVigia = Date.now();
        disparados[ch] = agora; mudou = true; (desligar[k] = desligar[k] || []).push(d);
      }
    }
    if (mudou) { dados[k] = JSON.stringify(desenhos); mudouSync = true; }
  }

  // convidados que você liberou recebem também os alertas das SUAS linhas (/convidados → botão 🔔)
  let compartilhar = [];
  if (avisos.length && TG) { try { compartilhar = (((await conteudo(g, "liqmap-bot-usuario.json")) || {}).convidados || []).filter(c => c.linhasDono); } catch (e) {} }
  for (const a of avisos) {
    console.log("ALERTA:", a);
    if (cfg.ntfy || TG) await ntfy(cfg.ntfy, "LiqMap — alerta 24h", a, undefined, undefined, true).catch(e => console.log("ntfy", e.message));
    for (const c of compartilhar) await alertaDestacado(c.chat, "ALERTA DE LINHA", a, "Linha do gráfico do LiqMap compartilhada com você.").catch(e => console.log("convidado", e.message));
  }

  // ---------- carteiras rastreadas (Hyperliquid) ----------
  let rastreadas = [];
  try { rastreadas = JSON.parse(dados["liqmap-carteiras"] || "[]").filter(c => !c.del && c.notif && /^0x[0-9a-f]{40}$/.test(c.addr)).slice(0, 20); } catch (e) {}
  const antCart = (await conteudo(g, ARQ_CART)) || {};
  const snaps = antCart.snaps || {}, novosSnaps = {};
  const avisosCart = [];
  if (rastreadas.length) {
    let mids = {};
    try { mids = await hl({type: "allMids"}); } catch (e) {}
    for (const c of rastreadas) {
      let st;
      try { st = await hl({type: "clearinghouseState", user: c.addr}); } catch (e) { if (snaps[c.addr]) novosSnaps[c.addr] = snaps[c.addr]; continue; }
      const atual = {}, pxs = {};
      for (const p of st.assetPositions || []) { const x = p.position, szi = +x.szi; if (!szi) continue; atual[x.coin] = szi; pxs[x.coin] = Math.abs(+x.positionValue / szi); }
      novosSnaps[c.addr] = atual;
      const ant = snaps[c.addr];
      if (!ant) continue;   // primeira vez: só guarda
      const quem = c.nome || (c.addr.slice(0, 6) + "…" + c.addr.slice(-4));
      for (const coin of new Set([...Object.keys(ant), ...Object.keys(atual)])) {
        const t = mudanca(ant[coin] || 0, atual[coin] || 0, pxs[coin] || +mids[coin] || 0, coin);
        if (t) avisosCart.push("🐋 " + quem + " " + t + (mids[coin] ? " · " + coin + " a " + pr(+mids[coin]) : ""));
      }
    }
  }
  for (const a of avisosCart) {
    console.log("CARTEIRA:", a);
    if (cfg.ntfy || TG) await ntfy(cfg.ntfy, "LiqMap — carteira rastreada", a, "https://geffmb.github.io/liqmap/carteiras.html", "whale").catch(e => console.log("ntfy", e.message));
  }
  const mudouCart = JSON.stringify(novosSnaps) !== JSON.stringify(snaps);

  // ---------- eventos econômicos (lê a agenda a cada 5 min) ----------
  let novoEv = null, avisosEv = [];
  if ((cfg.ntfy || TG) && (Math.floor(agora / 60) % 5 === 0 || forcarStatus)) {
    try {
      const evs = ((await (await fetch(URL_EVENTOS, {cf: {cacheTtl: 120}})).json()).eventos) || [];
      const ant = (await conteudo(g, ARQ_EV)) || {};
      const enviados = {};
      for (const [k, v] of Object.entries(ant.enviados || {})) if (agora - v < 20 * 86400) enviados[k] = v;
      for (const [chaves, titulo, txt] of planejarEventos(evs, cfg.avEv, enviados, agora)) {
        try { await ntfy(cfg.ntfy, titulo, txt, "https://geffmb.github.io/liqmap/", "calendar"); }
        catch (e) { console.log("ntfy", e.message); continue; }
        for (const k of chaves) enviados[k] = agora;
        avisosEv.push(titulo + ": " + txt);
      }
      if (avisosEv.length) novoEv = JSON.stringify({ultimo: agora, fonte: "cloudflare", enviados});
    } catch (e) { console.log("Eventos:", e.message); }
  }

  // status para o site: grava a cada 10 min (ou quando algo mudou) para não encher o histórico do Gist
  const arquivos = {};
  const minuto = Math.floor(agora / 60);
  if (mudouSync || forcarStatus || minuto % 10 === 0 || !estado.ultimo || agora - estado.ultimo > 900 || estado.ativos !== ativos || JSON.stringify(estado.errosPreco || {}) !== JSON.stringify(errosPreco))
    arquivos[ARQ_VIGIA] = {content: JSON.stringify({ultimo: agora, disparados, ativos, fonte: "cloudflare", versao: 51, telegram: !!TG, carteiras: Object.keys(novosSnaps).length, fontesPreco, errosPreco})};
  if (mudouCart || (rastreadas.length && minuto % 10 === 0)) arquivos[ARQ_CART] = {content: JSON.stringify({ultimo: agora, fonte: "cloudflare", snaps: novosSnaps})};
  if (novoEv) arquivos[ARQ_EV] = {content: novoEv};
  if (mudouSync) {
    // relê a nuvem agora (um computador pode ter gravado durante esta verificação) e só desliga os alertas disparados,
    // sem regravar o resto — assim nenhum desenho feito nesse meio-tempo se perde
    const novo = (await conteudo(await gh(env, "/gists/" + gid), ARQ_SYNC)) || pac;
    novo.dados = novo.dados || {}; novo.mod = novo.mod || {};
    const igual = (a, b) => a.id && b.id ? a.id === b.id : a.tipo === b.tipo && JSON.stringify(a.pts) === JSON.stringify(b.pts);
    for (const [k, lista] of Object.entries(desligar)) {
      let ds; try { ds = JSON.parse(novo.dados[k] || "[]"); } catch (e) { continue; }
      for (const d of ds) { const x = lista.find(y => igual(y, d)); if (x && d.alerta) { d.alerta = false; if (x.disparadoVigia) d.disparadoVigia = x.disparadoVigia; } }
      novo.dados[k] = JSON.stringify(ds); novo.mod[k] = Date.now();
    }
    novo.atualizado = Date.now();
    arquivos[ARQ_SYNC] = {content: JSON.stringify(novo)};
  }
  if (Object.keys(arquivos).length) await gh(env, "/gists/" + gid, {method: "PATCH", body: {files: arquivos}});
  return {ok: true, versao: 51, robosGitHub: forcarStatus ? await conferirTokenGH(env) : undefined, chaves: forcarStatus ? Object.fromEntries(Object.entries(await validadeChaves(env)).map(([k, x]) => [k, x.estado])) : undefined, telegram: TG ? "conectado (@" + (TG.bot || "bot") + ")" : "desligado", gist: gid, ativos, disparados: avisos, carteiras: rastreadas.length, avisosCarteiras: avisosCart, avisosEventos: avisosEv, fontesPreco, errosPreco, quando: quando.toISOString()};
}

// ---------- eventos econômicos: mesma lógica do vigia.py (planejar_eventos) ----------
const DIAS_SEM = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const partesBRT = s => Object.fromEntries(new Intl.DateTimeFormat("en-CA", {timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short"})
  .formatToParts(new Date(s * 1000)).map(p => [p.type, p.value]));
const horaBRT = s => { const p = partesBRT(s); return p.hour + "h" + p.minute; };
const evId = e => (e.orig || e.titulo || "") + "|" + new Date(e.t).toISOString().slice(0, 10);
function evLinha(e, comHora = true) {
  const extra = [e.previsao && "previsão " + e.previsao, e.anterior && "anterior " + e.anterior].filter(Boolean);
  return (comHora ? horaBRT(e.t / 1000) + " " : "") + (e.titulo || "") + (extra.length ? " (" + extra.join(", ") + ")" : "");
}
// meia-noite (horário de Brasília, UTC−3 fixo) do dia do evento, em segundos
const meiaNoiteBRT = s => { const p = partesBRT(s); return Date.UTC(+p.year, +p.month - 1, +p.day, 3) / 1000; };
function planejarEventos(evs, av, enviados, agora) {
  const lig = k => !av || av[k] !== false;
  const vespera = new Map(), antes = new Map(), result = new Map();
  const add = (m, k, e) => { if (!m.has(k)) m.set(k, []); m.get(k).push(e); };
  for (const e of evs) {
    const imp = e.impacto, t = e.t / 1000;
    if (imp !== "High" && imp !== "Medium") continue;
    const id = evId(e), dia = meiaNoiteBRT(t);
    if (imp === "High" && lig("v") && dia - 4 * 3600 <= agora && agora < t - 3600 && !enviados["v|" + id]) add(vespera, dia, e);
    if (lig(imp === "High" ? "a" : "m") && t - 1800 <= agora && agora < t + 600 && !enviados["a|" + id]) add(antes, e.t, e);
    if (imp === "High" && lig("r") && e.atual && t <= agora && agora < t + 6 * 3600 && !enviados["r|" + id]) add(result, e.t, e);
  }
  const saida = [], ord = m => [...m.entries()].sort((a, b) => a[0] - b[0]);
  for (const [dia, lista] of ord(vespera)) {
    const p = partesBRT(dia + 3600), d = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
    let txt = `Amanhã (${DIAS_SEM[d.getUTCDay()]}, ${p.day}/${p.month}), horário de Brasília:\n` + lista.map(e => "• " + evLinha(e)).join("\n");
    txt += "\nRegra: nada de posição nova 15 min antes; entrar só depois da primeira vela de 1h.";
    saida.push([lista.map(e => "v|" + evId(e)), "LiqMap — agenda de amanhã", txt]);
  }
  for (const [t, lista] of ord(antes)) {
    const mins = Math.round((t / 1000 - agora) / 60), quando = mins > 0 ? `Em ${mins} min` : "Saindo agora";
    let txt = `${quando} (${horaBRT(t / 1000)}): ` + lista.map(e => evLinha(e, false)).join("; ");
    if (lista.some(e => e.impacto === "High")) txt += "\nSem posição nova até fechar a primeira vela de 1h.";
    saida.push([lista.map(e => "a|" + evId(e)), "LiqMap — " + quando.toLowerCase(), txt]);
  }
  for (const [, lista] of ord(result))
    saida.push([lista.map(e => "r|" + evId(e)), "LiqMap — resultado", lista.map(e => `${e.titulo}: ${e.atual}` + evLinha(Object.assign({}, e, {titulo: ""}), false)).join("\n")]);
  return saida;
}

async function hl(corpo) {
  const r = await fetch("https://api.hyperliquid.xyz/info", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(corpo)});
  if (!r.ok) throw new Error("Hyperliquid " + r.status);
  return r.json();
}
const usd = x => { const a = Math.abs(x); return "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + "B" : a >= 1e6 ? (a / 1e6).toFixed(2) + "M" : a >= 1e3 ? (a / 1e3).toFixed(1) + "K" : a.toFixed(0)); };
// a = tamanho antes, b = agora (positivo = long, negativo = short); devolve o texto do aviso ou null
function mudanca(a, b, px, coin) {
  const L = x => x > 0 ? "LONG" : "SHORT";
  if (!a && b) return "abriu " + L(b) + " " + coin + " de " + usd(Math.abs(b) * px);
  if (a && !b) return "fechou o " + L(a) + " " + coin + " (" + usd(Math.abs(a) * px) + ")";
  if (a && b && Math.sign(a) !== Math.sign(b)) return "virou de " + L(a) + " para " + L(b) + " " + coin + " (" + usd(Math.abs(b) * px) + ")";
  if (a && b) {
    const d = Math.abs(b) - Math.abs(a);
    if (Math.abs(d) / Math.abs(a) >= MUDA_PCT && Math.abs(d) * px >= MUDA_USD)
      return (d > 0 ? "aumentou" : "reduziu") + " o " + L(b) + " " + coin + " em " + usd(Math.abs(d) * px) + " (agora " + usd(Math.abs(b) * px) + ")";
  }
  return null;
}

// =====================================================================================
// BOT DO TELEGRAM: comandos (/preco, /alerta, /alertas, /fundo, /relatorio) e avisos
// automáticos (resumo da manhã, painel de fundo mudou de faixa, movimento brusco, ETFs).
// O Telegram entrega as mensagens em /tg (webhook); o vigia (a cada minuto) roda os automáticos.
// Preço e indicadores: Kraken (spot, responde de qualquer servidor); derivativos: Hyperliquid.
// =====================================================================================
const MOEDAS_BOT = {
  BTC: {s: "BTCUSDT", kr: "XBTUSD", hl: "BTC", cm: "btc", etf: "etfBtc", cx: "btc", brusco: 2},
  ETH: {s: "ETHUSDT", kr: "ETHUSD", hl: "ETH", cm: "eth", etf: "etfEth", cx: "eth", brusco: 2.5},
  SOL: {s: "SOLUSDT", kr: "SOLUSD", hl: "SOL", brusco: 3.5},
  XRP: {s: "XRPUSDT", kr: "XRPUSD", hl: "XRP", brusco: 3.5},
  QNT: {s: "QNTUSDT", kr: "QNTUSD"}
};
const ARQ_BOT = "liqmap-bot.json", ARQ_NEWS = "liqmap-bot-news.json";
const URL_FLUXOS = "https://geffmb.github.io/liqmap/fluxos.json";
const SITE = "https://geffmb.github.io/liqmap/";
const AJUDA = `🤖 LiqMap — comandos (troque ETH por BTC, SOL, XRP ou QNT)

💰 Mercado
/precoETH — preço, tendência e derivativos
/graficoETH 4h — gráfico em imagem (1h, 4h, diário, semanal) com suas linhas
/fundoETH — Painel de fundo (BTC ou ETH)
/relatorioETH — relatório completo em texto
/siteETH — relatório do site, gerado no celular (igual ao do PC)
/analiseETH — análise por IA com cenários
/carteiras — posições das baleias que você rastreia
💥 /liq — liquidações 1h/4h/24h (longs × shorts, maiores ordens) · /mapaETH — zonas de liquidação
📰 /noticias — manchetes das últimas 24h

🔔 Alertas
/alertaETH 1700 suporte — linha de preço no gráfico (com nota)
/alertaETH -5% — linha 5% abaixo do preço atual (ou +5%)
/alertaETH fecha 1800 diário — só se a vela FECHAR além do nível
/alertaETH ifr 30 diário — IFR chegar em 30
/alertaETH macd 4h — MACD cruzar
/alertaETH mms200 diário — preço perder/recuperar a MMS200 (ou mme21)
/alertas — lista, desliga ou apaga

💼 Diário de operações
/compreiETH 1700 0.5 stop 1600 alvo 1900 — registra a compra e cria stop e alvo no gráfico
/vendiETH 1850 — fecha a posição (ou /vendiETH 1850 0.2 parcial; sem posição, abre short)
/operacoes — posições abertas, resultado e mês

⚙️ /silenciar e /retomar — pausa ou volta os avisos automáticos
🔈 /som — avisos automáticos com ou sem som (os ALERTAS sempre tocam e ficam fixados no topo)
⌨️ /ocultar e /teclado — esconde ou mostra os botões de atalho embaixo do chat
👥 /convidar — link para outra pessoa usar o bot · /convidados — lista e remover

Automáticos: resumo às 8h, fechamento da semana (domingo 21h), Painel de fundo mudando de faixa, movimentos bruscos, liquidações em massa, notícias importantes, emissão grande de stablecoins, funding e open interest extremos e fluxo diário dos ETFs.`;

// ---------- Telegram ----------
async function segredoTG(token){
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("liqmap:" + token));
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}
async function tg(metodo, corpo){
  const r = await fetch("https://api.telegram.org/bot" + TG.token + "/" + metodo, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(corpo)});
  return r.json();
}
async function enviar(txt, extra = {}){
  const chat = extra.chat_id || TG.chat; extra = Object.assign({}, extra); delete extra.chat_id;
  const partes = []; let resto = String(txt);
  while (resto.length > 3800) { let i = resto.lastIndexOf("\n", 3800); if (i < 1000) i = 3800; partes.push(resto.slice(0, i)); resto = resto.slice(i).replace(/^\n/, ""); }
  partes.push(resto);
  for (let i = 0; i < partes.length; i++) await tg("sendMessage", Object.assign({chat_id: chat, text: partes[i], disable_web_page_preview: true}, i === partes.length - 1 ? extra : {}));
}
// ---------- copiar o relatório ----------
// O último relatório de cada conversa fica guardado (memória do Worker + Gist de dados guardados, 1 dia) para os
// botões "📄 Arquivo .txt" (arquivo para baixar ou compartilhar, ex.: com o Claude) e "📋 Texto para copiar"
// (blocos com botão de copiar do Telegram).
const ULT_REL = {};
// "🔗 Copiar tudo de uma vez": página do próprio Worker com o relatório inteiro e um botão que copia tudo (o Telegram
// corta mensagens em 4.096 caracteres). O endereço tem um código aleatório de cada relatório e vale por 1 dia.
const ORIGEM_WORKER = "https://liqmap-vigia.gefersonmarques.workers.dev";
function guardarRel(chat, m, txt){ const id = [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, "0")).join("");
  ULT_REL[String(chat)] = {m, t: Date.now(), txt, id}; GUARDA_NOVO = true; return id; }
// "📱 Relatório completo do site": abre o site no celular já montando o relatório daquela moeda (o celular acessa a
// Binance, o servidor do bot não) — sai igual ao do PC, com top traders, basis e spot × futuros.
const SITE_SIMB = ["BTC", "ETH", "SOL", "XRP", "QNT"];
let CHAVE_REL = "";   // chave da conferência, calculada quando o bot atende (vai no link para o site ter linhas, carteiras e 2ª fonte)
// chave só no relatório do dono: convidados recebem o link sem ela (o site do celular deles não lê as suas linhas e carteiras)
const botoesCopiar = (m, id, chave = "") => ({reply_markup: {inline_keyboard: [
  ...(SITE_SIMB.includes(m) ? [[{text: "📱 Relatório completo do site (gera no celular)", url: "https://geffmb.github.io/liqmap/?rel=" + m + "USDT" + (chave ? "&k=" + chave : "")}]] : []),
  [{text: "🔗 Copiar tudo de uma vez", url: ORIGEM_WORKER + "/rel/" + id}],
  [{text: "📄 Arquivo .txt", callback_data: "copiar:" + m + ":arq"}, {text: "📋 Em blocos", callback_data: "copiar:" + m + ":txt"}]]}});
function paginaRel(r){
  const esc = t => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const quando = new Date(r.t - 3 * 36e5).toISOString().slice(0, 16).replace("T", " ");
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Relatório LiqMap ${r.m}</title><style>
body{margin:0;font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#f4f5f8;color:#131722}
.top{position:sticky;top:0;background:#fff;border-bottom:1px solid #e0e3eb;padding:10px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.top b{flex:1;min-width:160px}button{font:600 15px inherit;border:0;border-radius:10px;padding:11px 16px;min-height:44px;cursor:pointer;background:#2962ff;color:#fff}
button.sec{background:#fff;color:#2962ff;border:1px solid #2962ff}#ok{color:#089981;font-weight:600;font-size:14px}
pre{white-space:pre-wrap;word-wrap:break-word;margin:0;padding:14px;font:13px/1.5 ui-monospace,Consolas,monospace}</style></head><body>
<div class="top"><b>Relatório ${r.m} · ${quando}</b><button id="c">📋 Copiar tudo</button><button id="s" class="sec" hidden>Compartilhar</button><span id="ok"></span></div>
<pre id="t">${esc(r.txt)}</pre>
<script>const t=document.getElementById("t").textContent,ok=document.getElementById("ok");
document.getElementById("c").onclick=async()=>{try{await navigator.clipboard.writeText(t);ok.textContent="✓ copiado ("+t.length.toLocaleString("pt-BR")+" caracteres)";}catch(e){const r=document.createRange();r.selectNodeContents(document.getElementById("t"));const s=getSelection();s.removeAllRanges();s.addRange(r);document.execCommand("copy");ok.textContent="✓ copiado";}};
if(navigator.share){const b=document.getElementById("s");b.hidden=false;b.onclick=()=>navigator.share({title:"Relatório LiqMap ${r.m}",text:t}).catch(()=>{});}</script></body></html>`;
}
async function copiarRel(chat, m, modo){
  const r = ULT_REL[String(chat)];
  if (!r || r.m !== m || Date.now() - r.t > 24 * 36e5) return enviar(`Não achei o último relatório de ${m} (guardo por 1 dia). Gere de novo com /relatorio${m}.`, {chat_id: chat});
  if (modo === "arq") {
    const d = new Date(r.t - 3 * 36e5).toISOString(), nome = `relatorio-liqmap-${m}-${d.slice(0, 10)}-${d.slice(11, 16).replace(":", "h")}.txt`;
    const fd = new FormData();
    fd.append("chat_id", String(chat));
    fd.append("caption", `Relatório ${m} em arquivo: toque para abrir, ou use Compartilhar/Encaminhar para mandar para onde quiser.`);
    fd.append("document", new Blob([r.txt], {type: "text/plain; charset=utf-8"}), nome);
    const j = await (await fetch("https://api.telegram.org/bot" + TG.token + "/sendDocument", {method: "POST", body: fd})).json();
    if (!j.ok) return enviar("Não consegui enviar o arquivo agora (" + (j.description || "erro do Telegram") + "). Tente o 📋 Texto para copiar.", {chat_id: chat});
    return;
  }
  // blocos <pre>: no Telegram cada bloco ganha um botão de copiar; poucos blocos, o mais longos possível
  const esc = t => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const partes = []; let resto = r.txt;
  while (resto.length > 3600) { let i = resto.lastIndexOf("\n", 3600); if (i < 1000) i = 3600; partes.push(resto.slice(0, i)); resto = resto.slice(i).replace(/^\n/, ""); }
  partes.push(resto);
  for (let i = 0; i < partes.length; i++)
    await tg("sendMessage", {chat_id: chat, parse_mode: "HTML", text: (partes.length > 1 ? `Parte ${i + 1} de ${partes.length} — toque em copiar no bloco:\n` : "Toque em copiar no bloco:\n") + "<pre>" + esc(partes[i]) + "</pre>", disable_web_page_preview: true});
}
const botoesMoeda = (cmd, quais = Object.keys(MOEDAS_BOT)) => ({reply_markup: {inline_keyboard: [quais.map(m => ({text: m, callback_data: cmd + ":" + m}))]}});
async function configurarWebhook(url){
  const s = await segredoTG(TG.token);
  const r = await tg("setWebhook", {url, secret_token: s, allowed_updates: ["message", "callback_query"], drop_pending_updates: true});
  await tg("setMyCommands", {commands: CMDS_CONVIDADO});   // o que todo mundo vê (convidados)
  await tg("setMyCommands", {scope: {type: "chat", chat_id: TG.chat}, commands: [
    {command: "precobtc", description: "Preço e tendência do BTC"}, {command: "precoeth", description: "Preço e tendência do ETH"},
    {command: "graficobtc", description: "Gráfico do BTC (imagem)"}, {command: "graficoeth", description: "Gráfico do ETH (imagem)"},
    {command: "alertas", description: "Meus alertas"}, {command: "fundobtc", description: "Painel de fundo do BTC"},
    {command: "fundoeth", description: "Painel de fundo do ETH"}, {command: "operacoes", description: "Diário de operações"},
    {command: "carteiras", description: "Posições das baleias rastreadas"}, {command: "relatorioeth", description: "Relatório completo do ETH"},
    ...(IA ? [{command: "analiseeth", description: "Análise por IA do ETH"}] : []),
    {command: "liq", description: "Liquidações 1h/4h/24h"}, {command: "mapaeth", description: "Mapa de liquidações do ETH"},
    {command: "noticias", description: "Notícias das últimas 24h"},
    {command: "convidar", description: "Convidar alguém para usar o bot"}, {command: "convidados", description: "Ver ou remover convidados"},
    {command: "ajuda", description: "Todos os comandos"}]});
  return r;
}

// ---------- formatação ----------
const f2 = (x, d = 2) => x == null || !isFinite(x) ? "—" : (+x).toLocaleString("pt-BR", {minimumFractionDigits: d, maximumFractionDigits: d});
const pcB = (x, d = 1) => x == null || !isFinite(x) ? "—" : (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d).replace(".", ",") + "%";
const usB = (x, sinal) => { if (x == null || !isFinite(x)) return "—"; const a = Math.abs(x), s = x < 0 ? "−" : sinal ? "+" : "";
  return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + " bi" : a >= 1e6 ? (a / 1e6).toFixed(1) + " mi" : a >= 1e3 ? (a / 1e3).toFixed(0) + " mil" : a.toFixed(0)).replace(".", ","); };
const P = p => p == null || !isFinite(p) ? "—" : pr(p);
const dataBRT = (ms, comHora = true) => new Date(ms).toLocaleString("pt-BR", Object.assign({timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit"}, comHora ? {hour: "2-digit", minute: "2-digit"} : {}));

// ---------- dados de mercado ----------
// velas com reserva: Kraken (spot) → OKX (spot) → Hyperliquid (perpétuo). Guarda por alguns minutos para não
// repetir a mesma consulta (a Kraken recusa com "Too many requests" quando o Cloudflare pede demais).
const MEMO_VELAS = new Map();
const OKX_BAR = {1: "1m", 60: "1H", 240: "4H", 1440: "1Dutc", 10080: "1Wutc"}, HL_BAR = {1: "1m", 15: "15m", 60: "1h", 240: "4h", 1440: "1d", 10080: "1w"};
async function kraken(m, intervalo){
  const k = m + "|" + intervalo, ttl = intervalo <= 60 ? 45e3 : intervalo <= 240 ? 180e3 : 600e3, c = MEMO_VELAS.get(k);
  if (c && Date.now() - c.t < ttl) return c.v;
  if (c && c.p) return c.p;
  const p = (async () => {
    const erros = [];
    const fontes = [
      async () => {
        for (let tent = 0; tent < 2; tent++) {
          const j = await (await fetch("https://api.kraken.com/0/public/OHLC?pair=" + MOEDAS_BOT[m].kr + "&interval=" + intervalo)).json();
          if (j.error && j.error.length) { if (/too many/i.test(j.error[0]) && !tent) { await new Promise(r => setTimeout(r, 1500)); continue; } throw new Error("Kraken " + j.error[0]); }
          const kk = Object.keys(j.result).find(x => x !== "last");
          return j.result[kk].map(x => ({t: x[0] * 1000, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[6]}));
        }
      },
      async () => {
        if (!OKX_BAR[intervalo]) throw new Error("OKX sem esse tempo");
        const j = await (await fetch("https://www.okx.com/api/v5/market/candles?instId=" + m + "-USDT&bar=" + OKX_BAR[intervalo] + "&limit=300")).json();
        if (j.code !== "0" || !j.data || !j.data.length) throw new Error("OKX " + (j.msg || j.code));
        return j.data.map(x => ({t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5]})).reverse();
      },
      async () => {
        if (!MOEDAS_BOT[m].hl || !HL_BAR[intervalo]) throw new Error("Hyperliquid sem essa moeda");
        const ks = await hl({type: "candleSnapshot", req: {coin: MOEDAS_BOT[m].hl, interval: HL_BAR[intervalo], startTime: Date.now() - 720 * intervalo * 6e4, endTime: Date.now()}});
        if (!ks || !ks.length) throw new Error("Hyperliquid vazio");
        return ks.map(x => ({t: x.t, o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +x.v}));
      }];
    for (const f of fontes) { try { const v = await f(); if (v && v.length) return v; } catch (e) { erros.push(e.message); } }
    throw new Error("sem velas de " + m + " (" + erros.join("; ") + ")");
  })();
  MEMO_VELAS.set(k, {t: 0, p});
  try { const v = await p; MEMO_VELAS.set(k, {t: Date.now(), v}); return v; }
  catch (e) { MEMO_VELAS.delete(k); throw e; }
}
// funding (média de 3 dias, por 8h) e open interest de 30 dias em corretora centralizada (Gate → OKX), como o site faz com a Binance
async function fundingCEX(m){
  if (CZ) try { const s = (await mercadosCZ())[m]; const bn = s && s.find(x => /binance/i.test(x.ex) && x.q === "USDT");
    if (bn) { const h = await cz("/funding-rate-history", {symbols: bn.symbol, interval: "1hour", from: Math.floor(Date.now() / 1000) - 3 * 86400, to: Math.floor(Date.now() / 1000)});
      const v = h[0] && h[0].history || []; if (v.length > 24) { const med = v.reduce((a, x) => a + +x.c, 0) / v.length; return {v: fundPct(med), fonte: "Binance"}; } } } catch (e) {}
  try { const j = await (await fetch("https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=" + m + "_USDT&limit=9")).json();
    if (Array.isArray(j) && j.length) return {v: j.reduce((a, x) => a + +x.r, 0) / j.length * 100, fonte: "Gate"}; } catch (e) {}
  try { const j = await (await fetch("https://www.okx.com/api/v5/public/funding-rate-history?instId=" + m + "-USDT-SWAP&limit=9")).json();
    if (j.data && j.data.length) return {v: j.data.reduce((a, x) => a + +x.realizedRate, 0) / j.data.length * 100, fonte: "OKX"}; } catch (e) {}
  try { const f = await hl({type: "fundingHistory", coin: MOEDAS_BOT[m].hl, startTime: Date.now() - 3 * 864e5});
    if (f && f.length) return {v: f.reduce((a, x) => a + +x.fundingRate, 0) / f.length * 100 * 8, fonte: "Hyperliquid"}; } catch (e) {}
  return null;
}
async function oiCEX(m){
  if (CZ) try { const s = (await mercadosCZ())[m]; const bn = s && s.find(x => /binance/i.test(x.ex) && x.q === "USDT");
    if (bn) { const h = await cz("/open-interest-history", {symbols: bn.symbol, interval: "daily", from: Math.floor(Date.now() / 1000) - 31 * 86400, to: Math.floor(Date.now() / 1000), convert_to_usd: "false"});
      const s2 = (h[0] && h[0].history || []).map(x => +x.c).filter(x => x > 0); if (s2.length >= 7) return {pico: Math.max(...s2), atual: s2[s2.length - 1], dias: s2.length, fonte: "Binance"}; } } catch (e) {}
  try { const j = await (await fetch("https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=" + m + "_USDT&interval=1d&limit=30")).json();
    if (Array.isArray(j) && j.length >= 7) { const s = j.map(x => +x.open_interest).filter(x => x > 0); if (s.length >= 7) return {pico: Math.max(...s), atual: s[s.length - 1], dias: s.length, fonte: "Gate"}; } } catch (e) {}
  return null;
}
async function hlCtx(){
  const j = await hl({type: "metaAndAssetCtxs"}); const out = {};
  j[0].universe.forEach((u, i) => out[u.name] = j[1][i]);
  return out;
}
const pega = p => p.catch(() => null);
function emaB(a, n){ const k = 2 / (n + 1), out = []; let e = null, s = 0; a.forEach((x, i) => { if (i < n) { s += x; if (i === n - 1) e = s / n; } else e = x * k + e * (1 - k); out.push(e); }); return out; }
function smaB(a, n){ if (a.length < n) return null; let s = 0; for (let i = a.length - n; i < a.length; i++) s += a[i]; return s / n; }
function rsiB(c, n = 14){ if (c.length <= n) return null; let g = 0, p = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], a = Math.max(d, 0), b = Math.max(-d, 0);
  if (i <= n) { g += a / n; p += b / n; } else { g = (g * (n - 1) + a) / n; p = (p * (n - 1) + b) / n; } } return p === 0 ? 100 : 100 - 100 / (1 + g / p); }
function macdB(c){
  const r = emaB(c, 12), l = emaB(c, 26), m = []; c.forEach((_, i) => { if (r[i] != null && l[i] != null) m.push(r[i] - l[i]); });
  if (m.length < 12) return null;
  const s = emaB(m, 9), h = m.map((x, i) => s[i] == null ? null : x - s[i]).filter(x => x != null);
  let cruz = ""; for (let i = Math.max(1, h.length - 3); i < h.length; i++) { if (h[i - 1] < 0 && h[i] >= 0) cruz = "cruzou p/ cima"; if (h[i - 1] > 0 && h[i] <= 0) cruz = "cruzou p/ baixo"; }
  return {linha: m[m.length - 1], hist: h[h.length - 1], subindo: h[h.length - 1] > h[h.length - 2], subindo2: h[h.length - 1] > h[h.length - 2] && h[h.length - 2] > h[h.length - 3], cruz};
}
function linhaTF(nome, v){
  if (!v || v.length < 30) return `• ${nome}: sem dados`;
  const c = v.map(x => x.c), p = c[c.length - 1], e21 = emaB(c, 21).pop(), s200 = smaB(c, 200), r = rsiB(c), m = macdB(c);
  const pos = x => x == null ? "—" : p >= x ? "acima" : "abaixo";
  return `• ${nome}: MME21 ${pos(e21)} · MMS200 ${s200 ? pos(s200) : "—"} · IFR ${f2(r, 0)}${r >= 70 ? " (sobrecomprado)" : r <= 30 ? " (sobrevendido)" : ""} · MACD ${m ? (m.hist >= 0 ? "positivo" : "negativo") + (m.subindo ? " subindo" : " caindo") + (m.cruz ? ", " + m.cruz : "") : "—"}`;
}

// ---------- base (Gist) ----------
async function base(env){
  IA = !!env.ANTHROPIC_API_KEY; CZ = env.COINALYZE_KEY || null;
  const gid = await acharGist(env);
  const g = await gh(env, "/gists/" + gid);
  const pac = (await conteudo(g, ARQ_SYNC)) || {};
  const dados = pac.dados || {};
  let cfg = {}; try { cfg = JSON.parse(dados.liqmap2 || "{}"); } catch (e) {}
  TG = cfg.telegram && cfg.telegram.token && cfg.telegram.chat ? cfg.telegram : null;
  const bot = (await conteudo(g, ARQ_BOT)) || {};
  const bu = (await conteudo(g, ARQ_BOTU)) || {};
  if (bu.auto == null && bot.auto != null) bu.auto = bot.auto;
  return {gid, g, pac, dados, cfg, bot, bu};
}
async function salvarBot(env, gid, bot){ await gh(env, "/gists/" + gid, {method: "PATCH", body: {files: {[ARQ_BOT]: {content: JSON.stringify(bot)}}}}); }
function linhasDe(dados, m){
  const s = MOEDAS_BOT[m].s; let ds = [];
  try { ds = JSON.parse(dados["liqmap-des-" + s] || "[]"); } catch (e) {}
  return ds;
}

// ---------- preço ----------
async function textoPreco(m, dados){
  const M = MOEDAS_BOT[m];
  const [h1, h4, d1, ctx] = await Promise.all([pega(kraken(m, 60)), pega(kraken(m, 240)), pega(kraken(m, 1440)), M.hl ? pega(hlCtx()) : null]);
  if (!h1) return `Não consegui o preço de ${m} agora. Tente de novo em instantes.`;
  const c = h1.map(x => x.c), p = c[c.length - 1], u24 = h1.slice(-24);
  const L = [`💰 ${m} — ${P(p)} (spot)`];
  L.push(`1h ${pcB((p / c[c.length - 2] - 1) * 100, 2)} · 24h ${pcB((p / c[c.length - 25] - 1) * 100, 2)}` + (d1 ? ` · 7d ${pcB((p / d1[d1.length - 8].c - 1) * 100)} · 30d ${pcB((p / d1[d1.length - 31].c - 1) * 100)}` : ""));
  L.push(`Máx/mín 24h: ${P(Math.max(...u24.map(x => x.h)))} / ${P(Math.min(...u24.map(x => x.l)))}`);
  L.push("", "📈 Tendência");
  L.push(linhaTF("1h", h1)); L.push(linhaTF("4h", h4)); L.push(linhaTF("Diário", d1));
  const x = ctx && M.hl ? ctx[M.hl] : null;
  if (x) {
    const f8 = +x.funding * 100 * 8;
    L.push("", "⚙️ Derivativos (Hyperliquid)");
    L.push(`Funding ${f2(f8, 4)}% por 8h${f8 < 0 ? " (vendidos pagando)" : f8 > 0.03 ? " (comprados pagando caro)" : ""} · OI ${usB(+x.openInterest * +x.markPx)} · volume 24h ${usB(+x.dayNtlVlm)}`);
  }
  const al = linhasDe(dados, m).filter(d => d.alerta && (d.tipo === "horizontal" || d.tipo === "raioH") && d.pts && d.pts[0]).map(d => d.pts[0].p);
  const acima = al.filter(v => v > p).sort((a, b) => a - b)[0], abaixo = al.filter(v => v < p).sort((a, b) => b - a)[0];
  if (acima || abaixo) L.push("", `🔔 Seus alertas mais perto: ${acima ? "acima " + P(acima) + " (" + pcB((acima / p - 1) * 100) + ")" : ""}${acima && abaixo ? " · " : ""}${abaixo ? "abaixo " + P(abaixo) + " (" + pcB((abaixo / p - 1) * 100) + ")" : ""}`);
  // leitura rápida
  const ler = [];
  if (d1) { const cd = d1.map(k => k.c), s200 = smaB(cd, 200), r = rsiB(cd), mm = macdB(cd);
    if (s200) ler.push(p >= s200 ? "acima da média de 200 dias (tendência longa de alta)" : "abaixo da média de 200 dias (tendência longa de baixa)");
    if (r != null && r <= 30) ler.push("IFR diário sobrevendido");
    if (r != null && r >= 70) ler.push("IFR diário sobrecomprado");
    if (mm && mm.linha < 0 && mm.subindo2) ler.push("MACD diário perdendo força vendedora");
    if (mm && mm.linha > 0 && !mm.subindo && mm.hist > 0) ler.push("MACD diário perdendo força compradora"); }
  if (x && +x.funding < 0) ler.push("funding negativo: mercado vendido, combustível para repique");
  if (ler.length) L.push("", "🧭 Leitura: " + ler.join("; ") + ".");
  return L.join("\n");
}

// ---------- painel de fundo (versão do bot) ----------
// Hash Ribbons (mesma regra do site, fundo-calc.js): hashrate do BTC, média 30 dias vs 60 dias
async function hashSerieB(){
  try { const d = await (await fetch("https://mempool.space/api/v1/mining/hashrate/6m", {cf: {cacheTtl: 3600}})).json();
    const s = (d.hashrates || []).map(x => [x.timestamp * 1000, x.avgHashrate / 1e18]).filter(x => x[1] > 0); if (s.length >= 60) return s; } catch (e) {}
  const d = await (await fetch("https://api.blockchain.info/charts/hash-rate?timespan=200days&format=json", {cf: {cacheTtl: 3600}})).json();
  const s = (d.values || []).map(x => [x.x * 1000, x.y / 1e6]).filter(x => x[1] > 0); if (s.length < 60) throw new Error("poucos dados"); return s;
}
function hashRibbonsB(serie){
  const s = serie.slice().sort((a, b) => a[0] - b[0]), DIA = 864e5;
  const media = (i, dias) => { const t0 = s[i][0] - dias * DIA; let soma = 0, n = 0; for (let j = i; j >= 0 && s[j][0] > t0; j--) { soma += s[j][1]; n++; } return soma / n; };
  const ini = s.findIndex(x => x[0] >= s[0][0] + 60 * DIA); if (ini < 0) return null;
  const r = []; for (let i = ini; i < s.length; i++) r.push({t: s[i][0], m30: media(i, 30), m60: media(i, 60)});
  const u = r[r.length - 1], cap = u.m30 < u.m60;
  let cruz = null; for (let i = r.length - 1; i > 0; i--) { const a = r[i - 1].m30 < r[i - 1].m60, b = r[i].m30 < r[i].m60; if (a !== b) { cruz = {t: r[i].t, paraCima: a && !b}; break; } }
  const dias = cruz ? Math.round((u.t - cruz.t) / DIA) : null;
  const st = !cap && cruz && cruz.paraCima && dias <= 30 ? 2 : cap ? 1 : 0;
  return {st, valor: (st === 2 ? "fim da capitulação há " + dias + " dias" : cap ? "capitulação" + (cruz ? " há " + dias + " dias" : "") : "sem capitulação") + " (30d " + f2(u.m30, 0) + " vs 60d " + f2(u.m60, 0) + " EH/s)"};
}
// Painel de fundo do bot: o MESMO cálculo do site (RelCore.fundo — Zona × Gatilho, pesos, folga e "?"), com as fontes
// que o servidor alcança: velas da Kraken, funding/OI pela Coinalyze (reserva: Gate/OKX/Hyperliquid) e os arquivos do site.
// comp: dados já buscados para reaproveitar entre BTC e ETH (flx, fng, mvrv, hash, dem, acum, fdados, calib, d<M>, w<M>).
const URL_SITE = "https://geffmb.github.io/liqmap/";
async function compFundo(o = {}){
  const h = Math.floor(Date.now() / 36e5), arq = n => pega(fetch(URL_SITE + n + "?t=" + h).then(r => r.ok ? r.json() : null));
  return {flx: o.flx || pega(fetch(URL_FLUXOS).then(r => r.json())), fng: o.fng || pega(fetch("https://api.alternative.me/fng/?limit=7").then(r => r.json())),
    mvrv: pega(fetch("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc,eth&metrics=CapMVRVCur,PriceUSD&frequency=1d&page_size=60&start_time=" + new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10)).then(r => r.json())),
    hash: pega(hashSerieB().then(s => s && s.length ? {s, fonte: "mempool.space / blockchain.com"} : null)),
    dem: arq("demanda.json"), acum: arq("acumulacao.json"), fdados: arq("fundo-dados.json"), calib: arq("fundo-calib.json")};
}
async function calcFundo(m, comp = {}, bot = null){
  const M = MOEDAS_BOT[m]; if (!M.cm) return null;
  const c = comp.dem !== undefined ? comp : Object.assign(await compFundo(comp), comp);
  const [w1, d1, flx, fund, oi, fng, mvrv, hash, dem, acum, fdados, calib] = await Promise.all([c["w" + m] || pega(kraken(m, 10080)), c["d" + m] || pega(kraken(m, 1440)),
    c.flx, pega(fundingCEX(m)), pega(oiCEX(m)), c.fng, c.mvrv, c.hash, c.dem, c.acum, c.fdados, c.calib]);
  let oiPico = oi ? {d: (oi.atual / oi.pico - 1) * 100, dias: oi.dias, fonte: oi.fonte} : null;
  if (!oiPico && bot) { const h = (bot.oiHist || {})[m] || []; if (h.length >= 7) { const pico = Math.max(...h.map(x => x[1])); oiPico = {d: (h[h.length - 1][1] / pico - 1) * 100, dias: h.length, fonte: "Hyperliquid"}; } }
  const vc = k => Array.isArray(k) && k.length ? k.map(x => ({t: x.t, c: x.c})) : null;
  const f = await RelCore.fundo(M.s, {flx, dia: vc(d1), sem: vc(w1), fngJ: fng, mvrvJ: mvrv, hashS: hash, dem, acum, fdados, calib,
    funding: async () => fund && fund.v != null ? [fund.v] : null, fundingFonte: fund ? fund.fonte : "", oiPico: oiPico || {erro: "sem open interest agora"},
    spotFut: comp.spotFut || {erro: "à vista × futuros só no relatório"}, contasLong: comp.contasLong, ant: bot && bot.fundoEst && bot.fundoEst[m] || {}, urlBase: URL_SITE});
  if (!f) return null;
  f.n = f.zona.n + f.gat.n; f.meio = f.zona.meio + f.gat.meio; f.cat = f.leitura.cat;
  if (bot) { bot.fundoEst = bot.fundoEst || {}; bot.fundoEst[m] = Object.assign({}, bot.fundoEst[m] || {}, f.est); }
  return f;
}
function aplicarOI(){}   // (o open interest da Hyperliquid agora entra direto em calcFundo)
const faixaFundo = f => f && f.leitura ? f.leitura.txt : "—";
function textoFundo(m, f){
  const ic = x => x.st === 2 ? "✅" : x.st === 1 ? "⚠️" : x.st === 0 ? "✖" : "?";
  const L = [`🎯 Painel de fundo ${m}: ${RelCore.placarFundo(f)}`, `→ ${f.leitura.txt}`];
  if (f.leitura.falta.length && f.leitura.cat !== "longe") L.push(`Falta para confirmar a virada: ${f.leitura.falta.join("; ")}.`);
  if (f.leitura.hist) { const h = f.leitura.hist; L.push(`Histórico (desde ${h.desde}): com essa leitura, ${m} mais alto 90 dias depois em ${Math.round(h.alta90)}% das vezes (mediana ${RelCore.pc(h.ret90)}).`); }
  for (const [g, tit] of [["zona", "ZONA — está barato?"], ["gatilho", "GATILHO — a virada começou?"], ["contexto", "Contexto (fora da nota)"]]) {
    const it = f.out.filter(x => x.grupo === g); if (!it.length) continue;
    L.push("", tit); for (const x of it) L.push(`${ic(x)} ${x.nome}: ${x.valor}`); }
  if (f.out.some(x => x.st === -1)) L.push("", "? = fonte fora do ar ou dado incompleto agora (fica fora da conta).");
  L.push("", "Zona enche semanas antes do fundo; o Gatilho diz quando a virada começou. Fontes do bot: Kraken, Coinalyze (Binance), CoinMetrics, BGeometrics e as páginas do site.");
  return L.join("\n");
}

// ---------- relatório ----------
// ---------- relatório do bot: baleias × varejo, futuros por período e "o que mudou" ----------
// Baleias × varejo pelo servidor: Gate e OKX publicam os top traders; Bybit e Bitget só o varejo.
// (Os top traders da Binance ficam de fora: a Binance bloqueia servidores dos EUA, onde o Worker roda.)
async function baleiasServ(m){
  const pr = r => r > 0 ? r / (1 + r) * 100 : null, j = u => fetch(u, {headers: {"User-Agent": "liqmap-vigia"}}).then(r => r.json());
  const [g, okA, okT, okOI, by, bg] = await Promise.all([
    pega(j(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${m}_USDT&interval=1h&limit=720`)),   // a mesma série do mapa (1 consulta só)
    pega(j(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio-contract?instId=${m}-USDT-SWAP&period=1H&limit=1`)),
    pega(j(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader?instId=${m}-USDT-SWAP&period=1H&limit=1`)),
    pega(j(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${m}-USDT-SWAP`)),
    pega(j(`https://api.bybit.com/v5/market/account-ratio?category=linear&symbol=${m}USDT&period=1h&limit=1`)),
    pega(j(`https://api.bitget.com/api/v2/mix/market/account-long-short?symbol=${m}USDT&period=1h`))]);
  const out = {ex: {}, so: {}};
  const gx = Array.isArray(g) && g.length ? g[g.length - 1] : null;
  if (gx && pr(+gx.lsr_account) != null && pr(+gx.top_lsr_size) != null) out.ex.Gate = {varejo: pr(+gx.lsr_account), baleias: pr(+gx.top_lsr_size), oiUsd: +gx.open_interest_usd || 0};
  const okv = okA && okA.data && okA.data[0], okt = okT && okT.data && okT.data[0];
  if (okv && okt && pr(+okv[1]) != null && pr(+okt[1]) != null) out.ex.OKX = {varejo: pr(+okv[1]), baleias: pr(+okt[1]), oiUsd: okOI && okOI.data && okOI.data[0] ? +okOI.data[0].oiUsd || 0 : 0};
  for (const e of Object.values(out.ex)) e.delta = e.baleias - e.varejo;
  const y = by && by.result && by.result.list && by.result.list[0]; if (y) out.so.Bybit = +y.buyRatio * 100;
  const tb = bg && Array.isArray(bg.data) && bg.data.length ? bg.data[bg.data.length - 1] : null; if (tb && pr(+tb.longShortAccountRatio) != null) out.so.Bitget = pr(+tb.longShortAccountRatio);
  const l = Object.values(out.ex), soma = l.reduce((a, e) => a + (e.oiUsd || 0), 0), w = e => soma > 0 ? (e.oiUsd || 0) : 1, ws = soma > 0 ? soma : l.length;
  if (l.length) out.media = {varejo: l.reduce((a, e) => a + e.varejo * w(e), 0) / ws, baleias: l.reduce((a, e) => a + e.baleias * w(e), 0) / ws, delta: l.reduce((a, e) => a + e.delta * w(e), 0) / ws};
  return out;
}
// mesma classificação da página Futuros e do relatório do site
const STATUS_FUT = (dp, doi, min) => { const lim = 0.025 * Math.sqrt(min / 5), p = dp > lim * 1.5 ? 1 : dp < -lim * 1.5 ? -1 : 0, o = doi > lim ? 1 : doi < -lim ? -1 : 0;
  return p > 0 && o > 0 ? "Compradores entrando" : p < 0 && o > 0 ? "Vendedores entrando" : p > 0 && o < 0 ? "Shorts fechando" : p < 0 && o < 0 ? "Longs saindo"
    : p > 0 ? "Alta sem alavancagem (spot puxando)" : p < 0 ? "Queda sem alavancagem (spot puxando)" : o > 0 ? "Posições acumulando" : o < 0 ? "Desalavancando" : "Neutro"; };
const ARQ_REL = "liqmap-relatorio.json";   // último relatório de cada moeda (o mesmo arquivo que o site usa para a seção 6c)

// O texto do relatório é montado por RelCore.montar (relatorio-core.js, copiado no fim deste arquivo): o MESMO
// código do relatório do site. Aqui ficam só as fontes que o servidor alcança: Binance à vista (data-api.binance.vision),
// futuros da Binance pela Coinalyze (a Binance Futuros bloqueia o Cloudflare), Gate/OKX/Bybit/Bitget e Hyperliquid.
const ULT_MAPA = {};
async function textoRelatorio(m, dados, bot, extra = null){
  const M = MOEDAS_BOT[m], s = M.s, agoraS = Math.floor(Date.now() / 1000), agora = Date.now(), vis = "https://data-api.binance.vision/api/v3";
  const kv = k => Array.isArray(k) ? RelCore.kl(k) : null, jget = u => fetch(u, {cf: {cacheTtl: 60}}).then(r => { if (!r.ok) throw new Error(new URL(u).host + " " + r.status); return r.json(); });
  // mapa primeiro: é das partes mais importantes e não pode ficar de fora pelo limite de consultas do Cloudflare
  let cfg0 = {}; try { cfg0 = JSON.parse((dados && dados.liqmap2) || "{}"); } catch (e) {}
  // se a Gate recusar agora, usa o último mapa bom desta moeda (até 45 min) guardado na memória do Worker
  let mapaErro = null;
  const mapaP = cfg0.relMapa !== false && MOEDAS_LIQ.includes(m) ? textoMapa(m, true).catch(e => { mapaErro = String(e && e.message || e).slice(0, 80); return null; }).then(x => {
    if (x) { ULT_MAPA[m] = {t: Date.now(), x}; return x; }
    const u = ULT_MAPA[m]; return u && Date.now() - u.t < 45 * 60e3 ? Object.assign({}, u.x, {velhoMin: Math.round((Date.now() - u.t) / 60e3)}) : null; }) : Promise.resolve(null);
  // derivativos da Binance pela Coinalyze
  let dz = null;
  if (CZ && MOEDAS_LIQ.includes(m)) try {
    const mk = (await mercadosCZ())[m] || [], bn = mk.find(x => /binance/i.test(x.ex) && x.q === "USDT");
    if (bn) {
      const q = (c, p) => pega(cz(c, Object.assign({symbols: bn.symbol, to: agoraS}, p))), h0 = r => r && r[0] && r[0].history || null;
      const [o1, o4, od, o5, oi5, oiH, fAt, fH, ls, oiA] = await Promise.all([
        q("/ohlcv-history", {interval: "1hour", from: agoraS - 46 * 86400}), q("/ohlcv-history", {interval: "4hour", from: agoraS - 84 * 86400}),
        q("/ohlcv-history", {interval: "daily", from: agoraS - 520 * 86400}), pega(cz("/ohlcv-history", {symbols: bn.symbol, interval: "5min", from: agoraS - 86400 - 900, to: agoraS})),
        q("/open-interest-history", {interval: "5min", from: agoraS - 86400 - 600, convert_to_usd: "false"}),
        q("/open-interest-history", {interval: "1hour", from: agoraS - 31 * 86400, convert_to_usd: "false"}),
        pega(cz("/funding-rate", {symbols: bn.symbol})), pega(cz("/funding-rate-history", {symbols: mk.filter(x => x.q === "USDT").map(x => x.symbol).join(","), interval: "1hour", from: agoraS - 3 * 86400, to: agoraS})).then(r => r && r.filter(x => x.symbol === bn.symbol)),
        q("/long-short-ratio-history", {interval: "1hour", from: agoraS - 26 * 3600}),
        pega(cz("/open-interest-history", {symbols: mk.map(x => x.symbol).join(","), interval: "5min", from: agoraS - 86400 - 900, to: agoraS, convert_to_usd: "true"}))]);
      const vc = h => h && h.length ? h.map(x => ({t: x.t * 1000, o: +x.o, h: +x.h, l: +x.l, c: +x.c, q: +x.v * +x.c, b: +x.bv * +x.c})) : null;
      dz = {mk, H1: vc(h0(o1)), H4: vc(h0(o4)), D1: vc(h0(od)), M: vc(h0(o5)), oi5: h0(oi5), oiH: h0(oiH), fAt: fAt && fAt[0] ? +fAt[0].value : null, fH: h0(fH), ls: h0(ls), oiA, M5: h0(o5)};
    }
  } catch (e) { dz = null; }
  let cfgS = {}; try { cfgS = JSON.parse((dados && dados.liqmap2) || "{}"); } catch (e) {}
  let cart = []; try { cart = JSON.parse((dados && dados["liqmap-carteiras"]) || "[]"); } catch (e) {}
  // carteiras que o vigia (a cada minuto) viu SEM posição nesta moeda não precisam ser consultadas de novo agora
  if (ORC && extra && extra.b && extra.b.g) try {
    const cv = await conteudo(extra.b.g, ARQ_CART);
    if (cv && cv.snaps && Date.now() / 1000 - cv.ultimo < 10 * 60) for (const c of cart) { const sn = cv.snaps[c.addr];
      if (sn && !sn[m]) ORC.memo.set("POST https://api.hyperliquid.xyz/info " + JSON.stringify({type: "clearinghouseState", user: c.addr}), Promise.resolve(new Response(JSON.stringify({assetPositions: []}), {headers: {"content-type": "application/json"}}))); }
  } catch (e) {}
  const usarMapa = cfgS.relMapa !== false;
  // velas à vista: só para o fluxo spot × futuros (a tendência usa as velas dos futuros, como no site).
  // Com a Binance à vista bloqueando o servidor, a reserva (OKX/Kraken) não tem compra a mercado: nem busca.
  // preBn: as velas, o preço e o livro da Binance à vista vieram prontos do robô do GitHub, então o bloqueio não importa
  const bnPronta = !!(extra && extra.preBn), bnBloq = !bnPronta && Date.now() < BN_BLOQ_ATE, temFut = !!(dz && dz.H1 && dz.H1.length > 24);
  const acumP = pega(jget(SITE + "acumulacao.json"));
  const alavP = pega(jget(SITE + "alavancagem.json"));
  const [w1, sh1, sd1, sh4, spotJ, btcJ, flx, dem, urpd, evJ, mapaG, bal] = await Promise.all([
    pega(jget(`${vis}/klines?symbol=${s}&interval=1w&limit=1000`)), bnBloq && temFut ? null : pega(jget(`${vis}/klines?symbol=${s}&interval=1h&limit=${temFut ? 200 : 1000}`)),
    bnBloq && temFut ? null : pega(jget(`${vis}/klines?symbol=${s}&interval=1d&limit=${temFut ? 40 : 500}`)), bnBloq ? null : pega(jget(`${vis}/klines?symbol=${s}&interval=4h&limit=181`)),
    pega(jget(`${vis}/ticker/price?symbol=${s}`)), m === "BTC" ? null : pega(jget(`${vis}/ticker/price?symbol=BTCUSDT`)),
    pega(jget(URL_FLUXOS)), pega(jget(SITE + "demanda.json")), pega(jget(SITE + "urpd.json")), pega(jget(URL_EVENTOS)),
    mapaP, MOEDAS_LIQ.includes(m) ? pega(baleiasServ(m)) : null]);
  const W1 = kv(w1), SH1 = kv(sh1), SD1 = kv(sd1), SH4 = kv(sh4), spot = spotJ ? +spotJ.price : null;
  const semAgr = k => Array.isArray(k) && k.length > 0 && k[k.length - 1][10] === null;   // velas da reserva (OKX/Kraken) não têm compra a mercado
  const fluxoSpot = !!sh1 && !semAgr(sh1);
  const fut = dz && dz.M && dz.M.length ? dz.M[dz.M.length - 1].c : dz && dz.H1 && dz.H1.length ? dz.H1[dz.H1.length - 1].c : null;
  const preco = fut || spot || (SH1 ? SH1[SH1.length - 1].c : null);
  // open interest: série de 5 min (6b), 1 leitura por dia nos últimos 30 dias (alavancagem e pico/mínima) e variação de 24h
  let oiQ = null, oiSerie = [], oiD = null, oi24 = null, oi24usd = null;
  if (dz && dz.oi5 && dz.oi5.length) { oiSerie = dz.oi5.map(x => ({t: x.t * 1000, q: +x.c})); oiQ = oiSerie[oiSerie.length - 1].q; }
  if (dz && dz.oiH && dz.oiH.length > 24) {
    const h = dz.oiH, porDia = new Map(); for (const x of h) porDia.set(Math.floor(x.t / 86400), x);
    const pxDia = new Map((dz.D1 || SD1 || []).map(k => [Math.floor(k.t / 864e5), k.c]));
    oiD = [...porDia.entries()].sort((a, b) => a[0] - b[0]).slice(-30).map(([d, x]) => ({t: d * 864e5, q: +x.c, v: +x.c * (pxDia.get(d) || preco)}));
    if (oiQ == null) oiQ = +h[h.length - 1].c;
    const r24 = h.filter(x => x.t <= agoraS - 86400).pop();
    if (r24 && oiQ) { oi24 = (oiQ / +r24.c - 1) * 100;
      const p24 = (dz.H1 || []).filter(k => k.t <= r24.t * 1000).pop(); if (p24 && preco) oi24usd = (oiQ * preco / (+r24.c * p24.c) - 1) * 100; }
  }
  const lsU = dz && dz.ls && dz.ls.length ? dz.ls[dz.ls.length - 1] : null;
  const hb = flx && flx.hlBaleias && flx.hlBaleias.moedas && flx.hlBaleias.moedas[m];
  const hl = hb && agoraS - flx.hlBaleias.t < 6 * 3600 ? {lidas: flx.hlBaleias.lidas, longUsd: hb.long, shortUsd: hb.short, nL: hb.nL, nS: hb.nS, quando: "às " + horaBRT(flx.hlBaleias.t)} : null;
  const ds = linhasDe(dados || {}, m), hs = ds.filter(d => (d.tipo === "horizontal" || d.tipo === "raioH") && d.pts && d.pts[0]);
  // foto anterior (site ou bot) guardada no Gist, para a seção 6c
  let mapaRel = null, ant = null;
  if (extra && extra.publico) { ant = extra.ant; if (ant && ant.s !== s) ant = null; }
  if (extra && extra.b && extra.b.g) { try { mapaRel = (await conteudo(extra.b.g, ARQ_REL)) || {}; ant = mapaRel[s] || null;
    if (ant && ((ant.s && ant.s !== s) || (ant.preco && preco && Math.abs(Math.log(preco / ant.preco)) >= Math.log(1.5)))) ant = null; } catch (e) {} }
  const [sf, fundo, ex] = await Promise.all([
    // na conferência, sem o 2º painel de fundo (consome ~8 consultas do limite de 50 do Cloudflare)
    MOEDAS_LIQ.includes(m) ? pega(conferir(m, {bot: bot || {}, semFundo: true})) : Promise.resolve({erro: "moeda sem segunda fonte"}),
    M.cm ? pega(RelCore.fundo(s, {flx, dia: dz && dz.D1 && dz.D1.length >= 200 ? dz.D1 : null, sem: Array.isArray(w1) && w1.length >= 200 ? w1 : null,
      funding: async () => { if (dz && dz.fH && dz.fH.length) return dz.fH.map(x => fundPct(+x.c)); const f = await fundingCEX(m); return f && f.v != null ? [f.v] : null; },
      fundingFonte: dz && dz.fH ? "Binance, pela Coinalyze" : "Hyperliquid",
      oi30: async () => oiD && oiD.length ? oiD.map(x => x.q) : null, oiFonte: "Binance, pela Coinalyze",
      dem, acum: acumP, urlBase: SITE, ant: bot && bot.fundoEst && bot.fundoEst[m] || {}, contasLong: lsU ? +lsU.l : undefined,
      // gatilho "à vista liderando": compra a mercado líquida (US$) do à vista (Binance) × futuros (Binance, pela Coinalyze)
      spotFut: (() => { const liq = (k, n) => k && k.length >= n && k[k.length - 1].b != null && isFinite(k[k.length - 1].b) ? k.slice(-n).reduce((a, x) => a + 2 * x.b - x.q, 0) : null;
        const sp7 = fluxoSpot && !semAgr(sd1) ? liq(SD1, 7) : null; if (sp7 == null) return {erro: bnBloq ? "a Binance à vista bloqueou o servidor agora" : "sem velas à vista"};
        return {sp7, sp1: liq(SD1, 1), f7: dz ? liq(dz.D1, 7) : null, f1: dz ? liq(dz.D1, 1) : null, fonte: "Binance"}; })()})) : Promise.resolve(null),
    RelCore.extras({simb: s, base: m, preco, carteiras: cart, hl: !!M.hl})]);
  const notas = [];
  if (dz) notas.push("velas, tendência, níveis, fluxo, open interest e funding dos futuros da Binance pela Coinalyze", "top traders e basis exatos da Binance só no relatório do site (a Binance bloqueia o servidor do bot)");
  else notas.push("sem dados de futuros agora: preço, tendência e níveis do mercado à vista da Binance");
  if (!fluxoSpot) notas.push("a Binance à vista bloqueou o servidor agora: semanal, livro e retornos pela OKX/Kraken, e sem o fluxo spot × futuros (seção 5)");
  // preço do BTC para o URPD: se a Binance/OKX não responderem, o da Hyperliquid (a conferência já buscou: não gasta consulta)
  const pBtcHL = m !== "BTC" && !btcJ ? await pega(hlCtx()).then(c => c && c.BTC ? +c.BTC.markPx : null) : null;
  // com a Binance à vista bloqueada, o preço à vista é o da Kraken buscado agora pela conferência (o mesmo da seção 10)
  const spotR = (bnBloq || !spot) && sf && sf.preco && sf.preco.kraken ? sf.preco.kraken : spot;
  const D = {origem: "bot", base: m, simb: s, agora, preco, spot: spotR, basis: fut && spotR ? (fut / spotR - 1) * 100 : null, notas,
    H1: temFut ? dz.H1 : SH1, H1n: temFut ? dz.H1 : SH1, H4: dz && dz.H4 && dz.H4.length >= 30 ? dz.H4 : null, D1: dz && dz.D1 && dz.D1.length >= 30 ? dz.D1 : null, D1t: dz && dz.D1 && dz.D1.length >= 200 ? dz.D1 : SD1, W1,
    SH1: dz && fluxoSpot ? SH1 : null, SD1: fluxoSpot ? SD1 : null, SH4: fluxoSpot ? SH4 : null,
    M: dz ? dz.M : null, mMin: 5, oiSerie, oiQ, mk: preco, oiD, oi24, oi24usd,
    funding: dz && dz.fAt != null ? {atual: fundPct(dz.fAt), med3: dz.fH && dz.fH.length ? fundPct(dz.fH.reduce((a, x) => a + +x.c, 0) / dz.fH.length) : null} : null,
    ls: lsU ? {ratio: +lsU.r, pct: +lsU.l} : null, top: null, bal: bal && bal.media ? bal : null, hl,
    oiPer: dz ? (() => { try { return linhasOIcorretoras(dz.oiA, dz.mk, dz.M5, bot && bot.oiR && bot.oiR[m], m); } catch (e) { return null; } })() : null,
    urpd, pBtc: m === "BTC" ? preco : btcJ ? +btcJ.price : pBtcHL,
    linhas: hs.map(d => ({p: d.pts[0].p, alerta: d.alerta, nota: d.nota})), zonas: ds.filter(d => d.tipo === "zonaLiq" || d.tipo === "retangulo").length,
    usarMapa, mapa: mapaG ? {shorts: mapaG.acima.map(z => ({preco: z.pico, dist: z.dist, forca: z.forca})), longs: mapaG.abaixo.map(z => ({preco: z.pico, dist: z.dist, forca: z.forca})), acima5: mapaG.acima5, fonte: "gate"} : null,
    ant, flx, dem, fundo, eventos: evJ && evJ.eventos || [], sf, ex, acum: await acumP, alav: await alavP.then(a => a && a[m] ? Object.assign({calib: a.calib && a.calib[m], atualizadoCZ: a.atualizadoCZ}, a[m]) : null)};
  let {texto, snap} = RelCore.montar(D);
  if (!mapaG && mapaErro) texto = texto.replace("- mapa indisponível agora", `- mapa indisponível agora (${mapaErro})`);
  // diagnóstico: quantas consultas o relatório gastou do limite do Cloudflare (para saber se algo ficou de fora por isso)
  if (ORC) texto = texto.replace("Observação: estimativas", `Diagnóstico do bot: ${ORC.n} de ${ORC.max} consultas usadas` + (ORC.pulados ? `, ${ORC.pulados} puladas pelo limite do Cloudflare (partes "indisponível" podem ser por isso)` : ", nenhuma pulada pelo limite") + ".\n\nObservação: estimativas");
  if (mapaG && mapaG.velhoMin) texto = texto.replace("4) MAPA DE LIQUIDAÇÕES (estimativa: modelo do LiqMap com open interest e velas da Gate, 30 dias)", `4) MAPA DE LIQUIDAÇÕES (estimativa: modelo do LiqMap com open interest e velas da Gate, 30 dias — mapa de ${mapaG.velhoMin} min atrás: a Gate recusou o servidor agora)`);
  if (!bnPronta && Date.now() < BN_BLOQ_ATE) texto = texto.replace("- Binance à vista: até", "- OKX à vista (a Binance bloqueou o servidor do bot agora): até").replace(/à vista na Binance\)/g, "à vista na Kraken, meses montados com as velas semanais)");
  if (mapaRel && snap.preco && extra && extra.env) { try { mapaRel[s] = snap; await gh(extra.env, "/gists/" + extra.b.gid, {method: "PATCH", body: {files: {[ARQ_REL]: {content: JSON.stringify(mapaRel)}}}}); } catch (e) { console.log("6c", e.message); } }
  if (extra && extra.publico) return {texto, snap};
  return texto;
}
// perfil de volume: POC (preço com mais volume) e área de valor (70%)
function perfilVol(v){
  if (!v || v.length < 10) return null;
  const lo = Math.min(...v.map(x => x.l)), hi = Math.max(...v.map(x => x.h)), N = 120, w = (hi - lo) / N || 1, b = new Float64Array(N);
  for (const k of v) { const i0 = Math.max(0, Math.floor((k.l - lo) / w)), i1 = Math.min(N - 1, Math.floor((k.h - lo) / w)), q = (k.v || 1) / (i1 - i0 + 1); for (let i = i0; i <= i1; i++) b[i] += q; }
  let poc = 0; for (let i = 1; i < N; i++) if (b[i] > b[poc]) poc = i;
  const tot = b.reduce((a, x) => a + x, 0); let s = b[poc], a = poc, z = poc;
  while (s < tot * 0.7 && (a > 0 || z < N - 1)) { const ba = a > 0 ? b[a - 1] : -1, bz = z < N - 1 ? b[z + 1] : -1; if (bz >= ba) s += b[++z]; else s += b[--a]; }
  return {poc: lo + (poc + 0.5) * w, val: lo + a * w, vah: lo + (z + 1) * w};
}
// POCs de cada dia (ou semana) que o preço ainda não voltou a tocar
function pocsNus(v, seg, n, tipo){
  const grupos = new Map();
  const desl = seg === 7 * 86400 ? 4 * 86400 : 0;   // semanas começando na segunda-feira (o dia 0 do Unix é uma quinta)
  for (const k of v) { const g = Math.floor((k.t / 1000 - desl) / seg) * seg + desl; if (!grupos.has(g)) grupos.set(g, []); grupos.get(g).push(k); }
  const ks = [...grupos.keys()].sort((a, b) => a - b).slice(-n - 1, -1), out = [];
  for (const g of ks) { const pf = perfilVol(grupos.get(g)); if (!pf) continue;
    const depois = v.filter(k => k.t / 1000 >= g + seg);
    if (depois.length && !depois.some(k => k.l <= pf.poc && k.h >= pf.poc)) out.push({tipo, ini: g, poc: pf.poc}); }
  return out;
}

// ---------- alertas ----------
function lerPrecoTxt(t, ref){
  t = String(t).trim().replace(/\s|\$/g, ""); if (!t) return null;
  if (t.includes(",")) return +t.replace(/\./g, "").replace(",", ".");
  const a = +t, b = +t.replace(/\./g, "");
  if (!isFinite(a)) return null;
  if (!t.includes(".") || !ref) return a;
  return Math.abs(Math.log(a / ref)) <= Math.abs(Math.log(b / ref)) ? a : b;
}
const MARCAR_APAGADOS = [];   // ids de desenhos apagados pelo bot: vão para pac.apagados (lista de apagados que os computadores respeitam)
async function mexerDesenhos(env, sym, f){
  const gid = await acharGist(env);
  const g = await gh(env, "/gists/" + gid);
  const pac = (await conteudo(g, ARQ_SYNC)) || {}; pac.dados = pac.dados || {}; pac.mod = pac.mod || {};
  const k = "liqmap-des-" + sym; let ds = []; try { ds = JSON.parse(pac.dados[k] || "[]"); } catch (e) {}
  const r = f(ds);
  if (r === false) return false;
  pac.dados[k] = JSON.stringify(ds); pac.mod[k] = Date.now(); pac.atualizado = Date.now();
  if (MARCAR_APAGADOS.length) { pac.apagados = pac.apagados || {}; for (const id of MARCAR_APAGADOS.splice(0)) if (id) pac.apagados[id] = Date.now(); }
  await gh(env, "/gists/" + gid, {method: "PATCH", body: {files: {[ARQ_SYNC]: {content: JSON.stringify(pac)}}}});
  return r;
}
async function criarAlerta(env, m, args){
  const M = MOEDAS_BOT[m];
  const h1 = await pega(kraken(m, 60)); const ref = h1 ? h1[h1.length - 1].c : null;
  const [ptxt, ...resto] = args.split(/\s+/);
  const pc = ptxt.match(/^([+-]?\d+(?:[.,]\d+)?)%$/);
  const p = pc ? (ref ? ref * (1 + parseFloat(pc[1].replace(",", ".")) / 100) : null) : lerPrecoTxt(ptxt, ref);
  if (!p || !isFinite(p) || p <= 0) return `Faltou o preço. Exemplo: /alerta${m} ${ref ? Math.round(ref) : 1000}`;
  if (ref && Math.abs(p / ref - 1) > 0.6) return `${P(p)} está muito longe do preço atual de ${m} (${P(ref)}). Confira o valor.`;
  const nota = resto.join(" ").slice(0, 40);
  const agora = Date.now();
  await mexerDesenhos(env, M.s, ds => { ds.push(Object.assign({id: "t" + agora.toString(36), tipo: "horizontal", pts: [{t: Math.floor(agora / 1000), p}], alerta: true, alertaDesde: agora, mod: agora}, nota ? {nota} : {})); });
  return `✅ Alerta criado: ${m} em ${P(p)}${ref ? " (" + pcB((p / ref - 1) * 100) + " do preço atual " + P(ref) + ")" : ""}${nota ? ' — "' + nota + '"' : ""}\nA linha aparece no gráfico do site e o aviso chega aqui quando o preço tocar.`;
}
async function listarAlertas(dados, filtro, bu = {}){
  const linhas = [], botoes = [];
  for (const a of bu.ind || []) { if (filtro && filtro !== a.m) continue;
    linhas.push(`📊 ${a.m} ${descInd(a)}`); botoes.push([{text: "🗑 " + a.m + " " + a.tipo.toUpperCase() + " " + NOME_TF[a.iv], callback_data: "deli:" + a.m + ":" + a.id}]); }
  for (const m of Object.keys(MOEDAS_BOT)) {
    if (filtro && filtro !== m) continue;
    for (const d of linhasDe(dados, m)) {
      if (!d.alerta || !d.pts || !d.pts[0]) continue;
      const desc = (d.tipo === "horizontal" || d.tipo === "raioH") ? P(d.pts[0].p) : d.tipo === "linha" ? "linha inclinada" : d.tipo;
      linhas.push(`🔔 ${m} ${desc}${d.nota ? ' "' + d.nota + '"' : ""}`);
      if (d.id) botoes.push([{text: "🔕 " + m + " " + desc, callback_data: "off:" + m + ":" + d.id}, {text: "🗑 apagar", callback_data: "del:" + m + ":" + d.id}]);
    }
  }
  if (!linhas.length) return {txt: "Nenhum alerta ligado" + (filtro ? " em " + filtro : "") + ". Crie com /alertaBTC 60000 ou /alertaBTC ifr 30 diário"};
  return {txt: "Seus alertas (🔕 desliga o alerta e mantém a linha; 🗑 apaga):\n\n" + linhas.join("\n"), extra: {reply_markup: {inline_keyboard: botoes.slice(0, 40)}}};
}

// ---------- recebe as mensagens do Telegram ----------
async function atenderTelegram(env, upd, b){
  if (!TG) return;
  const cq = upd.callback_query, msg = upd.message;
  const chat = cq ? cq.message && cq.message.chat && cq.message.chat.id : msg && msg.chat && msg.chat.id;
  if (!chat) return;
  const dono = String(chat) === String(TG.chat);
  const conv = dono ? null : (b.bu.convidados || []).find(c => String(c.chat) === String(chat));
  if (!dono && !conv) {   // desconhecido: só entra com convite (/start CÓDIGO vem do link)
    const t = (msg && msg.text || "").trim(), mm = /^\/(entrar|start)(?:@\S+)?\s*(.*)$/i.exec(t);
    if (mm && (mm[1].toLowerCase() === "entrar" || mm[2])) return entrarConvite(env, b, chat, msg.from, mm[2]);
    if (mm) return enviar("Este bot é privado. Se você recebeu um convite, abra o link do convite ou envie /entrar seguido do código.", {chat_id: chat});
    return;
  }
  if (conv) return atenderConvidado(env, b, conv, upd);
  if (cq) {
    await tg("answerCallbackQuery", {callback_query_id: cq.id});
    const [acao, m, id] = String(cq.data || "").split(":");
    if (acao === "crm") return removerConvidado(env, b, m);
    if (acao === "copiar") return copiarRel(chat, m, id);
    if (acao === "cln") { const c = (b.bu.convidados || []).find(x => String(x.chat) === String(m)); if (!c) return enviar("Convidado não encontrado.");
      c.linhasDono = !c.linhasDono; await salvarBotU(env, b.gid, b.bu);
      if (c.linhasDono) await enviar("🔔 A partir de agora você também recebe os alertas das linhas do gráfico do LiqMap (quem te convidou escolheu compartilhar). Eles chegam em destaque e ficam fixados no topo.", {chat_id: c.chat}).catch(() => {});
      const l = listaConvidados(b.bu); return enviar(`${c.linhasDono ? "🔔" : "🔕"} ${c.nome || "Convidado"} ${c.linhasDono ? "passa a receber" : "não recebe mais"} os seus alertas de linha.\n\n` + l.txt, l.extra || {}); }
    if ((acao === "off" || acao === "del") && MOEDAS_BOT[m]) {
      const ok = await mexerDesenhos(env, MOEDAS_BOT[m].s, ds => { const i = ds.findIndex(d => d.id === id); if (i < 0) return false;
        if (acao === "del") { MARCAR_APAGADOS.push(ds[i].id); ds.splice(i, 1); } else { ds[i].alerta = false; ds[i].mod = Date.now(); } return true; });
      return enviar(ok ? (acao === "del" ? "🗑 Linha apagada." : "🔕 Alerta desligado (a linha continua no gráfico).") : "Não achei essa linha (talvez já tenha sido apagada).");
    }
    if (acao === "deli") { const n = (b.bu.ind || []).length; b.bu.ind = (b.bu.ind || []).filter(a => a.id !== id);
      if (b.bu.ind.length === n) return enviar("Esse alerta já não existe."); await salvarBotU(env, b.gid, b.bu); return enviar("🗑 Alerta de indicador apagado."); }
    if (MOEDAS_BOT[m]) return comando(env, b, acao, m, /^(alerta|comprei|vendi)$/.test(acao) ? String(cq.data).split(":").slice(2).join(":") : "");
    return;
  }
  const txt = (msg && msg.text || "").trim();
  if (!txt) return;   // mensagens de serviço (ex.: "LiqMap fixou uma mensagem"), fotos, figurinhas: não responde nada
  const r = txt.match(/^\/([^\s@\d]+?)(btc|eth|sol|xrp|qnt)?(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (!r) return enviar("Não entendi. Envie /ajuda para ver os comandos.");
  let cmd = r[1].toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""), m = r[2] ? r[2].toUpperCase() : null, args = (r[3] || "").trim();
  if (!m && args) { const t = args.split(/\s+/)[0].toUpperCase(); if (MOEDAS_BOT[t]) { m = t; args = args.slice(t.length).trim(); } }
  return comando(env, b, cmd, m, args);
}
async function comando(env, b, cmd, m, args){
  const alias = {help: "ajuda", start: "ajuda", grafico: "grafico", chart: "grafico", ops: "operacoes", operacao: "operacoes", posicoes: "operacoes", diario: "operacoes", compra: "comprei", comprar: "comprei", venda: "vendi", vender: "vendi", baleias: "carteiras", carteira: "carteiras", ia: "analise"};
  cmd = alias[cmd] || cmd;
  if (cmd === "ajuda") return enviar(IA ? AJUDA : AJUDA.replace(/\n\/analiseETH[^\n]*/, ""), TECLADO);
  if (cmd === "teclado") return enviar("⌨️ Teclado de atalhos aberto. Para esconder: /ocultar (ou o ícone de teclado ao lado do campo de mensagem).", TECLADO);
  if (cmd === "ocultar") return enviar("Teclado de atalhos escondido. Para voltar: /teclado (ou o botão Menu, à esquerda, para ver todos os comandos).", {reply_markup: {remove_keyboard: true}});
  if (cmd === "convidar") return enviar(await criarConvite(env, b));
  if (cmd === "liq" || cmd === "liquidacoes") return enviar(await textoLiq(m && MOEDAS_LIQ.includes(m) ? m : null));
  if (cmd === "noticias" || cmd === "news") return enviar(await textoNoticias());
  if (cmd === "mapa") { if (!m) return enviar("Escolha a moeda do mapa:", botoesMoeda("mapa", MOEDAS_LIQ)); if (!MOEDAS_LIQ.includes(m)) return enviar("O mapa do bot existe para BTC, ETH, SOL e XRP."); return enviar(await textoMapa(m), atalhos(m)); }
  if (cmd === "convidados" || cmd === "remover") { const l = listaConvidados(b.bu); return enviar(l.txt, l.extra || {}); }
  if (cmd === "som") { b.bu.somTudo = !b.bu.somTudo; await salvarBotU(env, b.gid, b.bu); return enviar(b.bu.somTudo ? "🔊 Todos os avisos chegam com som." : "🔈 Só os ALERTAS (linha, indicador) chegam com som; resumo, notícias, liquidações e outros avisos chegam em silêncio. /som para mudar."); }
  if (cmd === "silenciar" || cmd === "retomar") { b.bu.auto = cmd === "retomar"; await salvarBotU(env, b.gid, b.bu); return enviar(cmd === "retomar" ? "🔔 Avisos automáticos ligados." : "🔕 Avisos automáticos pausados. Os alertas de linha e de indicador continuam. Use /retomar para voltar."); }
  if (cmd === "alertas") { const l = await listarAlertas(b.dados, m, b.bu); return enviar(l.txt, l.extra || {}); }
  if (cmd === "carteiras") return enviar(await textoCarteiras(b.dados));
  if (cmd === "operacoes") return enviar(await textoOps(b.bu));
  if (cmd === "zerardiario") { if (args.toLowerCase() !== "sim") return enviar("Isso apaga todas as operações registradas. Para confirmar, envie: /zerardiario sim");
    b.bu.ops = {pos: {}, hist: []}; await salvarBotU(env, b.gid, b.bu); return enviar("🗑 Diário de operações zerado (as linhas do gráfico continuam)."); }
  const precisa = {preco: "preço", alerta: "alerta", fundo: "painel de fundo", relatorio: "relatório", grafico: "gráfico", analise: "análise", comprei: "registro de compra", vendi: "registro de venda"}[cmd];
  if (!precisa) return enviar("Comando desconhecido. Envie /ajuda para ver os comandos.");
  if (!m && args && (cmd === "alerta" || cmd === "comprei" || cmd === "vendi")) return enviar(...await pedirMoeda(cmd, args));
  if (!m) return enviar("Escolha a moeda para o " + precisa + (cmd === "alerta" ? " (depois envie, por exemplo, /alertaETH 1700)" : cmd === "comprei" || cmd === "vendi" ? " (depois envie, por exemplo, /" + cmd + "ETH 1700 0.5)" : "") + ":", botoesMoeda(cmd === "comprei" || cmd === "vendi" ? "preco" : cmd, cmd === "fundo" ? ["BTC", "ETH"] : undefined));
  if (cmd === "preco") return enviar(await textoPreco(m, b.dados), atalhos(m));
  if (cmd === "grafico") return enviarGrafico(m, args, b.dados);
  if (cmd === "analise") return enviar(await analiseIA(env, m, b.dados, b.bot));
  if (cmd === "comprei" || cmd === "vendi") return enviar(await operar(env, b, m, cmd === "comprei" ? 1 : -1, args));
  if (cmd === "alerta") {
    if (!args) { const h = await pega(kraken(m, 60)), p = h ? h[h.length - 1].c : null; return enviar(`${m} está em ${P(p)}. Exemplos:\n/alerta${m} ${p ? (+p.toPrecision(3)) : 1000} — linha de preço\n/alerta${m} -5% — 5% abaixo\n/alerta${m} fecha ${p ? (+p.toPrecision(2)) : 1000} diário — fechamento\n/alerta${m} ifr 30 diário · /alerta${m} macd 4h · /alerta${m} mms200 diário`); }
    const partes = args.split(/\s+/);
    if (/^(ifr|rsi|macd|mms200|mme21|fecha|fechar|fechamento)$/i.test(partes[0])) { if (/^rsi$/i.test(partes[0])) partes[0] = "ifr"; return enviar(await criarAlertaInd(env, b, m, partes)); }
    return enviar(await criarAlerta(env, m, args));
  }
  if (cmd === "fundo") { if (!MOEDAS_BOT[m].cm) return enviar("O Painel de fundo existe para BTC e ETH."); const f = await calcFundo(m, {}, b.bot); return enviar(textoFundo(m, f)); }
  if (cmd === "site" || cmd === "relatoriosite") { const mm = m && SITE_SIMB.includes(m) ? m : "ETH";
    CHAVE_REL = await chaveConferir(TG.token);
    return enviar(`📱 Relatório completo do site para ${mm}: toque no botão. O site abre no navegador do celular e monta o relatório igual ao do PC (leva uns 10–20 s). Depois é só tocar em Copiar ou Compartilhar.`, {reply_markup: {inline_keyboard: [[{text: "📱 Gerar relatório de " + mm, url: "https://geffmb.github.io/liqmap/?rel=" + mm + "USDT&k=" + CHAVE_REL}]]}}); }
  if (cmd === "relatorio") { CHAVE_REL = await chaveConferir(TG.token); const t = await textoRelatorio(m, b.dados, b.bot, {env, b}); return enviar(t, botoesCopiar(m, guardarRel(TG.chat, m, t), CHAVE_REL)); }
}

// ---------- avisos automáticos (chamado pelo vigia a cada minuto) ----------
async function automaticosBot(env, b, agoraS){
  if (!TG) return [];
  const {gid, dados, bot, bu} = b;
  const feitos = []; let mudou = false;
  const p = partesBRT(agoraS), hoje = p.year + "-" + p.month + "-" + p.day, min = Math.floor(agoraS / 60);
  // foto diária do open interest (Hyperliquid) para o critério de alavancagem do painel de fundo
  if (bot.oiDia !== hoje) {
    try { const ctx = await hlCtx(); bot.oiHist = bot.oiHist || {};
      for (const m of ["BTC", "ETH"]) { const h = bot.oiHist[m] || []; h.push([hoje, +ctx[m].openInterest]); bot.oiHist[m] = h.slice(-30); }
      bot.oiDia = hoje; mudou = true; } catch (e) {}
  }
  // validade das chaves e tokens: uma vez por dia, a partir das 9h (Brasília), aviso só para o dono
  if (bot.chavesDia !== hoje && +p.hour >= 9) {
    try { const txt = textoChaves(await validadeChaves(env)); if (txt) { await enviar(txt); feitos.push("chaves"); } } catch (e) { console.log("chaves", e.message); }
    bot.chavesDia = hoje; mudou = true;
  }
  // (pesado declarado acima) o plano grátis do Cloudflare limita as consultas por minuto: tarefa pesada pula o "brusco" daquele minuto
  let pesado = false;
  // alertas de indicador e de fechamento (são pedidos seus: rodam mesmo com /silenciar), a cada 5 min
  if (min % 5 === 4) { try { const f = await verificarInd(env, b, agoraS); feitos.push(...f); if ((bu.ind || []).length > 2) pesado = true; } catch (e) { console.log("ind", e.message); } }
  // alertas de preço dos convidados (a cada minuto)
  try { feitos.push(...await verificarConvidados(env, b)); } catch (e) { console.log("convidados", e.message); }
  const destinos = [...(bu.auto !== false ? [TG.chat] : []), ...(bu.convidados || []).filter(c => c.auto !== false).map(c => c.chat)];
  const comSom = ch => String(ch) === String(TG.chat) ? !!bu.somTudo : !!((bu.convidados || []).find(c => String(c.chat) === String(ch)) || {}).somTudo;
  const paraTodos = async (txt, extra = {}, soDono = "") => { for (const ch of destinos) { try { await enviar(String(ch) === String(TG.chat) && soDono ? txt + soDono : txt, Object.assign({}, extra, {chat_id: ch}, comSom(ch) ? {} : {disable_notification: true})); } catch (e) {} } };
  if (destinos.length) {
    // 1) resumo da manhã, a partir das 8h (horário de Brasília)
    if (bot.resumo !== hoje && +p.hour >= 8 && +p.hour < 12) {
      try {
        const flx = pega(fetch(URL_FLUXOS).then(r => r.json())), fng = pega(fetch("https://api.alternative.me/fng/?limit=7").then(r => r.json())), ctx = pega(hlCtx());
        const L = [`☀️ Bom dia! Resumo LiqMap — ${dataBRT(agoraS * 1000, false)}`];
        const cf = await compFundo({flx, fng});
        for (const m of ["BTC", "ETH"]) {
          const d1 = await pega(kraken(m, 1440)), w1 = await pega(kraken(m, 10080));
          const f = await pega(calcFundo(m, Object.assign({["d" + m]: Promise.resolve(d1), ["w" + m]: Promise.resolve(w1)}, cf), bot));
          if (d1) { const c = d1.map(k => k.c), pp = c[c.length - 1], r = rsiB(c);
            L.push("", `${m}: ${P(pp)} (24h ${pcB((pp / c[c.length - 2] - 1) * 100)}, 7d ${pcB((pp / c[c.length - 8] - 1) * 100)}) · IFR diário ${f2(r, 0)}` + (f ? `\n🎯 Fundo: ${RelCore.placarFundo(f)} — ${faixaFundo(f)}` : "")); }
        }
        const x = await ctx; if (x) L.push("", `Funding (8h): BTC ${f2(+x.BTC.funding * 800, 4)}% · ETH ${f2(+x.ETH.funding * 800, 4)}%`);
        const fg = await fng; if (fg && fg.data) L.push(`Medo e Ganância: ${fg.data[0].value}/100 (${fg.data[0].value_classification})`);
        try { const st = await stablesAgora(); L.push(`Stablecoins 24h: USDT ${usB(st.USDT.d1, true)} · USDC ${usB(st.USDC.d1, true)}`); } catch (e) {}
        try { const evs = ((await (await fetch(URL_EVENTOS)).json()).eventos || []).filter(e => { const q = partesBRT(e.t / 1000); return q.year + "-" + q.month + "-" + q.day === hoje && e.impacto === "High"; });
          L.push("", evs.length ? "📅 Hoje (EUA): " + evs.map(e => horaBRT(e.t / 1000) + " " + e.titulo).join(" · ") : "📅 Sem evento de alto impacto nos EUA hoje."); } catch (e) {}
        const D = [];   // linhas só para o dono
        let n = 0; for (const m of Object.keys(MOEDAS_BOT)) n += linhasDe(dados, m).filter(d => d.alerta).length;
        D.push(`🔔 ${n} alerta(s) de linha ligado(s). /alertas para ver.`);
        if (p.day === "01") { const t = textoMes(bu, agoraS); if (t) D.push("", t); }
        const ab = Object.entries(((bu.ops || {}).pos) || {}).filter(([, x]) => x.q).length; if (ab) D.push(`💼 ${ab} posição(ões) aberta(s) no diário. /operacoes`);
        await paraTodos(L.join("\n"), atalhos("BTC"), "\n" + D.join("\n")); bot.resumo = hoje; mudou = true; pesado = true; feitos.push("resumo");
      } catch (e) { console.log("resumo", e.message); }
    }
    // 1b) fechamento da semana: domingo a partir das 21h (horário de Brasília)
    else if (p.weekday === "Sun" && +p.hour >= 21 && bot.semana !== hoje) {
      pesado = true;
      try { const t = await textoSemana(bot, bu, agoraS), r = resumoOps(bu, 7); await paraTodos(r ? t.replace("\n\n" + r, "") : t, atalhos("BTC"), r ? "\n\n" + r : ""); bot.semana = hoje; mudou = true; feitos.push("semana"); } catch (e) { console.log("semana", e.message); }
    }
    // 1c) funding e open interest extremos (a cada 5 min)
    else if (min % 5 === 1) {
      try { const ctx = await hlCtx(); for (const t of extremos(ctx, bot, agoraS)) { await paraTodos(t); feitos.push("extremo"); } mudou = true; } catch (e) { console.log("extremos", e.message); }
    }
    // 2) painel de fundo mudou de faixa (a cada 30 min)
    else if (min % 30 === 7) {
      pesado = true;
      try {
        const comp = await compFundo();
        bot.fundoCat = bot.fundoCat || {};
        for (const m of ["BTC", "ETH"]) {
          const f = await calcFundo(m, comp, bot); if (!f) continue; mudou = true;   // (estado das faixas guardado em bot.fundoEst)
          // com muita fonte fora do ar, não compara (evita aviso falso)
          if (f.zona.sem + f.gat.sem >= 3) continue;
          const ant = bot.fundoCat[m], ORD = ["longe", "atencao", "barato", "virando", "fundo"];
          if (ant && ant !== f.cat) { const sobe = ORD.indexOf(f.cat) > ORD.indexOf(ant);
            await paraTodos(`🎯 Painel de fundo ${m} mudou ${sobe ? "para melhor" : "para pior"}: agora "${f.leitura.txt}".\n\n` + textoFundo(m, f), atalhos(m)); feitos.push("fundo " + m); }
          bot.fundoCat[m] = f.cat;
        }
      } catch (e) { console.log("fundo", e.message); }
    }
    // 3) ETFs: novo pregão publicado (a cada 30 min)
    else if (min % 30 === 17) {
      try {
        const flx = await (await fetch(URL_FLUXOS)).json();
        const ub = (flx.etfBtc && flx.etfBtc.dias || []).filter(d => d.total != null).pop(), ue = (flx.etfEth && flx.etfEth.dias || []).filter(d => d.total != null).pop();
        if (ub && bot.etfDia && ub.data > bot.etfDia) {
          const top = d => Object.entries(d.fundos || {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 2).map(([k, v]) => k + " " + usB(v * 1e6, true)).join(", ");
          const s5 = k => (flx[k].dias || []).filter(d => d.total != null).slice(-5).reduce((a, d) => a + d.total, 0);
          await paraTodos(`📊 ETFs dos EUA — pregão de ${ub.data.split("-").reverse().slice(0, 2).join("/")}\nBTC: ${usB(ub.total * 1e6, true)} (${top(ub)}) · 5 dias ${usB(s5("etfBtc") * 1e6, true)}` +
            (ue ? `\nETH: ${usB(ue.total * 1e6, true)} (${top(ue)}) · 5 dias ${usB(s5("etfEth") * 1e6, true)}` : "") +
            `\n${ub.total > 0 ? "Instituições comprando." : "Instituições vendendo."}`);
          feitos.push("etf");
        }
        if (ub && bot.etfDia !== ub.data) { bot.etfDia = ub.data; mudou = true; }
      } catch (e) { console.log("etf", e.message); }
    }
    // 5) liquidações em massa (a cada 5 min), notícias importantes (a cada 5 min) e stablecoins (1 vez por hora)
    if (!pesado && min % 5 === 3) { try { const t = await verificarCascata(bot, agoraS); mudou = true; if (t) { await paraTodos(t); feitos.push("cascata"); } } catch (e) { console.log("cascata", e.message); } }
    // notícias: a memória do que já foi enviado fica num arquivo só dela (liqmap-bot-news.json) e é GRAVADA ANTES
    // de enviar. Antes ficava no estado geral do bot, que outras rotinas (comandos do Telegram) regravavam com uma
    // cópia antiga — a memória se perdia e a mesma notícia saía de novo a cada 5 minutos.
    if (!pesado && min % 5 === 0) { try {
      const nw = Object.assign({newsVistos: bot.newsVistos, newsTit: bot.newsTit, newsEnv: bot.newsEnv}, (await conteudo(b.g, ARQ_NEWS)) || {});
      const ts = await verificarNoticias(nw, agoraS);
      await gh(env, "/gists/" + gid, {method: "PATCH", body: {files: {[ARQ_NEWS]: {content: JSON.stringify({newsVistos: nw.newsVistos, newsTit: nw.newsTit, newsEnv: nw.newsEnv})}}}});
      for (const t of ts) { await paraTodos(t, {disable_web_page_preview: false}); feitos.push("noticia"); }
    } catch (e) { console.log("noticias", e.message); } }
    if (min % 60 === 43) { try { for (const t of await verificarStables(bot)) { await paraTodos(t); feitos.push("stable"); } mudou = true; } catch (e) { console.log("stables", e.message); } }
    // 4) movimento brusco: ≥ 2% em 15 minutos (BTC; ETH 2,5%; SOL/XRP 3,5%)
    if (!pesado) try {
      bot.brusco = bot.brusco || {};
      // BTC e ETH todo minuto; SOL e XRP alternando (a janela de 16 min cobre a folga)
      for (const m of ["BTC", "ETH", min % 2 ? "SOL" : "XRP"]) {
        const ks = await hl({type: "candleSnapshot", req: {coin: m, interval: "1m", startTime: Date.now() - 17 * 6e4, endTime: Date.now()}});
        if (!ks || ks.length < 15) continue;
        const ini = +ks[ks.length - 16 >= 0 ? ks.length - 16 : 0].o, fim = +ks[ks.length - 1].c, d = (fim / ini - 1) * 100;
        const lado = d > 0 ? "alta" : "queda", k = m + lado;
        if (Math.abs(d) >= MOEDAS_BOT[m].brusco && agoraS - (bot.brusco[k] || 0) > 3600) {
          const mx = Math.max(...ks.map(x => +x.h)), mn = Math.min(...ks.map(x => +x.l));
          await paraTodos(`⚡ ${m} ${d > 0 ? "subiu" : "caiu"} ${pcB(d)} em 15 min (${P(ini)} → ${P(fim)}; máx ${P(mx)}, mín ${P(mn)}).\nMovimento brusco: provável cascata de liquidações de ${d > 0 ? "shorts" : "longs"}. Veja o mapa no site.`, atalhos(m));
          bot.brusco[k] = agoraS; mudou = true; feitos.push("brusco " + m);
        }
      }
    } catch (e) { console.log("brusco", e.message); }
  }
  if (mudou) await salvarBot(env, gid, bot);
  return feitos;
}

// =====================================================================================
// BOT — parte 2: alertas de indicador e de fechamento, funding/OI extremos, gráfico em imagem,
// fechamento semanal, /carteiras, diário de operações (com stop e alvo) e análise por IA.
// Dados do usuário (alertas de indicador, operações, silenciar) ficam em liqmap-bot-usuario.json,
// separado do estado dos automáticos, para um não sobrescrever o outro.
// =====================================================================================
const ARQ_BOTU = "liqmap-bot-usuario.json";
let IA = false;   // só mostra a análise por IA se a chave ANTHROPIC_API_KEY existir no Cloudflare
const TFS = {"15m": 15, "1h": 60, "4h": 240, "1d": 1440, "d": 1440, "diario": 1440, "diário": 1440, "1w": 10080, "w": 10080, "semanal": 10080};
const NOME_TF = {15: "15m", 60: "1h", 240: "4h", 1440: "diário", 10080: "semanal"};
const lerTF = (t, pad = 1440) => TFS[String(t || "").toLowerCase()] || pad;
async function salvarBotU(env, gid, bu){ await gh(env, "/gists/" + gid, {method: "PATCH", body: {files: {[ARQ_BOTU]: {content: JSON.stringify(bu)}}}}); }
const atalhos = m => ({reply_markup: {inline_keyboard: [
  [{text: "📈 Gráfico " + m, callback_data: "grafico:" + m}, {text: "💰 Preço", callback_data: "preco:" + m}, {text: "🎯 Fundo", callback_data: "fundo:" + (MOEDAS_BOT[m].cm ? m : "BTC")}],
  [{text: "📋 Relatório", callback_data: "relatorio:" + m}].concat(IA ? [{text: "🧠 Análise IA", callback_data: "analise:" + m}] : [])]}});
const TECLADO = {reply_markup: {keyboard: [["/precoBTC", "/precoETH"], ["/graficoBTC", "/graficoETH"], ["/liq", "/mapaETH", "/noticias"], ["/fundoBTC", "/alertas"], ["/operacoes", "/carteiras"]], resize_keyboard: true, is_persistent: false}};
function smaSerie(c, n){ const out = []; let s = 0; c.forEach((x, i) => { s += x; if (i >= n) s -= c[i - n]; out.push(i >= n - 1 ? s / n : null); }); return out; }

// ---------- 1 e 2) alertas de indicador e de fechamento ----------
function estadoInd(a, v){
  const c = v.map(x => x.c);
  if (a.tipo === "ifr") return rsiB(c);
  if (a.tipo === "macd") { const m = macdB(c); return m ? Math.sign(m.hist) : null; }
  if (a.tipo === "mms200" || a.tipo === "mme21") { const ma = a.tipo === "mms200" ? smaB(c, 200) : emaB(c, 21).pop(); return ma ? Math.sign(c[c.length - 1] - ma) : null; }
  return null;
}
const descInd = a => a.tipo === "ifr" ? `IFR ${NOME_TF[a.iv]} ${a.dir > 0 ? "acima de" : "abaixo de"} ${a.lim}`
  : a.tipo === "macd" ? `MACD ${NOME_TF[a.iv]} cruzar (${a.ant > 0 ? "para baixo" : "para cima"})`
  : a.tipo === "fecha" ? `vela ${NOME_TF[a.iv]} fechar ${a.dir > 0 ? "acima de" : "abaixo de"} ${P(a.lim)}`
  : `preço ${a.ant > 0 ? "perder" : "recuperar"} a ${a.tipo === "mms200" ? "MMS200" : "MME21"} ${NOME_TF[a.iv]}`;
async function criarAlertaInd(env, b, m, partes){
  const tipo = partes[0].toLowerCase();
  const v1 = await kraken(m, 60); const ref = v1[v1.length - 1].c;
  let a = {id: "i" + Date.now().toString(36), m, tipo, criado: Date.now()};
  if (tipo === "ifr") {
    const lim = parseFloat(String(partes[1] || "").replace(",", "."));
    if (!(lim > 0 && lim < 100)) return "Exemplo: /alerta" + m + " ifr 30 diário (avisa quando o IFR diário chegar em 30)";
    a.lim = lim; a.iv = lerTF(partes[2]);
    const v = await kraken(m, a.iv), atual = rsiB(v.map(x => x.c)); a.dir = atual > lim ? -1 : 1;
    a.txtAtual = "IFR " + NOME_TF[a.iv] + " agora: " + f2(atual, 1);
  } else if (tipo === "macd" || tipo === "mms200" || tipo === "mme21") {
    a.iv = lerTF(partes[1]);
    const v = await kraken(m, a.iv); a.ant = estadoInd(a, v);
    if (a.ant == null || a.ant === 0) return "Não consegui calcular esse indicador agora.";
    a.txtAtual = tipo === "macd" ? "MACD " + NOME_TF[a.iv] + " agora " + (a.ant > 0 ? "positivo" : "negativo") : "Preço agora " + (a.ant > 0 ? "acima" : "abaixo") + " da média";
  } else if (tipo === "fecha" || tipo === "fechar" || tipo === "fechamento") {
    a.tipo = "fecha"; a.lim = lerPrecoTxt(partes[1] || "", ref); a.iv = lerTF(partes[2]);
    if (!a.lim) return "Exemplo: /alerta" + m + " fecha 1800 diário (avisa só se a vela diária FECHAR além de 1.800)";
    a.dir = a.lim > ref ? 1 : -1; a.txtAtual = "Preço agora: " + P(ref);
  } else return null;
  b.bu.ind = (b.bu.ind || []).concat(a).slice(-30);
  await salvarBotU(env, b.gid, b.bu);
  return `✅ Alerta criado: ${m} — ${descInd(a)}.\n${a.txtAtual}. Confiro a cada 5 minutos.`;
}
async function verificarInd(env, b, agoraS){
  const lista = b.bu.ind || []; if (!lista.length) return [];
  const pares = [...new Set(lista.map(a => a.m + "|" + a.iv))].slice(0, 6), velas = {};
  for (const k of pares) { const [m, iv] = k.split("|"); velas[k] = await pega(kraken(m, +iv)); }
  const ficam = [], feitos = [];
  for (const a of lista) {
    const v = velas[a.m + "|" + a.iv]; if (!v) { ficam.push(a); continue; }
    let disparou = null; const p = v[v.length - 1].c;
    if (a.tipo === "ifr") { const r = rsiB(v.map(x => x.c)); if (a.dir > 0 ? r >= a.lim : r <= a.lim) disparou = `IFR ${NOME_TF[a.iv]} chegou em ${f2(r, 1)}`; }
    else if (a.tipo === "fecha") { const k = v[v.length - 2]; if (k && k.t + a.iv * 6e4 > a.criado && (a.dir > 0 ? k.c > a.lim : k.c < a.lim)) disparou = `vela ${NOME_TF[a.iv]} fechou em ${P(k.c)}, ${a.dir > 0 ? "acima" : "abaixo"} de ${P(a.lim)}`; }
    else { const e = estadoInd(a, v); if (e && e !== a.ant) disparou = a.tipo === "macd" ? `MACD ${NOME_TF[a.iv]} cruzou para ${e > 0 ? "cima" : "baixo"}` : `preço ${e > 0 ? "recuperou" : "perdeu"} a ${a.tipo === "mms200" ? "MMS200" : "MME21"} ${NOME_TF[a.iv]}`; }
    if (disparou) { await alertaDestacado(TG.chat, "ALERTA DE INDICADOR", `${a.m}: ${disparou} (preço ${P(p)})`, "Esse alerta foi apagado. /alertas para ver os que continuam.", atalhos(a.m)); feitos.push(a.m + " " + a.tipo); }
    else ficam.push(a);
  }
  if (feitos.length) { b.bu.ind = ficam; await salvarBotU(env, b.gid, b.bu); }
  return feitos;
}

// ---------- 4) funding e open interest extremos (a cada 5 min) ----------
function extremos(ctx, bot, agoraS){
  const msgs = []; bot.ext = bot.ext || {}; bot.oiR = bot.oiR || {};
  const pode = (k, h) => agoraS - (bot.ext[k] || 0) > h * 3600 ? (bot.ext[k] = agoraS, true) : false;
  for (const m of ["BTC", "ETH"]) {
    const x = ctx[m]; if (!x) continue;
    const f8 = +x.funding * 800, oi = +x.openInterest;
    if (f8 >= 0.05 && pode(m + "fAlto", 8)) msgs.push(`🔥 ${m}: funding alto, ${f2(f8, 4)}% por 8h. Comprados pagando caro: mercado alavancado na alta, risco de "long squeeze" (queda rápida).`);
    if (f8 <= -0.03 && pode(m + "fBaixo", 8)) msgs.push(`🧊 ${m}: funding negativo forte, ${f2(f8, 4)}% por 8h. Vendidos pagando: combustível para "short squeeze" (repique rápido).`);
    const h = (bot.oiR[m] || []).filter(([t]) => agoraS - t < 66 * 60); h.push([agoraS, oi]); bot.oiR[m] = h;
    const velho = h.find(([t]) => agoraS - t >= 50 * 60);
    if (velho) { const d = (oi / velho[1] - 1) * 100, lim = m === "BTC" ? 5 : 7;
      if (d >= lim && pode(m + "oiSobe", 3)) msgs.push(`📈 ${m}: open interest subiu ${pcB(d)} em 1h (Hyperliquid). Alavancagem entrando forte: tende a aumentar a volatilidade e o risco de liquidações.`);
      if (d <= -lim && pode(m + "oiCai", 3)) msgs.push(`📉 ${m}: open interest caiu ${pcB(d)} em 1h (Hyperliquid). Desalavancagem: posições fechadas ou liquidadas.`); }
  }
  return msgs;
}

// ---------- 5) gráfico em imagem (QuickChart) ----------
async function enviarGrafico(m, args, dados, chat = TG.chat){
  const iv = lerTF((args || "").split(/\s+/)[0], 240), v = await kraken(m, iv), n = 90, u = v.slice(-n);
  const c = v.map(x => x.c), e21 = emaB(c, 21).slice(-n), s200 = smaSerie(c, 200).slice(-n);
  const lab = u.map(x => { const q = partesBRT(x.t / 1000); return iv >= 1440 ? q.day + "/" + q.month : q.day + " " + q.hour + "h"; });
  const cor = u.map(x => x.c >= x.o ? "#26a69a" : "#ef5350");
  const mx = Math.max(...u.map(x => x.h)), mn = Math.min(...u.map(x => x.l)), fx = (mx - mn) * 0.002;
  const linhas = linhasDe(dados, m).filter(d => (d.tipo === "horizontal" || d.tipo === "raioH") && d.pts && d.pts[0]);
  const vis = linhas.filter(d => d.pts[0].p >= mn * 0.9 && d.pts[0].p <= mx * 1.1), fora = linhas.length - vis.length;
  const ds = [
    {type: "bar", data: u.map(x => [x.l, x.h]), backgroundColor: cor, barPercentage: 0.15, categoryPercentage: 1},
    {type: "bar", data: u.map(x => [Math.min(x.o, x.c), Math.max(x.o, x.c) + (x.o === x.c ? fx : 0)]), backgroundColor: cor, barPercentage: 0.75, categoryPercentage: 1},
    {type: "line", label: "MME21", data: e21, borderColor: "#ff9800", borderWidth: 1.5, pointRadius: 0, fill: false},
  ];
  if (s200.some(x => x != null)) ds.push({type: "line", label: "MMS200", data: s200, borderColor: "#2962ff", borderWidth: 1.5, pointRadius: 0, fill: false, borderDash: [6, 3]});
  vis.slice(0, 8).forEach(d => ds.push({type: "line", label: (d.alerta ? "alerta " : "linha ") + pr(d.pts[0].p) + (d.nota ? " " + d.nota : ""), data: u.map(() => d.pts[0].p),
    borderColor: d.alerta ? "#ffd600" : "#9e9e9e", borderWidth: 1, pointRadius: 0, fill: false, borderDash: [4, 4]}));
  const cfg = {type: "bar", data: {labels: lab, datasets: ds}, options: {
    legend: {labels: {fontColor: "#d1d4dc", boxWidth: 12, filter: "__FILTRO__"}},
    title: {display: true, text: `${m}/USD ${NOME_TF[iv]} — ${pr(c[c.length - 1])} (Kraken) · LiqMap`, fontColor: "#ffffff", fontSize: 15},
    scales: {xAxes: [{stacked: true, ticks: {fontColor: "#9598a1", maxTicksLimit: 8, maxRotation: 0}, gridLines: {color: "rgba(255,255,255,0.06)"}}],
      yAxes: [{position: "right", stacked: false, ticks: {fontColor: "#9598a1"}, gridLines: {color: "rgba(255,255,255,0.06)"}}]}}};
  const r = await fetch("https://quickchart.io/chart", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({version: "2.9.4", width: 900, height: 520, devicePixelRatio: 2, format: "png", backgroundColor: "#131722",
      chart: JSON.stringify(cfg).replace('"__FILTRO__"', "function(it){return it.text!=null&&it.text!=='undefined'&&it.text!==''}")})});
  if (!r.ok) throw new Error("gerador de gráfico HTTP " + r.status);
  const fd = new FormData();
  fd.append("chat_id", String(chat));
  fd.append("caption", `${m} ${NOME_TF[iv]}: laranja = MME21, azul tracejada = MMS200, amarelas = suas linhas com alerta${fora ? ` (${fora} linha(s) fora da tela)` : ""}.\nOutros tempos: /grafico${m} 1h · 4h · diário · semanal`);
  fd.append("reply_markup", JSON.stringify(atalhos(m).reply_markup));
  fd.append("photo", new Blob([await r.arrayBuffer()], {type: "image/png"}), "grafico.png");
  const t = await (await fetch("https://api.telegram.org/bot" + TG.token + "/sendPhoto", {method: "POST", body: fd})).json();
  if (!t.ok) throw new Error("Telegram: " + t.description);
}

// ---------- 7) fechamento semanal (domingo à noite) ----------
async function textoSemana(bot, bu, agoraS){
  const flx = pega(fetch(URL_FLUXOS).then(r => r.json())), fng = pega(fetch("https://api.alternative.me/fng/?limit=8").then(r => r.json())), ctx = pega(hlCtx());
  const L = [`🗓 Fechamento da semana — ${dataBRT(agoraS * 1000, false)}`];
  let cfS = null;
  for (const m of ["BTC", "ETH"]) {
    const d1 = await pega(kraken(m, 1440)), w1 = await pega(kraken(m, 10080));
    if (!d1) continue;
    const seg = Date.UTC(...(() => { const d = new Date(agoraS * 1000 + 3600e3); const dia = (d.getUTCDay() + 6) % 7; return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dia]; })());
    const sem = d1.filter(k => k.t >= seg - 7 * 864e5 && k.t < seg);
    const ab = sem.length ? sem[0].o : d1[d1.length - 8].c, fe = d1[d1.length - 1].c;
    const f = await pega(calcFundo(m, Object.assign({["d" + m]: Promise.resolve(d1), ["w" + m]: Promise.resolve(w1)}, await (cfS = cfS || compFundo({flx, fng}))), bot));
    const ant = (bot.fundoSem || {})[m];
    L.push("", `${m}: ${P(fe)} · semana ${pcB((fe / ab - 1) * 100)}` + (sem.length ? ` · máx ${P(Math.max(...sem.map(k => k.h)))} / mín ${P(Math.min(...sem.map(k => k.l)))}` : ""));
    if (w1 && w1.length >= 200) { const ms = smaB(w1.map(k => k.c), 200); L.push(`Média de 200 semanas: ${P(ms)} (preço ${pcB((fe / ms - 1) * 100)}) · IFR semanal ${f2(rsiB(w1.map(k => k.c)), 1)}`); }
    if (f) { const pl = `zona ${f.zona.n}/${f.zona.t} · gatilho ${f.gat.n}/${f.gat.t}`; L.push(`🎯 Fundo: ${pl}${ant != null && typeof ant === "string" ? ` (semana passada ${ant})` : ""} — ${faixaFundo(f)}`); bot.fundoSem = bot.fundoSem || {}; bot.fundoSem[m] = pl; }
  }
  const fl = await flx;
  if (fl) {
    const lim = new Date((agoraS - 7 * 86400) * 1000).toISOString().slice(0, 10);
    for (const [k, nome] of [["etfBtc", "BTC"], ["etfEth", "ETH"]]) { const e = (fl[k] && fl[k].dias || []).filter(d => d.total != null && d.data > lim); if (e.length) L.push(`ETFs ${nome} na semana: ${usB(e.reduce((a, d) => a + d.total, 0) * 1e6, true)} (${e.length} pregões)`); }
    const sr = fl.stables ? fl.stables.serie : []; if (sr.length >= 8) L.push(`Stablecoins: ${pcB((sr[sr.length - 1][1] / sr[sr.length - 8][1] - 1) * 100, 2)} na semana`);
    const cx = cexOk(fl.cex || []), foraCx = cexFora(fl.cex || []); if (cx.length) { const s7 = cx.reduce((a, c) => a + (c.d7_mo ?? c.d7 ?? 0), 0); L.push(`Corretoras (moedas): ${usB(s7, true)} ${s7 < 0 ? "saindo — acumulação" : "entrando — possível venda"}` + (foraCx.length ? ` (sem ${foraCx.join(", ")}: fora da leitura atual)` : "")); }
  }
  const ld = await linhaDemanda(); if (ld) L.push(ld.replace(/^- /, ""));
  const fg = await fng; if (fg && fg.data && fg.data[7]) L.push(`Medo e Ganância: ${fg.data[0].value} (há 7 dias: ${fg.data[7].value})`);
  try { const evs = ((await (await fetch(URL_EVENTOS)).json()).eventos || []).filter(e => e.t > agoraS * 1000 && e.t < agoraS * 1000 + 7 * 864e5 && e.impacto === "High");
    L.push("", "📅 Semana que vem (EUA, alto impacto):", ...(evs.length ? evs.slice(0, 10).map(e => "• " + dataBRT(e.t) + " " + e.titulo) : ["• nada marcado ainda"])); } catch (e) {}
  const r = resumoOps(bu, 7); if (r) L.push("", r);
  return L.join("\n");
}

// ---------- 8) carteiras rastreadas sob demanda ----------
async function textoCarteiras(dados){
  let cs = []; try { cs = JSON.parse(dados["liqmap-carteiras"] || "[]").filter(c => !c.del && /^0x[0-9a-f]{40}$/.test(c.addr)); } catch (e) {}
  if (!cs.length) return "Nenhuma carteira rastreada. Adicione na página Carteiras do site.";
  const L = ["🐋 Carteiras rastreadas — posições agora (Hyperliquid)"];
  for (const c of cs.slice(0, 10)) {
    const quem = c.nome || (c.addr.slice(0, 6) + "…" + c.addr.slice(-4));
    let st; try { st = await hl({type: "clearinghouseState", user: c.addr}); } catch (e) { L.push("", quem + ": não consegui ler agora"); continue; }
    const ps = (st.assetPositions || []).map(p => p.position).filter(x => +x.szi).sort((a, b) => Math.abs(+b.positionValue) - Math.abs(+a.positionValue));
    L.push("", `${quem} — conta ${usB(+(st.marginSummary || {}).accountValue)}`);
    if (!ps.length) L.push("  sem posições abertas");
    ps.slice(0, 6).forEach(x => L.push(`  ${+x.szi > 0 ? "🟢 LONG" : "🔴 SHORT"} ${x.coin} ${usB(Math.abs(+x.positionValue))} · entrada ${P(+x.entryPx)} · resultado ${usB(+x.unrealizedPnl, true)}${x.liquidationPx ? " · liquida em " + P(+x.liquidationPx) : ""}${x.leverage ? " · " + x.leverage.value + "x" : ""}`));
    if (ps.length > 6) L.push(`  … e mais ${ps.length - 6}`);
  }
  if (cs.length > 10) L.push("", `(mostrando 10 de ${cs.length})`);
  return L.join("\n");
}

// ---------- 9 e 10) diário de operações, com stop e alvo no gráfico ----------
const numTxt = t => { const x = parseFloat(String(t).replace(",", ".")); return isFinite(x) ? x : null; };
async function operar(env, b, m, lado, args){
  const ex = lado > 0 ? "/compreiETH 1700 0.5 stop 1600 alvo 1900" : "/vendiETH 1850 (fecha tudo) ou /vendiETH 1850 0.2 (parcial)";
  const t = args.split(/\s+/).filter(Boolean);
  const v1 = await kraken(m, 60), ref = v1[v1.length - 1].c;
  if (!t.length) return "Exemplo: " + ex.replace(/ETH/g, m);
  const p = /^(agora|mercado|a)$/i.test(t[0]) ? ref : lerPrecoTxt(t[0], ref);
  if (!p || Math.abs(p / ref - 1) > 0.6) return `Preço inválido. Exemplo: ${ex.replace(/ETH/g, m)}`;
  let q = null, stop = null, alvo = null;
  for (let i = 1; i < t.length; i++) { const w = t[i].toLowerCase();
    if (w === "stop" || w === "sl") stop = lerPrecoTxt(t[++i] || "", ref); else if (w === "alvo" || w === "tp") alvo = lerPrecoTxt(t[++i] || "", ref); else if (q == null) q = numTxt(w); }
  const ops = b.bu.ops = b.bu.ops || {pos: {}, hist: []}, pos = ops.pos[m] || {q: 0, pm: 0, ids: []}, agora = Date.now(), L = [];
  if (q == null) { if (pos.q && Math.sign(pos.q) !== lado) q = Math.abs(pos.q); else return `Informe a quantidade de ${m}. Exemplo: ${ex.replace(/ETH/g, m)}`; }
  if (!(q > 0)) return "Quantidade inválida.";
  let resto = q;
  if (pos.q && Math.sign(pos.q) !== lado) {   // fecha (total ou parcial) a posição contrária
    const fecha = Math.min(resto, Math.abs(pos.q)), dir = Math.sign(pos.q), pnl = (p - pos.pm) * fecha * dir;
    ops.hist.push({m, lado: dir > 0 ? "long" : "short", q: fecha, pe: pos.pm, ps: p, pnl, pct: (p / pos.pm - 1) * 100 * dir, te: pos.t, ts: agora});
    ops.hist = ops.hist.slice(-300);
    pos.q -= fecha * dir; resto -= fecha;
    L.push(`${pnl >= 0 ? "✅" : "🔻"} Fechou ${f2(fecha, 4)} ${m} ${dir > 0 ? "long" : "short"}: entrada ${P(pos.pm)} → saída ${P(p)} = ${usB(pnl, true)} (${pcB((p / pos.pm - 1) * 100 * dir, 2)})`);
    if (Math.abs(pos.q) < 1e-12) {
      pos.q = 0;
      if (pos.ids && pos.ids.length) { const ids = pos.ids; await mexerDesenhos(env, MOEDAS_BOT[m].s, ds => { for (let i = ds.length - 1; i >= 0; i--) if (ids.includes(ds[i].id)) { MARCAR_APAGADOS.push(ds[i].id); ds.splice(i, 1); } }); L.push("Linhas de stop/alvo dessa operação foram removidas do gráfico."); }
      pos.ids = []; pos.stop = pos.alvo = null; pos.t = null;
    } else L.push(`Ainda aberto: ${f2(Math.abs(pos.q), 4)} ${m} a ${P(pos.pm)}`);
  }
  if (resto > 1e-12) {   // abre ou aumenta na direção da ordem
    const novo = Math.abs(pos.q) + resto; pos.pm = (pos.pm * Math.abs(pos.q) + p * resto) / novo; pos.q = novo * lado; pos.t = pos.t && Math.abs(pos.q) > resto ? pos.t : agora;
    L.push(`📝 ${lado > 0 ? "🟢 Long" : "🔴 Short"} ${m}: ${f2(resto, 4)} a ${P(p)} · posição ${f2(novo, 4)} ${m} com preço médio ${P(pos.pm)} (${usB(novo * pos.pm)})`);
  }
  if (pos.q && (stop || alvo)) {
    const novos = [];
    await mexerDesenhos(env, MOEDAS_BOT[m].s, ds => {
      if (pos.ids && pos.ids.length) for (let i = ds.length - 1; i >= 0; i--) if (pos.ids.includes(ds[i].id)) { MARCAR_APAGADOS.push(ds[i].id); ds.splice(i, 1); }   // troca stop/alvo antigos
      for (const [val, nome] of [[stop, "stop"], [alvo, "alvo"]]) if (val) { const id = "o" + nome[0] + agora.toString(36); novos.push(id);
        ds.push({id, tipo: "horizontal", pts: [{t: Math.floor(agora / 1000), p: val}], alerta: true, alertaDesde: agora, mod: agora, nota: nome + " " + (pos.q > 0 ? "long" : "short")}); }
    });
    pos.ids = novos; pos.stop = stop || null; pos.alvo = alvo || null;
    const risco = stop ? Math.abs(pos.pm - stop) * Math.abs(pos.q) : null, ganho = alvo ? Math.abs(alvo - pos.pm) * Math.abs(pos.q) : null;
    L.push(`Linhas com alerta criadas no gráfico:${stop ? " stop " + P(stop) + " (risco " + usB(-risco) + ")" : ""}${alvo ? " · alvo " + P(alvo) + " (ganho " + usB(ganho, true) + ")" : ""}${risco && ganho ? " · risco/retorno 1:" + f2(ganho / risco, 1) : ""}`);
  }
  ops.pos[m] = pos;
  await salvarBotU(env, b.gid, b.bu);
  return L.join("\n");
}
function resumoOps(bu, dias, ate = Date.now()){
  const h = ((bu.ops || {}).hist || []).filter(x => x.ts > ate - dias * 864e5 && x.ts <= ate); if (!h.length) return "";
  const tot = h.reduce((a, x) => a + x.pnl, 0), g = h.filter(x => x.pnl > 0).length;
  return `💼 Suas operações (${dias} dias): ${h.length} fechada(s), ${g} com ganho · resultado ${usB(tot, true)}`;
}
async function textoOps(bu){
  const ops = bu.ops || {pos: {}, hist: []}, abertas = Object.entries(ops.pos || {}).filter(([, p]) => p.q);
  const L = ["💼 Suas operações"];
  if (!abertas.length) L.push("", "Nenhuma posição aberta. Registre com /compreiETH 1700 0.5 stop 1600 alvo 1900");
  let totA = 0;
  for (const [m, p] of abertas) {
    const v = await pega(kraken(m, 60)), at = v ? v[v.length - 1].c : null, dir = Math.sign(p.q);
    const pnl = at ? (at - p.pm) * Math.abs(p.q) * dir : null; totA += pnl || 0;
    L.push("", `${dir > 0 ? "🟢 LONG" : "🔴 SHORT"} ${f2(Math.abs(p.q), 4)} ${m} · médio ${P(p.pm)} · agora ${P(at)}`,
      `   resultado ${usB(pnl, true)} (${pcB(at ? (at / p.pm - 1) * 100 * dir : null, 2)})${p.stop ? " · stop " + P(p.stop) + " (" + pcB((p.stop / at - 1) * 100) + ")" : ""}${p.alvo ? " · alvo " + P(p.alvo) + " (" + pcB((p.alvo / at - 1) * 100) + ")" : ""}`);
  }
  if (abertas.length > 1) L.push("", "Total em aberto: " + usB(totA, true));
  const ini = (() => { const q = partesBRT(Date.now() / 1000); return Date.UTC(+q.year, +q.month - 1, 1, 3); })();
  const mes = (ops.hist || []).filter(x => x.ts >= ini);
  L.push("", `📅 Fechadas neste mês: ${mes.length}` + (mes.length ? ` · resultado ${usB(mes.reduce((a, x) => a + x.pnl, 0), true)} · acerto ${Math.round(mes.filter(x => x.pnl > 0).length / mes.length * 100)}%` : ""));
  mes.slice(-8).reverse().forEach(x => L.push(`  ${x.pnl >= 0 ? "✅" : "🔻"} ${dataBRT(x.ts, false)} ${x.m} ${x.lado} ${P(x.pe)} → ${P(x.ps)}: ${usB(x.pnl, true)} (${pcB(x.pct, 2)})`));
  L.push("", "Para apagar o diário: /zerardiario");
  return L.join("\n");
}
function textoMes(bu, agoraS){
  const q = partesBRT(agoraS), fim = Date.UTC(+q.year, +q.month - 1, 1, 3), ini = Date.UTC(+q.year, +q.month - 2, 1, 3);
  const h = ((bu.ops || {}).hist || []).filter(x => x.ts >= ini && x.ts < fim); if (!h.length) return "";
  const tot = h.reduce((a, x) => a + x.pnl, 0), g = h.filter(x => x.pnl > 0), p = h.filter(x => x.pnl <= 0);
  const mg = g.length ? g.reduce((a, x) => a + x.pnl, 0) / g.length : 0, mp = p.length ? p.reduce((a, x) => a + x.pnl, 0) / p.length : 0;
  return `💼 Mês passado: ${h.length} operações · resultado ${usB(tot, true)} · acerto ${Math.round(g.length / h.length * 100)}% · ganho médio ${g.length ? usB(mg, true) : "—"} · perda média ${p.length ? usB(mp, true) : "—"}`;
}

// ---------- 11) análise por IA (Claude) ----------
async function analiseIA(env, m, dados, bot){
  if (!env.ANTHROPIC_API_KEY) return "🧠 A análise por IA ainda não está ligada. Ela precisa de uma chave da API da Anthropic (paga por uso, centavos de dólar por análise):\n1) Crie a chave em console.anthropic.com → API Keys (sem mostrar a ninguém).\n2) No Cloudflare: liqmap-vigia → Settings → Variables and Secrets → Add → tipo Secret, nome ANTHROPIC_API_KEY, cole a chave → Deploy.\nDepois é só mandar /analise" + m + " de novo.";
  await enviar(`🧠 Analisando ${m}… (uns 20 a 40 segundos)`);
  const rel = await textoRelatorio(m, dados, bot);
  const r = await fetch("https://api.anthropic.com/v1/messages", {method: "POST",
    headers: {"x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"},
    body: JSON.stringify({model: env.IA_MODELO || "claude-sonnet-5-5", max_tokens: 1600,
      system: "Você é um analista de mercado de criptomoedas, objetivo e quantitativo. Escreva em português do Brasil, em texto puro para o Telegram (sem markdown, sem asteriscos, sem tabelas), no máximo 2.800 caracteres. Estrutura: 1) Leitura geral em 2 ou 3 linhas. 2) Cenários pessimista, base e otimista, cada um com probabilidade em % (somando 100), gatilho que confirma e alvos de preço. 3) Níveis-chave de suporte e resistência. 4) O que observar nas próximas 24 a 72 horas. Use só os dados do relatório; se faltar algo, diga. Termine com: Não é recomendação de investimento.",
      messages: [{role: "user", content: "Relatório do meu painel LiqMap:\n\n" + rel}]})});
  const j = await r.json();
  if (!r.ok) return "🧠 Erro na IA: " + ((j.error && j.error.message) || "HTTP " + r.status);
  return `🧠 Análise IA — ${m}\n\n` + (j.content || []).filter(x => x.type === "text").map(x => x.text).join("\n").trim();
}

// =====================================================================================
// CONVIDADOS: outras pessoas usam o bot com um link de convite (vale 24 h, uma pessoa).
// Elas veem preço, gráfico, painel de fundo e relatório, recebem os avisos automáticos e têm os PRÓPRIOS
// alertas de preço (não aparecem no seu gráfico). Seus desenhos, diário, carteiras e alertas continuam só seus.
// =====================================================================================
const AJUDA_CONVIDADO = `🤖 LiqMap — bem-vindo! (troque BTC por ETH, SOL, XRP ou QNT)

💰 /precoBTC — preço, tendência e derivativos
📈 /graficoBTC 4h — gráfico em imagem (1h, 4h, diário, semanal)
🎯 /fundoBTC — Painel de fundo (BTC ou ETH): 11 sinais de fundo de ciclo
📋 /relatorioBTC — relatório completo em texto
💥 /liq — liquidações 1h/4h/24h · /mapaBTC — zonas de liquidação
📰 /noticias — manchetes das últimas 24h

🔔 /alertaBTC 60000 — aviso quando o preço chegar lá (ou /alertaBTC -5%)
/alertas — seus alertas, com botão para apagar

Avisos automáticos: resumo às 8h, fechamento da semana (domingo 21h), Painel de fundo mudando de faixa, movimentos bruscos, liquidações em massa, notícias importantes, stablecoins, funding e open interest extremos e fluxo dos ETFs.
/silenciar e /retomar — pausa ou volta os avisos automáticos
/som — avisos automáticos com ou sem som (seus alertas sempre tocam)
/sair — deixar de usar o bot

Não é recomendação de investimento.`;
const CMDS_CONVIDADO = [
  {command: "precobtc", description: "Preço e tendência do BTC"}, {command: "precoeth", description: "Preço e tendência do ETH"},
  {command: "graficobtc", description: "Gráfico do BTC (imagem)"}, {command: "graficoeth", description: "Gráfico do ETH (imagem)"},
  {command: "fundobtc", description: "Painel de fundo do BTC"}, {command: "relatoriobtc", description: "Relatório completo do BTC"},
  {command: "liq", description: "Liquidações 1h/4h/24h"}, {command: "mapabtc", description: "Mapa de liquidações do BTC"},
  {command: "noticias", description: "Notícias das últimas 24h"},
  {command: "alertas", description: "Meus alertas de preço"}, {command: "ajuda", description: "Todos os comandos"}];
const TECLADO_CONVIDADO = {reply_markup: {keyboard: [["/precoBTC", "/precoETH"], ["/graficoBTC", "/graficoETH"], ["/liq", "/mapaBTC", "/noticias"], ["/fundoBTC", "/alertas"]], resize_keyboard: true, is_persistent: false}};
// os alertas do convidado no formato de desenhos, para preço/gráfico/relatório mostrarem os dele (e não os seus)
function dadosConvidado(c){
  const d = {};
  for (const a of c.alertas || []) { const k = "liqmap-des-" + MOEDAS_BOT[a.m].s; const l = d[k] ? JSON.parse(d[k]) : [];
    l.push({id: a.id, tipo: "horizontal", pts: [{t: 0, p: a.p}], alerta: true, nota: a.nota}); d[k] = JSON.stringify(l); }
  return d;
}
async function criarConvite(env, b){
  const al = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", r = crypto.getRandomValues(new Uint8Array(8));
  const codigo = [...r].map(x => al[x % al.length]).join("");
  b.bu.convites = (b.bu.convites || []).filter(c => c.ate > Date.now()).slice(-9).concat([{codigo, ate: Date.now() + 24 * 36e5}]);
  await salvarBotU(env, b.gid, b.bu);
  const link = TG.bot ? `https://t.me/${TG.bot}?start=${codigo}` : null;
  return `👥 Convite criado (vale 24 horas e para uma única pessoa). Mande este ${link ? "link" : "código"} para a pessoa:

${link || codigo}

` +
    (link ? `Ela abre o link e toca em Iniciar. (Ou, dentro do bot, envia /entrar ${codigo})` : `Ela abre o seu bot no Telegram e envia /entrar ${codigo}`) +
    `

O convidado vê preço, gráfico, Painel de fundo e relatório, recebe os avisos automáticos e tem os próprios alertas de preço. Seus desenhos, alertas, diário e carteiras continuam só seus. /convidados para ver ou remover.`;
}
function listaConvidados(bu){
  const l = bu.convidados || [];
  if (!l.length) return {txt: "Nenhum convidado. Crie um convite com /convidar"};
  return {txt: "👥 Convidados:\n\n" + l.map((c, i) => `${i + 1}. ${c.nome || "sem nome"} — desde ${c.desde.split("-").reverse().join("/")} · ${(c.alertas || []).length} alerta(s) próprio(s)${c.linhasDono ? " · recebe seus alertas de linha" : ""}${c.auto === false ? " · avisos pausados" : ""}`).join("\n") +
      "\n\nToque em 🔕/🔔 para escolher quem recebe os alertas das linhas que VOCÊ coloca no gráfico.",
    extra: {reply_markup: {inline_keyboard: l.map((c, i) => [
      {text: `${c.linhasDono ? "🔔 Recebe" : "🔕 Não recebe"} seus alertas de linha`, callback_data: "cln:" + c.chat},
      {text: `🗑 Remover ${i + 1}. ${c.nome || ""}`.trim(), callback_data: "crm:" + c.chat}])}}};
}
async function entrarConvite(env, b, chat, de, arg){
  const cod = String(arg || "").trim().toUpperCase();
  const c = (b.bu.convites || []).find(x => x.codigo === cod && x.ate > Date.now());
  if (!c) return enviar("Convite inválido ou vencido (vale 24 horas). Peça um novo para quem te convidou.", {chat_id: chat});
  if ((b.bu.convidados || []).length >= 15) return enviar("Este bot já atingiu o limite de convidados.", {chat_id: chat});
  const nome = [de && de.first_name, de && de.last_name].filter(Boolean).join(" ") || (de && de.username ? "@" + de.username : "");
  b.bu.convites = b.bu.convites.filter(x => x !== c);
  b.bu.convidados = (b.bu.convidados || []).filter(x => String(x.chat) !== String(chat)).concat([{chat, nome, desde: new Date().toISOString().slice(0, 10), alertas: []}]);
  await salvarBotU(env, b.gid, b.bu);
  await enviar("✅ Pronto! Você já pode usar o bot do LiqMap.\n\n" + AJUDA_CONVIDADO, Object.assign({chat_id: chat}, TECLADO_CONVIDADO));
  await enviar(`👥 ${nome || "Alguém"} entrou com o seu convite. /convidados para ver ou remover.`);
}
async function removerConvidado(env, b, chat){
  const c = (b.bu.convidados || []).find(x => String(x.chat) === String(chat));
  b.bu.convidados = (b.bu.convidados || []).filter(x => String(x.chat) !== String(chat));
  await salvarBotU(env, b.gid, b.bu);
  if (c) await enviar("Seu acesso ao bot do LiqMap foi encerrado. Obrigado por usar!", {chat_id: c.chat}).catch(() => {});
  const l = listaConvidados(b.bu); return enviar("Removido. " + l.txt, l.extra || {});
}
async function atenderConvidado(env, b, c, upd){
  const cq = upd.callback_query, msg = upd.message, para = {chat_id: c.chat};
  const diga = (t, extra = {}) => enviar(t, Object.assign({}, extra, para));
  const salvar = () => salvarBotU(env, b.gid, b.bu);
  let cmd, m = null, args = "";
  if (cq) {
    await tg("answerCallbackQuery", {callback_query_id: cq.id});
    const [acao, x, id] = String(cq.data || "").split(":");
    if (acao === "copiar") return copiarRel(c.chat, x, id);
    if (acao === "gdel") { c.alertas = (c.alertas || []).filter(a => a.id !== id); await salvar(); return diga("🗑 Alerta apagado."); }
    cmd = acao; m = MOEDAS_BOT[x] ? x : null; if (acao === "alerta") args = String(cq.data).split(":").slice(2).join(":");
  } else {
    const txt = (msg && msg.text || "").trim();
  if (!txt) return;   // mensagens de serviço (ex.: "LiqMap fixou uma mensagem"), fotos, figurinhas: não responde nada
    const r = txt.match(/^\/([^\s@\d]+?)(btc|eth|sol|xrp|qnt)?(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (!r) return diga("Não entendi. Envie /ajuda para ver os comandos.");
    cmd = r[1].toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); m = r[2] ? r[2].toUpperCase() : null; args = (r[3] || "").trim();
    if (!m && args) { const t = args.split(/\s+/)[0].toUpperCase(); if (MOEDAS_BOT[t]) { m = t; args = args.slice(t.length).trim(); } }
  }
  cmd = {help: "ajuda", start: "ajuda", chart: "grafico"}[cmd] || cmd;
  const dados = dadosConvidado(c);
  if (cmd === "ajuda") return diga(AJUDA_CONVIDADO, TECLADO_CONVIDADO);
  if (cmd === "teclado") return diga("⌨️ Teclado de atalhos aberto. Para esconder: /ocultar", TECLADO_CONVIDADO);
  if (cmd === "ocultar") return diga("Teclado de atalhos escondido. Para voltar: /teclado", {reply_markup: {remove_keyboard: true}});
  if (cmd === "liq" || cmd === "liquidacoes") return diga(await textoLiq(m && MOEDAS_LIQ.includes(m) ? m : null));
  if (cmd === "noticias" || cmd === "news") return diga(await textoNoticias());
  if (cmd === "mapa") { if (!m) return diga("Escolha a moeda do mapa:", botoesMoeda("mapa", MOEDAS_LIQ)); if (!MOEDAS_LIQ.includes(m)) return diga("O mapa do bot existe para BTC, ETH, SOL e XRP."); return diga(await textoMapa(m)); }
  if (cmd === "som") { c.somTudo = !c.somTudo; await salvar(); return diga(c.somTudo ? "🔊 Todos os avisos chegam com som." : "🔈 Só os seus alertas de preço chegam com som; os outros avisos chegam em silêncio. /som para mudar."); }
  if (cmd === "silenciar" || cmd === "retomar") { c.auto = cmd === "retomar"; await salvar(); return diga(cmd === "retomar" ? "🔔 Avisos automáticos ligados." : "🔕 Avisos automáticos pausados (seus alertas de preço continuam). /retomar para voltar."); }
  if (cmd === "sair") { if (args.toLowerCase() !== "sim") return diga("Para deixar de usar o bot (seus alertas serão apagados), envie: /sair sim");
    b.bu.convidados = b.bu.convidados.filter(x => x !== c); await salvar(); await enviar(`👥 ${c.nome || "Um convidado"} saiu do bot.`); return diga("Até mais! Se quiser voltar, peça um novo convite."); }
  if (cmd === "alertas") {
    const l = (c.alertas || []).filter(a => !m || a.m === m);
    if (!l.length) return diga("Você não tem alertas. Crie com /alertaBTC 60000 (ou /alertaBTC -5%).");
    return diga("Seus alertas de preço (avisam uma vez quando o preço chega lá):\n\n" + l.map(a => `🔔 ${a.m} ${P(a.p)}${a.nota ? ' "' + a.nota + '"' : ""}`).join("\n"),
      {reply_markup: {inline_keyboard: l.map(a => [{text: "🗑 " + a.m + " " + P(a.p), callback_data: "gdel:" + a.m + ":" + a.id}])}});
  }
  const precisa = {preco: "preço", alerta: "alerta", fundo: "painel de fundo", relatorio: "relatório", grafico: "gráfico"}[cmd];
  if (!precisa) return diga("Esse comando não está disponível para convidados. Envie /ajuda para ver o que você pode usar.");
  if (!m && args && cmd === "alerta") return diga(...(await pedirMoeda(cmd, args)).map((x, i) => i ? Object.assign({}, x, para) : x));
  if (!m) return diga("Escolha a moeda:", Object.assign(botoesMoeda(cmd === "alerta" ? "preco" : cmd, cmd === "fundo" ? ["BTC", "ETH"] : undefined)));
  const atal = {reply_markup: {inline_keyboard: atalhos(m).reply_markup.inline_keyboard.map(l => l.filter(x => !x.callback_data.startsWith("analise")))}};
  if (cmd === "preco") return diga(await textoPreco(m, dados), atal);
  if (cmd === "grafico") return enviarGrafico(m, args, dados, c.chat);
  if (cmd === "fundo") { if (!MOEDAS_BOT[m].cm) return diga("O Painel de fundo existe para BTC e ETH."); const f = await calcFundo(m, {}, b.bot); return diga(textoFundo(m, f)); }
  if (cmd === "relatorio") { const t = (await textoRelatorio(m, dados, b.bot)).replace("6) MINHAS LINHAS", "6) MEUS ALERTAS"); return diga(t, botoesCopiar(m, guardarRel(c.chat, m, t))); }
  if (cmd === "alerta") {
    const h = await pega(kraken(m, 60)), ref = h ? h[h.length - 1].c : null;
    if (!args) return diga(`${m} está em ${P(ref)}. Envie o preço do alerta, por exemplo:\n/alerta${m} ${ref ? +ref.toPrecision(3) : 1000}\n/alerta${m} -5% (5% abaixo do preço atual)`);
    const [pt, ...resto] = args.split(/\s+/), pc = pt.match(/^([+-]?\d+(?:[.,]\d+)?)%$/);
    const p = pc ? (ref ? ref * (1 + parseFloat(pc[1].replace(",", ".")) / 100) : null) : lerPrecoTxt(pt, ref);
    if (!p || !isFinite(p) || p <= 0) return diga(`Faltou o preço. Exemplo: /alerta${m} ${ref ? Math.round(ref) : 1000}`);
    if (ref && Math.abs(p / ref - 1) > 0.6) return diga(`${P(p)} está muito longe do preço atual de ${m} (${P(ref)}). Confira o valor.`);
    if ((c.alertas || []).length >= 20) return diga("Você já tem 20 alertas. Apague algum em /alertas.");
    c.alertas = (c.alertas || []).concat([{id: "g" + Date.now().toString(36), m, p, nota: resto.join(" ").slice(0, 40) || undefined, criado: Date.now()}]);
    await salvar();
    return diga(`✅ Alerta criado: ${m} em ${P(p)}${ref ? " (" + pcB((p / ref - 1) * 100) + " do preço atual " + P(ref) + ")" : ""}. Aviso aqui quando o preço chegar lá.`);
  }
}
// confere os alertas de preço dos convidados com as velas de 1 minuto (dispara uma vez e apaga)
async function verificarConvidados(env, b){
  const cs = (b.bu.convidados || []).filter(c => (c.alertas || []).length); if (!cs.length) return [];
  const moedas = [...new Set(cs.flatMap(c => c.alertas.map(a => a.m)))], velas = {};
  for (const m of moedas) { try {
    velas[m] = MOEDAS_BOT[m].hl ? (await hl({type: "candleSnapshot", req: {coin: MOEDAS_BOT[m].hl, interval: "1m", startTime: Date.now() - 6 * 6e4, endTime: Date.now()}})).map(x => ({t: x.t, h: +x.h, l: +x.l, c: +x.c}))
      : (await kraken(m, 1)).slice(-6); } catch (e) {} }
  const feitos = []; let mudou = false;
  for (const c of cs) {
    const ficam = [];
    for (const a of c.alertas) {
      const v = (velas[a.m] || []).filter(k => k.t + 6e4 > (a.criado || 0));
      const toque = v.find(k => k.l <= a.p && k.h >= a.p);
      if (toque) { try { await alertaDestacado(c.chat, "ALERTA DE PREÇO", `${a.m} chegou em ${P(a.p)}${a.nota ? ' — "' + a.nota + '"' : ""}. Agora: ${P(v[v.length - 1].c)}`, "Esse alerta foi apagado. /alertas para ver os que continuam."); } catch (e) {} feitos.push("convidado " + a.m); mudou = true; }
      else ficam.push(a);
    }
    c.alertas = ficam;
  }
  if (mudou) await salvarBotU(env, b.gid, b.bu);
  return feitos;
}

// =====================================================================================
// BOT — parte 3: liquidações (alerta de cascata e /liq), mapa de liquidações aproximado (/mapa),
// notícias importantes (e /noticias) e emissão de stablecoins.
// Liquidações: Gate (totais por 5 min, em US$) + OKX (ordens individuais). A Binance bloqueia o Cloudflare,
// então os valores são uma AMOSTRA do mercado (o CoinGlass soma todas as corretoras e mostra mais).
// =====================================================================================
const MOEDAS_LIQ = ["BTC", "ETH", "SOL", "XRP"];
const OKX_CTVAL = {BTC: 0.01, ETH: 0.1, SOL: 1, XRP: 100};
async function gateStats(m, intervalo, n){
  const j = await (await fetch(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${m}_USDT&interval=${intervalo}&limit=${n}`)).json();
  if (!Array.isArray(j)) throw new Error("Gate " + (j.message || j.label || "erro"));
  return j;
}
async function okxLiq(m){
  const j = await (await fetch(`https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&uly=${m}-USDT&state=filled&limit=100`)).json();
  if (j.code !== "0" || !j.data || !j.data[0]) return [];
  return j.data[0].details.map(d => ({t: +d.ts, lado: d.posSide, usd: +d.sz * OKX_CTVAL[m] * +d.bkPx, px: +d.bkPx}));
}
function somaLiq(st, desdeS){
  let l = 0, s = 0; for (const x of st) if (x.time >= desdeS) { l += +x.long_liq_usd || 0; s += +x.short_liq_usd || 0; } return {l, s};
}
async function textoLiq(alvo){
  if (CZ) try { return await textoLiqCZ(alvo); } catch (e) { console.log("coinalyze liq", e.message); }
  const agoraS = Date.now() / 1000, moedas = alvo ? [alvo] : MOEDAS_LIQ;
  const L = [`💥 Liquidações — ${alvo || "BTC, ETH, SOL e XRP"} (Gate + OKX)`], tot = {1: {l: 0, s: 0}, 4: {l: 0, s: 0}, 24: {l: 0, s: 0}};
  let maiores = [];
  for (const m of moedas) {
    const [st, ok] = await Promise.all([pega(gateStats(m, "5m", 288)), pega(okxLiq(m))]);
    if (!st) { L.push("", `${m}: sem dados agora`); continue; }
    const o = ok || [], j = {};
    for (const h of [1, 4, 24]) { const g = somaLiq(st, agoraS - h * 3600), ol = o.filter(x => x.t / 1000 >= agoraS - h * 3600);
      j[h] = {l: g.l + ol.filter(x => x.lado === "long").reduce((a, x) => a + x.usd, 0), s: g.s + ol.filter(x => x.lado === "short").reduce((a, x) => a + x.usd, 0)};
      tot[h].l += j[h].l; tot[h].s += j[h].s; }
    const fmt = x => { const t = x.l + x.s; return `${usB(t)}${t ? ` (${Math.round(x.l / t * 100)}% longs)` : ""}`; };
    L.push("", `${m}: 1h ${fmt(j[1])} · 4h ${fmt(j[4])} · 24h ${fmt(j[24])}`);
    maiores = maiores.concat(o.filter(x => x.t > Date.now() - 864e5).map(x => Object.assign({m}, x)));
  }
  if (!alvo) { const t = tot[24].l + tot[24].s;
    L.push("", `Total 24h: ${usB(t)} · longs ${usB(tot[24].l)} · shorts ${usB(tot[24].s)}`, `Última hora: ${usB(tot[1].l + tot[1].s)} (${tot[1].l >= tot[1].s ? "mais longs" : "mais shorts"} liquidados)`); }
  maiores.sort((a, b) => b.usd - a.usd);
  if (maiores.length) L.push("", "Maiores ordens liquidadas (OKX, 24h):", ...maiores.slice(0, 5).map(x => `• ${dataBRT(x.t)} ${x.m} ${x.lado === "long" ? "🔴 long" : "🟢 short"} ${usB(x.usd)} a ${P(x.px)}`));
  L.push("", "Amostra de 2 corretoras (a Binance bloqueia o servidor do bot): o total do mercado é várias vezes maior, mas a proporção longs × shorts e os picos aparecem iguais.");
  return L.join("\n");
}
// cascata: liquidações da última hora bem acima da média dos últimos 7 dias (confere a cada 5 min)
async function verificarCascata(bot, agoraS){
  if (CZ) try { return await cascataCZ(bot, agoraS); } catch (e) { console.log("coinalyze cascata", e.message); }
  bot.liqBase = bot.liqBase || {};
  const hoje = new Date(agoraS * 1000).toISOString().slice(0, 10);
  if (bot.liqBase.dia !== hoje) {   // média por hora dos últimos 7 dias, atualizada 1 vez por dia
    let soma = 0; for (const m of MOEDAS_LIQ) { const st = await pega(gateStats(m, "1h", 168)); if (st) soma += st.reduce((a, x) => a + (+x.long_liq_usd || 0) + (+x.short_liq_usd || 0), 0) / st.length; }
    if (soma > 0) bot.liqBase = {dia: hoje, media: soma};
  }
  let l = 0, s = 0; const por = {};
  for (const m of MOEDAS_LIQ) { const st = await pega(gateStats(m, "5m", 12)); if (!st) continue; const x = somaLiq(st, agoraS - 3600); l += x.l; s += x.s; por[m] = x.l + x.s; }
  const t = l + s, base = bot.liqBase.media || 0;
  if (!base || t < Math.max(4 * base, 1.5e6)) return null;
  const ult = bot.liqAviso || {t: 0, v: 0};
  if (agoraS - ult.t < 2 * 3600 && t < 2 * ult.v) return null;   // no máximo 1 aviso a cada 2 h, a não ser que dobre
  bot.liqAviso = {t: agoraS, v: t};
  const ok = (await Promise.all(["BTC", "ETH"].map(m => pega(okxLiq(m).then(o => o.map(x => Object.assign({m}, x))))))).flat().filter(x => x && x.t > Date.now() - 36e5).sort((a, b) => b.usd - a.usd);
  return `💥 Liquidações em massa: ${usB(t)} na última hora na amostra Gate (${f2(t / base, 1)}× a média por hora dos últimos 7 dias).\n` +
    `${Math.round(l / t * 100)}% longs · ${Math.round(s / t * 100)}% shorts — ${l > s ? "comprados alavancados sendo liquidados (queda forçada)" : "vendidos alavancados sendo liquidados (short squeeze)"}.\n` +
    Object.entries(por).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([m, v]) => `${m} ${usB(v)}`).join(" · ") +
    (ok.length ? `\nMaior ordem (OKX): ${ok[0].m} ${ok[0].lado} ${usB(ok[0].usd)} a ${P(ok[0].px)}` : "") + `\n/liq para detalhes · /mapaBTC para as próximas zonas`;
}

// ---------- mapa de liquidações aproximado: mesmo modelo do site, com velas e open interest da Gate (1h, 30 dias) ----------
async function textoMapa(m, comoObjeto = false){
  const [ks, st] = await Promise.all([
    fetch(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${m}_USDT&interval=1h&limit=720`).then(r => r.json()),
    gateStats(m, "1h", 720)]);
  if (!Array.isArray(ks) || ks.length < 100) throw new Error("sem velas da Gate para " + m);
  const kl = ks.map(k => ({t: k.t * 1000, h: +k.h, l: +k.l, c: +k.c})), oi = new Map(st.map(x => [x.time * 1000, +x.open_interest_usd]));
  const LEV = [3, 5, 10, 25, 50, 100], PES = [5, 10, 25, 30, 20, 10], MMR_ = 0.005, F = 300, somaP = 100;
  let lo = Infinity, hi = -Infinity; for (const k of kl) { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); }
  const pmin = lo * 0.85, w = (hi * 1.15 - pmin) / F, idx = p => Math.floor((p - pmin) / w);
  const longs = new Float64Array(F), shorts = new Float64Array(F), hist = [];
  for (const k of kl) {
    for (let b = Math.max(idx(k.l), 0); b < F; b++) longs[b] = 0;          // preço passou: essas liquidações já aconteceram
    for (let b = 0; b <= Math.min(idx(k.h), F - 1); b++) shorts[b] = 0;
    const o0 = oi.get(k.t), o1 = oi.get(k.t + 36e5);
    if (o0 == null || o1 == null) continue;
    const d = o1 - o0, ult = hist.slice(-50), ref = ult.length ? ult.reduce((a, b) => a + b, 0) / ult.length : 0;
    hist.push(Math.max(d, 0));
    if (d > 0 && d >= ref) { const ent = (k.h + k.l + k.c) / 3;
      LEV.forEach((Lv, i) => { const s = d * PES[i] / somaP, bl = idx(ent * (1 - 1 / Lv + MMR_)), bs = idx(ent * (1 + 1 / Lv - MMR_));
        if (bl >= 0 && bl < F) longs[bl] += s; if (bs >= 0 && bs < F) shorts[bs] += s; }); }
  }
  const p = kl[kl.length - 1].c, centro = b => pmin + (b + 0.5) * w, mx = Math.max(...longs, ...shorts) || 1;
  // junta faixas vizinhas em zonas e pega as 4 mais fortes de cada lado, até 20% de distância
  const zonas = arr => { const z = [];
    for (let b = 0; b < F; b++) { if (arr[b] <= 0 || Math.abs(centro(b) / p - 1) > 0.2) continue;
      const u = z[z.length - 1]; if (u && b - u.fim <= 2) { u.fim = b; u.v += arr[b]; u.pico = arr[b] > arr[u.bp] ? b : u.bp; u.bp = u.pico; } else z.push({ini: b, fim: b, v: arr[b], bp: b, pico: b}); }
    return z.sort((a, b) => b.v - a.v).slice(0, 4).sort((a, b) => Math.abs(centro(a.pico) - p) - Math.abs(centro(b.pico) - p)); };
  const s5_ = null;
  let mz = 1; const lin = (z, ic) => `${ic} ${P(centro(z.ini))}–${P(centro(z.fim + 1))} (${pcB((centro(z.pico) / p - 1) * 100)}) ${"█".repeat(Math.max(1, Math.round(z.v / mz * 10)))} ${Math.round(z.v / mz * 100)}%`;
  const perto = (arr, pc) => { let s = 0; for (let b = 0; b < F; b++) if (Math.abs(centro(b) / p - 1) * 100 <= pc) s += arr[b]; return s; };
  const s5 = perto(shorts, 5), l5 = perto(longs, 5), za = zonas(shorts), zb = zonas(longs);
  mz = Math.max(1e-9, ...za.map(z => z.v), ...zb.map(z => z.v));
  if (comoObjeto) { const z = x => ({de: centro(x.ini), ate: centro(x.fim + 1), pico: centro(x.pico), dist: (centro(x.pico) / p - 1) * 100, forca: Math.round(x.v / mz * 100)});
    return {p, acima: za.map(z), abaixo: zb.map(z), acima5: s5 + l5 ? s5 / (s5 + l5) * 100 : null}; }
  return [`🗺 Mapa de liquidações ${m} (aproximado) — preço ${P(p)}`, "",
    "Acima (shorts que seriam liquidados se subir):", ...(za.length ? za.slice().reverse().map(z => lin(z, "🟢")) : ["— nada relevante até +20%"]), "",
    "Abaixo (longs que seriam liquidados se cair):", ...(zb.length ? zb.map(z => lin(z, "🔴")) : ["— nada relevante até −20%"]), "",
    `Até ±5% do preço: ${s5 + l5 ? Math.round(s5 / (s5 + l5) * 100) : 0}% da liquidez acima × ${s5 + l5 ? Math.round(l5 / (s5 + l5) * 100) : 0}% abaixo → ${s5 > l5 * 1.3 ? "mais combustível para SUBIR (ímã acima)" : l5 > s5 * 1.3 ? "mais combustível para CAIR (ímã abaixo)" : "equilibrado"}.`,
    "", "Barras = força relativa da zona (100% = a mais forte). Mesmo modelo do site, com dados da Gate (1h, 30 dias); o mapa do site (Binance) é a referência."].join("\n");
}

// ---------- notícias importantes ----------
const FONTES_NEWS = [
  {nome: "Livecoins", url: "https://livecoins.com.br/feed/", pt: true},
  {nome: "Portal do Bitcoin", url: "https://portaldobitcoin.uol.com.br/feed/", pt: true},
  {nome: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/"},
  {nome: "The Block", url: "https://www.theblock.co/rss.xml"},
  {nome: "Cointelegraph", url: "https://cointelegraph.com/rss"}];
const NEWS_FORTE = /\b(etfs?|sec|fed|fomc|juros|rate cuts?|blackrock|hack(ed|er|ers)?|hackead|exploit|roub|liquidat|liquida[çc]|tether|saylor|microstrategy|trump|tarifa|tariffs?|cpi|infla[çc][ãa]o|inflation|fal[êe]ncia|bankrupt|reserva estrat|strategic reserve|crash|despenc|plung|all-time high|recorde|record high|powell|stablecoin act|genius act|clarity act|quantum|qu[âa]ntic|post-quantum|p[óo]s-qu[âa]ntic|bip[- ]?360|anthropic|openai)/i;
const limpaXML = s => String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "").replace(/&#8220;|&#8221;|&quot;/g, '"').replace(/&#8216;|&#8217;|&#039;/g, "'").replace(/&#8211;|&#8212;/g, "–").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
async function lerNoticias(){
  const out = [];
  await Promise.all(FONTES_NEWS.map(async f => { try {
    const x = await (await fetch(f.url, {headers: {"User-Agent": "Mozilla/5.0 (LiqMap bot)"}})).text();
    for (const it of (x.match(/<item>[\s\S]*?<\/item>/g) || []).slice(0, 20)) {
      const tit = limpaXML((it.match(/<title>([\s\S]*?)<\/title>/) || [])[1]), link = limpaXML((it.match(/<link>([\s\S]*?)<\/link>/) || [])[1]).split("?utm")[0];
      const dt = Date.parse(limpaXML((it.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1])) || 0;
      if (tit && link) out.push({f: f.nome, pt: !!f.pt, tit, link, t: dt, forte: NEWS_FORTE.test(tit)});
    } } catch (e) {} }));
  return out.sort((a, b) => b.t - a.t);
}
const idNews = n => { let h = 0; for (const c of n.link) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };
async function verificarNoticias(bot, agoraS){
  const ns = await lerNoticias(); if (!ns.length) return [];
  const vistos = new Set(bot.newsVistos || []), primeira = !bot.newsVistos, novas = [];
  const pal = t => new Set(t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9$]+/).filter(x => x.length > 2));
  const recentes = (bot.newsTit || []).filter(x => agoraS - x[0] < 12 * 3600);
  const parecida = t => { const a = pal(t); return recentes.some(([, b]) => { const B = new Set(b.split(" ")); let c = 0; a.forEach(x => B.has(x) && c++); return c >= Math.max(2, Math.min(a.size, B.size) * 0.6); }); };
  for (const n of ns) { const id = idNews(n); if (vistos.has(id)) continue; vistos.add(id);
    if (!primeira && n.forte && n.t > Date.now() - 3 * 36e5 && !parecida(n.tit)) { novas.push(n); recentes.push([agoraS, [...pal(n.tit)].join(" ")]); } }
  bot.newsTit = recentes.slice(-60);
  bot.newsVistos = [...vistos].slice(-400);
  // no máximo 3 avisos por hora
  bot.newsEnv = (bot.newsEnv || []).filter(t => agoraS - t < 3600);
  const vai = novas.slice(0, Math.max(0, 3 - bot.newsEnv.length));
  vai.forEach(() => bot.newsEnv.push(agoraS));
  return vai.map(n => `📰 ${n.tit}\n${n.f}${n.pt ? "" : " (EN)"} · ${horaBRT(n.t / 1000)}\n${n.link}`);
}
async function textoNoticias(){
  const ns = (await lerNoticias()).filter(n => n.t > Date.now() - 24 * 36e5);
  if (!ns.length) return "Não consegui ler as notícias agora. Tente de novo em alguns minutos.";
  const fortes = ns.filter(n => n.forte).slice(0, 8), outras = ns.filter(n => !n.forte).slice(0, Math.max(4, 10 - fortes.length));
  const lin = n => `• ${horaBRT(n.t / 1000)} ${n.tit} — ${n.f}${n.pt ? "" : " (EN)"}\n  ${n.link}`;
  return ["📰 Notícias das últimas 24h", ...(fortes.length ? ["", "🔴 Importantes:", ...fortes.map(lin)] : []), "", "Outras:", ...outras.map(lin)].join("\n");
}

// ---------- stablecoins (DefiLlama): emissão ou resgate grande em 24h ----------
async function stablesAgora(){
  const j = await (await fetch("https://stablecoins.llama.fi/stablecoins?includePrices=false")).json();
  const out = {};
  for (const s of ["USDT", "USDC"]) { const a = j.peggedAssets.find(x => x.symbol === s); if (a) out[s] = {v: a.circulating.peggedUSD, d1: a.circulating.peggedUSD - a.circulatingPrevDay.peggedUSD, d7: a.circulating.peggedUSD - a.circulatingPrevWeek.peggedUSD}; }
  return out;
}
async function verificarStables(bot){
  const st = await stablesAgora(), msgs = [], hoje = new Date().toISOString().slice(0, 10);
  bot.stAviso = bot.stAviso || {};
  for (const [s, x] of Object.entries(st)) {
    if (Math.abs(x.d1) < 1e9) continue;
    const k = s + (x.d1 > 0 ? "+" : "-"); if (bot.stAviso[k] === hoje) continue; bot.stAviso[k] = hoje;
    msgs.push(`💵 ${s} ${x.d1 > 0 ? "emitiu" : "resgatou"} ${usB(Math.abs(x.d1))} em 24h (total ${usB(x.v)}; 7 dias ${usB(x.d7, true)}).\n${x.d1 > 0 ? "Dinheiro novo entrando no cripto: costuma anteceder compras." : "Dinheiro saindo do cripto: menos poder de compra."}`);
  }
  return msgs;
}

// =====================================================================================
// COINALYZE (grátis, chave em COINALYZE_KEY no Cloudflare): liquidações, open interest e funding
// da Binance, Bybit, OKX e Bitget já somados — o bot não fala com a Binance diretamente (ela bloqueia o Cloudflare).
// Limite: 40 "chamadas" por minuto; cada moeda×corretora pedida conta como 1.
// =====================================================================================
let CZ = null;
const MEMO_CZ = {t: 0, m: null};
async function cz(caminho, params = {}){
  // "from"/"to" arredondados ao minuto: o relatório e a conferência pedem a mesma série e ela é buscada uma vez só
  params = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, (k === "from" || k === "to") && typeof v === "number" ? Math.floor(v / 60) * 60 : v]));
  const q = new URLSearchParams(params).toString(), chave = caminho + "?" + q;
  // resposta guardada 90 s: bot, site do PC e site do celular pedindo juntos não estouram o limite de 40/min
  const g = CZ_CACHE.get(chave); if (g && Date.now() - g.t < 90e3) return g.v;
  for (let tent = 0; ; tent++) {
    const r = await fetch("https://api.coinalyze.net/v1" + caminho + (q ? "?" + q : ""), {headers: {api_key: CZ}});
    if (r.status === 429 && tent === 0) {   // limite por minuto: espera o que a Coinalyze pedir (até 12 s) e tenta 1 vez
      const ra = Math.min(12, Math.max(2, +r.headers.get("Retry-After") || 6)); await new Promise(ok => setTimeout(ok, ra * 1000)); continue; }
    if (r.status === 429) throw new Error("Coinalyze: limite por minuto");
    if (!r.ok) throw new Error("Coinalyze HTTP " + r.status);
    const v = await r.json();
    if (CZ_CACHE.size > 60) CZ_CACHE.clear(); CZ_CACHE.set(chave, {t: Date.now(), v});
    return v;
  }
}
const CZ_CACHE = new Map();
// funding da Coinalyze já vem em % por período (conferido: 0,006056 = 0,006% por 8h na Binance)
const fundPct = v => v;
// descobre os contratos perpétuos de BTC/ETH/SOL/XRP nas corretoras grandes (1 vez a cada 12 h)
async function mercadosCZ(){
  if (MEMO_CZ.m && Date.now() - MEMO_CZ.t < 12 * 36e5) return MEMO_CZ.m;
  const [exs, fm] = await Promise.all([cz("/exchanges"), cz("/future-markets")]);
  const nome = {}; for (const e of exs) nome[e.code] = e.name;
  const PRI = [["binance", "USDT"], ["bybit", "USDT"], ["okx", "USDT"], ["bitget", "USDT"], ["binance", "USD"]];
  const out = {};
  for (const m of MOEDAS_LIQ) {
    const cands = fm.filter(x => x.is_perpetual && String(x.base_asset).toUpperCase() === m).map(x => ({symbol: x.symbol, ex: nome[x.exchange] || x.exchange, q: String(x.quote_asset).toUpperCase()}));
    out[m] = [];
    for (const [ex, q] of PRI) { const c = cands.find(x => new RegExp(ex, "i").test(x.ex) && x.q === q && !out[m].includes(x)); if (c) out[m].push(c); }
  }
  MEMO_CZ.t = Date.now(); MEMO_CZ.m = out;
  return out;
}
async function liqCZ(moedas, intervalo, desdeS){
  const mk = await mercadosCZ(), syms = moedas.flatMap(m => (mk[m] || []).map(x => Object.assign({m}, x))).slice(0, 20);
  if (!syms.length) throw new Error("Coinalyze sem contratos");
  const h = await cz("/liquidation-history", {symbols: syms.map(x => x.symbol).join(","), interval: intervalo, from: Math.floor(desdeS), to: Math.floor(Date.now() / 1000), convert_to_usd: "true"});
  const porSym = {}; for (const x of h) porSym[x.symbol] = x.history || [];
  return syms.map(s => Object.assign({}, s, {hist: porSym[s.symbol] || []}));
}
async function textoLiqCZ(alvo){
  const agoraS = Date.now() / 1000, moedas = alvo ? [alvo] : MOEDAS_LIQ;
  const dados = await liqCZ(moedas, "15min", agoraS - 86400);
  const soma = (lista, h) => { let l = 0, s = 0; for (const d of lista) for (const x of d.hist) if (x.t >= agoraS - h * 3600) { l += +x.l || 0; s += +x.s || 0; } return {l, s}; };
  const fmt = x => { const t = x.l + x.s; return `${usB(t)}${t ? ` (${Math.round(x.l / t * 100)}% longs)` : ""}`; };
  const corretoras = [...new Set(dados.map(d => d.ex.replace(/ ?(futures|perpetual)/i, "")))].join(", ");
  const L = [`💥 Liquidações — ${alvo || "BTC, ETH, SOL e XRP"}`, `(${corretoras})`];
  for (const m of moedas) { const dm = dados.filter(d => d.m === m); if (!dm.length) continue;
    L.push("", `${m}: 1h ${fmt(soma(dm, 1))} · 4h ${fmt(soma(dm, 4))} · 24h ${fmt(soma(dm, 24))}`);
    if (alvo) { const pe = dm.map(d => { const x = soma([d], 24); return `${d.ex.replace(/ ?(futures|perpetual)/i, "")} ${usB(x.l + x.s)}`; }); L.push("Por corretora (24h): " + pe.join(" · ")); } }
  if (!alvo) { const t = soma(dados, 24), u = soma(dados, 1);
    L.push("", `Total 24h: ${usB(t.l + t.s)} · longs ${usB(t.l)} · shorts ${usB(t.s)}`, `Última hora: ${usB(u.l + u.s)} (${u.l >= u.s ? "mais longs" : "mais shorts"} liquidados)`); }
  // maior período de 15 min nas últimas 24h (onde foi o pico)
  const pico = {}; for (const d of dados) for (const x of d.hist) { pico[x.t] = (pico[x.t] || 0) + (+x.l || 0) + (+x.s || 0); }
  const pk = Object.entries(pico).sort((a, b) => b[1] - a[1])[0];
  if (pk && pk[1] > 0) L.push(`Pico: ${usB(pk[1])} em 15 min às ${dataBRT(+pk[0] * 1000)}`);
  const ok = (await Promise.all(moedas.filter(m => OKX_CTVAL[m]).map(m => pega(okxLiq(m).then(o => o.map(x => Object.assign({m}, x))))))).flat().filter(x => x && x.t > Date.now() - 864e5).sort((a, b) => b.usd - a.usd);
  if (ok.length) L.push("", "Maiores ordens individuais (OKX, 24h):", ...ok.slice(0, 5).map(x => `• ${dataBRT(x.t)} ${x.m} ${x.lado === "long" ? "🔴 long" : "🟢 short"} ${usB(x.usd)} a ${P(x.px)}`));
  L.push("", "Fonte: Coinalyze (corretoras somadas). O CoinGlass soma ainda mais corretoras, então pode mostrar um pouco mais.");
  return L.join("\n");
}
async function cascataCZ(bot, agoraS){
  bot.liqBaseCZ = bot.liqBaseCZ || {};
  const hoje = new Date(agoraS * 1000).toISOString().slice(0, 10);
  if (bot.liqBaseCZ.dia !== hoje) {   // média por hora dos últimos 7 dias (1 vez por dia)
    const d7 = await liqCZ(MOEDAS_LIQ, "1hour", agoraS - 7 * 86400);
    let t = 0; for (const d of d7) for (const x of d.hist) t += (+x.l || 0) + (+x.s || 0);
    if (t > 0) bot.liqBaseCZ = {dia: hoje, media: t / (7 * 24)};
    return null;   // não pede mais nada neste minuto (limite de 40 chamadas por minuto)
  }
  const d1 = await liqCZ(MOEDAS_LIQ, "5min", agoraS - 3600);
  let l = 0, s = 0; const por = {};
  for (const d of d1) for (const x of d.hist) if (x.t >= agoraS - 3600) { l += +x.l || 0; s += +x.s || 0; por[d.m] = (por[d.m] || 0) + (+x.l || 0) + (+x.s || 0); }
  const t = l + s, base = bot.liqBaseCZ.media || 0;
  if (!base || t < Math.max(4 * base, 20e6)) return null;
  const ult = bot.liqAviso || {t: 0, v: 0};
  if (agoraS - ult.t < 2 * 3600 && t < 2 * ult.v) return null;
  bot.liqAviso = {t: agoraS, v: t};
  return `💥 Liquidações em massa: ${usB(t)} na última hora (${f2(t / base, 1)}× a média por hora dos últimos 7 dias).\n` +
    `${Math.round(l / t * 100)}% longs · ${Math.round(s / t * 100)}% shorts — ${l > s ? "comprados alavancados sendo liquidados (queda forçada)" : "vendidos alavancados sendo liquidados (short squeeze)"}.\n` +
    Object.entries(por).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([m, v]) => `${m} ${usB(v)}`).join(" · ") +
    `\n${[...new Set(d1.map(d => d.ex.replace(/ ?(futures|perpetual)/i, "")))].join(", ")} (Coinalyze) · /liq para detalhes · /mapaBTC para as próximas zonas`;
}
async function testeCZ(){
  const mk = await mercadosCZ(), n = Object.values(mk).reduce((a, x) => a + x.length, 0);
  const bn = (mk.BTC || []).find(x => /binance/i.test(x.ex) && x.q === "USDT");
  const out = {contratos: n, porMoeda: Object.fromEntries(Object.entries(mk).map(([m, l]) => [m, l.map(x => x.ex + " " + x.q).join(", ")]))};
  if (bn) {
    const f = await cz("/funding-rate", {symbols: bn.symbol}); out.fundingBTCbinance = f[0] && f[0].value;
    const lq = await cz("/liquidation-history", {symbols: bn.symbol, interval: "1hour", from: Math.floor(Date.now() / 1000) - 6 * 3600, to: Math.floor(Date.now() / 1000), convert_to_usd: "true"});
    out.liqBTCbinance6h = (lq[0] && lq[0].history || []).map(x => [Math.round(x.l), Math.round(x.s)]);
  }
  return out;
}

// =====================================================================================
// SEGUNDA FONTE para o relatório do site (/conferir?m=ETH&k=CHAVE): os mesmos números vindos de outras
// corretoras e fontes, para o site comparar com o que ele calculou pela Binance.
// A chave é derivada do token do bot (o site já tem esse token nas configurações sincronizadas).
// =====================================================================================
async function chaveConferir(token){
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("liqmap-conferir:" + token));
  return [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
}
// Open interest por corretora e por período, em MOEDAS (dólar ÷ preço da hora), para a variação do preço não distorcer.
// oiA: /open-interest-history da Coinalyze (5 min, em dólar) de várias corretoras; px: velas de 5 min [{t, c}];
// hl: leituras de 5 em 5 min da Hyperliquid guardadas pelo alerta ([t, oi em moedas], até ~66 min).
// corretoras cuja leitura atual veio incompleta (24h ou 7 dias marcados instáveis no fluxos.json) ficam fora das somas
function cexFora(cx) { return cx.filter(c => c.instavel && c.instavel.d1).map(c => c.nome); }
function cexOk(cx) { return cx.filter(c => !(c.instavel && (c.instavel.d1 || c.instavel.d7))); }

function linhasOIcorretoras(oiA, mk, px, hl, m){
  if (!oiA || !oiA.length || !px || !px.length) return [];
  const nome = x => x.ex.replace(/ ?(futures|perpetual)/i, "");
  const pxEm = t => { let r = +px[0].c; for (const x of px) { if (x.t <= t) r = +x.c; else break; } return r; };
  const PER = [["30m", 1800], ["1h", 3600], ["4h", 14400], ["12h", 43200], ["24h", 86400]];
  const soma = {}, ordem = [];
  for (const x of oiA) {
    const s = mk.find(y => y.symbol === x.symbol), h = (x.history || []).slice().sort((a, b) => a.t - b.t); if (!s || h.length < 2) continue;
    const k = nome(s); if (!soma[k]) { soma[k] = {}; ordem.push(k); }
    // contrato inverso (margem em moeda, cotado em USD): o tamanho já é em dólar fixo por contrato, então usa o preço de agora nas duas pontas
    const u = h[h.length - 1], inv = s.q === "USD", conv = t => inv ? pxEm(u.t) : pxEm(t), agora = +u.c / conv(u.t);
    for (const [p, seg] of PER) { let r = null; for (const y of h) { if (y.t <= u.t - seg) r = y; else break; }
      if (!r) continue; const q = soma[k][p] = soma[k][p] || {a: 0, r: 0}; q.a += agora; q.r += +r.c / conv(r.t); }
  }
  if (!ordem.length) return [];
  const var_ = q => q && q.r ? (q.a / q.r - 1) * 100 : null, tot = {}, fora = {};
  for (const [p] of PER) for (const k of ordem) { const q = soma[k][p]; if (!q) continue;
    for (const alvo of [tot, ...(/binance/i.test(k) ? [] : [fora])]) { alvo[p] = alvo[p] || {a: 0, r: 0}; alvo[p].a += q.a; alvo[p].r += q.r; } }
  const lin = (rot, o) => `  ${rot}: ` + PER.filter(([p]) => o[p]).map(([p]) => `${p} ${pcB(var_(o[p]), 2)}`).join(" · ");
  const L = [`- Open interest por corretora (em ${m}; + = posições abrindo · − = fechando ou liquidadas):`];
  for (const k of ordem) L.push(lin(k, soma[k]));
  // Hyperliquid: só 30m e 1h (o robô guarda ~1 h de leituras)
  if (hl && hl.length > 1) { const ag = hl[hl.length - 1], o = [];
    for (const [p, seg] of [["30m", 1800], ["1h", 3000]]) { const r = hl.filter(([t]) => ag[0] - t >= seg).pop(); if (r && r[1]) o.push(`${p} ${pcB((ag[1] / r[1] - 1) * 100, 2)}`); }
    if (o.length) L.push(`  Hyperliquid: ${o.join(" · ")} (só até 1h)`); }
  if (ordem.length > 1) L.push(lin("Soma", tot));
  // aviso quando a Binance vai num sentido e as outras no outro
  const bn = ordem.find(k => /binance/i.test(k)), div = [];
  if (bn && Object.keys(fora).length) for (const p of ["1h", "4h", "24h"]) { const a = var_(soma[bn][p]), b = var_(fora[p]);
    if (a != null && b != null && Math.sign(a) !== Math.sign(b) && Math.abs(a - b) >= 1) div.push(`${p}: Binance ${pcB(a, 1)} × outras ${pcB(b, 1)}`); }
  L.push(div.length ? `  ⚠️ Binance na direção oposta às outras (${div.join("; ")}) → movimento concentrado numa corretora; o status da Binance acima vale menos para o mercado todo.`
    : "  → Binance e as outras corretoras andando no mesmo sentido.");
  return L;
}

// histórico DIÁRIO (desde 2020) de open interest por corretora em dólar, funding médio, liquidações e preço,
// para o alavancagem.json (gerado pelo GitHub) e para o teste histórico da leitura de alavancagem
async function oiHistorico(m, desde){
  const ate = Math.floor(Date.now() / 1000), mk = (await mercadosCZ())[m] || [], usdt = mk.filter(x => x.q === "USDT");
  const nome = x => x.ex.replace(/ ?(futures|perpetual)/i, ""), syms = mk.map(x => x.symbol).join(",");
  const bnS = (mk.find(x => /binance/i.test(x.ex) && x.q === "USDT") || mk[0] || {}).symbol;
  const p = {interval: "daily", from: desde, to: ate};
  const [oh, fh, lq, px] = await Promise.all([
    cz("/open-interest-history", Object.assign({symbols: syms, convert_to_usd: "true"}, p)),
    cz("/funding-rate-history", Object.assign({symbols: usdt.map(x => x.symbol).join(",")}, p)),
    cz("/liquidation-history", Object.assign({symbols: syms, convert_to_usd: "true"}, p)),
    cz("/ohlcv-history", Object.assign({symbols: bnS}, p))]);
  const dia = t => Math.floor(t / 86400), dias = new Map();
  const D = t => { const d = dia(t); if (!dias.has(d)) dias.set(d, {oi: {}, f: [], l: 0, s: 0}); return dias.get(d); };
  for (const x of px || []) for (const y of x.history || []) Object.assign(D(y.t), {o: +y.o, h: +y.h, l0: +y.l, c: +y.c});
  for (const x of oh || []) { const s = mk.find(y => y.symbol === x.symbol); if (!s) continue; const k = nome(s);
    for (const y of x.history || []) { const o = D(y.t).oi; o[k] = (o[k] || 0) + +y.c; } }
  for (const x of fh || []) for (const y of x.history || []) D(y.t).f.push(+y.c);
  for (const x of lq || []) for (const y of x.history || []) { const d = D(y.t); d.l += +y.l || 0; d.s += +y.s || 0; }
  const ks = [...dias.keys()].filter(d => dias.get(d).c).sort((a, b) => a - b), exs = [...new Set(mk.map(nome))];
  const r = x => x == null ? null : Math.round(x);
  return {m, atualizado: Date.now(), corretoras: exs, dias: ks,
    px: ks.map(d => { const x = dias.get(d); return [x.o, x.h, x.l0, x.c]; }),
    oi: Object.fromEntries(exs.map(e => [e, ks.map(d => r(dias.get(d).oi[e]))])),
    fund: ks.map(d => { const f = dias.get(d).f; return f.length ? +(f.reduce((a, b) => a + b, 0) / f.length).toFixed(5) : null; }),
    liqL: ks.map(d => r(dias.get(d).l)), liqS: ks.map(d => r(dias.get(d).s))};
}
async function conferir(m, b){
  const agoraS = Math.floor(Date.now() / 1000), out = {m, quando: Date.now(), fontes: []};
  const [kr, ctx, mapa, gf] = await Promise.all([pega(kraken(m, 1440)), pega(hlCtx()), pega(textoMapa(m, true)),
    pega(fetch(`https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${m}_USDT&limit=9`).then(r => r.json()))]);
  out.preco = {kraken: kr ? kr[kr.length - 1].c : null, hyperliquid: ctx && ctx[m] ? +ctx[m].markPx : null};
  out.funding = {};   // % por 8h
  if (ctx && ctx[m]) out.funding.Hyperliquid = +ctx[m].funding * 800;
  if (Array.isArray(gf) && gf.length) out.funding.Gate = gf.reduce((a, x) => a + +x.r, 0) / gf.length * 100;
  if (mapa) out.mapa = mapa;
  if (CZ) {
    try {
      const mk = (await mercadosCZ())[m] || [], usdt = mk.filter(x => x.q === "USDT"), nome = x => x.ex.replace(/ ?(futures|perpetual)/i, "");
      out.fontes.push("Coinalyze: " + mk.map(x => nome(x) + " " + x.q).join(", "));
      const bnS = (mk.find(x => /binance/i.test(x.ex) && x.q === "USDT") || mk[0] || {}).symbol;
      const errs = [], pegaE = p => p.catch(e => { errs.push(e.message); return null; });
      const [fh, oh, lq, px5] = await Promise.all([
        pegaE(cz("/funding-rate-history", {symbols: usdt.map(x => x.symbol).join(","), interval: "1hour", from: agoraS - 3 * 86400, to: agoraS})),
        pegaE(cz("/open-interest-history", {symbols: mk.map(x => x.symbol).join(","), interval: "5min", from: agoraS - 86400 - 900, to: agoraS, convert_to_usd: "true"})),
        pegaE(cz("/liquidation-history", {symbols: mk.map(x => x.symbol).join(","), interval: "15min", from: agoraS - 86400, to: agoraS, convert_to_usd: "true"})),
        bnS ? pegaE(cz("/ohlcv-history", {symbols: bnS, interval: "5min", from: agoraS - 86400 - 900, to: agoraS})) : null]);
      if (errs.length) out.erroCZ = [...new Set(errs)].join("; ") + (fh || oh || lq ? " (parte dos dados veio)" : "");
      try { out.oiPer = linhasOIcorretoras(oh, mk, px5 && px5[0] && px5[0].history, b && b.bot && b.bot.oiR && b.bot.oiR[m], m); } catch (e) {}
      for (const x of fh || []) { const s = usdt.find(y => y.symbol === x.symbol), h = x.history || []; if (s && h.length) out.funding[nome(s)] = fundPct(h.reduce((a, y) => a + +y.c, 0) / h.length); }
      if (oh) { const por = {}, tot = {};
        for (const x of oh) { const s = mk.find(y => y.symbol === x.symbol); if (!s) continue; const h = x.history || []; if (h.length < 2) continue;
          const ag = +h[h.length - 1].c, an = (h.find(y => y.t >= agoraS - 24 * 3600) || h[0]).c;
          const k = nome(s); por[k] = por[k] || {usd: 0, ant: 0}; por[k].usd += ag; por[k].ant += +an; tot.usd = (tot.usd || 0) + ag; tot.ant = (tot.ant || 0) + +an; }
        out.oi = {usd: tot.usd, var24: tot.ant ? (tot.usd / tot.ant - 1) * 100 : null, por: Object.fromEntries(Object.entries(por).map(([k, v]) => [k, {usd: v.usd, var24: v.ant ? (v.usd / v.ant - 1) * 100 : null}]))}; }
      if (lq) { const s = h => { let l = 0, sh = 0; for (const x of lq) for (const y of x.history || []) if (y.t >= agoraS - h * 3600) { l += +y.l || 0; sh += +y.s || 0; } return {l, s: sh}; };
        out.liq = {h1: s(1), h4: s(4), h24: s(24), fonte: [...new Set(mk.map(nome))].join(", ")}; }
    } catch (e) { out.erroCZ = e.message; }
  } else out.fontes.push("sem Coinalyze (só Gate e Hyperliquid)");
  if (MOEDAS_BOT[m].cm && !(b && b.semFundo)) { try { const f = await calcFundo(m, {}, b.bot); out.fundo = {zona: f.zona, gat: f.gat, cat: f.cat, itens: f.out.map(x => ({nome: x.nome, grupo: x.grupo, st: x.st, valor: x.valor}))}; } catch (e) {} }
  return out;
}

// demanda aparente do Bitcoin (gerada 1 vez por dia pelo GitHub em demanda.json; mesmo conceito da CryptoQuant)
async function linhaDemanda(){
  try { const dm = await (await fetch(SITE + "demanda.json")).json(), sd = dm.serie, u = sd[sd.length - 1], a30 = sd[sd.length - 31];
    const bt = v => v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("pt-BR") + " BTC";
    const leit = u[2] < 0 ? (u[1] > 0 ? "demanda voltando (perto de fundos, historicamente)" : "demanda fraca, fase de baixa") : (u[1] < 0 ? "demanda perdendo força (atenção a topo)" : "demanda forte, fase de alta");
    return `- Demanda aparente do BTC: 30 dias ${bt(u[1])} · 1 ano ${bt(u[2])} (há 30 dias ${bt(a30[2])}) → ${leit}`; } catch (e) { return null; }
}

// "/alerta 1700" sem a moeda: em vez de perder o preço, pergunta a moeda com botões que já levam o preço junto
// (e destaca a moeda cujo preço atual está mais perto do valor digitado)
async function pedirMoeda(cmd, args){
  const v = parseFloat(String(args.split(/\s+/)[0]).replace(/\./g, "").replace(",", ".")), ctx = await pega(hlCtx());
  let melhor = null;
  if (ctx && v > 0 && !/%$/.test(args.split(/\s+/)[0])) { let dm = Infinity;
    for (const m of Object.keys(MOEDAS_BOT)) { const px = ctx[MOEDAS_BOT[m].hl] && +ctx[MOEDAS_BOT[m].hl].markPx; if (!px) continue; const d = Math.abs(Math.log(v / px)); if (d < dm) { dm = d; melhor = m; } }
    if (dm > 0.5) melhor = null; }
  const arg = args.slice(0, 64 - cmd.length - 5);
  const bot = Object.keys(MOEDAS_BOT).map(m => ({text: (m === melhor ? "⭐ " : "") + m, callback_data: cmd + ":" + m + ":" + arg}));
  return [`De qual moeda é o ${cmd === "alerta" ? "alerta" : "registro"} "${args}"?${melhor ? ` (pelo preço, parece ${melhor})` : ""}\nDica: na próxima, envie junto, por exemplo /${cmd}${melhor || "ETH"} ${args}`, {reply_markup: {inline_keyboard: [bot]}}];
}

// alerta disparado: mensagem bem destacada (o Telegram não tem cor de texto; usamos negrito, sirenes e 🔴),
// sempre com som, e FIXADA no topo do chat para não se perder no meio dos outros avisos
const escHTML = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
async function alertaDestacado(chat, tipo, txt, rodape, extra = {}){
  const corpo = `🚨🚨🚨 <b>${escHTML(tipo)}</b> 🚨🚨🚨\n\n🔴 <b>${escHTML(txt)}</b>\n\n<i>${escHTML(rodape)}</i>`;
  const r = await tg("sendMessage", Object.assign({chat_id: chat, text: corpo, parse_mode: "HTML", disable_web_page_preview: true}, extra));
  if (r && r.ok) await tg("pinChatMessage", {chat_id: chat, message_id: r.result.message_id, disable_notification: true}).catch(() => {});
  return r;
}

// >>> RELCORE (copiado de relatorio-core.js por ferramentas/montar-worker.py — não edite aqui)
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
// <<< RELCORE
