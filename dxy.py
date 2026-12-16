"""DXY (índice do dólar, ICE) para o gráfico do site: velas do Yahoo Finance salvas em dxy-<base>.json.
É a reserva do site — o caminho ao vivo é o Worker (/dxy); estes arquivos atualizam a cada ~30 min pelo GitHub.
Bases: 15m (60 dias), 1h (1 ano), 1d (10 anos), 1wk (tudo). O site junta as velas para os outros tempos gráficos."""
import json
import time
import urllib.request

BASES = {"15m": ("15m", "60d"), "1h": ("60m", "1y"), "1d": ("1d", "10y"), "1wk": ("1wk", "max")}


def baixar(intervalo, periodo):
    url = f"https://query2.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval={intervalo}&range={periodo}"
    for k in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            return json.loads(urllib.request.urlopen(req, timeout=60).read())["chart"]["result"][0]
        except Exception as e:
            if k == 2:
                raise
            print("  tentativa", k + 1, "falhou:", e)
            time.sleep(5)


def main():
    for nome, (iv, per) in BASES.items():
        try:
            r = baixar(iv, per)
            q = r["indicators"]["quote"][0]
            vel = [[t, round(o, 3), round(h, 3), round(l, 3), round(c, 3)] for t, o, h, l, c in zip(r["timestamp"], q["open"], q["high"], q["low"], q["close"]) if None not in (o, h, l, c)]
            m = r["meta"]
            out = {"atualizado": int(time.time()), "fonte": "Yahoo Finance (ICE U.S. Dollar Index)", "base": nome,
                   "preco": m.get("regularMarketPrice"), "ant": m.get("chartPreviousClose") or m.get("previousClose"), "velas": vel}
            json.dump(out, open(f"dxy-{nome}.json", "w", encoding="utf-8"), separators=(",", ":"))
            print(nome, len(vel), "velas; último", vel[-1] if vel else None)
        except Exception as e:
            print(nome, "falhou:", e)
        time.sleep(1)


if __name__ == "__main__":
    main()
