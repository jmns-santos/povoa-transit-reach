/* Motor de afetação de tráfego da aba "Fluxo de Trânsito".
 *
 * Equilíbrio de utilizador (Wardrop) pelo algoritmo de Frank-Wolfe: cada condutor escolhe
 * o caminho mais rápido, e o tempo de cada troço cresce com o trânsito segundo a curva BPR
 *   t = t_livre * (1 + alfa * (v / c)^beta) + atraso fixo de cruzamento.
 * Quando se fecha uma rua, inverte um sentido ou se baixa um limite, o trânsito redistribui-se
 * até nenhum condutor ganhar tempo a mudar de caminho.
 *
 * Corre como Web Worker (mensagem {tipo:"afetar", ...}) ou diretamente (FluxoMotor.afetar),
 * e também em Node para testes (module.exports).
 */
"use strict";
(function (raiz) {
  function construir(rede, procura) {
    // rede: { N, from[], to[], ativo[], tLivre[], tFixo[], cap[], alfa[], beta[] } por troço dirigido
    // procura: { cent: [{ tipo:"z", lig:[[no, tAcesso]...] } | { tipo:"p", ent:[], sai:[] }], o[], d[], v[] }
    const N = rede.N, C = procura.cent.length, NL = rede.from.length;
    const NT = N + 2 * C;                       // nós reais + fonte e sumidouro de cada centróide
    const lf = [], lt = [], lt0 = [], lfix = [], lcap = [], la = [], lb = [], lreal = [];
    for (let k = 0; k < NL; k++) {
      if (!rede.ativo[k]) continue;
      lf.push(rede.from[k]); lt.push(rede.to[k]); lt0.push(rede.tLivre[k]); lfix.push(rede.tFixo[k]);
      lcap.push(rede.cap[k]); la.push(rede.alfa[k]); lb.push(rede.beta[k]); lreal.push(k);
    }
    for (let c = 0; c < C; c++) {
      const fonte = N + 2 * c, sumid = N + 2 * c + 1, z = procura.cent[c];
      const ligar = (a, b, t) => { lf.push(a); lt.push(b); lt0.push(t); lfix.push(0); lcap.push(1e9); la.push(0); lb.push(1); lreal.push(-1); };
      if (z.tipo === "z") for (const [n, t] of z.lig) { ligar(fonte, n, t); ligar(n, sumid, t); }
      else { for (const n of z.ent) ligar(fonte, n, 0); for (const n of z.sai) ligar(n, sumid, 0); }
    }
    const L = lf.length;
    // lista de adjacência (CSR)
    const inicio = new Int32Array(NT + 1);
    for (let k = 0; k < L; k++) inicio[lf[k] + 1]++;
    for (let i = 0; i < NT; i++) inicio[i + 1] += inicio[i];
    const adj = new Int32Array(L), pos = inicio.slice(0, NT);
    for (let k = 0; k < L; k++) adj[pos[lf[k]]++] = k;
    // procura por origem
    const porOrigem = Array.from({ length: C }, () => ({ d: [], v: [] }));
    let total = 0;
    for (let i = 0; i < procura.o.length; i++) {
      const v = procura.v[i];
      if (v <= 0) continue;
      porOrigem[procura.o[i]].d.push(procura.d[i]); porOrigem[procura.o[i]].v.push(v); total += v;
    }
    return { N, C, NT, L, from: Int32Array.from(lf), to: Int32Array.from(lt), t0: Float64Array.from(lt0),
      tfix: Float64Array.from(lfix), cap: Float64Array.from(lcap), alfa: Float64Array.from(la), beta: Float64Array.from(lb),
      real: Int32Array.from(lreal), inicio, adj, porOrigem, total, NL };
  }

  function custo(G, x, t) {
    for (let k = 0; k < G.L; k++) {
      const r = x[k] / G.cap[k];
      t[k] = G.t0[k] * (1 + G.alfa[k] * Math.pow(r, G.beta[k])) + G.tfix[k];
    }
  }

  // tudo-ou-nada: cada par origem-destino vai todo pelo caminho mais rápido com os tempos t
  function tudoOuNada(G, t, y, guardarCusto) {
    y.fill(0);
    const NT = G.NT, dist = new Float64Array(NT), pred = new Int32Array(NT), ordem = new Int32Array(NT);
    const carga = new Float64Array(NT), visto = new Uint8Array(NT);
    const hk = new Float64Array(G.L + NT), hv = new Int32Array(G.L + NT);
    let semCaminho = 0, somaCusto = 0;
    for (let c = 0; c < G.C; c++) {
      const P = G.porOrigem[c];
      if (!P.d.length) continue;
      const src = G.N + 2 * c;
      dist.fill(Infinity); visto.fill(0);
      dist[src] = 0; pred[src] = -1;
      let hn = 0, no = 0;
      hk[0] = 0; hv[0] = src; hn = 1;
      while (hn > 0) {
        const u = hv[0], du = hk[0];
        hn--;
        if (hn > 0) {
          const k = hk[hn], v = hv[hn]; let i = 0;
          for (;;) { let ch = 2 * i + 1; if (ch >= hn) break; if (ch + 1 < hn && hk[ch + 1] < hk[ch]) ch++; if (hk[ch] >= k) break; hk[i] = hk[ch]; hv[i] = hv[ch]; i = ch; }
          hk[i] = k; hv[i] = v;
        }
        if (visto[u] || du > dist[u]) continue;
        visto[u] = 1; ordem[no++] = u;
        // os sumidouros e as fontes de outros centróides não deixam passar trânsito
        if (u >= G.N && u !== src) continue;
        for (let j = G.inicio[u], fim = G.inicio[u + 1]; j < fim; j++) {
          const l = G.adj[j], v = G.to[l], nd = du + t[l];
          if (nd < dist[v]) {
            dist[v] = nd; pred[v] = l;
            let i = hn++;
            while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= nd) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; }
            hk[i] = nd; hv[i] = v;
          }
        }
      }
      carga.fill(0);
      for (let i = 0; i < P.d.length; i++) {
        const s = G.N + 2 * P.d[i] + 1;
        if (!isFinite(dist[s])) { semCaminho += P.v[i]; continue; }
        carga[s] += P.v[i];
        if (guardarCusto) somaCusto += P.v[i] * dist[s];
      }
      for (let i = no - 1; i > 0; i--) {
        const u = ordem[i];
        if (carga[u] > 0) { const l = pred[u]; y[l] += carga[u]; carga[G.from[l]] += carga[u]; }
      }
    }
    return { semCaminho, somaCusto };
  }

  function afetar(rede, procura, opcoes, progresso) {
    const maxIt = (opcoes && opcoes.maxIt) || 40, alvo = (opcoes && opcoes.gap) || 0.002;
    const G = construir(rede, procura);
    const x = new Float64Array(G.L), y = new Float64Array(G.L), t = new Float64Array(G.L), tt = new Float64Array(G.L);
    custo(G, x, t);
    // arranque a quente: a primeira afetação usa os tempos já congestionados da situação atual,
    // o que põe o cenário perto do equilíbrio logo de início (mais rápido e com menos ruído)
    if (opcoes && opcoes.tempoInicial) {
      const ti = opcoes.tempoInicial;
      for (let k = 0; k < G.L; k++) { const q = G.real[k]; if (q >= 0 && ti[q] > 0) t[k] = Math.max(t[k], ti[q]); }
    }
    let r = tudoOuNada(G, t, x, false);
    let gap = 1, it = 0;
    for (it = 1; it <= maxIt; it++) {
      custo(G, x, t);
      r = tudoOuNada(G, t, y, false);
      let sx = 0, sy = 0;
      for (let k = 0; k < G.L; k++) { sx += x[k] * t[k]; sy += y[k] * t[k]; }
      gap = sx > 0 ? (sx - sy) / sx : 0;
      if (progresso) progresso(it, maxIt, gap);
      if (gap < alvo) break;
      // procura do passo ótimo (bisseção na derivada da função objetivo de Beckmann)
      let lo = 0, hi = 1;
      for (let b = 0; b < 14; b++) {
        const m = (lo + hi) / 2;
        let der = 0;
        for (let k = 0; k < G.L; k++) {
          const dk = y[k] - x[k];
          if (dk === 0) continue;
          const v = x[k] + m * dk, rr = v / G.cap[k];
          der += dk * (G.t0[k] * (1 + G.alfa[k] * Math.pow(rr, G.beta[k])) + G.tfix[k]);
        }
        if (der > 0) hi = m; else lo = m;
      }
      const lam = (lo + hi) / 2;
      for (let k = 0; k < G.L; k++) x[k] += lam * (y[k] - x[k]);
    }
    custo(G, x, t);
    const fin = tudoOuNada(G, t, tt, true);
    // resultados por troço dirigido da rede original
    const fluxo = new Float64Array(G.NL), tempo = new Float64Array(G.NL);
    for (let k = 0; k < G.L; k++) { const q = G.real[k]; if (q >= 0) { fluxo[q] = x[k]; tempo[q] = t[k]; } }
    const afetada = G.total - fin.semCaminho;
    return { fluxo, tempo, gap, iteracoes: Math.min(it, maxIt), total: G.total, semCaminho: fin.semCaminho,
      tempoMedio: afetada > 0 ? fin.somaCusto / afetada : 0 };
  }

  // ----------------------------------------------------------------------------------------
  // Capacidade e tempo sem trânsito de cada troço dirigido, a partir dos atributos físicos e do
  // cenário (sentido, limite, vias por sentido, capacidade disponível). A mesma função serve a
  // página e os testes, para os números baterem certo.
  function comprimentos(D) {
    const E = D.escala, S = D.segs, NS = S.s.length, out = new Float64Array(NS);
    for (let i = 0; i < NS; i++) {
      const g = S.g[i]; let x = 0, y = 0, px = 0, py = 0, acc = 0;
      for (let j = 0; j < g.length; j += 2) {
        x += g[j]; y += g[j + 1];
        if (j) acc += Math.hypot((x - px) / E * Math.cos(y / E * Math.PI / 180) * 111320, (y - py) / E * 110540);
        px = x; py = y;
      }
      out[i] = Math.max(acc, 0.5);
    }
    return out;
  }
  function viasAuto(cat, d, w) {
    if (cat === "A") return 2;
    if (d === 0) return w >= 12 ? 2 : 1;
    return w >= 6.5 && cat !== "O" ? 2 : 1;
  }
  function prepararRede(D, comp, ov) {
    const P = D.parametros, S = D.segs, NS = S.s.length, N = D.nos.length / 2;
    const grau = new Int32Array(N);
    for (let i = 0; i < NS; i++) if (S.k[i]) { grau[S.s[i]]++; grau[S.e[i]]++; }
    const NL = 2 * NS;
    const r = { N, from: new Int32Array(NL), to: new Int32Array(NL), ativo: new Uint8Array(NL), tLivre: new Float64Array(NL),
      tFixo: new Float64Array(NL), cap: new Float64Array(NL), alfa: new Float64Array(NL), beta: new Float64Array(NL),
      vLivre: new Float32Array(NS), vias: new Int8Array(NS), capSeg: new Float32Array(NS) };
    for (let i = 0; i < NS; i++) {
      r.from[2 * i] = S.s[i]; r.to[2 * i] = S.e[i]; r.from[2 * i + 1] = S.e[i]; r.to[2 * i + 1] = S.s[i];
      if (!S.k[i]) continue;
      const d = ov.dir[i], cat = S.c[i], w = S.w[i], vl = ov.vl[i], pv = S.pv[i];
      if (d === 3) continue;                                   // fechada
      let v = Math.min(P.vel_livre_tipo[cat], (cat === "A" ? 0.92 : 0.9) * vl);
      v *= pv === 1 ? 0.9 : pv === 2 ? 0.7 : pv === 3 ? 0.85 : 1;            // calçada / terra
      if (d === 0 && cat !== "A") v *= w < 3.5 ? 0.7 : w < 4.5 ? 0.8 : 1;      // dois sentidos sem largura para se cruzarem
      if (S.im[i] > 8) v *= 0.92;                                            // inclinação forte
      const vias = ov.vias[i] || viasAuto(cat, d, w);
      const lw = d === 0 ? w / (2 * vias) : w / vias;
      let fw = lw >= 3.25 ? 1 : lw >= 3 ? 0.96 : lw >= 2.75 ? 0.92 : lw >= 2.5 ? 0.85 : 0.75;
      if (d === 0 && cat !== "A") fw = w < 3.5 ? 0.3 : w < 4.5 ? Math.min(fw, 0.5) : fw;
      const cap = P.cap_via[cat] * vias * fw * (pv === 2 ? 0.8 : pv === 1 ? 0.95 : 1) * ov.capf[i];
      const tl = comp[i] / (Math.max(v, 3) / 3.6);
      const [a, b] = P.bpr[cat];
      r.vLivre[i] = v; r.vias[i] = vias; r.capSeg[i] = cap;
      for (const k of [2 * i, 2 * i + 1]) {
        const fwd = k === 2 * i;
        if (fwd ? !(d === 0 || d === 1) : !(d === 0 || d === 2)) continue;
        r.ativo[k] = 1; r.tLivre[k] = tl; r.cap[k] = Math.max(cap, 30); r.alfa[k] = a; r.beta[k] = b;
        const chega = fwd ? S.e[i] : S.s[i];
        r.tFixo[k] = cat !== "A" && grau[chega] >= 3 ? P.atraso_cruzamento_s : 0;
      }
    }
    return r;
  }
  // matriz da hora pedida: manhã (a da fonte), tarde (a mesma ao contrário) ou fora de ponta.
  // opcoes.fonte: "censos" usa a matriz feita com os Censos 2021 (se existir); por omissão a dos
  // números de polícia. opcoes.extras: novos empreendimentos [{zona, pessoas, empregos}], que juntam
  // viagens com o mesmo padrão de destinos (e de origens) da zona onde ficam.
  function prepararProcura(D, periodo, fator, opcoes) {
    opcoes = opcoes || {};
    const vac = D.parametros.velocidade_acesso_kmh / 3.6;
    const cent = D.zonas.map(z => ({ tipo: "z", lig: z.lig.map(([n, d]) => [n, d / vac]) }))
      .concat(D.portas.map(p => ({ tipo: "p", ent: p.ent, sai: p.sai })));
    const od = opcoes.fonte === "censos" && D.od_censos ? D.od_censos : D.od;
    const oo = od.o.slice(), dd = od.d.slice(), vv = od.v.slice();
    if (opcoes.extras && opcoes.extras.length) {
      const nz = D.zonas.length, g = D.parametros.viagens_auto_por_habitante_ponta;
      let viagensZonas = 0, atrTot = 0;
      for (let i = 0; i < od.v.length; i++) if (od.d[i] < nz) viagensZonas += od.v[i];
      const popK = opcoes.fonte === "censos" && D.od_censos ? "pop_censos" : "pop";
      const empK = opcoes.fonte === "censos" && D.od_censos ? "emp_edif" : "emp";
      for (const z of D.zonas) atrTot += (z[empK] || 0) + D.parametros.atracao_por_habitante * (z[popK] || 0);
      const porAtr = atrTot > 0 ? viagensZonas / atrTot : 0;
      for (const x of opcoes.extras) {
        const linha = [], coluna = [];
        let sl = 0, sc = 0;
        for (let i = 0; i < od.v.length; i++) {
          if (od.o[i] === x.zona) { linha.push(i); sl += od.v[i]; }
          if (od.d[i] === x.zona) { coluna.push(i); sc += od.v[i]; }
        }
        const prod = x.pessoas * g, atr = (x.empregos + D.parametros.atracao_por_habitante * x.pessoas) * porAtr;
        if (sl > 0) for (const i of linha) { oo.push(x.zona); dd.push(od.d[i]); vv.push(prod * od.v[i] / sl); }
        if (sc > 0) for (const i of coluna) { oo.push(od.o[i]); dd.push(x.zona); vv.push(atr * od.v[i] / sc); }
      }
    }
    const o = [], d = [], v = [];
    const f = fator || 1;
    // uma porta só de entrada (ex.: ramal cortado no limite) não pode ser destino, nem uma só de
    // saída ser origem: na matriz invertida da tarde esses pares ficam de fora
    const podeOrigem = cent.map(c => c.tipo === "z" || c.ent.length > 0);
    const podeDestino = cent.map(c => c.tipo === "z" || c.sai.length > 0);
    const juntar = (a, b, val) => { if (podeOrigem[a] && podeDestino[b]) { o.push(a); d.push(b); v.push(val); } };
    for (let i = 0; i < vv.length; i++) {
      if (periodo === "tarde") juntar(dd[i], oo[i], vv[i] * f);
      else if (periodo === "dia") { juntar(oo[i], dd[i], vv[i] * f * 0.3); juntar(dd[i], oo[i], vv[i] * f * 0.3); }
      else juntar(oo[i], dd[i], vv[i] * f);
    }
    return { cent, o, d, v };
  }

  const api = { afetar, prepararRede, prepararProcura, comprimentos, viasAuto };
  raiz.FluxoMotor = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  const ehWorker = typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope;
  if (ehWorker) {
    self.onmessage = ev => {
      const m = ev.data;
      if (!m || m.tipo !== "afetar") return;
      try {
        const res = afetar(m.rede, m.procura, m.opcoes || {}, (it, max, gap) => self.postMessage({ tipo: "progresso", id: m.id, it, max, gap }));
        self.postMessage({ tipo: "resultado", id: m.id, res }, [res.fluxo.buffer, res.tempo.buffer]);
      } catch (e) {
        self.postMessage({ tipo: "erro", id: m.id, msg: String(e && e.message || e) });
      }
    };
  }
})(typeof self !== "undefined" ? self : typeof globalThis !== "undefined" ? globalThis : this);
