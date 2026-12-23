"""Alavancagem somada das corretoras (BTC e ETH), para o relatório, o bot e o teste histórico.

Fonte: Coinalyze (Binance USDT e USD, Bybit, OKX, Bitget), 1 leitura por dia desde 2020, buscada pelo Worker do
Cloudflare (/oihist), que guarda a chave da Coinalyze. A chave do Worker é derivada do token do bot salvo na
sincronização (o mesmo esquema do diag_sync.py). Oferta circulante: CoinMetrics (SplyCur).
Também grava 1 leitura da Hyperliquid (DEX) a cada execução, porque a API dela não guarda histórico.

Saídas:
  alavancagem.json       últimos 150 dias + leituras da Hyperliquid (lido pelo site e pelo bot)
  alavancagem-hist.json  série completa (lida só pelo teste histórico, alav_teste.js)
Os logs do Actions são públicos: só imprime contagens.
"""
import calendar
import hashlib
import json
import time
import urllib.request

from vigia import gh, achar_gist, conteudo, ARQ_SYNC, TOKEN

WORKER = "https://liqmap-vigia.gefersonmarques.workers.dev"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) LiqMap"}
MOEDAS = {"BTC": "btc", "ETH": "eth"}


def baixar(url, corpo=None, tentativas=3):
    for k in range(tentativas):
        try:
            dados = json.dumps(corpo).encode() if corpo is not None else None
            cab = dict(UA, **({"Content-Type": "application/json"} if dados else {}))
            with urllib.request.urlopen(urllib.request.Request(url, data=dados, headers=cab), timeout=120) as r:
                return json.loads(r.read())
        except Exception as e:
            if k == tentativas - 1:
                raise
            print("  tentativa", k + 1, "falhou:", type(e).__name__)
            time.sleep(15)


def chave():
    g = gh("/gists/" + achar_gist())
    cfg = json.loads(((conteudo(g, ARQ_SYNC) or {}).get("dados") or {}).get("liqmap2") or "{}")
    tk = (cfg.get("telegram") or {}).get("token")
    return hashlib.sha256(("liqmap-conferir:" + tk).encode()).hexdigest()[:40] if tk else None


def oferta(ativo):
    url = ("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=" + ativo +
           "&metrics=SplyCur&frequency=1d&page_size=10000&start_time=2019-12-01")
    out = {}
    while url:
        j = baixar(url)
        for x in j.get("data", []):
            if x.get("SplyCur"):
                out[calendar.timegm(time.strptime(x["time"][:10], "%Y-%m-%d")) // 86400] = float(x["SplyCur"])
        url = j.get("next_page_url")
    return out


def montar(m, h, sply):
    dias, px = h["dias"], h["px"]
    exs = h["corretoras"]
    oiu = [sum(h["oi"][e][i] or 0 for e in exs) for i in range(len(dias))]
    ultimo_sply = None
    serie = []
    for i, d in enumerate(dias):
        c = px[i][3]
        s = sply.get(d) or ultimo_sply
        if sply.get(d):
            ultimo_sply = sply[d]
        serie.append({
            "d": d, "o": px[i][0], "h": px[i][1], "l": px[i][2], "c": c,
            "oiU": oiu[i], "oiC": round(oiu[i] / c, 1) if c and oiu[i] else None,
            "ex": {e: (round(h["oi"][e][i] / c, 1) if c and h["oi"][e][i] else None) for e in exs},
            "f": h["fund"][i], "lL": h["liqL"][i], "lS": h["liqS"][i], "sp": round(s) if s else None})
    # um dia em que uma corretora faltou derruba a soma; preenche com a leitura anterior dela (sem inventar alta)
    for e in exs:
        ult = None
        for x in serie:
            if x["ex"][e] is None and ult is not None and x["d"] - ult[0] <= 3:
                x["ex"][e] = ult[1]
            if x["ex"][e] is not None:
                ult = (x["d"], x["ex"][e])
    for x in serie:
        v = [x["ex"][e] for e in exs if x["ex"][e] is not None]
        x["oiC"] = round(sum(v), 1) if v else None
        x["oiU"] = round(x["oiC"] * x["c"]) if x["oiC"] else None
    return serie, exs


def main():
    try:
        atual = json.load(open("alavancagem.json", encoding="utf-8"))
    except Exception:
        atual = {}
    agora = time.time()

    # Hyperliquid: 1 leitura por execução (open interest em moedas)
    try:
        meta, ctx = baixar("https://api.hyperliquid.xyz/info", {"type": "metaAndAssetCtxs"})
        nomes = [u["name"] for u in meta["universe"]]
        for m in MOEDAS:
            if m in nomes:
                c = ctx[nomes.index(m)]
                lst = (atual.get(m) or {}).get("hl") or []
                lst.append([int(agora), round(float(c["openInterest"]), 1), round(float(c["funding"]) * 800, 5)])
                atual.setdefault(m, {})["hl"] = [x for x in lst if agora - x[0] < 90 * 86400]
        print("Hyperliquid: leitura gravada")
    except Exception as e:
        print("Hyperliquid: falhou", type(e).__name__)

    if agora - atual.get("atualizadoCZ", 0) >= 6 * 3600 and TOKEN:
        k = chave()
        if not k:
            print("Sem Telegram configurado no site: não há como falar com o Worker")
        else:
            hist = {}
            for m, ativo in MOEDAS.items():
                try:
                    h = baixar(f"{WORKER}/oihist?m={m}&k={k}")
                    if h.get("erro"):
                        print(m, "Worker respondeu erro:", h["erro"][:80])
                        continue
                    serie, exs = montar(m, h, oferta(ativo))
                    hist[m] = {"corretoras": exs, "serie": serie}
                    ok = sum(1 for x in serie if x["oiC"])
                    print(f"{m}: {len(serie)} dias, {ok} com open interest, corretoras: {len(exs)}")
                except Exception as e:
                    print(m, "falhou:", type(e).__name__, str(e)[:80])
            if hist:
                try:
                    velho = json.load(open("alavancagem-hist.json", encoding="utf-8"))
                except Exception:
                    velho = {}
                velho.update(hist)
                velho["atualizado"] = int(agora)
                json.dump(velho, open("alavancagem-hist.json", "w", encoding="utf-8"), separators=(",", ":"))
                for m, v in hist.items():
                    atual.setdefault(m, {}).update({"corretoras": v["corretoras"], "serie": v["serie"][-150:]})
                atual["atualizadoCZ"] = int(agora)
    atual["atualizado"] = int(agora)
    json.dump(atual, open("alavancagem.json", "w", encoding="utf-8"), separators=(",", ":"))


if __name__ == "__main__":
    main()
