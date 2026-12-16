"""Dados extras do painel de fundo (BTC), 1 vez por dia, da BGeometrics (grátis, últimos 4 anos):
  - STH-SOPR: lucro/prejuízo realizado por quem comprou há menos de 155 dias (abaixo de 1 = vendendo no prejuízo,
    capitulação de quem chegou por último; historicamente marca a fase final de fundos);
  - prejuízo realizado (USD por dia) de todo o mercado.
Limite da fonte: 8 consultas/hora e 15/dia — por isso este script espera pelo menos 70 min depois de
acumulacao.py (que faz 5 consultas) antes de rodar.
"""
import json
import time
import urllib.request

ARQ = "fundo-dados.json"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) LiqMap"}
SERIES = [("sthSopr", "sth-sopr"), ("prejuizo", "realized-loss")]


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
    except Exception:
        atual = {}
    if time.time() - atual.get("atualizado", 0) < 20 * 3600:
        print("fundo-dados.json atualizado há pouco; nada a fazer")
        return
    try:
        ac = json.load(open("acumulacao.json", encoding="utf-8")).get("atualizado", 0)
        if time.time() - ac < 70 * 60:
            print("acumulacao.py rodou há menos de 70 min (limite da BGeometrics): fica para a próxima rodada")
            return
    except Exception:
        pass
    saida = {"atualizado": int(time.time()), "fonte": "BGeometrics (bitcoin-data.com)"}
    for nome, ep in SERIES:
        try:
            lst = baixar("https://bitcoin-data.com/v1/" + ep)
            print(ep, len(lst), "dias; campos", [k for k in (lst[0] if lst else {}) if k not in ("d", "unixTs")], "último", lst[-1].get("d") if lst else "—")
            saida[nome] = [[x["d"], round(valor(x), 6)] for x in lst if x.get("d") and valor(x) is not None]
        except Exception as e:
            print(ep, "falhou:", e)
            saida[nome] = atual.get(nome, [])
        time.sleep(3)
    if not saida.get("sthSopr"):
        print("sem STH-SOPR; mantendo o arquivo anterior")
        return
    json.dump(saida, open(ARQ, "w", encoding="utf-8"), separators=(",", ":"))
    print("fundo-dados.json salvo")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("fundo-dados falhou:", e)
