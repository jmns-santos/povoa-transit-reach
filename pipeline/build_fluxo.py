#!/usr/bin/env python3
"""
Gera data/road/fluxo.json: o modelo de tráfego da aba "Fluxo de Trânsito".

Entradas (todas locais; nada é descarregado):
  rede          ficheiro da rede viária municipal (.shp ou .geojson). Campos usados:
                nome, classe, oneway, sentido, situacao, acessibili, velocidade_max
                (ou "velocidade"), zonas_30, largura, pavimento, f_zlev, t_zlev.
  --edificado   implantação do edificado (polígonos) com número de pisos e uso
                (campos pisos_est, area_m2, uso). Dá a largura entre fachadas de
                cada rua e os empregos estimados de cada zona. Opcional.
  --terreno     modelo digital do terreno (raster, ex. o MDT do LiDAR). Dá a
                inclinação de cada troço. Opcional.
  --limite      limite do concelho (polígono). Serve para encontrar as portas de
                entrada e saída da rede. Opcional (sem ele usam-se as pontas soltas
                das vias principais).
  --npolicia    cópia local agregada dos números de polícia com as frações (CSV com x, y em
                PT-TM06, uso_np, utilizacao, tipologia, n). Dá os fogos, habitantes,
                automóveis e empregos de cada número de polícia, para a procura e a carga
                urbana de cada rua. Só se usam contagens por utilização e tipologia.
                Opcional.
  população     grelha dos Censos 2021 já guardada em data/tp/meta.json.

O ficheiro de saída leva só o que a página precisa: geometria simplificada dos
troços, atributos físicos derivados (largura, espaço lateral, inclinação,
pavimento), zonas com habitantes e empregos estimados, portas de entrada e a
matriz de viagens da hora de ponta da manhã. Não leva edifícios, moradas nem
outros campos da rede viária.

Tudo o que é suposição está no bloco PARAMETROS abaixo e é copiado para o JSON
(chave "parametros"), para a página o mostrar e para ser fácil recalibrar.

Uso:
    python3 build_fluxo.py <rede.shp> --edificado <edificado.gpkg> --terreno <mdt.tif> \
        --limite <concelho.gpkg>
"""
import argparse
import base64
import datetime
import json
import math
import os
from collections import defaultdict

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
SAIDA = os.path.join(HERE, "..", "data", "road", "fluxo.json")
META = os.path.join(HERE, "..", "data", "tp", "meta.json")
CRS_METRICO = 3763  # PT-TM06/ETRS89
ESCALA = 100000     # coordenadas de saída em 1e-5 graus (~1,1 m)

# ----------------------------------------------------------------------------------------------
# PARÂMETROS (suposições documentadas — rever quando houver contagens)
# ----------------------------------------------------------------------------------------------
PARAMETROS = {
    # categorias resumidas: A autoestrada, N nacional/regional, R ramal, M municipal,
    # L arruamento/caminho municipal, O rua local
    "categorias": {
        "A": ["A", "A (fora limite PV)"],
        "N": ["EN", "ER", "EN (fora limite PV)", "ER (fora limite PV)"],
        "R": ["Ramal EN13", "Ramal EM13"],
        "M": ["EM"],
        "L": ["CM", "ARR"],
        "O": ["OUT", "Outras Vias (fora limite PV)"],
    },
    # velocidade de circulação típica sem trânsito (km/h), antes do limite legal
    "vel_livre_tipo": {"A": 110, "N": 50, "R": 50, "M": 45, "L": 35, "O": 30},
    # largura da faixa de rodagem (m) quando o campo largura está vazio
    "largura_omissao": {"A": 7.5, "N": 7.0, "R": 6.0, "M": 6.5, "L": 5.5, "O": 5.0},
    # capacidade de base por via (veículos/hora/via), já com o efeito médio dos cruzamentos
    "cap_via": {"A": 1800, "N": 900, "R": 1100, "M": 800, "L": 650, "O": 450},
    # curva tempo-volume BPR por categoria: t = t0 * (1 + alfa * (v/c)^beta)
    "bpr": {"A": [0.15, 4], "N": [0.5, 4], "R": [0.5, 4], "M": [0.6, 4], "L": [0.7, 4], "O": [0.8, 4]},
    "atraso_cruzamento_s": 5,           # cada cruzamento atravessado (3+ troços), fora da autoestrada
    # procura (hora de ponta da manhã, 8h-9h, dia útil)
    # IMOB 2017 (AMP): 78,9% da população é móvel, 2,72 deslocações por pessoa móvel,
    # 67,6% em automóvel; 71% das deslocações ficam no município. Supõe-se 75% como
    # condutor e 10% das viagens do dia na hora de ponta.
    "viagens_auto_por_habitante_ponta": round(0.789 * 2.72 * 0.676 * 0.75 * 0.10, 4),
    "fracao_interna": 0.71,
    "empregos_por_m2": {"comercio": 1 / 35, "servicos": 1 / 25, "industria": 1 / 70,
                         "armazem": 1 / 150, "restauracao": 1 / 25},
    "atracao_por_habitante": 0.35,      # escolas, compras e serviços de proximidade
    "beta_gravitico_por_min": 0.10,      # f(t) = exp(-beta * minutos)
    # portas de entrada: veículos/hora por sentido na hora de ponta e parte que só atravessa
    # (A28: TMDA da ordem de 20 mil veículos perto da Póvoa -> ~1000/h por sentido na ponta;
    #  a A7 começa aqui e tem menos tráfego)
    "porta_volume": {"A": 1000, "N": 550, "M": 250, "L": 100},
    "porta_volume_nome": {"A7": 600, "ACESSO": 300},   # A7 começa aqui; ramais de nó cortados no limite
    "porta_atravessamento": {"A": 0.8, "N": 0.3, "M": 0.15, "L": 0.05},
    "porta_distancia_limite_m": 40,
    # números de polícia e frações (habitantes e automóveis por fogo; empregos por fração)
    "pessoas_por_tipologia": {"T0": 1.2, "T1": 1.6, "T2": 2.4, "T3": 2.9, "T4": 3.2, "T5": 3.5, "outra": 2.6},
    "moradia_sem_fracoes_tipologia": "T3",
    "automoveis_por_fogo_ocupado": 1.2,
    "empregos_por_fracao": {"comercio": 3, "servicos": 4, "escritorio": 4, "galeria": 8, "industria": 12, "armazem": 2},
    "npolicia_distancia_max_m": 60,      # número de polícia -> troço de rua mais próximo
    "zona_celulas": 3,                   # zonas = blocos de 3x3 células da grelha de população (~600 m)
    "zona_ligacoes": 8,                  # nós da rede a que cada zona se liga (no máximo)
    "zona_raio_m": 400,                  # ...dentro deste raio (os 3 mais próximos entram sempre)
    "velocidade_acesso_kmh": 20,         # da zona até à rua
    # passeios (DL 163/2006: corredor livre de 1,20 m, ou 1,50 m junto a vias principais)
    "passeio_livre_local_m": 1.2,
    "passeio_livre_principal_m": 1.5,
    "passeio_margem_m": 0.3,             # lancil, mobiliário, iluminação
    "frente_minima": 0.3,                # parte do troço com edifícios a menos de 35 m
    "inclinacao_moderada_pct": 5,
    "inclinacao_forte_pct": 8,
}

