"""Diagnóstico da sincronização do LiqMap (só leitura).

Mostra o que está guardado na nuvem SEM expor conteúdo: tamanho do arquivo, quais chaves existem,
quantos desenhos/alertas/notas há por moeda e quando cada chave foi editada. Os logs do Actions são
públicos neste repositório, por isso não imprime preços, notas nem o tópico do celular.
"""
import json
import time
from vigia import gh, achar_gist, conteudo, ARQ_SYNC, TOKEN


def alertas_perto(simb, v):
    """Para cada alerta ligado: distância (%) do preço atual e se o preço passou pelo nível nas últimas 24h (sem mostrar o preço)."""
    import urllib.request
    try:
        ks = json.loads(urllib.request.urlopen(f"https://data-api.binance.vision/api/v3/klines?symbol={simb}&interval=1h&limit=24", timeout=20).read())
        lo, hi, agora = min(float(x[3]) for x in ks), max(float(x[2]) for x in ks), float(ks[-1][4])
    except Exception as e:
        print("   (sem preço:", e, ")")
        return
    for d in json.loads(v):
        if not d.get("alerta") or not d.get("pts"):
            continue
        if d.get("tipo") in ("horizontal", "raioH"):
            p = d["pts"][0]["p"]
            print(f"   alerta {d.get('tipo')}: {(p / agora - 1) * 100:+.1f}% do preço atual | tocado nas últimas 24h: {'SIM' if lo <= p <= hi else 'não'}")
            if lo <= p <= hi:
                horas = [time.strftime("%d/%m %H:00", time.gmtime(int(x[0]) / 1000)) for x in ks if float(x[3]) <= p <= float(x[2])]
                print("      tocado nas horas (UTC):", ", ".join(horas), "| alerta ligado desde (UTC):", time.strftime("%d/%m %H:%M", time.gmtime(d["alertaDesde"] / 1000)) if d.get("alertaDesde") else "?")
        else:
            print(f"   alerta {d.get('tipo')}: (linha inclinada/zona, não calculado)")


def main():
    if not TOKEN:
        print("Sem GIST_TOKEN.")
        return
    gid = achar_gist()
    if not gid:
        print("Nenhum Gist do LiqMap encontrado.")
        return
    g = gh("/gists/" + gid)
    f = (g.get("files") or {}).get(ARQ_SYNC) or {}
    print("Gist atualizado em:", g.get("updated_at"), "| tamanho do arquivo:", f.get("size"), "bytes | truncado na API:", f.get("truncated"))
    vg = conteudo(g, "liqmap-vigia.json") or {}
    print("Vigia: fonte", vg.get("fonte"), "| versão", vg.get("versao"), "| alertas ativos", vg.get("ativos"), "| carteiras", vg.get("carteiras"),
          "| última verificação (UTC)", time.strftime("%Y-%m-%d %H:%M", time.gmtime(vg["ultimo"])) if vg.get("ultimo") else "-")
    disp = vg.get("disparados") or {}
    print("Vigia: alertas disparados nos últimos 30 dias:", len(disp), "| horários (UTC):", ", ".join(sorted(time.strftime("%d/%m %H:%M", time.gmtime(t)) for t in disp.values())[-8:]))
    try:
        cfg = json.loads((conteudo(g, ARQ_SYNC) or {}).get("dados", {}).get("liqmap2") or "{}")
        print("Canal do celular (ntfy) configurado:", bool(cfg.get("ntfy")))
    except Exception as e:
        print("ntfy: erro", e)
    cv = conteudo(g, "liqmap-carteiras-vigia.json") or {}
    print("Carteiras no vigia: fonte", cv.get("fonte"), "| carteiras com foto", len(cv.get("snaps") or {}),
          "| atualizado (UTC)", time.strftime("%Y-%m-%d %H:%M", time.gmtime(cv["ultimo"])) if cv.get("ultimo") else "-")
    pac = conteudo(g, ARQ_SYNC) or {}
    dados, mod = pac.get("dados") or {}, pac.get("mod") or {}
    at = pac.get("atualizado")
    print("Pacote atualizado em (UTC):", time.strftime("%Y-%m-%d %H:%M", time.gmtime(at / 1000)) if at else "?")
    for k in sorted(dados):
        v = dados[k] or ""
        m = mod.get(k)
        quando = time.strftime("%Y-%m-%d %H:%M", time.gmtime(m / 1000)) if m else "-"
        extra = ""
        if k.startswith("liqmap-des-"):
            try:
                ds = json.loads(v)
                tipos = {}
                for d in ds:
                    tipos[d.get("tipo", "?")] = tipos.get(d.get("tipo", "?"), 0) + 1
                ult = max([d.get("mod", 0) for d in ds] or [0])
                extra = (f" | desenhos {len(ds)} | com alerta {sum(1 for d in ds if d.get('alerta'))}"
                         f" | alerta já disparado {sum(1 for d in ds if d.get('disparadoVigia'))} | com nota {sum(1 for d in ds if d.get('nota'))}"
                         f" | último desenho editado (UTC) {time.strftime('%Y-%m-%d %H:%M', time.gmtime(ult / 1000)) if ult else '-'} | tipos {tipos}")
            except Exception as e:
                extra = " | erro ao ler: " + str(e)
        print(f"{k}: {len(v)} bytes | editado (UTC) {quando}{extra}")
        if k.startswith("liqmap-des-"):
            alertas_perto(k[len("liqmap-des-"):], v)


