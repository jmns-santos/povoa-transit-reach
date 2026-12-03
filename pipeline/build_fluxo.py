#!/usr/bin/env python3
"""
Gera data/road/fluxo.json para a aba "Fluxo de Trânsito" do index.html.

Entrada: o ficheiro da rede viária municipal (shapefile .shp, ou o mesmo conteúdo
exportado em GeoJSON). Campos usados: nome, classe, oneway, sentido, situacao,
velocidade_max, zonas_30, largura, f_zlev, t_zlev. Nenhum outro campo passa para
o ficheiro de saída.

O que o ficheiro de saída leva, por troço circulável de automóvel:
  - geometria simplificada (coordenadas inteiras em 1e-5 graus, com diferenças);
  - nó inicial/final (para o grafo), sentido (duplo, no sentido do desenho, inverso);
  - classe funcional resumida e a velocidade típica de circulação dessa classe;
  - limite de velocidade (km/h) e largura (m, 0 = desconhecida).

Regras (suposições documentadas, não medições):
  - Limite de velocidade: 30 km/h nos troços marcados como zona 30; senão o do campo
    velocidade_max quando preenchido; 120 km/h em autoestrada; 50 km/h nos restantes
    (limite geral dentro das localidades).
  - Velocidade típica por classe: a mesma tabela de build_road_real.py, para os
    dois modos do projeto (alcance de carro e fluxo) usarem a mesma suposição.
    A página usa  velocidade média = min(típica da classe, 0,9 x limite) x fator
    de largura  (0,85 quando a largura é conhecida e inferior a 4 m).
  - Ficam de fora: vias pedonais e cicláveis, propostas, e troços com
    oneway = N (pedonais ou de acesso condicionado).
  - Troços sem sentido preenchido são tratados como de duplo sentido.

Uso:
    python3 build_fluxo.py <rede_viaria.shp | rede_viaria.geojson>
"""
import argparse
import datetime
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SAIDA = os.path.join(HERE, "..", "data", "road", "fluxo.json")

sys.path.insert(0, HERE)
from build_road_real import SPEED_BY_CLASSE, DEFAULT_SPEED, INTERSECTION_DELAY_S  # noqa: E402

# classe funcional -> categoria resumida usada na página (espessura da linha, legenda)
CATEGORIA = {
    "A": "A", "A (fora limite PV)": "A",
    "EN": "N", "ER": "N", "EN (fora limite PV)": "N", "ER (fora limite PV)": "N",
    "Ramal EN13": "R", "Ramal EM13": "R",
    "EM": "M",
    "CM": "L", "ARR": "L",
    "OUT": "O", "Outras Vias (fora limite PV)": "O",
}
EXCLUIR_CLASSE = {"PED", "CIC", "Via Proposta"}
EXCLUIR_SENTIDO = {"Pedonal", "SEM_TRANS"}
ESCALA = 100000  # 1e-5 graus ~ 1,1 m


def txt(v):
    if v is None:
        return ""
    if isinstance(v, float) and math.isnan(v):
        return ""
    return str(v).strip()


def num(v, omissao=0.0):
    try:
        f = float(v)
        return omissao if math.isnan(f) else f
    except (TypeError, ValueError):
        return omissao


def ler(caminho):
    """Devolve uma lista de (propriedades, [linhas]) com coordenadas lon/lat (WGS84)."""
    if caminho.lower().endswith((".geojson", ".json")):
        with open(caminho, encoding="utf-8") as fh:
            fc = json.load(fh)
        out = []
        for f in fc.get("features", []):
            g = f.get("geometry") or {}
            if g.get("type") == "LineString":
                linhas = [g["coordinates"]]
            elif g.get("type") == "MultiLineString":
                linhas = g["coordinates"]
            else:
                continue
            out.append((f.get("properties") or {}, linhas))
        return out
    import geopandas as gpd  # só necessário para shapefile
    gdf = gpd.read_file(caminho).to_crs(4326)
    out = []
    for _, r in gdf.iterrows():
        g = r.geometry
        if g is None or g.is_empty:
            continue
        partes = [g] if g.geom_type == "LineString" else list(getattr(g, "geoms", []))
        linhas = [[list(c[:2]) for c in p.coords] for p in partes]
        out.append(({k: r[k] for k in gdf.columns if k != "geometry"}, linhas))
    return out