CAT = {c: k for k, lst in PARAMETROS["categorias"].items() for c in lst}
EXCLUIR_CLASSE = {"Via Proposta"}
PED_CLASSE = {"PED", "CIC"}
PED_ACESSO = {"PEDONAL", "PEDO_CICL"}
PAVIMENTO = {"BETUM": 0, "CUBO": 1, "CALÇADA": 1, "CALÇADA RACHAO": 1, "PEDRA CHÃO BETAO": 1,
             "TERRA": 2, "MADEIRA": 3}
# classes pedonais (código -> texto), as mesmas na página
PED_TXT = ["Sem avaliação", "Rua pedonal", "Só viária", "Sem frente edificada", "Boas condições",
           "Cumpre o mínimo", "Abaixo do mínimo", "Sem espaço para passeio"]


def txt(v):
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return ""
    return str(v).strip()


def num(v, omissao=0.0):
    try:
        f = float(v)
        return omissao if math.isnan(f) else f
    except (TypeError, ValueError):
        return omissao


def campo(props, *nomes):
    for n in nomes:
        if n in props:
            return props[n]
    return None


# ----------------------------------------------------------------------------------------------
def ler_rede(caminho):
    import geopandas as gpd
    g = gpd.read_file(caminho)
    g = g[~g.geometry.isna() & ~g.geometry.is_empty]
    if g.crs is None:
        raise SystemExit("A rede viária não tem sistema de coordenadas.")
    g = g.to_crs(CRS_METRICO)
    g = g.explode(index_parts=False).reset_index(drop=True)  # multipartes -> partes
    return g


def classificar(props):
    """'carro', 'peao' ou None."""
    classe = txt(props.get("classe"))
    if classe in EXCLUIR_CLASSE or txt(props.get("situacao")).lower().startswith("proposta"):
        return None
    sent, ow, ac = txt(props.get("sentido")), txt(props.get("oneway")).upper(), txt(props.get("acessibili")).upper()
    if classe in PED_CLASSE or ac in PED_ACESSO or sent == "Pedonal":
        return "peao"
    if ow == "N" or sent in ("SEM_TRANS", "Condicionado"):
        return None
    return "carro"


def sentido(props):
    ow = txt(props.get("oneway")).upper()
    return 1 if ow == "FT" else 2 if ow == "TF" else 0


def limite_vel(props, cat):
    if "30" in txt(props.get("zonas_30")):
        return 30  # a marcação de zona 30 é mais específica do que o campo de limite
    v = num(campo(props, "velocidade_max", "velocidade"), 0)
    if v > 0:
        return int(v)
    return 120 if cat == "A" else 50


