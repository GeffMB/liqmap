import json, urllib.request
def get(u):
    try:
        r = urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=20); b = r.read()
        return r.status, b
    except Exception as e:
        return "ERRO", str(e).encode()
U = {
 "gate_stats5m": "https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=BTC_USDT&interval=5m&limit=2",
 "gate_stats1h_lim": "https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=BTC_USDT&interval=1h&limit=720",
 "gate_liq": "https://api.gateio.ws/api/v4/futures/usdt/liq_orders?contract=BTC_USDT&limit=3",
 "gate_candles": "https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=BTC_USDT&interval=1h&limit=2",
 "gate_contract": "https://api.gateio.ws/api/v4/futures/usdt/contracts/BTC_USDT",
 "okx_liq": "https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&uly=BTC-USDT&state=filled&limit=3",
 "okx_inst": "https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=BTC-USDT-SWAP",
 "llama": "https://stablecoins.llama.fi/stablecoins?includePrices=false",
 "rss_ctbr": "https://br.cointelegraph.com/rss",
 "rss_livecoins": "https://livecoins.com.br/feed/",
 "rss_portal": "https://portaldobitcoin.uol.com.br/feed/",
 "rss_coindesk": "https://www.coindesk.com/arc/outboundfeeds/rss/",
 "rss_theblock": "https://www.theblock.co/rss.xml",
 "rss_ct": "https://cointelegraph.com/rss",
}
for k, u in U.items():
    st, b = get(u)
    s = b.decode("utf-8", "replace")
    if k == "gate_stats1h_lim":
        try: print(k, st, "itens", len(json.loads(s))); continue
        except Exception: pass
    if k == "llama":
        try:
            j = json.loads(s); a = [x for x in j["peggedAssets"] if x["symbol"] in ("USDT", "USDC")]
            print(k, st, json.dumps([{kk: a0.get(kk) for kk in ("symbol", "circulating", "circulatingPrevDay", "circulatingPrevWeek")} for a0 in a])[:600]); continue
        except Exception as e: print(k, "erro", e)
    if k.startswith("rss"):
        import re
        its = re.findall(r"<item>(.*?)</item>", s, re.S)
        print(k, st, "itens", len(its), "|", its[0][:400].replace("\n", " ") if its else s[:200]); continue
    print(k, st, s[:700].replace("\n", " "))
