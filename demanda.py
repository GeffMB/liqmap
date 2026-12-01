"""Demanda aparente do Bitcoin (no estilo do gráfico "Apparent Demand Growth" da CryptoQuant), para o LiqMap.

Demanda aparente = moedas novas emitidas aos mineradores − variação do "estoque" de BTC parado há 1 ano ou mais.
  - Quando o estoque de moedas antigas CAI (holders antigos vendendo) e mesmo assim o preço se sustenta, alguém
    absorveu essa oferta: a demanda aparente é POSITIVA (típico de mercado de alta).
  - Quando o estoque CRESCE (moedas ficam paradas, quase ninguém compra), a demanda aparente é NEGATIVA
    (típico de mercado de baixa). A virada do valor de 30 dias para positivo costuma anteceder recuperações.
Janelas: 30 dias (barras verdes/vermelhas) e 1 ano (área azul) + média de 90 dias da janela de 1 ano.

Fontes gratuitas: BGeometrics (bitcoin-data.com, oferta por idade das moedas — limite de 15 consultas/dia,
últimos 4 anos) e CoinMetrics Community (emissão diária e preço). Roda junto com fluxos.py, mas só
atualiza 1 vez a cada ~20 horas.
"""
import json
import time
import urllib.request

ARQ = "demanda.json"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) LiqMap"}
FAIXAS_1A = ["age_1y_2y", "age_2y_3y", "age_3y_4y", "age_4y_5y", "age_5y_7y", "age_7y_10y", "age_10y"]


def baixar(url):
    for k in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                return json.loads(r.read())
        except Exception:
            if k == 2:
                raise
            time.sleep(5)


def main():
    try:
        atual = json.load(open(ARQ, encoding="utf-8"))
        if time.time() - atual.get("atualizado", 0) < 20 * 3600:
            print("demanda.json atualizado há pouco; nada a fazer")
            return
    except Exception:
        atual = {}
    ondas = baixar("https://bitcoin-data.com/v1/hodl-waves-supply")
    estoque = {}
    for x in ondas:
        try:
            estoque[x["d"]] = sum(float(x[k]) for k in FAIXAS_1A)
        except (KeyError, TypeError, ValueError):
            continue
    ini = min(estoque)
    cm, url = [], ("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=IssTotNtv,PriceUSD"
                   f"&frequency=1d&start_time={ini}&page_size=10000")
    while url:
        j = baixar(url)
        cm += j.get("data", [])
        url = j.get("next_page_url")
    emis = {x["time"][:10]: float(x["IssTotNtv"]) for x in cm if x.get("IssTotNtv")}
    preco = {x["time"][:10]: float(x["PriceUSD"]) for x in cm if x.get("PriceUSD")}
    dias = sorted(d for d in estoque if d in emis)
    pos = {d: i for i, d in enumerate(dias)}
    acum, s = [], 0.0
    for d in dias:
        s += emis[d]
        acum.append(s)

    def demanda(i, n):
        if i - n < 0:
            return None
        return (acum[i] - acum[i - n]) - (estoque[dias[i]] - estoque[dias[i - n]])

    serie = []
    for i, d in enumerate(dias):
        a30, a365 = demanda(i, 30), demanda(i, 365)
        if a30 is None:
            continue
        serie.append([d, round(a30), None if a365 is None else round(a365), round(preco.get(d, 0), 2)])
    # média de 90 dias da janela de 1 ano
    vals = [x[2] for x in serie]
    for i, x in enumerate(serie):
        jan = [v for v in vals[max(0, i - 89):i + 1] if v is not None]
        x.append(round(sum(jan) / len(jan)) if len(jan) >= 60 else None)
    out = {"atualizado": int(time.time()), "fonte": "BGeometrics (oferta por idade) + CoinMetrics (emissão e preço)",
           "colunas": ["data", "d30", "d365", "preco", "d365_m90"], "serie": serie}
    json.dump(out, open(ARQ, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    u = serie[-1]
    print("Demanda aparente:", len(serie), "dias; último", u)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("demanda falhou:", e)   # não derruba a atualização dos fluxos