# ----------------------------------------------------------------------------------------------
def reparar_topologia(geoms, props, modos, tol=2.5):
    """Liga as pontas soltas que ficaram a poucos metros da rede (erros de digitalização).

    Muitas saídas e ramais acabam a 1-3 m de outro troço, ou a meio dele sem vértice
    comum (junção em T). Sem isto a autoestrada e vários bairros ficam desligados do
    resto da rede e o modelo manda o trânsito por onde ele não passa.
    Regras: (1) ponta solta a menos de `tol` m de outro nó -> passa a esse nó;
    (2) senão, a menos de `tol` m do meio de outro troço -> esse troço é partido ali.
    Só se liga ao mesmo nível (f_zlev/t_zlev), para não juntar uma ponte à rua de baixo.
    """
    import shapely
    from shapely.geometry import LineString
    from shapely.ops import substring
    geoms = [shapely.force_2d(g) for g in geoms]
    carro = [i for i, m in enumerate(modos) if m == "carro"]
    def zl(i, fim):
        return int(num(props[i].get("t_zlev" if fim else "f_zlev"), 0))
    def chave(pt):
        return (round(pt[0] * 2) / 2, round(pt[1] * 2) / 2)
    cont = defaultdict(int)
    for i in carro:
        c = geoms[i].coords
        cont[chave(c[0])] += 1; cont[chave(c[-1])] += 1
    nos = np.array(list(cont.keys()))
    from scipy.spatial import cKDTree
    arv = cKDTree(nos)
    tree = shapely.STRtree([geoms[i] for i in carro])
    mover = {}            # (i, fim) -> novo ponto
    cortes = defaultdict(list)   # índice do troço -> distâncias de corte
    n_no = n_t = 0
    for i in carro:
        for fim in (0, 1):
            pt = geoms[i].coords[-1 if fim else 0]
            if cont[chave(pt)] != 1:
                continue
            d, j = arv.query(pt, k=2)
            alvo = None
            for dj, jj in zip(d, j):
                if 0.6 < dj < tol:
                    alvo = tuple(nos[jj]); break
            if alvo is not None:
                mover[(i, fim)] = alvo; n_no += 1
                continue
            P = shapely.Point(pt)
            melhor = None
            for k in tree.query(P, predicate="dwithin", distance=tol):
                j = carro[k]
                if j == i:
                    continue
                g = geoms[j]
                s = g.project(P)
                if s < 0.6 or s > g.length - 0.6:
                    continue
                if zl(i, fim) not in (zl(j, 0), zl(j, 1)):
                    continue
                dist = g.distance(P)
                if melhor is None or dist < melhor[0]:
                    melhor = (dist, j, s)
            if melhor:
                _, j, s = melhor
                q = geoms[j].interpolate(s)
                mover[(i, fim)] = (q.x, q.y)
                cortes[j].append(s); n_t += 1
    for (i, fim), q in mover.items():
        c = list(geoms[i].coords)
        if fim:
            c[-1] = q
        else:
            c[0] = q
        geoms[i] = LineString(c)
    novos_g, novos_p, novos_m = [], [], []
    for i, g in enumerate(geoms):
        if i in cortes:
            ds = sorted(set([0.0] + [round(s, 3) for s in cortes[i]] + [g.length]))
            for a, b in zip(ds, ds[1:]):
                if b - a > 0.3:
                    novos_g.append(substring(g, a, b)); novos_p.append(props[i]); novos_m.append(modos[i])
        else:
            novos_g.append(g); novos_p.append(props[i]); novos_m.append(modos[i])
    print(f"Topologia: {n_no} pontas ligadas a nós próximos, {n_t} junções em T (troços partidos).")
    return novos_g, novos_p, novos_m


def amostras(geoms, passo=12.0, margem=6.0):
    """Pontos ao longo de cada linha, com a normal à esquerda do sentido do desenho."""
    pts, idx, nrm, dist = [], [], [], []
    for i, g in enumerate(geoms):
        L = g.length
        if L < 2:
            continue
        ds = np.arange(margem, L - margem + 1e-6, passo) if L > 2 * margem + 1 else np.array([L / 2])
        for d in ds:
            p, a, c = g.interpolate(d), g.interpolate(max(d - 2, 0)), g.interpolate(min(d + 2, L))
            vx, vy = c.x - a.x, c.y - a.y
            n = math.hypot(vx, vy) or 1.0
            pts.append((p.x, p.y)); idx.append(i); nrm.append((-vy / n, vx / n)); dist.append(d)
    return np.array(pts), np.array(idx), np.array(nrm), np.array(dist)


def frentes(geoms, edificado_path, camada):
    """Distância do eixo à fachada mais próxima, de cada lado, e parte do troço com frente edificada."""
    import geopandas as gpd
    import shapely
    from shapely import STRtree
    b = gpd.read_file(edificado_path, layer=camada) if camada else gpd.read_file(edificado_path)
    b = b.to_crs(CRS_METRICO)
    bg = shapely.make_valid(b.geometry.values)
    tree = STRtree(bg)
    pts, idx, nrm, _ = amostras(geoms)
    P = shapely.points(pts)
    dentro = np.zeros(len(pts), bool)
    q = tree.query(P, predicate="within")
    dentro[q[0]] = True
    R = 35.0
    lados = {}
    for nome, s in (("esq", 1.0), ("dir", -1.0)):
        fim = pts + s * R * nrm
        raios = shapely.linestrings(np.stack([pts, fim], 1))
        pi, bj = tree.query(raios, predicate="intersects")
        d = shapely.distance(P[pi], shapely.intersection(raios[pi], bg[bj]))
        dist = np.full(len(pts), np.inf)
        np.minimum.at(dist, pi, d)
        dist[dentro] = np.nan
        lados[nome] = dist
    out = {}
    for i in np.unique(idx):
        m = idx == i
        r = {}
        for nome in ("esq", "dir"):
            v = lados[nome][m]
            v = v[~np.isnan(v)]
            fin = v[np.isfinite(v)]
            r[nome] = (float(np.median(fin)) if len(fin) else None, (len(fin) / len(v)) if len(v) else 0.0)
        out[int(i)] = r
    return out, b


def inclinacoes(geoms, zlev, terreno_path):
    """Inclinação média (|dz|/L) e do pior trecho de ~20 m, em %. Ignora pontes e viadutos (zlev != 0)."""
    import rasterio
    pts, idx, _, dist = amostras(geoms, passo=10.0, margem=3.0)
    with rasterio.open(terreno_path) as src:
        z = np.array([v[0] for v in src.sample(pts)], dtype=float)
        if src.nodata is not None:
            z[z == src.nodata] = np.nan
    z[(z < -50) | (z > 2000)] = np.nan
    out = {}
    for i in np.unique(idx):
        if zlev[i]:
            continue
        m = idx == i
        zi, di = z[m], dist[m]
        ok = ~np.isnan(zi)
        if ok.sum() < 2 or ok.mean() < 0.6:
            continue
        zi, di = zi[ok], di[ok]
        if len(zi) >= 3:  # mediana móvel de 3 para tirar picos
            zi = np.array([np.median(zi[max(0, k - 1):k + 2]) for k in range(len(zi))])
        media = abs(zi[-1] - zi[0]) / max(di[-1] - di[0], 1) * 100
        locais = [abs(zi[k + 2] - zi[k]) / max(di[k + 2] - di[k], 1) * 100 for k in range(len(zi) - 2)]
        pior = float(np.percentile(locais, 90)) if locais else media
        out[int(i)] = (round(min(media, 40), 1), round(min(max(pior, media), 40), 1))
    return out