if __name__ == "__main__":
    main()


def diag_bot():
    """Estado do bot do Telegram (sem token, chat nem preços das operações)."""
    import urllib.request
    try:
        r = json.loads(urllib.request.urlopen(urllib.request.Request("https://liqmap-vigia.gefersonmarques.workers.dev/rodar", headers={"User-Agent": "Mozilla/5.0 (liqmap-diag)"}), timeout=60).read())
        print("\n/rodar:", {k: r.get(k) for k in ("ok", "versao", "telegram", "ativos", "bot", "botPendentes", "botUltimoErro", "fontesPreco", "errosPreco", "erro")})
    except Exception as e:
        print("\n/rodar: erro", e)
    g = gh("/gists/" + achar_gist())
    b = conteudo(g, "liqmap-bot.json") or {}
    u = conteudo(g, "liqmap-bot-usuario.json") or {}
    print("Bot: placar do fundo guardado", b.get("fundo"), "| resumo da manhã enviado em", b.get("resumo"), "| semana", b.get("semana"),
          "| último pregão de ETF visto", b.get("etfDia"), "| foto diária do OI", b.get("oiDia"))
    print("Bot: avisos bruscos (UTC)", {k: time.strftime("%d/%m %H:%M", time.gmtime(v)) for k, v in (b.get("brusco") or {}).items()},
          "| extremos (UTC)", {k: time.strftime("%d/%m %H:%M", time.gmtime(v)) for k, v in (b.get("ext") or {}).items()},
          "| pontos de OI na última hora", {k: len(v) for k, v in (b.get("oiR") or {}).items()})
    ops = u.get("ops") or {}
    print("Bot (seus dados): alertas de indicador", len(u.get("ind") or []), "| tipos", [a.get("m", "") + " " + a.get("tipo", "") for a in u.get("ind") or []],
          "| automáticos", "pausados" if u.get("auto") is False else "ligados",
          "| convidados", len(u.get("convidados") or []), "| recebem seus alertas de linha", sum(1 for c in (u.get("convidados") or []) if c.get("linhasDono")),
          "| posições abertas no diário", sum(1 for p in (ops.get("pos") or {}).values() if p.get("q")), "| operações fechadas", len(ops.get("hist") or []))


if __name__ == "__main__":
    try:
        diag_bot()
    except Exception as e:
        print("diag bot erro:", e)


def diag_apagados():
    g = gh("/gists/" + achar_gist())
    pac = conteudo(g, ARQ_SYNC) or {}
    ap = pac.get("apagados") or {}
    print("Registro de apagados na nuvem:", len(ap), "| últimos (UTC):", sorted(time.strftime("%d/%m %H:%M", time.gmtime(t / 1000)) for t in ap.values())[-5:])
    for i in ("dmwzb709hnwq25", "dmwzblh3hlcvxb"):
        esta = any(i in (v or "") for k, v in (pac.get("dados") or {}).items() if k.startswith("liqmap-des-"))
        print("linha devolvida", i, "está na nuvem:", esta)


if __name__ == "__main__":
    try:
        diag_apagados()
    except Exception as e:
        print("diag apagados erro:", e)


def diag_conferir():
    """Testa a segunda fonte do relatório (/conferir) sem mostrar token nem chave."""
    import hashlib
    import urllib.request
    g = gh("/gists/" + achar_gist())
    pac = conteudo(g, ARQ_SYNC) or {}
    cfg = json.loads((pac.get("dados") or {}).get("liqmap2") or "{}")
    tk = (cfg.get("telegram") or {}).get("token")
    if not tk:
        print("conferir: sem Telegram configurado")
        return
    k = hashlib.sha256(("liqmap-conferir:" + tk).encode()).hexdigest()[:40]
    try:
        r = json.loads(urllib.request.urlopen(urllib.request.Request(f"https://liqmap-vigia.gefersonmarques.workers.dev/conferir?m=ETH&k={k}", headers={"User-Agent": "Mozilla/5.0 (liqmap-diag)"}), timeout=60).read())
    except Exception as e:
        print("conferir: erro", e)
        return
    print("conferir ETH: fontes", r.get("fontes"), "| erroCZ", r.get("erroCZ"))
    print("  preço", r.get("preco"), "| funding %/8h", {a: round(b, 5) for a, b in (r.get("funding") or {}).items()})
    oi = r.get("oi") or {}
    print("  OI somado US$", round(oi.get("usd") or 0), "var24", oi.get("var24") and round(oi["var24"], 2), "| liq 24h", (r.get("liq") or {}).get("h24"))
    mp = r.get("mapa") or {}
    print("  mapa: preço", mp.get("p"), "| zonas acima", len(mp.get("acima") or []), "abaixo", len(mp.get("abaixo") or []), "| acima5", mp.get("acima5") and round(mp["acima5"]))
    print("  fundo", (r.get("fundo") or {}).get("n"))


