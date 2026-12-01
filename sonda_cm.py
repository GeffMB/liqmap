import json, urllib.request
for m in ["SplyAct1yr", "IssTotNtv", "SplyCur", "SplyActEver", "SplyAct2yr", "SplyAct180d"]:
    u = f"https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc,eth&metrics={m}&frequency=1d&page_size=2&paging_from=end"
    try:
        r = json.loads(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=20).read())
        print(m, "OK", json.dumps(r.get("data", []))[:300])
    except Exception as e:
        print(m, "ERRO", e, getattr(e, "read", lambda: b"")()[:200])
u = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=SplyCur,SplyAct1yr,IssTotNtv&frequency=1d&start_time=2011-01-01&page_size=10000"
r = json.loads(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=60).read())
d = r["data"]; print("historico", len(d), d[0], d[-1], "next" in r and r.get("next_page_url") is not None)
