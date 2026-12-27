"""Relatório público de hora em hora (BTC e ETH), num endereço fixo para as IAs lerem:
  https://geffmb.github.io/liqmap/relatorio-eth.txt
  https://geffmb.github.io/liqmap/relatorio-btc.txt

Quem monta o texto é o Worker do Cloudflare (/relpub), com o mesmo código do relatório do bot e SEM os dados
pessoais (linhas do gráfico, alertas, carteiras). Aqui só pede, confere e grava. Se o Worker falhar ou o texto vier
incompleto, o arquivo anterior fica como está: a data e a hora na primeira linha dizem de quando ele é.
relatorio-pub.json guarda os números do último relatório, para a seção 6c comparar.
Antes de pedir, busca aqui o que o Worker não alcança (a Binance à vista bloqueia o Cloudflare) ou que estoura o limite de
consultas dele (Gate e livro da Hyperliquid), e manda junto. O que falhar aqui o Worker tenta buscar sozinho.
Os logs do Actions são públicos: nunca imprimir a chave nem respostas inteiras.
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

from alavancagem import UA, WORKER, chave

ARQ_ANT = "relatorio-pub.json"
MOEDAS = ("ETH", "BTC")
PESSOAL = re.compile(r"minhas linhas|zonas desenhadas|alerta ligado|0x[0-9a-f]{4,}|\b[0-9a-f]{40}\b|\d{8,}:[\w-]{30,}", re.I)
SEM_CARTEIRAS = "- fora da versão pública"


def baixar(url, corpo=None):
    dados = corpo.encode() if corpo else None
    cab = dict(UA, **({"Content-Type": "application/json"} if dados else {}))
    with urllib.request.urlopen(urllib.request.Request(url, data=dados, headers=cab), timeout=30) as r:
        return json.loads(r.read())


def compacto(o):
    return json.dumps(o, separators=(",", ":"))


def enxugar_livro(d):
    """O relatório só usa até 5% do preço: corta o resto para o Worker ler menos."""
    meio = (float(d["bids"][0][0]) + float(d["asks"][0][0])) / 2
    return {n: [x for x in d[n] if abs(float(x[0]) / meio - 1) <= 0.055] for n in ("bids", "asks")}


def enxugar_gate(st):
    campos = ("time", "open_interest_usd", "lsr_account", "top_lsr_size")
    return [{c: x[c] for c in campos if c in x} for x in st]


def buscar(m):
    """Respostas prontas para o Worker: {chave: texto}, e se a Binance à vista veio inteira."""
    s, bn = m + "USDT", "https://data-api.binance.vision/api/v3/"
    velas = [("1w", 1000), ("1h", 200), ("1d", 40), ("4h", 181), ("1M", 1000)]   # os mesmos pedidos do Worker, letra por letra
    urls = [f"{bn}klines?symbol={s}&interval={i}&limit={n}" for i, n in velas] + [f"{bn}ticker/price?symbol={s}"]
    if m != "BTC":
        urls += [bn + "ticker/price?symbol=BTCUSDT", bn + "klines?symbol=BTCUSDT&interval=1w&limit=200"]
    pre, inteira = {}, True
    for u in urls + [f"{bn}depth?symbol={s}&limit=5000"]:
        try:
            j = baixar(u)
            pre["GET " + u] = compacto(enxugar_livro(j) if "/depth" in u else j)
        except Exception as e:
            inteira = False
            print(m, "Binance à vista falhou:", type(e).__name__, getattr(e, "code", ""))
            break
    if not inteira:
        pre = {}   # meia Binance misturaria fontes na mesma conta: melhor o Worker usar a reserva dele em tudo
    gt = "https://api.gateio.ws/api/v4/futures/usdt/"
    for u in (f"{gt}candlesticks?contract={m}_USDT&interval=1h&limit=720", f"{gt}contract_stats?contract={m}_USDT&interval=1h&limit=720",
              f"{gt}funding_rate?contract={m}_USDT&limit=9"):
        try:
            j = baixar(u)
            if not isinstance(j, list) or not j:
                raise ValueError("vazio")
            pre["GET " + u] = compacto(enxugar_gate(j) if "contract_stats" in u else j)
        except Exception as e:
            print(m, "Gate falhou:", type(e).__name__, getattr(e, "code", ""))
    hl, corpo = "https://api.hyperliquid.xyz/info", compacto({"type": "l2Book", "coin": m, "nSigFigs": 3})
    try:
        pre["POST " + hl + " " + corpo] = compacto(baixar(hl, corpo))
    except Exception as e:
        print(m, "Hyperliquid falhou:", type(e).__name__, getattr(e, "code", ""))
    print(m, "dados prontos:", len(pre), "consultas,", sum(map(len, pre.values())) // 1024, "KB")
    return pre, inteira


def pedir(k, m, ant):
    pre, inteira = buscar(m)
    corpo = json.dumps({"k": k, "m": m, "ant": ant, "pre": pre, "preBn": inteira}).encode()
    r = urllib.request.Request(WORKER + "/relpub", data=corpo, headers=dict(UA, **{"Content-Type": "application/json"}))
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError("Worker respondeu " + str(e.code)) from None


def limpar(txt):
    txt = txt.replace("Gerado pelo bot do Telegram LiqMap", "Gerado automaticamente de hora em hora pelo LiqMap", 1)
    txt = re.sub(r"(\n13\) CARTEIRAS RASTREADAS)[^\n]*\n.*?(?=\n\n14\) )", r"\1\n" + SEM_CARTEIRAS, txt, flags=re.S)
    return re.sub(r"Diagnóstico do bot: [^\n]*\n+", "", txt).strip() + "\n"


def problema(txt, m):
    """Motivo para NÃO publicar, ou None."""
    if not txt.startswith("RELATÓRIO LIQMAP — " + m + " "):
        return "começo inesperado"
    if PESSOAL.search(txt):
        return "possível dado pessoal no texto"
    if not re.search(r"^- Futuro: [\d.,]+", txt, re.M):
        return "sem preço"
    if not re.search(r"^- Open interest: \$", txt, re.M):
        return "sem dados de futuros"
    return None


def main():
    try:
        with open(ARQ_ANT, encoding="utf-8") as f:
            guard = json.load(f)
    except (OSError, ValueError):
        guard = {}
    # um por hora do relógio: o Cloudflare chama no minuto 5 e o GitHub, de reserva, no 25 (só refaz se o do 5 falhou)
    forcar = os.environ.get("FORCAR") == "true"
    faltam = [m for m in MOEDAS if forcar or (guard.get(m) or {}).get("t", 0) // 3600000 != int(time.time()) // 3600]
    if not faltam:
        print("relatórios recentes: nada a fazer")
        return 0
    k = chave()
    if not k:
        print("sem o token do Telegram na sincronização: não dá para gerar a chave do Worker")
        return 1
    falhas = 0
    for i, m in enumerate(faltam):
        if i:
            time.sleep(65)   # a Coinalyze limita as consultas por minuto
        for t in range(3):
            try:
                j = pedir(k, m, guard.get(m))
                txt = limpar(j["texto"])
                erro = problema(txt, m)
                if erro:
                    raise RuntimeError(erro)
                with open("relatorio-" + m.lower() + ".txt", "w", encoding="utf-8") as f:
                    f.write(txt)
                guard[m] = j["snap"]
                print(m, "ok:", len(txt), "caracteres; linhas indisponíveis:", len(re.findall("indisponível", txt)))
                break
            except Exception as e:
                print(m, "tentativa", t + 1, "falhou:", type(e).__name__, str(e)[:80] if isinstance(e, RuntimeError) else "")
                if t < 2:
                    time.sleep(65)
        else:
            falhas += 1
    with open(ARQ_ANT, "w", encoding="utf-8") as f:
        json.dump(guard, f, ensure_ascii=False)
    return 1 if falhas == len(faltam) else 0


if __name__ == "__main__":
    sys.exit(main())