if __name__ == "__main__":
    try:
        diag_conferir()
    except Exception as e:
        print("diag conferir erro:", e)


def diag_bot_linhas():
    """Linhas criadas pelo bot (id começando com t) que estão na nuvem agora."""
    g = gh("/gists/" + achar_gist())
    pac = conteudo(g, ARQ_SYNC) or {}
    for k, v in sorted((pac.get("dados") or {}).items()):
        if not k.startswith("liqmap-des-"):
            continue
        ds = json.loads(v or "[]")
        bot = [d for d in ds if str(d.get("id", "")).startswith("t")]
        print("linhas do bot em", k, len(bot), [(time.strftime("%d/%m %H:%M", time.gmtime((d.get("mod") or 0) / 1000)), "alerta" if d.get("alerta") else "sem alerta") for d in bot])
    print("apagados registrados:", len(pac.get("apagados") or {}), sorted(time.strftime("%d/%m %H:%M", time.gmtime(t / 1000)) for t in (pac.get("apagados") or {}).values())[-8:])
    print("pacote atualizado (UTC):", time.strftime("%d/%m %H:%M", time.gmtime((pac.get("atualizado") or 0) / 1000)))


if __name__ == "__main__":
    try:
        diag_bot_linhas()
    except Exception as e:
        print("diag linhas do bot erro:", e)


def diag_carteiras():
    """Quantas carteiras estão na lista e quantas têm posição aberta agora (sem mostrar endereços)."""
    import urllib.request
    g = gh("/gists/" + achar_gist())
    pac = conteudo(g, ARQ_SYNC) or {}
    try:
        cs = json.loads((pac.get("dados") or {}).get("liqmap-carteiras") or "[]")
    except Exception:
        cs = []
    vivas = [c for c in cs if not c.get("del")]
    print("carteiras na lista:", len(cs), "| ativas:", len(vivas), "| apagadas:", len(cs) - len(vivas), "| com sino (aviso):", sum(1 for c in vivas if c.get("notif")))
    for i, c in enumerate(vivas[:15]):
        try:
            req = urllib.request.Request("https://api.hyperliquid.xyz/info", data=json.dumps({"type": "clearinghouseState", "user": c.get("addr")}).encode(), headers={"Content-Type": "application/json"})
            st = json.loads(urllib.request.urlopen(req, timeout=20).read())
            ps = [p["position"] for p in st.get("assetPositions", []) if float(p["position"].get("szi") or 0)]
            req2 = urllib.request.Request("https://api.hyperliquid.xyz/info", data=json.dumps({"type": "userFills", "user": c.get("addr")}).encode(), headers={"Content-Type": "application/json"})
            fs = json.loads(urllib.request.urlopen(req2, timeout=20).read())
            ult = max((f["time"] for f in fs), default=0)
            spot = json.loads(urllib.request.urlopen(urllib.request.Request("https://api.hyperliquid.xyz/info", data=json.dumps({"type": "spotClearinghouseState", "user": c.get("addr")}).encode(), headers={"Content-Type": "application/json"}), timeout=20).read())
            sp = sum(1 for b in spot.get("balances", []) if float(b.get("total") or 0) > 0)
            print(f"  carteira {i + 1}: posições abertas {len(ps)} · conta perp US$ {round(float((st.get('marginSummary') or {}).get('accountValue') or 0))} · saldos spot {sp} · última operação {time.strftime('%d/%m/%Y %H:%M', time.gmtime(ult / 1000)) if ult else 'nenhuma'} (UTC)")
        except Exception as e:
            print(f"  carteira {i + 1}: erro {e}")


if __name__ == "__main__":
    try:
        diag_carteiras()
    except Exception as e:
        print("diag carteiras erro:", e)


def diag_guarda():
    """Gist de dados guardados do bot (v26+): existe? quantos itens válidos e de quais sites (sem conteúdo)."""
    lista = gh("/gists?per_page=100&page=1")
    gs = [g for g in lista if "liqmap-bot-guarda.json" in (g.get("files") or {})]
    print("gists de dados guardados do bot:", len(gs))
    for g0 in gs:
        g = gh("/gists/" + g0["id"])
        f = g["files"]["liqmap-bot-guarda.json"]
        print("  atualizado:", g.get("updated_at"), "| tamanho:", f.get("size"), "| cortado:", f.get("truncated"))
        try:
            d = json.loads(f.get("content") or "{}")
            agora = time.time() * 1000
            from urllib.parse import urlparse
            hosts = {}
            for k, v in (d.get("itens") or {}).items():
                h = urlparse(k.split(" ")[1]).netloc
                hosts[h] = hosts.get(h, 0) + (1 if v.get("ate", 0) > agora else 0)
            print("  itens ainda válidos por site:", hosts, "| contratos Coinalyze:", bool(d.get("cz")))
        except Exception as e:
            print("  erro lendo:", e)


if __name__ == "__main__":
    try:
        diag_guarda()
    except Exception as e:
        print("diag guarda erro:", e)