def classe_pedonal(cat, modo, w, fr, principal):
    P = PARAMETROS
    if modo == "peao":
        return 1
    if cat in ("A", "R"):
        return 2
    if fr is None:
        return 0
    lados = []
    for nome in ("esq", "dir"):
        d, f = fr[nome]
        if d is not None and f >= P["frente_minima"]:
            lados.append(d - w / 2)
    if not lados:
        return 3
    s = min(lados)
    nec = (P["passeio_livre_principal_m"] if principal else P["passeio_livre_local_m"]) + P["passeio_margem_m"]
    if s >= nec + 1.0:
        return 4
    if s >= nec:
        return 5
    if s >= 0.8:
        return 6
    return 7


# ----------------------------------------------------------------------------------------------
def grelha_populacao():
    with open(META, encoding="utf-8") as fh:
        m = json.load(fh)
    if not m.get("has_population"):
        raise SystemExit("data/tp/meta.json não tem população (correr importar_censos2021.py).")
    pop = np.frombuffer(base64.b64decode(m["pop"]), dtype=np.uint16).astype(float)
    return m["box"], m["dlat"], m["dlon"], m["rows"], m["cols"], pop


def empregos_edificado(b):
    """Empregos estimados por edifício: área bruta (implantação x pisos) x densidade do uso."""
    E = PARAMETROS["empregos_por_m2"]
    if "uso" not in b or "area_m2" not in b:
        return np.zeros(len(b))
    ab = b["area_m2"].fillna(0).values * (b["pisos_est"].fillna(1).clip(lower=1).values if "pisos_est" in b else 1)
    u = b["uso"].fillna("").str.lower().str.normalize("NFKD").str.encode("ascii", "ignore").str.decode("ascii")
    f = np.zeros(len(b))
    for chave, k in (("comercio", "comercio"), ("servic", "servicos"), ("industr", "industria"),
                     ("armaz", "armazem"), ("restaura", "restauracao")):
        f = np.where((f == 0) & u.str.contains(chave).values, E[k], f)
    return ab * f


