#!/usr/bin/env python3
"""Copia relatorio-core.js para dentro de cloudflare/vigia-worker.js (entre os marcadores RELCORE),
para o bot do Telegram usar exatamente o mesmo molde do relatório do site. Rode depois de editar o core."""
import pathlib, re, sys
raiz = pathlib.Path(__file__).resolve().parent.parent
core = (raiz / "relatorio-core.js").read_text(encoding="utf-8")
core = core.replace('if (typeof window !== "undefined") window.RelCore = RelCore;', "").rstrip() + "\n"
w = raiz / "cloudflare" / "vigia-worker.js"
txt = w.read_text(encoding="utf-8")
ini, fim = "// >>> RELCORE", "// <<< RELCORE"
a, b = txt.index(ini), txt.index(fim)
linha_ini = txt[a:txt.index("\n", a) + 1]
novo = txt[:a] + linha_ini + core + txt[b:]
w.write_text(novo, encoding="utf-8")
print("relatorio-core.js copiado para o worker (" + str(len(core)) + " caracteres)")
