// Teste histórico da leitura de alavancagem (RelCore.alavEm, o MESMO código do relatório e do bot), dia a dia,
// com o open interest somado das corretoras (alavancagem-hist.json). Compara com a leitura antiga
// ("open interest da Binance acima de X% dos últimos 30 dias": lotada ≥ 85%).
// Pergunta testada: o nível prevê MOVIMENTO GRANDE (para qualquer lado) e CASCATA DE LIQUIDAÇÕES nos 7 dias seguintes?
// Grava alav-calib.json e o bloco "calib" dentro de alavancagem.json (lido pelo relatório).
// Os logs do Actions são públicos: só estatísticas agregadas.
const fs = require("fs"), vm = require("vm");
vm.runInThisContext(fs.readFileSync("relatorio-core.js", "utf8") + "\n;globalThis.RelCore = RelCore;");
const R = globalThis.RelCore;
const H = JSON.parse(fs.readFileSync("alavancagem-hist.json", "utf8"));
const MOV = {BTC: 10, ETH: 14}, DIR = {BTC: 8, ETH: 11}, HZ = 7;
const pct = (a, b) => b ? a / b * 100 : null, r1 = x => x == null ? null : Math.round(x * 10) / 10;

function testar(m, cortes){
  const S = H[m].serie, n = S.length, bn = Object.keys(S[S.length - 1].ex || {}).find(k => /binance/i.test(k));
  // cascata: liquidações dos 7 dias seguintes ≥ 2× a mediana das somas de 7 dias do ano anterior
  const liq7 = S.map((x, i) => { let t = 0; for (let j = i + 1; j <= i + HZ && j < n; j++) t += (S[j].lL || 0) + (S[j].lS || 0); return t; });
  const linhas = []; let ant = null;
  for (let i = 120; i < n - HZ; i++) {
    const r = R.alavEm(S, i, cortes ? {cortes} : {}, ant); if (!r) continue; ant = r.nivel;
    const c = S[i].c; let hi = 0, lo = Infinity; for (let j = i + 1; j <= i + HZ; j++) { hi = Math.max(hi, S[j].h); lo = Math.min(lo, S[j].l); }
    const up = (hi / c - 1) * 100, dn = (1 - lo / c) * 100;
    const hist = liq7.slice(Math.max(0, i - 365), i - HZ).filter(v => v > 0).sort((a, b) => a - b), med = hist.length > 60 ? hist[Math.floor(hist.length / 2)] : null;
    // primeiro a ser tocado em 14 dias: queda de DIR% ou alta de DIR%
    let prim = null; for (let j = i + 1; j <= Math.min(n - 1, i + 14) && !prim; j++) { const q = (1 - S[j].l / c) * 100 >= DIR[m], a = (S[j].h / c - 1) * 100 >= DIR[m]; if (q && !a) prim = "Q"; else if (a && !q) prim = "A"; else if (a && q) prim = "?"; }
    // leitura antiga: só Binance, contratos em moedas, 30 dias
    let velha = null; if (bn) { const v = S.slice(i - 29, i + 1).map(x => x.ex && x.ex[bn]).filter(x => x); const at = S[i].ex && S[i].ex[bn];
      if (at && v.length >= 20) { const p = v.filter(x => x <= at).length / v.length * 100; velha = p >= 85 ? "lotada" : p >= 50 ? "elevada" : "normal"; } }
    linhas.push({i, nivel: r.nivel, nota: r.nota, f3: r.f3, mov: Math.max(up, dn) >= MOV[m], casc: med ? liq7[i] >= 2 * med : null, prim, velha});
  }
  const resumo = filtro => { const a = linhas.filter(filtro), c = a.filter(x => x.casc != null), p = a.filter(x => x.prim && x.prim !== "?");
    return {n: a.length, mov: r1(pct(a.filter(x => x.mov).length, a.length)), casc: r1(pct(c.filter(x => x.casc).length, c.length)),
      queda1: r1(pct(p.filter(x => x.prim === "Q").length, p.length))}; };
  const base = resumo(() => true), niveis = {}, antigo = {};
  for (const nv of R.NIVEIS_ALAV) niveis[nv] = resumo(x => x.nivel === nv);
  for (const nv of ["normal", "elevada", "lotada"]) antigo[nv] = resumo(x => x.velha === nv);
  // direção: perigosa/carregada com comprados pagando caro × vendidos pagando
  const dir = {fundingAlto: resumo(x => (x.nivel === "perigosa" || x.nivel === "carregada") && x.f3 >= 0.012),
    fundingNeg: resumo(x => (x.nivel === "perigosa" || x.nivel === "carregada") && x.f3 < 0)};
  // trocas de nível por mês (estabilidade) e a mesma conta para a leitura antiga
  let tr = 0, trV = 0; for (let k = 1; k < linhas.length; k++) { if (linhas[k].nivel !== linhas[k - 1].nivel) tr++; if (linhas[k].velha !== linhas[k - 1].velha) trV++; }
  const meses = linhas.length / 30.4;
  return {base, niveis, antigo, dir, trocasMes: r1(tr / meses), trocasMesAntigo: r1(trV / meses), desde: linhas.length ? new Date(S[linhas[0].i].d * 864e5).toISOString().slice(0, 7) : null};
}
const lift = (g, b) => g && b && g.n >= 30 && b.mov ? g.mov / b.mov : null;
const saida = {gerado: new Date().toISOString(), metodo: `dia a dia com RelCore.alavEm; 'mov' = % dos dias com movimento de ${MOV.BTC}% (BTC) / ${MOV.ETH}% (ETH)+ para algum lado em ${HZ} dias; 'casc' = % com liquidações dos ${HZ} dias seguintes ≥ 2× a mediana do ano; 'queda1' = % em que a queda de ${DIR.BTC}%/${DIR.ETH}% veio antes da alta`, moedas: {}};
const calib = {};
for (const m of Object.keys(H).filter(k => H[k] && H[k].serie && H[k].serie.length > 200)) {
  // procura os cortes da nota que mais separam "perigosa" do resto, sem deixar "perigosa" rara demais (≥ 5% dos dias)
  let melhor = {cortes: [1.75, 3], t: testar(m, [1.75, 3])};
  for (const c1 of [1.25, 1.5, 1.75, 2]) for (const c2 of [2.5, 2.75, 3, 3.25, 3.5]) { if (c2 <= c1 + 0.5) continue;
    const t = testar(m, [c1, c2]), p = t.niveis.perigosa, ok = p.n >= t.base.n * 0.05, sc = lift(p, t.base);
    const scM = lift(melhor.t.niveis.perigosa, melhor.t.base), okM = melhor.t.niveis.perigosa.n >= melhor.t.base.n * 0.05;
    if (ok && sc != null && (!okM || scM == null || sc > scM)) melhor = {cortes: [c1, c2], t}; }
  const t = melhor.t, novo = lift(t.niveis.perigosa, t.base), velho = lift(t.antigo.lotada, t.base);
  saida.moedas[m] = Object.assign({cortes: melhor.cortes, liftPerigosa: r1(novo), liftLotadaAntiga: r1(velho), melhorQueAntiga: novo != null && velho != null && novo > velho}, t);
  calib[m] = {cortes: melhor.cortes, desde: t.desde, mov: MOV[m], dirPct: DIR[m], base: t.base, niveis: t.niveis, dir: t.dir, antigoLotada: t.antigo.lotada, melhorQueAntiga: saida.moedas[m].melhorQueAntiga};
  console.log(`\n${m} (desde ${t.desde}, ${t.base.n} dias) cortes ${melhor.cortes.join("/")} · movimento ${MOV[m]}%+ em 7d na média: ${t.base.mov}% · cascata: ${t.base.casc}% · queda antes da alta: ${t.base.queda1}%`);
  for (const [nv, x] of Object.entries(t.niveis)) console.log(`  novo ${nv.padEnd(10)} n=${String(x.n).padStart(4)} mov ${x.mov}% casc ${x.casc}% queda1 ${x.queda1}%`);
  for (const [nv, x] of Object.entries(t.antigo)) console.log(`  antigo ${nv.padEnd(8)} n=${String(x.n).padStart(4)} mov ${x.mov}% casc ${x.casc}% queda1 ${x.queda1}%`);
  console.log(`  direção (carregada/perigosa): funding alto → queda1 ${t.dir.fundingAlto.queda1}% (n=${t.dir.fundingAlto.n}) · funding negativo → queda1 ${t.dir.fundingNeg.queda1}% (n=${t.dir.fundingNeg.n})`);
  console.log(`  trocas de nível por mês: novo ${t.trocasMes} · antigo ${t.trocasMesAntigo} · lift perigosa ${r1(novo)} × lotada antiga ${r1(velho)}`);
}
fs.writeFileSync("alav-calib.json", JSON.stringify(saida, null, 1));
try { const a = JSON.parse(fs.readFileSync("alavancagem.json", "utf8")); a.calib = calib; fs.writeFileSync("alavancagem.json", JSON.stringify(a)); } catch (e) { console.log("alavancagem.json:", e.message); }