def ler_npolicia(caminho):
    """Lê a cópia agregada (uma linha por número de polícia, utilização e tipologia)."""
    import csv
    import unicodedata
    P = PARAMETROS
    def norm(s):
        return unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower().strip()
    pts = {}
    with open(caminho, encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            k = (float(r["x"]), float(r["y"]))
            d = pts.setdefault(k, {"fog": 0, "pes": 0.0, "emp": 0.0, "uso": norm(r["uso_np"])})
            n = int(float(r["n"] or 0))
            u, tp = norm(r["utilizacao"]), (r["tipologia"] or "").strip().upper()
            if n <= 0 or "totaliz" in u or "TOTALIZ" in tp:
                continue
            if "habita" in u:
                d["fog"] += n
                d["pes"] += n * P["pessoas_por_tipologia"].get(tp[:2] if tp[:2] in P["pessoas_por_tipologia"] else "outra",
                                                              P["pessoas_por_tipologia"]["outra"])
            else:
                E = P["empregos_por_fracao"]
                for chave, nome in (("galeria", "galeria"), ("escrit", "escritorio"), ("comerc", "comercio"),
                                    ("servic", "servicos"), ("industr", "industria"), ("armaz", "armazem")):
                    if chave in u:
                        d["emp"] += n * E[nome]
                        break
    for d in pts.values():  # moradia sem frações registadas
        if d["fog"] == 0 and d["emp"] == 0 and "habita" in d["uso"]:
            d["fog"] = 1; d["pes"] = P["pessoas_por_tipologia"][P["moradia_sem_fracoes_tipologia"]]
    xy = np.array(list(pts.keys()))
    v = list(pts.values())
    return xy, np.array([d["fog"] for d in v], float), np.array([d["pes"] for d in v]), np.array([d["emp"] for d in v])


def dijkstra_multi(n, arestas, fontes):
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import dijkstra
    a, b, w = zip(*arestas)
    M = csr_matrix((w, (a, b)), shape=(n, n))
    return dijkstra(M, directed=True, indices=fontes)


# ----------------------------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("rede")
    ap.add_argument("--edificado")
    ap.add_argument("--camada-edificado")
    ap.add_argument("--terreno")
    ap.add_argument("--limite")
    ap.add_argument("--camada-limite")
    ap.add_argument("--npolicia")
    args = ap.parse_args()
    P = PARAMETROS
    import geopandas as gpd
    from shapely.geometry import Point
    from scipy.spatial import cKDTree

    rede = ler_rede(args.rede)
    props = rede.drop(columns="geometry").to_dict("records")
    modos = [classificar(p) for p in props]
    sel = [i for i, m in enumerate(modos) if m]
    rede = rede.iloc[sel].reset_index(drop=True)
    props = [props[i] for i in sel]
    modos = [modos[i] for i in sel]
    g2, props, modos = reparar_topologia(list(rede.geometry.values), props, modos)
    rede = gpd.GeoDataFrame(geometry=g2, crs=CRS_METRICO)
    geoms = rede.geometry.values
    print(f"Rede: {len(rede)} troços ({modos.count('carro')} de automóvel, {modos.count('peao')} pedonais).")

    fr, b = {}, None
    if args.edificado:
        fr, b = frentes(geoms, args.edificado, args.camada_edificado)
        print(f"Frentes edificadas: {len(fr)} troços com amostras.")
    zl = [int(num(p.get("f_zlev"), 0) != 0 or num(p.get("t_zlev"), 0) != 0) for p in props]
    inc = inclinacoes(geoms, zl, args.terreno) if args.terreno else {}
    if args.terreno:
        print(f"Inclinação: {len(inc)} troços com terreno.")

    wgs = rede.to_crs(4326).geometry.values

    # --- nós (só troços de automóvel)
    idx_no, nos_xy, nos_m = {}, [], []
    # pontas soltas no mesmo sítio mas com nível (zlev) diferente são o mesmo nó: uma ponte
    # verdadeira tem a rua de cima a continuar, não a acabar ali
    cnt_xyz = defaultdict(int)
    for gm_, p_, m_ in zip(geoms, props, modos):
        if m_ == "carro":
            c_ = list(gm_.coords)
            cnt_xyz[(round(c_[0][0] * 2) / 2, round(c_[0][1] * 2) / 2, int(num(p_.get("f_zlev"), 0)))] += 1
            cnt_xyz[(round(c_[-1][0] * 2) / 2, round(c_[-1][1] * 2) / 2, int(num(p_.get("t_zlev"), 0)))] += 1
    niveis = defaultdict(dict)
    for (x_, y_, z_), c_ in cnt_xyz.items():
        niveis[(x_, y_)][z_] = c_

    def no(pm, pw, z):
        xy_ = (round(pm[0] * 2) / 2, round(pm[1] * 2) / 2)
        z_ = int(num(z, 0))
        nv = niveis.get(xy_, {})
        if nv.get(z_, 0) == 1 and len(nv) > 1:
            z_ = max(nv, key=lambda q: (nv[q], -abs(q)))
        k = (xy_[0], xy_[1], z_)
        if k not in idx_no:
            idx_no[k] = len(nos_xy)
            nos_xy.append((int(round(pw[0] * ESCALA)), int(round(pw[1] * ESCALA))))
            nos_m.append(pm)
        return idx_no[k]

    nomes, idx_nome = [], {}
    S = defaultdict(list)
    comp = []
    for i, (p, m) in enumerate(zip(props, modos)):
        gm, gw = geoms[i], wgs[i]
        cm, cw = list(gm.coords), list(gw.coords)
        classe = txt(p.get("classe"))
        cat = CAT.get(classe, "O")
        nome = txt(p.get("nome"))
        if nome not in idx_nome:
            idx_nome[nome] = len(nomes); nomes.append(nome)
        larg = num(p.get("largura"), 0)
        w = larg if larg >= 2 else P["largura_omissao"][cat]
        ped = classe_pedonal(cat, m, w, fr.get(i), cat in ("N", "M", "R"))
        flat, px, py = [], 0, 0
        for x, y in cw:
            ix, iy = int(round(x * ESCALA)), int(round(y * ESCALA))
            flat.extend([ix - px, iy - py]); px, py = ix, iy
        if m == "carro":
            s = no(cm[0][:2], cw[0], p.get("f_zlev")); e = no(cm[-1][:2], cw[-1], p.get("t_zlev"))
        else:
            s = e = -1
        f = fr.get(i)
        de = f["esq"][0] if f and f["esq"][1] >= P["frente_minima"] else None
        dd = f["dir"][0] if f and f["dir"][1] >= P["frente_minima"] else None
        ic = inc.get(i)
        S["s"].append(s); S["e"].append(e)
        S["c"].append(cat); S["k"].append(1 if m == "carro" else 0)
        S["d"].append(sentido(p) if m == "carro" else 0)
        S["n"].append(idx_nome[nome])
        S["vl"].append(limite_vel(p, cat))
        S["z30"].append(1 if "30" in txt(p.get("zonas_30")) else 0)
        S["w"].append(round(w, 1)); S["we"].append(0 if larg >= 2 else 1)
        S["fe"].append(round(de, 1) if de is not None else -1)
        S["fd"].append(round(dd, 1) if dd is not None else -1)
        S["i"].append(ic[0] if ic else -1); S["im"].append(ic[1] if ic else -1)
        S["pv"].append(PAVIMENTO.get(txt(p.get("pavimento")).upper(), 0))
        S["pd"].append(ped)
        S["g"].append(flat)
        comp.append(gm.length)
    N = len(nos_xy)
    nos_m = np.array(nos_m)

    # avenidas com separador: dois sentidos únicos com o mesmo nome, paralelos e em sentidos
    # opostos, a menos de 35 m. Sem largura medida, cada faixa fica com 7 m (duas vias).
    import shapely
    unicos = [k for k in range(len(S["s"])) if S["k"][k] and S["d"][k] in (1, 2) and S["we"][k]]
    arv_u = shapely.STRtree([geoms[k] for k in unicos])
    separador = 0
    for a_, k in enumerate(unicos):
        g = geoms[k]
        meio = g.interpolate(0.5, normalized=True)
        dir_k = np.subtract(g.coords[-1][:2], g.coords[0][:2]) * (1 if S["d"][k] == 1 else -1)
        for b_ in arv_u.query(meio, predicate="dwithin", distance=35):
            j = unicos[b_]
            if j == k or S["n"][j] != S["n"][k]:
                continue
            gj = geoms[j]
            dir_j = np.subtract(gj.coords[-1][:2], gj.coords[0][:2]) * (1 if S["d"][j] == 1 else -1)
            if np.dot(dir_k, dir_j) < 0 and gj.distance(meio) > 4:
                S["w"][k] = max(S["w"][k], 7.0); separador += 1
                break
    print(f"Avenidas com separador (faixas paralelas): {separador} troços passam a 7 m por faixa.")

    # --- sentidos únicos impossíveis: sem entrada no início e sem saída no fim (sentido trocado nos dados)
    S["dc"] = [0] * len(S["s"])
    ligs = np.zeros(N, int)
    for k in range(len(S["s"])):
        if S["k"][k]:
            ligs[S["s"][k]] += 1; ligs[S["e"][k]] += 1
    def graus():
        ent, sai = np.zeros(N, int), np.zeros(N, int)
        for k in range(len(S["s"])):
            if not S["k"][k]:
                continue
            a_, z_, d_ = S["s"][k], S["e"][k], S["d"][k]
            if d_ in (0, 1):
                sai[a_] += 1; ent[z_] += 1
            if d_ in (0, 2):
                sai[z_] += 1; ent[a_] += 1
        return ent, sai
    # um nó ligado à rede (2+ troços) de onde não se pode sair, ou onde não se pode entrar, é
    # impossível: um dos sentidos únicos que lá chegam está trocado. Inverte-se o que vem de
    # um nó com outra saída (ou vai para um nó com outra entrada), para não criar outro beco.
    invertidos = 0
    nome_k = lambda k: nomes[S["n"][k]]  # noqa: E731
    for _ in range(4):
        ent, sai = graus()
        mudou = False
        for n in range(N):
            if ligs[n] < 2 or (sai[n] > 0 and ent[n] > 0):
                continue
            melhor = None
            for k in range(len(S["s"])):
                d_ = S["d"][k]
                if not S["k"][k] or d_ == 0 or n not in (S["s"][k], S["e"][k]):
                    continue
                ini, fim = (S["s"][k], S["e"][k]) if d_ == 1 else (S["e"][k], S["s"][k])
                if sai[n] == 0 and fim == n and sai[ini] >= 2:
                    folga = sai[ini]
                elif ent[n] == 0 and ini == n and ent[fim] >= 2:
                    folga = ent[fim]
                else:
                    continue
                if melhor is None or folga > melhor[0]:
                    melhor = (folga, k)
            if melhor:
                k = melhor[1]
                S["d"][k] = 3 - S["d"][k]; S["dc"][k] = 1; invertidos += 1; mudou = True
                ent, sai = graus()
                print(f"  sentido invertido: {nome_k(k)} (troço {k})")
        if not mudou:
            break
    # autoestrada: um troço que chega de frente a outro troço da mesma via E parte de onde
    # outro também parte está desenhado ao contrário (uma faixa não converge consigo própria)
    def ini_fim(k):
        return (S["s"][k], S["e"][k]) if S["d"][k] == 1 else (S["e"][k], S["s"][k])
    autoest = [k for k in range(len(S["s"])) if S["k"][k] and S["c"][k] == "A" and S["d"][k] in (1, 2)]
    for k in autoest:
        ini, fim = ini_fim(k)
        nm = S["n"][k]
        chega = sum(1 for j in autoest if j != k and S["n"][j] == nm and ini_fim(j)[1] == fim)
        parte = sum(1 for j in autoest if j != k and S["n"][j] == nm and ini_fim(j)[0] == ini)
        if chega and parte:
            S["d"][k] = 3 - S["d"][k]; S["dc"][k] = 1; invertidos += 1
            print(f"  sentido invertido: {nome_k(k)} (troço {k}, faixa de autoestrada)")
    print(f"Sentidos únicos invertidos por serem impossíveis (sem entrada nem saída): {invertidos}")

    # --- grafo de tempos sem trânsito (a mesma regra da página)
    grau = np.zeros(N, int)
    cat_no = defaultdict(set)
    for k in range(len(S["s"])):
        if S["k"][k]:
            for n in (S["s"][k], S["e"][k]):
                grau[n] += 1; cat_no[n].add(S["c"][k])
    arestas = []
    for k in range(len(S["s"])):
        if not S["k"][k]:
            continue
        cat = S["c"][k]
        v = min(P["vel_livre_tipo"][cat], 0.9 * S["vl"][k])
        t = comp[k] / (v / 3.6)
        d, a, z = S["d"][k], S["s"][k], S["e"][k]
        atraso = lambda n: P["atraso_cruzamento_s"] if cat != "A" and grau[n] >= 3 else 0  # noqa: E731
        if d in (0, 1):
            arestas.append((a, z, t + atraso(z)))
        if d in (0, 2):
            arestas.append((z, a, t + atraso(a)))
    saida_de, entrada_em = defaultdict(set), defaultdict(set)
    for a, z, _ in arestas:
        saida_de[a].add(z); entrada_em[z].add(a)

    # --- zonas: blocos da grelha de população + empregos estimados do edificado
    box, dlat, dlon, rows, cols, pop = grelha_populacao()
    Z = P["zona_celulas"]
    zr, zc = math.ceil(rows / Z), math.ceil(cols / Z)
    zpop, zemp = np.zeros(zr * zc), np.zeros(zr * zc)
    zx, zy, zw = np.zeros(zr * zc), np.zeros(zr * zc), np.zeros(zr * zc)
    for r_ in range(rows):
        for c_ in range(cols):
            v = pop[r_ * cols + c_]
            if v <= 0:
                continue
            k = (r_ // Z) * zc + (c_ // Z)
            lat, lon = box[0] + (r_ + 0.5) * dlat, box[1] + (c_ + 0.5) * dlon
            zpop[k] += v; zx[k] += lon * v; zy[k] += lat * v; zw[k] += v
    if b is not None:
        emp = empregos_edificado(b)
        cen = b.geometry.centroid.to_crs(4326)
        for e_, pt in zip(emp, cen):
            if e_ <= 0 or pt is None or pt.is_empty:
                continue
            r_, c_ = int((pt.y - box[0]) / dlat), int((pt.x - box[1]) / dlon)
            if 0 <= r_ < rows and 0 <= c_ < cols:
                k = (r_ // Z) * zc + (c_ // Z)
                zemp[k] += e_; zx[k] += pt.x * e_; zy[k] += pt.y * e_; zw[k] += e_
    zpop_np, zemp_np = np.zeros(zr * zc), np.zeros(zr * zc)
    ocup = None
    if args.npolicia:
        import shapely
        xy, fog, pes, empn = ler_npolicia(args.npolicia)
        ocup = float(pop.sum() / max(pes.sum(), 1))   # fogos vagos e de uso sazonal: acerta ao total dos Censos
        ll = gpd.GeoSeries(gpd.points_from_xy(xy[:, 0], xy[:, 1]), crs=CRS_METRICO).to_crs(4326)
        for (lon, lat), p_, e_ in zip(np.c_[ll.x, ll.y], pes * ocup, empn):
            r_, c_ = int((lat - box[0]) / dlat), int((lon - box[1]) / dlon)
            if 0 <= r_ < rows and 0 <= c_ < cols:
                k = (r_ // Z) * zc + (c_ // Z)
                zpop_np[k] += p_; zemp_np[k] += e_
                if zpop[k] == 0 and zemp[k] == 0:
                    zx[k] += lon * (p_ + e_); zy[k] += lat * (p_ + e_); zw[k] += p_ + e_
        # carga urbana de cada troço: o número de polícia conta para a rua mais próxima
        carro_idx = [k for k in range(len(S["s"])) if S["k"][k]]
        arv_r = shapely.STRtree([geoms[k] for k in carro_idx])
        Pp = shapely.points(xy)
        ii, jj = arv_r.query_nearest(Pp, max_distance=P["npolicia_distancia_max_m"], return_distance=False, all_matches=False)
        for nome in ("hab", "fog", "car", "emp"):
            S[nome] = [0.0] * len(S["s"])
        for a_, b_ in zip(ii, jj):
            k = carro_idx[b_]
            S["fog"][k] += fog[a_]; S["hab"][k] += pes[a_] * ocup; S["emp"][k] += empn[a_]
            S["car"][k] += fog[a_] * min(ocup, 1) * P["automoveis_por_fogo_ocupado"]
        for nome in ("hab", "fog", "car", "emp"):
            S[nome] = [round(x) for x in S[nome]]
        print(f"Números de polícia: {len(xy)} | fogos {fog.sum():.0f} | habitantes (x{ocup:.2f} ocupação) {pes.sum() * ocup:.0f} | "
              f"empregos {empn.sum():.0f} | ligados a uma rua {len(ii)}")
    cand = [n for n in range(N) if saida_de[n] and entrada_em[n] and (cat_no[n] - {"A", "R"})]
    cand_m = nos_m[cand]
    arv = cKDTree(cand_m)
    zonas = []
    for k in range(zr * zc):
        if zpop[k] + zemp[k] + zpop_np[k] + zemp_np[k] < 5 or zw[k] <= 0:
            continue
        lon, lat = zx[k] / zw[k], zy[k] / zw[k]
        pm = gpd.GeoSeries([Point(lon, lat)], crs=4326).to_crs(CRS_METRICO).iloc[0]
        # liga a vários nós da zona (até zona_ligacoes, num raio de zona_raio_m; pelo menos os 3 mais
        # próximos), para as viagens entrarem na rede por várias ruas e não todas pela mesma
        dist, ii = arv.query([pm.x, pm.y], k=P["zona_ligacoes"])
        ligs = [[int(cand[j]), int(round(float(d)))] for n_, (d, j) in enumerate(zip(np.atleast_1d(dist), np.atleast_1d(ii)))
                if d < 1500 and (n_ < 3 or d < P["zona_raio_m"])]
        if ligs:
            z_ = {"x": int(round(lon * ESCALA)), "y": int(round(lat * ESCALA)), "pop": int(round(zpop[k])),
                  "emp": int(round(zemp[k])), "lig": ligs}
            if args.npolicia:
                z_["pop_censos"], z_["emp_edif"] = z_["pop"], z_["emp"]
                z_["pop"], z_["emp"] = int(round(zpop_np[k])), int(round(zemp_np[k]))
            zonas.append(z_)
    print(f"Zonas: {len(zonas)} | habitantes {sum(z['pop'] for z in zonas)} | empregos estimados {sum(z['emp'] for z in zonas)}")

    # --- portas de entrada e saída: pontas da rede no limite do concelho (ou fora dele)
    lim = fronteira = None
    if args.limite:
        lim = gpd.read_file(args.limite, layer=args.camada_limite) if args.camada_limite else gpd.read_file(args.limite)
        lim = lim.to_crs(CRS_METRICO).union_all()
        fronteira = lim.boundary
    pontas = []
    for n in range(N):
        if grau[n] != 1 or not (saida_de[n] | entrada_em[n]):
            continue
        cat = sorted(cat_no[n], key=lambda c: "ANRMLO".index(c))[0]
        if cat not in ("A", "N", "M", "L"):
            continue   # ruas locais que acabam no limite (praias, caminhos) não são portas
        pm = Point(*nos_m[n])
        if lim is not None and lim.contains(pm) and fronteira.distance(pm) > P["porta_distancia_limite_m"]:
            continue
        pontas.append((n, cat))
    nome_no = {}
    for k in range(len(S["s"])):
        if S["k"][k]:
            for n in (S["s"][k], S["e"][k]):
                nome_no.setdefault(n, nomes[S["n"][k]])
    portas, usadas = [], set()
    for n, cat in sorted(pontas, key=lambda t: "ANRMLO".index(t[1])):
        if n in usadas:
            continue
        grupo = [m for m, c in pontas if m not in usadas and c == cat and np.hypot(*(nos_m[m] - nos_m[n])) < 300]
        usadas.update(grupo)
        ent = [m for m in grupo if saida_de[m]]
        sai = [m for m in grupo if entrada_em[m]]
        if ent or sai:
            nome = nome_no.get(n, "")
            vol = next((v for k, v in P["porta_volume_nome"].items() if nome.upper().startswith(k)), P["porta_volume"][cat])
            portas.append({"cat": cat, "ent": ent, "sai": sai, "vol": vol, "nome": nome})
    print("Portas: " + ", ".join(f"{c} {sum(1 for p in portas if p['cat'] == c)}" for c in "ANRMLO"))

    # --- matriz de viagens da ponta da manhã (modelo gravítico com tempos sem trânsito)
    nz, ng = len(zonas), len(portas)
    fontes_nos = sorted({l[0] for z in zonas for l in z["lig"]} | {m for p in portas for m in p["ent"]})
    D = dijkstra_multi(N, arestas, fontes_nos)
    pos = {n: i for i, n in enumerate(fontes_nos)}
    vac = P["velocidade_acesso_kmh"] / 3.6
    cents = zonas + portas
    tempo = np.full((nz + ng, nz + ng), np.inf)
    for o, z in enumerate(cents):
        if "lig" in z:
            tv = np.min(np.stack([D[pos[n]] + d / vac for n, d in z["lig"]]), axis=0)
        elif z["ent"]:
            tv = np.min(np.stack([D[pos[n]] for n in z["ent"]]), axis=0)
        else:
            continue
        for d, w in enumerate(cents):
            if d == o:
                continue
            if "lig" in w:
                tempo[o, d] = min(tv[n] + dd / vac for n, dd in w["lig"])
            elif w["sai"]:
                tempo[o, d] = min(tv[n] for n in w["sai"])
    f = np.exp(-P["beta_gravitico_por_min"] * np.where(np.isfinite(tempo), tempo, 0) / 60.0)
    f[~np.isfinite(tempo)] = 0
    vol_sai = np.array([p["vol"] if p["sai"] else 0 for p in portas], float)
    g = P["viagens_auto_por_habitante_ponta"]

    def matriz(chave_pop, chave_emp):
        atr = np.array([z[chave_emp] + P["atracao_por_habitante"] * z[chave_pop] for z in zonas], float)
        T = np.zeros((nz + ng, nz + ng))
        for o, z in enumerate(zonas):
            prod = z[chave_pop] * g
            w_int = atr * f[o, :nz]; w_int[o] = 0  # as viagens dentro da própria zona não usam a rede principal
            w_ext = vol_sai * f[o, nz:]
            if w_int.sum() > 0:
                T[o, :nz] += prod * P["fracao_interna"] * w_int / w_int.sum()
            if w_ext.sum() > 0:
                T[o, nz:] += prod * (1 - P["fracao_interna"]) * w_ext / w_ext.sum()
        for gi, p in enumerate(portas):
            if not p["ent"]:
                continue
            o = nz + gi
            tau = P["porta_atravessamento"][p["cat"]]
            w_th = vol_sai * f[o, nz:]; w_th[gi] = 0
            w_in = atr * f[o, :nz]
            if w_th.sum() > 0:
                T[o, nz:] += p["vol"] * tau * w_th / w_th.sum()
            if w_in.sum() > 0:
                T[o, :nz] += p["vol"] * (1 - tau) * w_in / w_in.sum()
        total = float(T.sum())
        od_o, od_d, od_v = [], [], []
        for o in range(nz + ng):
            row = T[o]
            m = row >= 0.05
            if not m.any():
                continue
            esc = row.sum() / row[m].sum()  # mantém o total da linha
            for d in np.nonzero(m)[0]:
                od_o.append(o); od_d.append(int(d)); od_v.append(round(float(row[d] * esc), 2))
        ok = np.isfinite(tempo) & (T > 0)
        tm = float((T[ok] * tempo[ok]).sum() / max(T[ok].sum(), 1) / 60)
        return {"o": od_o, "d": od_d, "v": od_v, "total": round(total, 1)}, tm

    od, tm = matriz("pop", "emp")
    od_censos = matriz("pop_censos", "emp_edif")[0] if args.npolicia else None
    total = od["total"]
    print(f"Viagens na ponta da manhã: {total:.0f} veíc./h | pares OD: {len(od['v'])} | tempo médio sem trânsito {tm:.1f} min"
          + (f" | com os Censos: {od_censos['total']:.0f}" if od_censos else ""))

    saida = {
        "versao": 3,
        "gerado": datetime.date.today().isoformat(),
        "escala": ESCALA,
        "parametros": PARAMETROS,
        "pedonal_classes": PED_TXT,
        "nos": [v for xy in nos_xy for v in xy],
        "nomes": nomes,
        "segs": dict(S),
        "zonas": zonas,
        "portas": portas,
        "od": od,
        "od_censos": od_censos,
        "ocupacao_fogos": round(ocup, 3) if ocup else None,
        "fontes": {
            "rede": "rede viária municipal",
            "edificado": "implantação do edificado com pisos e uso" if args.edificado else None,
            "terreno": "modelo digital do terreno (LiDAR)" if args.terreno else None,
            "populacao": "Censos 2021 (BGRI), grelha de data/tp/meta.json",
            "npolicia": "números de polícia e frações (fogos por tipologia, frações não habitacionais)" if args.npolicia else None,
            "procura": "IMOB 2017 (AMP), INE",
        },
        "contagem": {"trocos": len(S["s"]), "carro": int(sum(S["k"])), "nos": N, "zonas": nz, "portas": ng,
                     "com_frente": int(sum(1 for x in S["pd"] if x >= 4)),
                     "com_inclinacao": int(sum(1 for x in S["i"] if x >= 0)),
                     "largura_estimada": int(sum(S["we"]))},
    }
    os.makedirs(os.path.dirname(SAIDA), exist_ok=True)
    with open(SAIDA, "w", encoding="utf-8") as fh:
        json.dump(saida, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"OK: {os.path.normpath(SAIDA)} ({os.path.getsize(SAIDA) / 1e6:.2f} MB)")


if __name__ == "__main__":
    main()
