import json, urllib.request
for path in ["urpd", "urpd/last", "realized-price-distribution", "realized-price-distribution/last", "utxo-realized-price-distribution", "urpd-btc", "cost-basis-distribution"]:
    u = "https://bitcoin-data.com/v1/" + path
    try:
        b = urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=30).read()
        print(path, "OK", len(b), b[:700])
    except Exception as e:
        print(path, "ERRO", e, getattr(e, "read", lambda: b"")()[:200])
