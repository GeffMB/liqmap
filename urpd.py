"""URPD do Bitcoin (Realized Price Distribution): quantos BTC foram movidos pela última vez em cada faixa de preço,
ou seja, o "preço de custo" de cada moeda. Fonte gratuita: BGeometrics (bitcoin-data.com/v1/urpd, faixas de US$ 2.000,
limite de 15 consultas por dia). Roda junto com fluxos.py e guarda 1 foto por dia (até 60 dias) para comparar mudanças."""
import json
import time
import urllib.request

ARQ = "urpd.json"


def main():
    try:
        atual = json.load(open(ARQ, encoding="utf-8"))
    except Exception:
        atual = {"fotos": []}
    if time.time() - atual.get("atualizado", 0) < 20 * 3600:
        print("urpd.json atualizado há pouco; nada a fazer")
        return
    req = urllib.request.Request("https://bitcoin-data.com/v1/urpd", headers={"User-Agent": "Mozilla/5.0 (LiqMap)"})
    dados = json.loads(urllib.request.urlopen(req, timeout=60).read())
    dia = max(x["theDate"] for x in dados)
    faixas = sorted([[int(x["priceLower"]), int(x["priceUpper"]), round(float(x["btcSupply"]), 2), int(x["utxoCount"])] for x in dados if x["theDate"] == dia])
    fotos = [f for f in atual.get("fotos", []) if f["data"] != dia] + [{"data": dia, "faixas": [[a, c] for a, b, c, d in faixas]}]
    out = {"atualizado": int(time.time()), "fonte": "BGeometrics (bitcoin-data.com)", "data": dia,
           "colunas": ["de", "ate", "btc", "utxos"], "faixas": faixas, "fotos": sorted(fotos, key=lambda f: f["data"])[-60:]}
    json.dump(out, open(ARQ, "w", encoding="utf-8"), separators=(",", ":"))
    print("URPD", dia, len(faixas), "faixas; total", round(sum(f[2] for f in faixas)), "BTC;", len(out["fotos"]), "fotos")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("urpd falhou:", e)
