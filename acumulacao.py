"""Acumulação de grandes carteiras do Bitcoin (versão gratuita, aproximada do gráfico "Demand from Accumulator
Addresses" da CryptoQuant).

A CryptoQuant classifica endereço a endereço ("nunca vendeu", 2+ entradas, sem corretoras/mineradores) — isso não
existe de graça. Aqui usamos o que a BGeometrics dá de graça, todo dia: quantos BTC estão em endereços por faixa
de saldo (10–100, 100–1 mil, 1 mil–10 mil e mais de 10 mil BTC) e quantos BTC os ETFs à vista guardam.
A página calcula a variação de 30 dias (BTC entrando/saindo dessas carteiras) e a média de 30 dias dela.
A faixa de mais de 10 mil BTC é quase toda de corretoras e custodiantes, por isso fica separada da soma principal.

Limite da fonte grátis: 8 consultas por hora / 15 por dia, últimos 4 anos. São 5 consultas, 1 vez por dia.
"""
import json
import time
import urllib.request

ARQ = "acumulacao.json"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) LiqMap"}
SERIES = [("c10", "coins-addr-100-10-BTC"), ("c100", "coins-addr-1K-100-BTC"), ("c1k", "coins-addr-10K-1K-BTC"),
          ("c10k", "coins-addr-10K-BTC"), ("etf", "etf-btc-total")]


def baixar(url):
    for k in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                return json.loads(r.read())
        except Exception as e:
            if k == 2:
                raise
            print("  tentativa", k + 1, "falhou:", e)
            time.sleep(8)


def valor(x):
    """Cada ponto vem como {"d": "AAAA-MM-DD", "unixTs": ..., "<nome>": valor}: pega o número que não é data."""
    for k, v in x.items():
        if k in ("d", "unixTs", "theDate", "id"):
            continue
        try:
            return float(v)
        except (TypeError, ValueError):
            continue
    return None


def main():
    try:
        atual = json.load(open(ARQ, encoding="utf-8"))
        if time.time() - atual.get("atualizado", 0) < 20 * 3600:
            print("acumulacao.json atualizado há pouco; nada a fazer")
            return
    except Exception:
        atual = {}
    dados, chaves = {}, {}
    for nome, ep in SERIES:
        try:
            lst = baixar("https://bitcoin-data.com/v1/" + ep)
            chaves[nome] = [k for k in (lst[0] if lst else {}) if k not in ("d", "unixTs")]
            dados[nome] = {x["d"]: valor(x) for x in lst if x.get("d") and valor(x) is not None}
            print(ep, len(dados[nome]), "dias; campos", chaves[nome], "último", max(dados[nome]) if dados[nome] else "—")
        except Exception as e:
            print(ep, "falhou:", e)
            col = [n for n, _ in SERIES].index(nome) + 1   # mantém o anterior se uma série falhar
            dados[nome] = {x[0]: x[col] for x in atual.get("serie", []) if x[col] is not None}
        time.sleep(3)
    if not dados.get("c10"):
        print("sem dados das faixas de saldo; mantendo o arquivo anterior")
        return
    dias = sorted(set(dados["c10"]) & set(dados["c100"]) & set(dados["c1k"]))
    ini = dias[0]
    cm, url = [], ("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=PriceUSD"
                   f"&frequency=1d&start_time={ini}&page_size=10000")
    while url:
        j = baixar(url)
        cm += j.get("data", [])
        url = j.get("next_page_url")
    preco = {x["time"][:10]: float(x["PriceUSD"]) for x in cm if x.get("PriceUSD")}
    r = lambda v: None if v is None else round(v, 1)
    serie = [[d, r(dados["c10"].get(d)), r(dados["c100"].get(d)), r(dados["c1k"].get(d)), r(dados["c10k"].get(d)),
              r(dados["etf"].get(d)), round(preco[d], 2) if d in preco else None] for d in dias]
    json.dump({"atualizado": int(time.time()), "fonte": "BGeometrics (bitcoin-data.com) + CoinMetrics Community",
               "colunas": ["data", "10-100", "100-1mil", "1mil-10mil", "10mil+", "etf", "preco"], "serie": serie}, open(ARQ, "w", encoding="utf-8"), separators=(",", ":"))
    print("acumulacao.json:", len(serie), "dias, de", dias[0], "a", dias[-1])


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("acumulação falhou:", e)
