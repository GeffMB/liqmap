import json, urllib.request
for u in ["https://bitcoin-data.com/v1/hodl-waves-supply/last", "https://bitcoin-data.com/v1/btc-issued/last"]:
    try:
        b = urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=30).read()
        print(u, "OK", b[:1500])
    except Exception as e:
        print(u, "ERRO", e, getattr(e, "read", lambda: b"")()[:300])
u = "https://bitcoin-data.com/v1/hodl-waves-supply"
b = urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=60).read()
j = json.loads(b); print("historico", type(j), len(j), json.dumps(j[0])[:600], json.dumps(j[-1])[:600])