def sentido(props):
    ow = txt(props.get("oneway")).upper()
    if ow == "FT":
        return 1
    if ow == "TF":
        return 2
    if ow == "N":
        return None
    return 0


def limite(props, cat):
    if "30" in txt(props.get("zonas_30")):
        return 30  # a marcação de zona 30 é mais específica do que o campo de limite
    v = num(props.get("velocidade_max"), 0)
    if v > 0:
        return int(v)
    if cat == "A":
        return 120
    return 50


def comprimento(coords):
    s = 0.0
    for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
        dx = (x2 - x1) * math.cos(math.radians((y1 + y2) / 2)) * 111320.0
        dy = (y2 - y1) * 110540.0
        s += math.hypot(dx, dy)
    return s


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("rede", help="rede viária municipal (.shp ou .geojson)")
    args = ap.parse_args()

    registos = ler(args.rede)
    idx_no, nos = {}, []

    def no(pt, z):
        k = (round(pt[0], 5), round(pt[1], 5), int(num(z, 0)))
        if k not in idx_no:
            idx_no[k] = len(nos) // 2
            nos.extend([int(round(pt[0] * ESCALA)), int(round(pt[1] * ESCALA))])
        return idx_no[k]

    nomes, idx_nome = [], {}
    col = {k: [] for k in ("s", "e", "c", "d", "n", "vt", "vl", "lg", "z30", "g")}
    excl = semsent = 0
    for props, linhas in registos:
        classe = txt(props.get("classe"))
        if classe in EXCLUIR_CLASSE or txt(props.get("sentido")) in EXCLUIR_SENTIDO \
                or txt(props.get("situacao")).lower().startswith("proposta"):
            excl += 1
            continue
        d = sentido(props)
        if d is None:
            excl += 1
            continue
        if not txt(props.get("oneway")):
            semsent += 1
        coords = []
        for linha in linhas:
            for pt in linha:
                p = [float(pt[0]), float(pt[1])]
                if not coords or coords[-1] != p:
                    coords.append(p)
        if len(coords) < 2 or comprimento(coords) < 0.5:
            excl += 1
            continue
        cat = CATEGORIA.get(classe, "O")
        nome = txt(props.get("nome"))
        if nome not in idx_nome:
            idx_nome[nome] = len(nomes)
            nomes.append(nome)
        flat, px, py = [], 0, 0
        for x, y in coords:
            ix, iy = int(round(x * ESCALA)), int(round(y * ESCALA))
            flat.extend([ix - px, iy - py])
            px, py = ix, iy
        col["s"].append(no(coords[0], props.get("f_zlev")))
        col["e"].append(no(coords[-1], props.get("t_zlev")))
        col["c"].append(cat)
        col["d"].append(d)
        col["n"].append(idx_nome[nome])
        col["vt"].append(int(SPEED_BY_CLASSE.get(classe, DEFAULT_SPEED)))
        col["vl"].append(limite(props, cat))
        col["lg"].append(round(num(props.get("largura"), 0), 1))
        col["z30"].append(1 if "30" in txt(props.get("zonas_30")) else 0)
        col["g"].append(flat)

    saida = {
        "gerado": datetime.date.today().isoformat(),
        "escala": ESCALA,
        "atraso_cruzamento_s": INTERSECTION_DELAY_S,
        "nos": nos,
        "nomes": nomes,
        "segs": col,
        "contagem": {"entrada": len(registos), "trocos": len(col["s"]), "excluidos": excl,
                     "sem_sentido_tratados_duplo": semsent, "nos": len(nos) // 2},
    }
    os.makedirs(os.path.dirname(SAIDA), exist_ok=True)
    with open(SAIDA, "w", encoding="utf-8") as fh:
        json.dump(saida, fh, ensure_ascii=False, separators=(",", ":"))
    c = saida["contagem"]
    print(f"OK: {os.path.normpath(SAIDA)} — {c['trocos']} troços, {c['nos']} nós, "
          f"{c['excluidos']} excluídos, {c['sem_sentido_tratados_duplo']} sem sentido (tratados como duplo)")


if __name__ == "__main__":
    main()
