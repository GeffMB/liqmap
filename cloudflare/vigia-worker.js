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
const ROBOS_GH = [["fluxos.yml", 120, 41], ["eventos.yml", 180, 23]];   // [arquivo, a cada N minutos, minuto de partida] (UTC)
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

export default {
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(vigiar(env, new Date(evento.scheduledTime)).catch(e => console.log("Erro:", e.message)));
    ctx.waitUntil(dispararRobos(env, new Date(evento.scheduledTime)).catch(e => console.log("Robôs:", e.message)));
    ctx.waitUntil((async () => { const b = await base(env); if (TG) await automaticosBot(env, b, evento.scheduledTime / 1000); })().catch(e => console.log("Bot auto:", e.message)));
  },
  // abrir o endereço do Worker no navegador mostra o status; /rodar força uma verificação agora
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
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
    if (u.pathname === "/tg" && req.method === "POST") {
      // mensagens do Telegram: confere o segredo, responde 200 na hora e processa em segundo plano
      let upd; try { upd = await req.json(); } catch (e) { return new Response("ok"); }
      const seg = req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      const job = (async () => {
        const b = await base(env);
        if (!TG || seg !== await segredoTG(TG.token)) return;
        await atenderTelegram(env, upd, b);
      })().catch(async e => { console.log("bot", e.message); try { if (TG) await enviar("⚠️ Não consegui responder agora (" + e.message + "). Tente de novo em 1 minuto."); } catch (x) {} });
      // a análise por IA pode passar dos 30 s do segundo plano: nesse caso o Telegram espera a resposta
      const t = (upd.message && upd.message.text) || (upd.callback_query && upd.callback_query.data) || "";
      if (/^\/?an[aá]lise/i.test(t)) await job; else ctx.waitUntil(job);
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

async function acharGist(env) {
  if (env.GIST_ID) return env.GIST_ID;
  for (let pg = 1; pg <= 5; pg++) {
    const lista = await gh(env, "/gists?per_page=100&page=" + pg);
    const g = lista.find(x => x.files && x.files[ARQ_SYNC]);
    if (g) return g.id;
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
    arquivos[ARQ_VIGIA] = {content: JSON.stringify({ultimo: agora, disparados, ativos, fonte: "cloudflare", versao: 20, telegram: !!TG, carteiras: Object.keys(novosSnaps).length, fontesPreco, errosPreco})};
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
  return {ok: true, versao: 20, robosGitHub: forcarStatus ? await conferirTokenGH(env) : undefined, chaves: forcarStatus ? Object.fromEntries(Object.entries(await validadeChaves(env)).map(([k, x]) => [k, x.estado])) : undefined, telegram: TG ? "conectado (@" + (TG.bot || "bot") + ")" : "desligado", gist: gid, ativos, disparados: avisos, carteiras: rastreadas.length, avisosCarteiras: avisosCart, avisosEventos: avisosEv, fontesPreco, errosPreco, quando: quando.toISOString()};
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
const ARQ_BOT = "liqmap-bot.json";
const URL_FLUXOS = "https://geffmb.github.io/liqmap/fluxos.json";
const SITE = "https://geffmb.github.io/liqmap/";
const AJUDA = `🤖 LiqMap — comandos (troque ETH por BTC, SOL, XRP ou QNT)

💰 Mercado
/precoETH — preço, tendência e derivativos
/graficoETH 4h — gráfico em imagem (1h, 4h, diário, semanal) com suas linhas
/fundoETH — Painel de fundo (BTC ou ETH)
/relatorioETH — relatório completo em texto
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
async function calcFundo(m, comp = {}){
  const M = MOEDAS_BOT[m]; if (!M.cm) return null;
  const [w1, d1, mv, fng, flx, fund, ctx, hs] = await Promise.all([
    comp["w" + m] || pega(kraken(m, 10080)), comp["d" + m] || pega(kraken(m, 1440)),
    comp.mvrv || pega(fetch("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc,eth&metrics=CapMVRVCur,PriceUSD&frequency=1d&page_size=40&start_time=" + new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10)).then(r => r.json())),
    comp.fng || pega(fetch("https://api.alternative.me/fng/?limit=7").then(r => r.json())),
    comp.flx || pega(fetch(URL_FLUXOS, {cf: {cacheTtl: 300}}).then(r => r.json())),
    pega(fundingCEX(m)), pega(oiCEX(m)), comp.hash || pega(hashSerieB())
  ]);
  const oi = ctx;
  const out = [], add = (nome, valor, st) => out.push({nome, valor, st});
  const p = d1 ? d1[d1.length - 1].c : null;
  // 1 MVRV
  const pts = mv && mv.data ? mv.data.filter(x => x.asset === M.cm && x.CapMVRVCur != null) : [];
  // a CoinMetrics publica 1 vez por dia com 1-2 dias de atraso: estima o MVRV de agora pelo preço realizado (preço do dia ÷ MVRV), que quase não muda em poucos dias
  if (pts.length) { const u = pts[pts.length - 1], v0 = +u.CapMVRVCur, pu = +u.PriceUSD, rp = pu > 0 && v0 > 0 ? pu / v0 : null, v = rp && p ? p / rp : v0;
    const dt = new Date(u.time).toLocaleDateString("pt-BR", {timeZone: "UTC", day: "2-digit", month: "2-digit"});
    add("MVRV abaixo de 1", rp && p ? `~${f2(v)} agora (estimado; preço realizado ≈ ${P(rp)} · último dado da CoinMetrics ${f2(v0)} em ${dt})` : f2(v) + " (dado de " + dt + ")", v <= 1 ? 2 : v <= 1.3 ? 1 : 0); }
  else add("MVRV abaixo de 1", "sem dado", -1);
  // 2 média de 200 semanas
  if (w1 && w1.length >= 200 && p) { const ms = smaB(w1.map(x => x.c), 200), d = (p / ms - 1) * 100; add("Preço perto da média de 200 semanas", pcB(d) + " da média (" + P(ms) + ")", d <= 5 ? 2 : d <= 20 ? 1 : 0); }
  else add("Preço perto da média de 200 semanas", "sem dado", -1);
  // 3 IFR
  if (d1 && w1) { const rd = rsiB(d1.map(x => x.c)), rw = rsiB(w1.map(x => x.c)); add("IFR sobrevendido", "diário " + f2(rd, 1) + " · semanal " + f2(rw, 1), rd <= 30 || rw <= 35 ? 2 : rd <= 40 || rw <= 45 ? 1 : 0); }
  else add("IFR sobrevendido", "sem dado", -1);
  // 4 MACD diário
  if (d1) { const mm = macdB(d1.map(x => x.c)); const st = mm && mm.linha < 0 && (mm.cruz === "cruzou p/ cima" || (mm.hist < 0 && mm.subindo2)) ? 2 : mm && mm.linha < 0 && mm.subindo ? 1 : 0;
    add("MACD diário virando para cima", mm ? "hist. " + f2(mm.hist, 2) + (mm.linha < 0 ? " · abaixo de zero" : " · acima de zero") + (mm.cruz ? " · " + mm.cruz : mm.subindo ? " · subindo" : " · caindo") : "—", st); }
  else add("MACD diário virando para cima", "sem dado", -1);
  // 5 funding 3 dias (Hyperliquid, convertido para 8h)
  if (fund) { const v = fund.v; add("Funding neutro ou negativo", f2(v, 4) + "% por 8h (média 3 dias, " + fund.fonte + ")", v <= 0 ? 2 : v <= 0.005 ? 1 : 0); }
  else add("Funding neutro ou negativo", "sem dado", -1);
  // 6 open interest vs pico (histórico guardado pelo próprio vigia)
  if (oi) { const d = (oi.atual / oi.pico - 1) * 100; add("Alavancagem limpa (OI caiu)", pcB(d) + " do pico de " + oi.dias + " dias (" + oi.fonte + ")", d <= -15 ? 2 : d <= -8 ? 1 : 0); }
  else add("Alavancagem limpa (OI caiu)", "—", -1);
  // 7 medo e ganância
  if (fng && fng.data) { const v = +fng.data[0].value; add("Medo extremo", v + "/100", v <= 25 ? 2 : v <= 40 ? 1 : 0); } else add("Medo extremo", "sem dado", -1);
  // 8 ETFs
  const e = flx && flx[M.etf] ? flx[M.etf].dias.filter(x => x.total != null) : [];
  if (e.length >= 5) { const u = e.slice(-5), s = u.reduce((a, x) => a + x.total, 0), ul = u[u.length - 1].total; add("ETFs voltando a comprar", usB(s * 1e6, true) + " em 5 dias", s > 0 && ul > 0 ? 2 : s > 0 || ul > 0 ? 1 : 0); }
  else add("ETFs voltando a comprar", "sem dado", -1);
  // 9 stablecoins
  const sr = flx && flx.stables ? flx.stables.serie : [];
  if (sr.length >= 8) { const d = (sr[sr.length - 1][1] / sr[sr.length - 8][1] - 1) * 100; add("Stablecoins crescendo", pcB(d, 2) + " em 7 dias", d > 0.5 ? 2 : d > 0 ? 1 : 0); }
  else add("Stablecoins crescendo", "sem dado", -1);
  // 10 corretoras (só moedas)
  const cx = flx && flx.cex ? cexOk(flx.cex) : [], foraCx = flx && flx.cex ? cexFora(flx.cex) : [];
  if (cx.length) { const s7 = cx.reduce((a, c) => a + (c.d7_mo ?? c.d7 ?? 0), 0), s1 = cx.reduce((a, c) => a + (c.d1_mo ?? c.d1 ?? 0), 0); add("Moedas saindo das corretoras", usB(s7, true) + " em 7 dias" + (foraCx.length ? " (sem " + foraCx.join(", ") + ": fora da leitura atual)" : ""), s7 < 0 ? 2 : s1 < 0 ? 1 : 0); }
  else add("Moedas saindo das corretoras", "sem dado", -1);
  // 11 Hash Ribbons (mineradores do BTC; vale também para o ETH)
  const hr = hs ? hashRibbonsB(hs) : null;
  if (hr) add("Mineradores saindo da capitulação (Hash Ribbons)", hr.valor, hr.st); else add("Mineradores saindo da capitulação (Hash Ribbons)", "sem dado", -1);
  return {out, n: out.filter(x => x.st === 2).length, meio: out.filter(x => x.st === 1).length, preco: p};
}
// alavancagem: guarda 1 foto por dia do OI da Hyperliquid (em moedas) e compara com o pico de 30 dias
function aplicarOI(f, m, bot){
  const h = (bot.oiHist || {})[m] || [];
  const item = f.out.find(x => x.nome.startsWith("Alavancagem"));
  if (item && item.st !== -1) return;   // já veio da corretora
  if (!item || h.length < 7) { if (item) item.valor = "juntando histórico (" + h.length + " de 7 dias)"; return; }
  const pico = Math.max(...h.map(x => x[1])), atual = h[h.length - 1][1], d = (atual / pico - 1) * 100;
  item.valor = pcB(d) + " do pico de " + h.length + " dias (Hyperliquid)"; item.st = d <= -15 ? 2 : d <= -8 ? 1 : 0;
  f.n = f.out.filter(x => x.st === 2).length; f.meio = f.out.filter(x => x.st === 1).length;
}
const faixaFundo = n => n >= 7 ? "sinais fortes de fundo" : n >= 4 ? "zona de atenção" : "longe de um fundo";
function textoFundo(m, f){
  return `🎯 Painel de fundo ${m}: ${f.n}/${f.out.length} ✅${f.meio ? " (+" + f.meio + " ⚠️)" : ""} — ${faixaFundo(f.n)}\n` +
    f.out.map(x => `${x.st === 2 ? "✅" : x.st === 1 ? "⚠️" : x.st === 0 ? "✖" : "…"} ${x.nome}: ${x.valor}`).join("\n") +
    (f.out.some(x => x.st === -1) ? `\n\n(… = fonte fora do ar agora; tente de novo em alguns minutos.)` : "") +
    `\n\nFontes do bot: preço spot da Kraken (reserva: OKX); funding e OI da corretora indicada em cada linha. Diferenças pequenas para o site são normais.`;
}

// ---------- relatório ----------
// ---------- relatório do bot: baleias × varejo, futuros por período e "o que mudou" ----------
// Baleias × varejo pelo servidor: Gate e OKX publicam os top traders; Bybit e Bitget só o varejo.
// (Os top traders da Binance ficam de fora: a Binance bloqueia servidores dos EUA, onde o Worker roda.)
async function baleiasServ(m){
  const pr = r => r > 0 ? r / (1 + r) * 100 : null, j = u => fetch(u, {headers: {"User-Agent": "liqmap-vigia"}}).then(r => r.json());
  const [g, okA, okT, okOI, by, bg] = await Promise.all([
    pega(j(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${m}_USDT&interval=1h&limit=1`)),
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

async function textoRelatorio(m, dados, bot, extra = null){
  const M = MOEDAS_BOT[m], agoraS = Math.floor(Date.now() / 1000);
  const [h1, h4, d1, w1, ctx, flx, mapa] = await Promise.all([pega(kraken(m, 60)), pega(kraken(m, 240)), pega(kraken(m, 1440)), pega(kraken(m, 10080)),
    M.hl ? pega(hlCtx()) : null, pega(fetch(URL_FLUXOS).then(r => r.json())), MOEDAS_LIQ.includes(m) ? pega(textoMapa(m, true)) : null]);
  // derivativos da Binance (e das outras grandes) pela Coinalyze
  let dz = null;
  if (CZ && MOEDAS_LIQ.includes(m)) try {
    const mk = (await mercadosCZ())[m] || [], bn = mk.find(x => /binance/i.test(x.ex) && x.q === "USDT"), nome = x => x.ex.replace(/ ?(futures|perpetual)/i, "");
    if (bn) {
      const q = (c, p) => pega(cz(c, Object.assign({symbols: bn.symbol, to: agoraS}, p)));
      const [ohl, oiB, oiA, fAt, fH, ls, lq, o5, oi5] = await Promise.all([
        q("/ohlcv-history", {interval: "1hour", from: agoraS - 7 * 86400}),
        q("/open-interest-history", {interval: "1hour", from: agoraS - 30 * 86400, convert_to_usd: "false"}),
        pega(cz("/open-interest-history", {symbols: mk.map(x => x.symbol).join(","), interval: "5min", from: agoraS - 86400 - 900, to: agoraS, convert_to_usd: "true"})),
        pega(cz("/funding-rate", {symbols: bn.symbol})),
        q("/funding-rate-history", {interval: "1hour", from: agoraS - 3 * 86400}),
        q("/long-short-ratio-history", {interval: "1hour", from: agoraS - 26 * 3600}),
        pega(cz("/liquidation-history", {symbols: mk.map(x => x.symbol).join(","), interval: "15min", from: agoraS - 86400, to: agoraS, convert_to_usd: "true"})),
        q("/ohlcv-history", {interval: "5min", from: agoraS - 86400 - 600}),
        q("/open-interest-history", {interval: "5min", from: agoraS - 86400 - 600, convert_to_usd: "false"})]);
      dz = {mk, nomes: [...new Set(mk.map(nome))].join(", "), ohl: ohl && ohl[0] && ohl[0].history, oiB: oiB && oiB[0] && oiB[0].history, oiA, fAt: fAt && fAt[0] && fAt[0].value,
        fH: fH && fH[0] && fH[0].history, ls: ls && ls[0] && ls[0].history, lq, o5: o5 && o5[0] && o5[0].history, oi5: oi5 && oi5[0] && oi5[0].history};
    }
  } catch (e) { dz = null; }
  const balP = MOEDAS_LIQ.includes(m) ? pega(baleiasServ(m)) : Promise.resolve(null);
  const p = h1 ? h1[h1.length - 1].c : null;
  const L = [`RELATÓRIO LIQMAP (bot) — ${m} — ${dataBRT(Date.now())} (horário de Brasília)`,
    `Fontes: preço e tendência da Kraken (spot)${dz ? "; derivativos, fluxo e liquidações da Binance e das outras grandes corretoras (Coinalyze)" : M.hl ? "; derivativos da Hyperliquid" : ""}; mapa com dados da Gate; CoinMetrics, alternative.me, Farside, DefiLlama.`, ""];
  // 1) preço
  if (h1) { const c = h1.map(x => x.c), u = h1.slice(-24), fut = dz && dz.ohl && dz.ohl.length ? +dz.ohl[dz.ohl.length - 1].c : null;
    L.push("1) PREÇO", `- Spot: ${P(p)}${fut ? ` · futuro Binance: ${P(fut)} (prêmio ${pcB((fut / p - 1) * 100, 3)})` : ""}`,
      `- Variação: 1h ${pcB((p / c[c.length - 2] - 1) * 100, 2)} · 4h ${pcB((p / c[c.length - 5] - 1) * 100, 2)} · 24h ${pcB((p / c[c.length - 25] - 1) * 100, 2)}` + (d1 ? ` · 7d ${pcB((p / d1[d1.length - 8].c - 1) * 100)} · 30d ${pcB((p / d1[d1.length - 31].c - 1) * 100)}` : ""),
      `- Máx/mín 24h: ${P(Math.max(...u.map(x => x.h)))} / ${P(Math.min(...u.map(x => x.l)))}` + (d1 ? ` · 30 dias: ${P(Math.max(...d1.slice(-30).map(x => x.h)))} / ${P(Math.min(...d1.slice(-30).map(x => x.l)))}` : ""), ""); }
  // 2) tendência
  L.push("2) TENDÊNCIA E MOMENTO (MME 21, MMS 200, IFR 14, MACD 12/26/9)", linhaTF("1h", h1), linhaTF("4h", h4), linhaTF("Diário", d1), linhaTF("Semanal", w1));
  if (w1 && w1.length >= 200 && p) { const ms = smaB(w1.map(x => x.c), 200); L.push(`• Média de 200 semanas: ${P(ms)} (preço ${pcB((p / ms - 1) * 100)})`); }
  L.push("");
  // 3) níveis: perfil de volume de 30 dias e POCs ainda não tocados
  if (h1 && p) {
    L.push("3) NÍVEIS IMPORTANTES");
    const vp = perfilVol(h1.slice(-720));
    if (vp) L.push(`- Perfil de volume 30 dias: POC ${P(vp.poc)} · VAH ${P(vp.vah)} · VAL ${P(vp.val)} → preço ${p >= vp.vah ? "acima da área de valor" : p <= vp.val ? "abaixo da área de valor" : "dentro da área de valor"}`);
    const nus = [...pocsNus(h1, 86400, 30, "dia"), ...(h4 ? pocsNus(h4, 7 * 86400, 12, "semana") : [])].map(x => Object.assign(x, {d: (x.poc / p - 1) * 100})).sort((a, b) => Math.abs(a.d) - Math.abs(b.d)).slice(0, 8);
    if (nus.length) L.push("- POCs nus (ainda não tocados, costumam atrair o preço): " + nus.map(x => `${x.tipo} ${dataBRT(x.ini * 1000 + 432e5, false)} em ${P(x.poc)} (${pcB(x.d)})`).join("; "));
    const al = linhasDe(dados, m).filter(d => (d.tipo === "horizontal" || d.tipo === "raioH") && d.pts && d.pts[0]);
    if (al.length) L.push("- Minhas linhas: " + al.sort((a, b) => b.pts[0].p - a.pts[0].p).map(d => `${P(d.pts[0].p)} (${pcB((d.pts[0].p / p - 1) * 100)})${d.alerta ? " [alerta]" : ""}${d.nota ? ' "' + d.nota + '"' : ""}`).join("; "));
    L.push("");
  }
  // 4) mapa
  if (mapa) {
    const z = x => `${P(x.pico)} (${pcB(x.dist)}, força ${x.forca}%)`;
    L.push("4) MAPA DE LIQUIDAÇÕES (estimativa: modelo do LiqMap com open interest e velas da Gate, 30 dias)",
      "- Acima (liquidam SHORTS se subir): " + (mapa.acima.slice().sort((a, b) => a.dist - b.dist).map(z).join("; ") || "nada relevante até +20%"),
      "- Abaixo (liquidam LONGS se cair): " + (mapa.abaixo.map(z).join("; ") || "nada relevante até −20%"),
      mapa.acima5 != null ? `- Até ±5%: ${Math.round(mapa.acima5)}% da liquidez acima × ${Math.round(100 - mapa.acima5)}% abaixo → ${mapa.acima5 > 57 ? "mais combustível para alta (short squeeze)" : mapa.acima5 < 43 ? "mais combustível para queda (cascata de longs)" : "equilibrado"}` : "", "");
  }
  // 5) fluxo de agressão (compra a mercado − venda a mercado, Binance futuros)
  if (dz && dz.ohl && dz.ohl.length > 24) {
    const o = dz.ohl, saldo = h => o.slice(-h).reduce((a, x) => a + (2 * +x.bv - +x.v) * +x.c, 0), comp = o.slice(-24).reduce((a, x) => a + +x.bv, 0), tot = o.slice(-24).reduce((a, x) => a + +x.v, 0);
    L.push("5) FLUXO DE AGRESSÃO (Binance futuros)", `- Saldo comprador − vendedor: 1h ${usB(saldo(1), true)} · 4h ${usB(saldo(4), true)} · 24h ${usB(saldo(24), true)} · 7 dias ${usB(saldo(o.length), true)}`,
      `- Compra ÷ venda a mercado 24h: ${f2(comp / Math.max(1e-9, tot - comp), 3)} (${comp >= tot - comp ? "compradores mais agressivos" : "vendedores mais agressivos"})`, "");
  }
  // 6) derivativos
  L.push("6) DERIVATIVOS");
  if (dz) {
    if (dz.fAt != null) L.push(`- Funding Binance: atual ${f2(fundPct(+dz.fAt), 4)}% por 8h` + (dz.fH && dz.fH.length ? ` · média 3 dias ${f2(fundPct(dz.fH.reduce((a, x) => a + +x.c, 0) / dz.fH.length), 4)}%` : "") + " (neutro ≈ 0,0100%; negativo = vendidos pagando)");
    if (dz.oiB && dz.oiB.length > 24 && h1) {
      const o = dz.oiB, at = +o[o.length - 1].c, kp = h1.map(x => x.c), lin = [];
      for (const [nome, h] of [["1h", 1], ["4h", 4], ["24h", 24], ["7 dias", Math.min(168, o.length - 1)]]) {
        const vo = (at / +o[o.length - 1 - h].c - 1) * 100, vp = (kp[kp.length - 1] / kp[Math.max(0, kp.length - 1 - h)] - 1) * 100;
        const st = vp >= 0 ? (vo >= 0 ? "longs entrando" : "shorts fechando (alta fraca)") : (vo >= 0 ? "shorts entrando" : "longs saindo/liquidados");
        lin.push(`${nome}: preço ${pcB(vp, 2)}, OI ${pcB(vo, 2)} → ${st}`); }
      L.push(`- Open interest Binance (${f2(at, 0)} ${m}) por período: ` + lin.join(" · "));
    }
    if (dz.oiA) { let t = 0, a = 0; for (const x of dz.oiA) { const h = x.history || []; if (h.length > 1) { t += +h[h.length - 1].c; a += +(h.find(y => y.t >= agoraS - 86400) || h[0]).c; } }
      if (t) L.push(`- Open interest somado (${dz.nomes}): ${usB(t)} · 24h ${pcB((t / a - 1) * 100, 2)}`); }
    if (dz.ls && dz.ls.length) { const u = dz.ls[dz.ls.length - 1], an = dz.ls[0];
      L.push(`- Long/short de contas (Binance): ${f2(+u.r, 2)} (${f2(+u.l, 0)}% compradas) · há 24h ${f2(+an.r, 2)}`); }

    if (dz.lq) { const s = h => { let l = 0, sh = 0; for (const x of dz.lq) for (const y of x.history || []) if (y.t >= agoraS - h * 3600) { l += +y.l || 0; sh += +y.s || 0; } return {l, s: sh}; };
      const f = q => { const t = q.l + q.s; return `${usB(t)}${t ? ` (${Math.round(q.l / t * 100)}% longs)` : ""}`; };
      L.push(`- Liquidações (${dz.nomes}): 1h ${f(s(1))} · 4h ${f(s(4))} · 24h ${f(s(24))}`); }
  } else {
    const x = ctx && M.hl ? ctx[M.hl] : null;
    if (x) L.push(`- Hyperliquid: funding ${f2(+x.funding * 800, 4)}% por 8h · open interest ${usB(+x.openInterest * +x.markPx)} · volume 24h ${usB(+x.dayNtlVlm)}`);
    else L.push("- sem dados de derivativos agora");
  }
  // baleias × varejo (Gate e OKX) e baleias da Hyperliquid (resumo do robô de fluxos, a cada 2 h)
  const bal = await balP, ppB = x => (x > 0 ? "+" : x < 0 ? "−" : "") + f2(Math.abs(x), 1) + " p.p.";
  if (bal && bal.media) {
    const nomes = Object.keys(bal.ex);
    L.push(`- Baleias × varejo (${nomes.join(" + ")}${nomes.length > 1 ? ", ponderado pelo open interest" : ""}): baleias ${Math.round(bal.media.baleias)}% compradas · varejo ${Math.round(bal.media.varejo)}% → delta ${ppB(bal.media.delta)} (${bal.media.delta < 0 ? "varejo mais comprado que as baleias" : "baleias mais compradas que o varejo"})`);
    const por = nomes.map(n => `${n} ${ppB(bal.ex[n].delta)}`).concat(Object.entries(bal.so).map(([n, v]) => `varejo ${n} ${Math.round(v)}% comprado`));
    if (por.length > 1) L.push("  Por corretora: " + por.join(" · "));
  }
  const hb = flx && flx.hlBaleias && flx.hlBaleias.moedas && flx.hlBaleias.moedas[m];
  if (hb && agoraS - flx.hlBaleias.t < 6 * 3600) {
    const liq = hb.long - hb.short, hora = horaBRT(flx.hlBaleias.t);
    L.push(hb.long + hb.short > 0 ? `- Baleias da Hyperliquid (${flx.hlBaleias.lidas} maiores carteiras, às ${hora}): compradas ${usB(hb.long)} (${hb.nL}) · vendidas ${usB(hb.short)} (${hb.nS}) → líquido ${usB(liq, true)} (${liq >= 0 ? "baleias compradas" : "baleias vendidas"})`
      : `- Baleias da Hyperliquid (${flx.hlBaleias.lidas} maiores carteiras, às ${hora}): nenhuma com posição em ${m}`);
  }
  L.push("");
  // 6b) futuros por período (velas e open interest de 5 min da Binance, pela Coinalyze)
  const statusDe = {}; let pctlAlav = null, oiAt = null, fut = null;
  if (dz && dz.o5 && dz.oi5 && dz.o5.length > 12 && dz.oi5.length) {
    const o = dz.o5, oi = dz.oi5, Lx = o.length - 1; oiAt = +oi[oi.length - 1].c; fut = +o[Lx].c;
    const oiEm = ts => { let r = null; for (const x of oi) { if (x.t <= ts) r = x; else break; } return r; };
    L.push("6b) FUTUROS POR PERÍODO (Binance; status = preço × open interest; agressão = % do volume comprado a mercado)");
    for (const [nome, n] of [["5m", 1], ["15m", 3], ["30m", 6], ["1h", 12], ["4h", 48], ["12h", 144], ["24h", 288]]) {
      if (Lx - n < 0) continue;
      const dp = (fut / +o[Lx - n].c - 1) * 100; let vol = 0, comp = 0;
      for (let i = Lx - n + 1; i <= Lx; i++) { vol += +o[i].v * +o[i].c; comp += +o[i].bv * +o[i].c; }
      const ref = oiEm(o[Lx].t - n * 300), doi = ref ? (oiAt / +ref.c - 1) * 100 : 0, st = STATUS_FUT(dp, doi, n * 5); statusDe[nome] = st;
      L.push(`- ${nome}: preço ${pcB(dp, 2)} · open interest ${pcB(doi, 2)} (${usB(ref ? (oiAt - +ref.c) * fut : 0, true)}) · agressão ${f2(vol ? comp / vol * 100 : 50, 1)}% compradora · volume ${usB(vol)} → ${st}`);
    }
    if (dz.oiB && dz.oiB.length > 48) { const d = dz.oiB.map(x => +x.c); pctlAlav = d.filter(x => x <= oiAt).length / d.length * 100;
      L.push(`- Alavancagem: open interest acima de ${Math.round(pctlAlav)}% das leituras dos últimos 30 dias → ${pctlAlav >= 85 ? "LOTADA (risco de cascata de liquidações)" : pctlAlav >= 50 ? "elevada" : "normal"}`); }
    try { L.push(...linhasOIcorretoras(dz.oiA, dz.mk, dz.o5, bot && bot.oiR && bot.oiR[m], m)); } catch (e) {}
    L.push("");
  }
  // 6c) o que mudou desde o último relatório (do site ou do bot, guardado no Gist)
  if (extra && extra.b && extra.b.g) {
    try {
      const mapaRel = (await conteudo(extra.b.g, ARQ_REL)) || {}, chave = m + "USDT", agoraMs = Date.now(), pAgora = fut || p;
      // ignora foto de outra moeda ou com preço absurdo (o site já gravou uma com as velas do BTC no lugar do ETH)
      let ant = mapaRel[chave]; if (ant && ((ant.s && ant.s !== chave) || (ant.preco && pAgora && Math.abs(Math.log(pAgora / ant.preco)) >= Math.log(1.5)))) ant = null;
      const snap = {t: agoraMs, s: chave, preco: fut || p, funding: dz && dz.fAt != null ? fundPct(+dz.fAt) : null, alav: pctlAlav, top: null,
        contas: dz && dz.ls && dz.ls.length ? +dz.ls[dz.ls.length - 1].l : null, oiUsd: oiAt && (fut || p) ? oiAt * (fut || p) : null, ag1h: statusDe["1h"] || null, origem: "bot"};
      if (ant && agoraMs - ant.t > 3 * 6e4 && agoraMs - ant.t < 7 * 864e5) {
        L.push(`6c) O QUE MUDOU DESDE O ÚLTIMO RELATÓRIO (${dataBRT(ant.t)}${ant.origem === "bot" ? ", bot" : ", site"} → agora)`);
        const lin = (nome, a, b2, fmt, dif) => { if (a == null || b2 == null) return; L.push(`- ${nome}: ${fmt(a)} → ${fmt(b2)}${dif ? " (" + dif(a, b2) + ")" : ""}`); };
        lin("Preço", ant.preco, snap.preco, P, (a, b2) => pcB((b2 / a - 1) * 100, 2));
        lin("Alavancagem (percentil 30 dias)", ant.alav, snap.alav, x => Math.round(x) + "%", (a, b2) => (b2 - a >= 0 ? "+" : "−") + Math.abs(Math.round(b2 - a)) + " p.p.");
        lin("Funding", ant.funding, snap.funding, x => (x < 0 ? "−" : "+") + f2(Math.abs(x), 4) + "%", (a, b2) => b2 < 0 && a >= 0 ? "virou negativo: vendidos pagando" : b2 >= 0 && a < 0 ? "virou positivo: comprados pagando" : Math.abs(b2 - a) < 0.0005 ? "estável" : b2 > a ? "subiu" : "caiu");
        lin("Contas compradas", ant.contas, snap.contas, x => Math.round(x) + "%");
        lin("Open interest (Binance)", ant.oiUsd, snap.oiUsd, x => usB(x), (a, b2) => pcB((b2 / a - 1) * 100, 1));
        if (ant.ag1h && snap.ag1h) L.push(`- Status 1h: ${ant.ag1h} → ${snap.ag1h}`);
        L.push("");
      }
      if (snap.preco) { mapaRel[chave] = snap; await gh(extra.env, "/gists/" + extra.b.gid, {method: "PATCH", body: {files: {[ARQ_REL]: {content: JSON.stringify(mapaRel)}}}}); }
    } catch (e) { console.log("6c", e.message); }
  }
  // 7) fluxo de dinheiro
  if (flx) {
    L.push("7) FLUXO DE DINHEIRO");
    const dBR = d => d.split("-").reverse().slice(0, 2).join("/");
    for (const [k, nome] of (m === "ETH" ? [["etfEth", "ETH"], ["etfBtc", "BTC"]] : [["etfBtc", "BTC"], ["etfEth", "ETH"]])) { const e = (flx[k] && flx[k].dias || []).filter(d => d.total != null); if (e.length) {
      const u = e[e.length - 1], s5 = e.slice(-5).reduce((a, d) => a + d.total, 0), s21 = e.slice(-21).reduce((a, d) => a + d.total, 0), pos = e.slice(-5).filter(d => d.total > 0).length;
      const maior = Object.entries(u.fundos || {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
      L.push(`- ETFs de ${nome}: último pregão (${dBR(u.data)}) ${usB(u.total * 1e6, true)} · 5 pregões ${usB(s5 * 1e6, true)} (${pos} de 5 dias positivos) · 21 pregões ${usB(s21 * 1e6, true)}` + (maior && maior[1] ? ` · maior movimento: ${maior[0]} ${usB(maior[1] * 1e6, true)}` : ""));
      const pc0 = flx[k].parcial; if (pc0 && pc0.data > u.data) L.push(`  (pregão de ${dBR(pc0.data)} ainda parcial: ${usB(pc0.total * 1e6, true)} até agora, faltam ${pc0.faltam.join(", ")}; não entra nas somas)`); } }
    const sr = flx.stables ? flx.stables.serie : []; if (sr.length >= 31) { const b0 = sr[sr.length - 1][1], an = n => sr[sr.length - 1 - n][1];
      L.push(`- Stablecoins (oferta ${usB(b0)}): 24h ${usB(b0 - an(1), true)} · 7 dias ${usB(b0 - an(7), true)} (${pcB((b0 / an(7) - 1) * 100, 2)}) · 30 dias ${pcB((b0 / an(30) - 1) * 100, 1)}`); }
    else if (sr.length >= 8) L.push(`- Stablecoins: ${pcB((sr[sr.length - 1][1] / sr[sr.length - 8][1] - 1) * 100, 2)} em 7 dias`);
    const cx = cexOk(flx.cex || []), foraCx = cexFora(flx.cex || []); if (cx.length) { const k7 = M.cx ? "d7_" + M.cx : "d7_mo"; const s7 = cx.reduce((a, c) => a + (c[k7] ?? 0), 0);
      L.push(`- Corretoras (7 dias, ${M.cx ? "só " + m : "todas as moedas"}): ${usB(s7, true)} ${s7 < 0 ? "(saindo: acumulação)" : "(entrando: possível venda)"}`);
      if (foraCx.length) L.push(`  ⚠️ ${foraCx.join(", ")} ${foraCx.length > 1 ? "ficaram" : "ficou"} fora da leitura atual (dado incompleto na fonte). Puxe outro relatório mais tarde para ficar mais preciso.`); }
    const ld = await linhaDemanda(); if (ld) L.push(ld);
    L.push("");
  }
  // 8) painel de fundo
  if (M.cm) { const f = await calcFundo(m, {["w" + m]: Promise.resolve(w1), ["d" + m]: Promise.resolve(d1), flx: Promise.resolve(flx), ctx: Promise.resolve(ctx)}); if (f) { aplicarOI(f, m, bot); L.push("8) " + textoFundo(m, f).split("\n\nFontes")[0].split("\n\n(")[0], ""); } }
  // 9) agenda
  try { const evs = ((await (await fetch(URL_EVENTOS)).json()).eventos || []).filter(e => e.t > Date.now() && e.t < Date.now() + 10 * 864e5);
    const fmtE = e => `- ${dataBRT(e.t)}: ${e.titulo}` + (e.previsao ? ` (previsão ${e.previsao}${e.anterior ? ", anterior " + e.anterior : ""})` : "");
    const al = evs.filter(e => e.impacto === "High").slice(0, 8), md = evs.filter(e => e.impacto === "Medium").slice(0, 8);
    L.push("9) AGENDA (EUA, horário de Brasília, 10 dias)", "Alto impacto:", ...(al.length ? al.map(fmtE) : ["- nada de alto impacto"]));
    // quanto o preço já andou antes do próximo evento de alto impacto (o mercado costuma precificar antes)
    if (al[0] && h1 && h1.length) { const H = h1, pa = H[H.length - 1].c, agoraMs = Date.now();
      const em = hrs => { const alvo = agoraMs - hrs * 36e5; for (let i = H.length - 1; i >= 0; i--) if (H[i].t <= alvo) return H[i].c; return null; };
      const a3 = em(72), a7 = em(168);
      if (a3) { const v3 = (pa / a3 - 1) * 100, v7 = a7 ? (pa / a7 - 1) * 100 : null, sv = v => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1).replace(".", ",") + "%";
        const leitura = Math.abs(v3) >= 5 ? `movimento forte de ${v3 > 0 ? "alta" : "queda"} antes do evento: parte da notícia pode já estar no preço (risco de "${v3 > 0 ? "vender" : "comprar"} a notícia")`
          : Math.abs(v3) >= 2 ? `movimento moderado de ${v3 > 0 ? "alta" : "queda"} antes do evento: parte pode já estar no preço` : "preço quase parado antes do evento: a reação tende a acontecer no próprio evento";
        L.push(`Antes do próximo evento (${dataBRT(al[0].t)}, ${al[0].titulo}): preço ${sv(v3)} em 3 dias` + (v7 != null ? ` e ${sv(v7)} em 7 dias` : "") + ` → ${leitura}.`); } }
    if (md.length) L.push("Médio impacto:", ...md.map(fmtE));
    L.push(""); } catch (e) {}
  L.push("Estimativas e indicadores técnicos; não é recomendação de investimento.");
  return L.filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n");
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
  if (cmd === "fundo") { if (!MOEDAS_BOT[m].cm) return enviar("O Painel de fundo existe para BTC e ETH."); const f = await calcFundo(m); aplicarOI(f, m, b.bot); return enviar(textoFundo(m, f)); }
  if (cmd === "relatorio") return enviar(await textoRelatorio(m, b.dados, b.bot, {env, b}));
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
        for (const m of ["BTC", "ETH"]) {
          const d1 = await pega(kraken(m, 1440)), w1 = await pega(kraken(m, 10080));
          const f = await calcFundo(m, {["d" + m]: Promise.resolve(d1), ["w" + m]: Promise.resolve(w1), flx, fng, ctx});
          if (f) { aplicarOI(f, m, bot); if (!f.out.some(x => x.st === -1 && !x.nome.startsWith("Alavancagem"))) { bot.fundo = bot.fundo || {}; bot.fundo[m] = f.n; } }
          if (d1) { const c = d1.map(k => k.c), pp = c[c.length - 1], r = rsiB(c);
            L.push("", `${m}: ${P(pp)} (24h ${pcB((pp / c[c.length - 2] - 1) * 100)}, 7d ${pcB((pp / c[c.length - 8] - 1) * 100)}) · IFR diário ${f2(r, 0)}` + (f ? `\n🎯 Fundo ${f.n}/${f.out.length} ✅ — ${faixaFundo(f.n)}` : "")); }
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
        const flx = pega(fetch(URL_FLUXOS).then(r => r.json())), fng = pega(fetch("https://api.alternative.me/fng/?limit=7").then(r => r.json())), ctx = pega(hlCtx());
        bot.fundo = bot.fundo || {};
        for (const m of ["BTC", "ETH"]) {
          const f = await calcFundo(m, {flx, fng, ctx}); if (!f) continue; aplicarOI(f, m, bot);
          if (f.out.some(x => x.st === -1 && !x.nome.startsWith("Alavancagem"))) continue;   // fonte fora do ar: não compara (evita aviso falso)
          const ant = bot.fundo[m], fx = n => n >= 7 ? 2 : n >= 4 ? 1 : 0;
          if (ant != null && fx(ant) !== fx(f.n)) { await paraTodos(`🎯 Painel de fundo ${m} mudou: ${ant} → ${f.n}/${f.out.length} ✅ — agora "${faixaFundo(f.n)}".\n\n` + textoFundo(m, f), atalhos(m)); feitos.push("fundo " + m); }
          if (ant !== f.n) { bot.fundo[m] = f.n; mudou = true; }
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
    if (!pesado && min % 5 === 0) { try { for (const t of await verificarNoticias(bot, agoraS)) { await paraTodos(t, {disable_web_page_preview: false}); feitos.push("noticia"); } mudou = true; } catch (e) { console.log("noticias", e.message); } }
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
  bot.fundo = bot.fundo || {};
  for (const m of ["BTC", "ETH"]) {
    const d1 = await pega(kraken(m, 1440)), w1 = await pega(kraken(m, 10080));
    if (!d1) continue;
    const seg = Date.UTC(...(() => { const d = new Date(agoraS * 1000 + 3600e3); const dia = (d.getUTCDay() + 6) % 7; return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dia]; })());
    const sem = d1.filter(k => k.t >= seg - 7 * 864e5 && k.t < seg);
    const ab = sem.length ? sem[0].o : d1[d1.length - 8].c, fe = d1[d1.length - 1].c;
    const f = await calcFundo(m, {["d" + m]: Promise.resolve(d1), ["w" + m]: Promise.resolve(w1), flx, fng, ctx});
    if (f) aplicarOI(f, m, bot);
    const ant = (bot.fundoSem || {})[m];
    L.push("", `${m}: ${P(fe)} · semana ${pcB((fe / ab - 1) * 100)}` + (sem.length ? ` · máx ${P(Math.max(...sem.map(k => k.h)))} / mín ${P(Math.min(...sem.map(k => k.l)))}` : ""));
    if (w1 && w1.length >= 200) { const ms = smaB(w1.map(k => k.c), 200); L.push(`Média de 200 semanas: ${P(ms)} (preço ${pcB((fe / ms - 1) * 100)}) · IFR semanal ${f2(rsiB(w1.map(k => k.c)), 1)}`); }
    if (f) { L.push(`🎯 Fundo ${f.n}/${f.out.length}${ant != null ? ` (semana passada ${ant})` : ""} — ${faixaFundo(f.n)}`); bot.fundoSem = bot.fundoSem || {}; bot.fundoSem[m] = f.n; }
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
  if (cmd === "fundo") { if (!MOEDAS_BOT[m].cm) return diga("O Painel de fundo existe para BTC e ETH."); const f = await calcFundo(m); aplicarOI(f, m, b.bot); return diga(textoFundo(m, f)); }
  if (cmd === "relatorio") return diga((await textoRelatorio(m, dados, b.bot)).replace("6) MINHAS LINHAS", "6) MEUS ALERTAS"));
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
const NEWS_FORTE = /\b(etfs?|sec|fed|fomc|juros|rate cuts?|blackrock|hack(ed|er|ers)?|hackead|exploit|roub|liquidat|liquida[çc]|tether|saylor|microstrategy|trump|tarifa|tariffs?|cpi|infla[çc][ãa]o|inflation|fal[êe]ncia|bankrupt|reserva estrat|strategic reserve|crash|despenc|plung|all-time high|recorde|record high|powell|stablecoin act|genius act|clarity act)/i;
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
  const q = new URLSearchParams(params).toString();
  const r = await fetch("https://api.coinalyze.net/v1" + caminho + (q ? "?" + q : ""), {headers: {api_key: CZ}});
  if (r.status === 429) throw new Error("Coinalyze: limite por minuto (tente em " + (r.headers.get("Retry-After") || "alguns") + " s)");
  if (!r.ok) throw new Error("Coinalyze HTTP " + r.status);
  return r.json();
}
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

async function conferir(m, b){
  const agoraS = Math.floor(Date.now() / 1000), out = {m, quando: Date.now(), fontes: []};
  const [kr, ctx, mapa, gf] = await Promise.all([pega(kraken(m, 60)), pega(hlCtx()), pega(textoMapa(m, true)),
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
      const [fh, oh, lq, px5] = await Promise.all([
        pega(cz("/funding-rate-history", {symbols: usdt.map(x => x.symbol).join(","), interval: "1hour", from: agoraS - 3 * 86400, to: agoraS})),
        pega(cz("/open-interest-history", {symbols: mk.map(x => x.symbol).join(","), interval: "5min", from: agoraS - 86400 - 900, to: agoraS, convert_to_usd: "true"})),
        pega(cz("/liquidation-history", {symbols: mk.map(x => x.symbol).join(","), interval: "15min", from: agoraS - 86400, to: agoraS, convert_to_usd: "true"})),
        bnS ? pega(cz("/ohlcv-history", {symbols: bnS, interval: "5min", from: agoraS - 86400 - 900, to: agoraS})) : null]);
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
  if (MOEDAS_BOT[m].cm) { try { const f = await calcFundo(m); aplicarOI(f, m, b.bot); out.fundo = {n: f.n, meio: f.meio, itens: f.out.map(x => ({nome: x.nome, st: x.st, valor: x.valor}))}; } catch (e) {} }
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
