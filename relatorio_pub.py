"""Relatório público de hora em hora (BTC e ETH), num endereço fixo para as IAs lerem:
  https://geffmb.github.io/liqmap/relatorio-eth.txt
  https://geffmb.github.io/liqmap/relatorio-btc.txt

Quem monta o texto é o Worker do Cloudflare (/relpub), com o mesmo código do relatório do bot e SEM os dados
pessoais (linhas do gráfico, alertas, carteiras). Aqui só pede, confere e grava. Se o Worker falhar ou o texto vier
incompleto, o arquivo anterior fica como está: a data e a hora na primeira linha dizem de quando ele é.
relatorio-pub.json guarda os números do último relatório, para a seção 6c comparar.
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
MIN_ENTRE = 40 * 60   # o Cloudflare chama na hora certa e o GitHub de reserva: a segunda chamada não refaz
PESSOAL = re.compile(r"minhas linhas|zonas desenhadas|alerta ligado|0x[0-9a-f]{4,}|\b[0-9a-f]{40}\b|\d{8,}:[\w-]{30,}", re.I)
SEM_CARTEIRAS = "- fora da versão pública"


def pedir(k, m, ant):
    corpo = json.dumps({"k": k, "m": m, "ant": ant}).encode()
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
    forcar = os.environ.get("FORCAR") == "true"
    faltam = [m for m in MOEDAS if forcar or time.time() - (guard.get(m) or {}).get("t", 0) / 1000 > MIN_ENTRE]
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
                print(m, "ok:", len(txt), "caracteres")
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
