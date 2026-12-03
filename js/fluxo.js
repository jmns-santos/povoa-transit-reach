/* Fluxo de Trânsito — aba do Póvoa Transit Reach.
 *
 * Partículas a circular na rede viária municipal, no sentido permitido de cada troço
 * (duplo sentido pela direita), coloridas pela velocidade média estimada, pela carga
 * estrutural ou pela diferença face à situação atual. Permite simular alterações de
 * sentido, limite de velocidade, velocidade média e zonas 30, e compara indicadores.
 *
 * Dados: data/road/fluxo.json (gerado por pipeline/build_fluxo.py). Nada é gravado em
 * lado nenhum: os cenários vivem no browser e podem ser guardados num ficheiro local.
 */
"use strict";
window.FluxoTransito = (function () {
  // ------------------------------------------------------------------ parâmetros
  const AMOSTRAS = 320;          // origens usadas na carga estrutural e no tempo médio de viagem
  const MAX_PART = 12000;
  const NBINS = 24;
  const LIMITES = [20, 30, 40, 50, 70, 90, 120];
  const LARG = { A: 2.6, N: 2.1, R: 1.7, M: 1.7, L: 1.25, O: 0.95 };
  const NOME_CAT = { A: "Autoestrada", N: "Estrada nacional ou regional", R: "Ramal", M: "Estrada municipal",
    L: "Arruamento ou caminho municipal", O: "Rua local" };
  const RAMPA_VEL = [[5, "#ff2d55"], [15, "#fb923c"], [25, "#facc15"], [40, "#84cc16"], [60, "#2dd4bf"], [100, "#38bdf8"]];
  const RAMPA_CARGA = ["#2dd4bf", "#84cc16", "#facc15", "#fb923c", "#ef4444", "#ff2d55"];
  const COR_UNICO = "#fbbf24", COR_DUPLO = "#7dd3fc", COR_ALTERADO = "rgba(232,121,249,.95)";
  const LOGK = 400;

  // ------------------------------------------------------------------ estado geral
  let map = null, raiz = null, ativo = false, fase = "nada";   // nada | a-carregar | pronto | erro
  let D = null;
  let NN = 0, NS = 0, NSL = 0;
  let segG, segCum, segBox, segLen, segCat, segNome, segS, segE, segVt, segVl0, segLg, segDir0, grau, chaves, nomes;
  let segDir, segVl, segVm, segVel;
  let slFrom, slTo, slW, ativoSl, saidas;
  let fontes = [], distBase = null, bcBase = null, bcAtual = null, bMax = 1, percBase = null;
  let indic = null;                      // indicadores do cenário atual
  let latMed = 41.4, atrasoCruz = 10;
  let alteracoes = [], seqAlt = 0;
  let modo = "velocidade", mostrarRede = true, pausado = false;
  let nPart = 4000, velPx = 34, rasto = 0.9;
  let sel = null;                        // { segs:[...], orient:[...], base: i, ambito: "rua"|"troco" }
  let desenho = null;                    // { pts:[[lat,lng],...], incluirN: bool } quando a desenhar zona 30
  let cvRede, cvPart, cvSel, ctxRede, ctxPart, ctxSel, faixa;
  let W = 0, H = 0, DPR = 1, escala = 1, ox = 0, oy = 0, mpp = 1, zoomAtual = 15;
  let emMovimento = false, raf = 0, ultimo = 0, recalcPend = 0;
  const $ = id => document.getElementById(id);
  const fmt = (v, d = 0) => Number(v).toLocaleString("pt-PT", { minimumFractionDigits: d, maximumFractionDigits: d });
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ------------------------------------------------------------------ API
  function ativar(opts) {
    map = opts.map; raiz = opts.painel; ativo = true;
    if (fase === "nada") {
      montarPainel(); criarCamadas(); ligarEventos(); carregar();
      // primeira visita: aproximar ao centro da Póvoa, onde as partículas se leem melhor
      if (map.getZoom() < 14) map.setView([41.3815, -8.7605], 14);
    }
    mostrarCamadas(true);
    if (fase === "pronto") { aposMover(); arrancarAnimacao(); }
  }
  function desativar() {
    ativo = false;
    cancelarDesenho();
    mostrarCamadas(false);
    cancelAnimationFrame(raf); raf = 0;
  }

  // ------------------------------------------------------------------ painel (HTML)
  function montarPainel() {
    raiz.innerHTML = `
      <div class="brand"><span class="demo-badge" style="background:#7FD6FF">REDE REAL · VELOCIDADES ESTIMADAS</span></div>
      <h1>Como circula o trânsito?</h1>
      <p class="lead">Cada partícula é um carro a seguir o sentido permitido da rua. Clica numa rua para ver a velocidade e simular alterações.</p>
      <div class="fx-estado" id="fx-estado" role="status" aria-live="polite">A carregar a rede viária…</div>

      <div class="fx-sec">
        <div class="fx-sec-h"><span>Cor das partículas</span></div>
        <div class="fx-seg" id="fx-modo" role="group" aria-label="Cor das partículas">
          <button type="button" data-m="velocidade" aria-pressed="true">Velocidade</button>
          <button type="button" data-m="carga" aria-pressed="false">Carga</button>
          <button type="button" data-m="sentido" aria-pressed="false">Sentido</button>
          <button type="button" data-m="dif" aria-pressed="false" disabled title="Disponível depois de simulares uma alteração">Diferença</button>
        </div>
        <div id="fx-legenda" class="fx-legenda"></div>
        <details class="fx-mini">
          <summary>Ajustar animação</summary>
          <div class="fx-linha"><label for="fx-n">Partículas</label><input id="fx-n" type="range" min="500" max="12000" step="250" value="4000"></div>
          <div class="fx-linha"><label for="fx-vel">Rapidez</label><input id="fx-vel" type="range" min="5" max="110" step="1" value="34"></div>
          <div class="fx-linha"><label for="fx-rasto">Rasto</label><input id="fx-rasto" type="range" min="0.70" max="0.97" step="0.01" value="0.90"></div>
          <div class="fx-linha">
            <button type="button" class="fx-btn" id="fx-pausa">Pausar animação</button>
            <label class="fx-chk"><input type="checkbox" id="fx-rede" checked> Mostrar rede</label>
          </div>
        </details>
      </div>

      <div class="fx-sec" id="fx-sel">
        <div class="fx-sec-h"><span>Rua selecionada</span></div>
        <div class="fx-vazio" id="fx-sel-vazio">Clica numa rua no mapa para veres o sentido, o limite, a velocidade média e a carga — e para simulares alterações.</div>
        <div id="fx-sel-corpo" hidden>
          <div class="fx-sel-titulo"><b id="fx-sel-nome"></b><button type="button" class="fx-x" id="fx-sel-fechar" aria-label="Fechar seleção">×</button></div>
          <div class="fx-sel-meta" id="fx-sel-meta"></div>
          <div class="fx-seg fx-seg-2" id="fx-ambito" role="group" aria-label="O que alterar">
            <button type="button" data-a="rua" aria-pressed="true">Toda a rua</button>
            <button type="button" data-a="troco" aria-pressed="false">Só este troço</button>
          </div>
          <div class="fx-tiles">
            <div><span>Sentido</span><b id="fx-t-sent"></b></div>
            <div><span>Limite</span><b id="fx-t-lim"></b></div>
            <div><span>Vel. média</span><b id="fx-t-vel"></b></div>
            <div><span>Carga</span><b id="fx-t-carga"></b></div>
          </div>
          <div class="fx-rot">Sentido <small>(as setas no mapa mostram a orientação)</small></div>
          <div class="fx-grade" id="fx-sentidos">
            <button type="button" data-d="0">⇄ Duplo sentido</button>
            <button type="button" data-d="1">→ Sentido das setas</button>
            <button type="button" data-d="2">← Contra as setas</button>
            <button type="button" data-d="3">✕ Fechar ao trânsito</button>
          </div>
          <div class="fx-rot">Limite de velocidade</div>
          <div class="fx-chips" id="fx-limites">${LIMITES.map(v => `<button type="button" data-v="${v}">${v}</button>`).join("")}</div>
          <div class="fx-rot">Velocidade média <b class="fx-val" id="fx-vm-val"></b></div>
          <input id="fx-vm" type="range" min="5" max="120" step="1" value="30" aria-describedby="fx-vm-dica">
          <div class="fx-dica" id="fx-vm-dica">Estimada a partir do limite e do tipo de via. Baixa-a para simular um abrandamento (ex.: congestionamento, obras).</div>
          <button type="button" class="fx-btn fx-larga" id="fx-sel-repor">Repor esta rua</button>
        </div>
      </div>

      <div class="fx-sec">
        <div class="fx-sec-h"><span>Zona 30</span></div>
        <div id="fx-z30-inicio">
          <button type="button" class="fx-btn fx-larga" id="fx-z30">Desenhar zona 30 no mapa</button>
          <label class="fx-chk"><input type="checkbox" id="fx-z30-n"> Incluir estradas nacionais e regionais</label>
        </div>
        <div id="fx-z30-ativo" hidden>
          <div class="fx-dica">Clica no mapa para marcar os cantos da zona. Termina com duplo clique ou no botão.</div>
          <div class="fx-linha">
            <button type="button" class="fx-btn fx-prim" id="fx-z30-ok" disabled>Aplicar zona 30</button>
            <button type="button" class="fx-btn" id="fx-z30-cancel">Cancelar</button>
          </div>
        </div>
      </div>

      <div class="fx-sec" id="fx-cen">
        <div class="fx-sec-h"><span>Cenário</span></div>
        <div class="fx-vazio" id="fx-cen-vazio">Ainda sem alterações. Os indicadores aparecem quando simulares uma mudança.</div>
        <div id="fx-cen-corpo" hidden>
          <div class="fx-ind" id="fx-ind"></div>
          <div class="fx-rot" id="fx-top-t">Ruas que recebem mais tráfego</div>
          <ol class="fx-top" id="fx-top"></ol>
          <div class="fx-rot">Alterações</div>
          <ul class="fx-alts" id="fx-alts"></ul>
          <button type="button" class="fx-btn fx-larga" id="fx-repor-tudo">Repor tudo</button>
        </div>
        <div class="fx-linha fx-ficheiros">
          <button type="button" class="fx-btn" id="fx-guardar" disabled>Guardar cenário</button>
          <button type="button" class="fx-btn" id="fx-abrir">Abrir cenário</button>
          <input type="file" id="fx-ficheiro" accept=".json,application/json" hidden>
        </div>
      </div>

      <details>
        <summary>Como isto é calculado</summary>
        <p><b>Partículas:</b> seguem o sentido permitido de cada troço da rede viária municipal; nas ruas de duplo sentido circulam pela direita. Ficam de fora as vias pedonais, cicláveis, propostas e de acesso condicionado.</p>
        <p><b>Velocidade média estimada:</b> a velocidade típica do tipo de via (a mesma suposição do modo "De carro"), sem passar de 90% do limite. O limite é 50 km/h dentro das localidades, 30 km/h nas zonas 30 já marcadas e 120 km/h na autoestrada. Ruas com menos de 4 m de largura ficam 15% mais lentas. Ao atravessar um cruzamento (3 ou mais troços) somam-se ${atrasoCruz} s. Não são medições: quando houver velocidades em tempo real, substituem esta estimativa.</p>
        <p><b>Carga:</b> quantos dos percursos mais rápidos entre ${AMOSTRAS} origens e todos os pontos da rede passam em cada troço. Mostra por onde a rede encaminha o tráfego, não quantos carros passam.</p>
        <p><b>Tempo médio de viagem:</b> média dos mesmos percursos, comparada entre a situação atual e o cenário.</p>
      </details>`;

    raiz.querySelectorAll("#fx-modo button").forEach(b => b.addEventListener("click", () => { if (!b.disabled) definirModo(b.dataset.m); }));
    $("fx-n").addEventListener("input", e => { const novo = +e.target.value; if (fase === "pronto") for (let p = nPart; p < novo; p++) nascer(p); nPart = novo; });
    $("fx-vel").addEventListener("input", e => { velPx = +e.target.value; });
    $("fx-rasto").addEventListener("input", e => { rasto = +e.target.value; });
    $("fx-pausa").addEventListener("click", () => definirPausa(!pausado));
    $("fx-rede").addEventListener("change", e => { mostrarRede = e.target.checked; desenharRede(); });
    $("fx-sel-fechar").addEventListener("click", () => selecionar(-1));
    raiz.querySelectorAll("#fx-ambito button").forEach(b => b.addEventListener("click", () => {
      if (!sel) return; selecionar(sel.base, b.dataset.a);
    }));
    raiz.querySelectorAll("#fx-sentidos button").forEach(b => b.addEventListener("click", () => mudarSentido(+b.dataset.d)));
    raiz.querySelectorAll("#fx-limites button").forEach(b => b.addEventListener("click", () => mudarLimite(+b.dataset.v)));
    $("fx-vm").addEventListener("input", e => { $("fx-vm-val").textContent = e.target.value + " km/h"; });
    $("fx-vm").addEventListener("change", e => mudarVelocidade(+e.target.value));
    $("fx-sel-repor").addEventListener("click", reporSelecao);
    $("fx-z30").addEventListener("click", iniciarDesenho);
    $("fx-z30-ok").addEventListener("click", concluirDesenho);
    $("fx-z30-cancel").addEventListener("click", cancelarDesenho);
    $("fx-repor-tudo").addEventListener("click", () => { alteracoes = []; recalcular(); });
    $("fx-guardar").addEventListener("click", guardarCenario);
    $("fx-abrir").addEventListener("click", () => $("fx-ficheiro").click());
    $("fx-ficheiro").addEventListener("change", abrirCenario);
    if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) { pausado = true; $("fx-pausa").textContent = "Retomar animação"; }
    legenda();
  }
  function estado(t, erro) {
    const el = $("fx-estado"); if (!el) return;
    el.textContent = t; el.classList.toggle("erro", !!erro); el.hidden = !t;
  }
  let avisoT = 0;
  function aviso(t) {                    // mensagem curta que desaparece sozinha
    estado(t); clearTimeout(avisoT);
    avisoT = setTimeout(() => { if ($("fx-estado").textContent === t) estado(""); }, 4000);
  }

  // ------------------------------------------------------------------ dados
  function carregar() {
    fase = "a-carregar"; estado("A carregar a rede viária…");
    fetch("data/road/fluxo.json").then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(dados => { D = dados; prepararDados(); fase = "pronto"; arrancar(); })
      .catch(() => {
        fase = "nada";
        raiz.querySelector("#fx-estado").innerHTML = 'Não foi possível carregar a rede viária. <button type="button" class="fx-btn" id="fx-tentar">Tentar de novo</button>';
        $("fx-estado").classList.add("erro");
        $("fx-tentar").addEventListener("click", () => { fase = "a-carregar"; carregar(); });
        fase = "erro";
      });
  }
  function merc(lon, lat) {
    const s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360 * 256, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256];
  }
  function prepararDados() {
    const E = D.escala, S = D.segs;
    atrasoCruz = D.atraso_cruzamento_s || 10;
    nomes = D.nomes; NN = D.nos.length / 2; NS = S.s.length; NSL = NS * 2;
    segG = new Array(NS); segCum = new Array(NS); segBox = new Float64Array(NS * 4); segLen = new Float64Array(NS);
    segCat = S.c; segNome = S.n; segS = Int32Array.from(S.s); segE = Int32Array.from(S.e);
    segVt = Float32Array.from(S.vt); segVl0 = Float32Array.from(S.vl); segLg = Float32Array.from(S.lg);
    segDir0 = Int8Array.from(S.d); chaves = new Array(NS);
    let somaLat = 0;
    for (let i = 0; i < NS; i++) {
      const g = S.g[i], n = g.length / 2;
      const a = new Float64Array(n * 2), cum = new Float64Array(n);
      let ix = 0, iy = 0, acc = 0, plon = 0, plat = 0, x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, fx = 0, fy = 0;
      for (let j = 0; j < n; j++) {
        ix += g[2 * j]; iy += g[2 * j + 1];
        if (j === 0) { fx = ix; fy = iy; }
        const lon = ix / E, lat = iy / E, p = merc(lon, lat);
        a[2 * j] = p[0]; a[2 * j + 1] = p[1];
        if (j > 0) acc += Math.hypot((lon - plon) * Math.cos(lat * Math.PI / 180) * 111320, (lat - plat) * 110540);
        cum[j] = acc; plon = lon; plat = lat;
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      }
      chaves[i] = fx + "," + fy + "," + ix + "," + iy;
      segG[i] = a; segCum[i] = cum; segLen[i] = Math.max(acc, 0.5);
      segBox[4 * i] = x0; segBox[4 * i + 1] = y0; segBox[4 * i + 2] = x1; segBox[4 * i + 3] = y1;
      somaLat += fy / E;
    }
    latMed = somaLat / NS;
    grau = new Int32Array(NN);
    for (let i = 0; i < NS; i++) { grau[segS[i]]++; grau[segE[i]]++; }
    segDir = new Int8Array(NS); segVl = new Float32Array(NS); segVm = new Float32Array(NS); segVel = new Float32Array(NS);
    slFrom = new Int32Array(NSL); slTo = new Int32Array(NSL); slW = new Float64Array(NSL); ativoSl = new Uint8Array(NSL);
    for (let i = 0; i < NS; i++) { slFrom[2 * i] = segS[i]; slTo[2 * i] = segE[i]; slFrom[2 * i + 1] = segE[i]; slTo[2 * i + 1] = segS[i]; }
    let semente = 12345;
    const rnd = () => { semente = (semente * 1664525 + 1013904223) >>> 0; return semente / 4294967296; };
    const usados = new Set();
    while (fontes.length < Math.min(AMOSTRAS, NN)) { const v = Math.floor(rnd() * NN); if (!usados.has(v)) { usados.add(v); fontes.push(v); } }
  }

  // ------------------------------------------------------------------ modelo (cenário -> estado efetivo)
  function estimar(i) {
    return Math.min(segVt[i], 0.9 * segVl[i]) * (segLg[i] > 0 && segLg[i] < 4 ? 0.85 : 1);
  }
  function aplicarCenario() {
    segDir.set(segDir0); segVl.set(segVl0); segVm.fill(NaN);
    for (const a of alteracoes) {
      for (let k = 0; k < a.segs.length; k++) {
        const i = a.segs[k];
        if (a.tipo === "sentido") segDir[i] = a.valores[k];
        else if (a.tipo === "limite" || a.tipo === "zona30") { segVl[i] = a.valor; segVm[i] = NaN; }
        else if (a.tipo === "velocidade") segVm[i] = a.valor;
      }
    }
    for (let i = 0; i < NS; i++) segVel[i] = isNaN(segVm[i]) ? estimar(i) : segVm[i];
    for (let i = 0; i < NS; i++) {
      const d = segDir[i];
      ativoSl[2 * i] = (d === 0 || d === 1) ? 1 : 0;
      ativoSl[2 * i + 1] = (d === 0 || d === 2) ? 1 : 0;
      const t = segLen[i] / (Math.max(segVel[i], 1) / 3.6), semAtraso = segCat[i] === "A";
      slW[2 * i] = t + (!semAtraso && grau[segE[i]] >= 3 ? atrasoCruz : 0);
      slW[2 * i + 1] = t + (!semAtraso && grau[segS[i]] >= 3 ? atrasoCruz : 0);
    }
    saidas = Array.from({ length: NN }, () => []);
    for (let k = 0; k < NSL; k++) if (ativoSl[k]) saidas[slFrom[k]].push(k);
  }

  // carga estrutural (intermediação de Brandes, amostrada) + tempos de viagem
  function calcular(guardarDist) {
    const bc = new Float64Array(NSL);
    const dist = new Float64Array(NN), sigma = new Float64Array(NN), delta = new Float64Array(NN), visto = new Uint8Array(NN);
    const preds = new Array(NN);
    const hk = new Float64Array(NSL + NN + 8), hv = new Int32Array(NSL + NN + 8);
    const dB = guardarDist ? new Float32Array(fontes.length * NN) : null;
    let somaBase = 0, somaCen = 0, nPares = 0, perdidos = 0, nBase = 0;
    for (let f = 0; f < fontes.length; f++) {
      const src = fontes[f];
      dist.fill(Infinity); sigma.fill(0); visto.fill(0);
      const pilha = [];
      let hn = 0, popK = 0;
      const push = (k, v) => { let i = hn++; while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; } hk[i] = k; hv[i] = v; };
      const pop = () => {
        const rv = hv[0]; popK = hk[0]; hn--;
        if (hn > 0) {
          const k = hk[hn], v = hv[hn]; let i = 0;
          for (;;) { let c = 2 * i + 1; if (c >= hn) break; if (c + 1 < hn && hk[c + 1] < hk[c]) c++; if (hk[c] >= k) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c; }
          hk[i] = k; hv[i] = v;
        }
        return rv;
      };
      dist[src] = 0; sigma[src] = 1; preds[src] = []; push(0, src);
      while (hn > 0) {
        const u = pop(), du = popK;
        if (visto[u] || du > dist[u]) continue;
        visto[u] = 1; pilha.push(u);
        const out = saidas[u];
        for (let j = 0; j < out.length; j++) {
          const sl = out[j], v = slTo[sl], nd = du + slW[sl];
          if (nd < dist[v] - 1e-9) { dist[v] = nd; sigma[v] = sigma[u]; preds[v] = [sl]; push(nd, v); }
          else if (Math.abs(nd - dist[v]) <= 1e-9 && !visto[v]) { sigma[v] += sigma[u]; preds[v].push(sl); }
        }
      }
      for (const w of pilha) delta[w] = 0;
      for (let i = pilha.length - 1; i >= 0; i--) {
        const w = pilha[i];
        if (w === src) continue;
        const pw = preds[w];
        for (let j = 0; j < pw.length; j++) {
          const sl = pw[j], u = slFrom[sl], c = sigma[u] / sigma[w] * (1 + delta[w]);
          bc[sl] += c; delta[u] += c;
        }
      }
      // tempos de viagem
      const off = f * NN;
      for (let v = 0; v < NN; v++) {
        if (v === src) continue;
        if (dB) { dB[off + v] = dist[v]; if (isFinite(dist[v])) { somaBase += dist[v]; nBase++; } }
        else if (distBase) {
          const b = distBase[off + v];
          if (!isFinite(b)) continue;
          if (isFinite(dist[v])) { somaBase += b; somaCen += dist[v]; nPares++; } else perdidos++;
        }
      }
    }
    return { bc, dB, somaBase, somaCen, nPares, perdidos, nBase };
  }

  function intensidade(b) { return b <= 0 ? 0 : Math.min(1, Math.log1p(LOGK * b / bMax) / Math.log1p(LOGK)); }
  function percentil(b) {
    if (!percBase || b <= 0) return 0;
    let lo = 0, hi = percBase.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (percBase[m] < b) lo = m + 1; else hi = m; }
    return Math.round(100 * lo / percBase.length);
  }
  function rotuloCarga(p) { return p >= 90 ? "muito alta" : p >= 70 ? "alta" : p >= 40 ? "média" : p >= 15 ? "baixa" : "muito baixa"; }
  function difRel(sl) { const a = bcBase[sl], b = bcAtual[sl]; return Math.max(-1, Math.min(1, (b - a) / (a + 0.01 * bMax))); }

  function arrancar() {
    estado("A calcular a rede (" + fmt(NS) + " troços)…");
    setTimeout(() => {
      aplicarCenario();
      const r = calcular(true);
      bcBase = r.bc; bcAtual = bcBase; distBase = r.dB;
      bMax = 0; const vals = [];
      for (let k = 0; k < NSL; k++) if (ativoSl[k]) { if (bcBase[k] > bMax) bMax = bcBase[k]; if (bcBase[k] > 0) vals.push(bcBase[k]); }
      bMax = bMax || 1; vals.sort((a, b) => a - b); percBase = Float64Array.from(vals);
      indic = { base: r.nBase ? r.somaBase / r.nBase : 0 };
      estado("");
      legenda(); renderCenario();
      if (ativo) { aposMover(); arrancarAnimacao(); }
      window.__fluxoPronto = true;
    }, 30);
  }
  function recalcular() {
    clearTimeout(recalcPend);
    estado("A recalcular a rede…");
    recalcPend = setTimeout(() => {
      const t0 = performance.now();
      aplicarCenario();
      if (alteracoes.length) {
        const r = calcular(false);
        bcAtual = r.bc;
        indic = { base: indic.base, compBase: r.nPares ? r.somaBase / r.nPares : 0, compCen: r.nPares ? r.somaCen / r.nPares : 0,
          perdidos: r.perdidos, pares: r.nPares + r.perdidos };
      } else { bcAtual = bcBase; indic = { base: indic.base }; }
      const temCen = alteracoes.length > 0, btDif = raiz.querySelector('#fx-modo button[data-m="dif"]');
      btDif.disabled = !temCen; btDif.title = temCen ? "" : "Disponível depois de simulares uma alteração";
      if (temCen && !recalcular.jaMostrou) { recalcular.jaMostrou = true; definirModo("dif"); }
      if (!temCen) { recalcular.jaMostrou = false; if (modo === "dif") definirModo("velocidade"); }
      construirTabela(); desenharRede(); desenharSelecao(); renderSelecao(); renderCenario();
      if (temCen) aviso("Cenário recalculado em " + fmt(performance.now() - t0) + " ms."); else estado("");
    }, 20);
  }

  // ------------------------------------------------------------------ mapa: camadas e vista
  function criarCamadas() {
    const cont = map.getContainer();
    const mk = cls => { const c = document.createElement("canvas"); c.className = "fx-camada " + cls; cont.appendChild(c); return c; };
    cvRede = mk("fx-c-rede"); cvPart = mk("fx-c-part"); cvSel = mk("fx-c-sel");
    ctxRede = cvRede.getContext("2d"); ctxPart = cvPart.getContext("2d"); ctxSel = cvSel.getContext("2d");
    faixa = document.createElement("div"); faixa.className = "fx-faixa"; faixa.hidden = true;
    faixa.innerHTML = 'A desenhar zona 30 — clica para marcar os cantos, duplo clique para terminar, <kbd>Esc</kbd> para cancelar.';
    cont.appendChild(faixa);
    redimensionar();
  }
  function mostrarCamadas(v) {
    for (const c of [cvRede, cvPart, cvSel]) if (c) c.style.display = v ? "block" : "none";
    if (faixa) faixa.hidden = !(v && desenho);
  }
  function redimensionar() {
    const cont = map.getContainer();
    DPR = Math.min(window.devicePixelRatio || 1, 2); W = cont.clientWidth; H = cont.clientHeight;
    for (const c of [cvRede, cvPart, cvSel]) {
      c.width = Math.round(W * DPR); c.height = Math.round(H * DPR); c.style.width = W + "px"; c.style.height = H + "px";
      c.getContext("2d").setTransform(DPR, 0, 0, DPR, 0, 0);
    }
  }
  function atualizarVista() {
    zoomAtual = map.getZoom(); escala = Math.pow(2, zoomAtual);
    const tl = map.project(map.containerPointToLatLng([0, 0]), zoomAtual);
    ox = tl.x; oy = tl.y;
    mpp = 156543.03392 * Math.cos(latMed * Math.PI / 180) / escala;
  }
  const px = x => x * escala - ox, py = y => y * escala - oy;
  function visivel(i, m) {
    return !(px(segBox[4 * i + 2]) < -m || px(segBox[4 * i]) > W + m || py(segBox[4 * i + 3]) < -m || py(segBox[4 * i + 1]) > H + m);
  }
  function fatorZoom() { return Math.max(0.55, Math.min(1.6, (zoomAtual - 12) / 3.5)); }

  // ------------------------------------------------------------------ cores
  function hex(h) { return [parseInt(h.substr(1, 2), 16), parseInt(h.substr(3, 2), 16), parseInt(h.substr(5, 2), 16)]; }
  function mistura(a, b, f) { const A = hex(a), B = hex(b); return `rgb(${Math.round(A[0] + (B[0] - A[0]) * f)},${Math.round(A[1] + (B[1] - A[1]) * f)},${Math.round(A[2] + (B[2] - A[2]) * f)})`; }
  function corCarga(i) {
    const n = RAMPA_CARGA.length - 1, x = Math.max(0, Math.min(0.9999, i)) * n, k = Math.floor(x);
    return mistura(RAMPA_CARGA[k], RAMPA_CARGA[k + 1], x - k);
  }
  function corVel(v) {
    if (v <= RAMPA_VEL[0][0]) return RAMPA_VEL[0][1];
    for (let k = 1; k < RAMPA_VEL.length; k++) if (v <= RAMPA_VEL[k][0]) {
      const [a, ca] = RAMPA_VEL[k - 1], [b, cb] = RAMPA_VEL[k];
      return mistura(ca, cb, (v - a) / (b - a));
    }
    return RAMPA_VEL[RAMPA_VEL.length - 1][1];
  }
  function corDif(d) {
    if (d > 0.15) return d > 0.6 ? "#ff2d55" : d > 0.35 ? "#fb923c" : "#facc15";
    if (d < -0.15) return d < -0.6 ? "#3b82f6" : d < -0.35 ? "#60a5fa" : "#93c5fd";
    return "#6b7280";
  }
  const VEL_MAX_BIN = 110;
  function binSlot(sl) {
    if (modo === "sentido") return segDir[sl >> 1] === 0 ? 0 : 1;
    if (modo === "dif") return Math.max(0, Math.min(NBINS - 1, Math.round((difRel(sl) + 1) / 2 * (NBINS - 1))));
    if (modo === "carga") return Math.max(0, Math.min(NBINS - 1, Math.floor(intensidade(bcAtual[sl]) * NBINS)));
    return Math.max(0, Math.min(NBINS - 1, Math.floor(Math.min(segVel[sl >> 1], VEL_MAX_BIN) / VEL_MAX_BIN * NBINS)));
  }
  function corBin(b) {
    if (modo === "sentido") return b === 0 ? COR_DUPLO : COR_UNICO;
    if (modo === "dif") return corDif(b / (NBINS - 1) * 2 - 1);
    if (modo === "carga") return corCarga((b + 0.5) / NBINS);
    return corVel((b + 0.5) / NBINS * VEL_MAX_BIN);
  }
  function corSegmento(i) {
    const d = segDir[i];
    if (d === 3) return "#9ca3af";
    const a = ativoSl[2 * i] ? 2 * i : -1, b = ativoSl[2 * i + 1] ? 2 * i + 1 : -1;
    let sl = a;
    if (b >= 0 && (a < 0 || (modo === "dif" ? Math.abs(difRel(b)) > Math.abs(difRel(a)) : bcAtual[b] > bcAtual[a]))) sl = b;
    if (modo === "sentido") return d === 0 ? COR_DUPLO : COR_UNICO;
    if (modo === "dif") return corDif(difRel(sl));
    if (modo === "carga") return corCarga(intensidade(bcAtual[sl]));
    return corVel(segVel[i]);
  }

  // ------------------------------------------------------------------ desenho da rede
  function tracar(ctx, i) {
    const g = segG[i]; ctx.beginPath(); ctx.moveTo(px(g[0]), py(g[1]));
    for (let j = 2; j < g.length; j += 2) ctx.lineTo(px(g[j]), py(g[j + 1]));
  }
  function desenharRede() {
    if (!ctxRede) return;
    ctxRede.clearRect(0, 0, W, H);
    if (!mostrarRede || fase !== "pronto" || !bcAtual) return;
    const fz = fatorZoom();
    ctxRede.lineCap = "round"; ctxRede.lineJoin = "round";
    for (let i = 0; i < NS; i++) {
      if (!visivel(i, 20)) continue;
      const fechado = segDir[i] === 3;
      ctxRede.setLineDash(fechado ? [4, 4] : []);
      ctxRede.globalAlpha = fechado ? 0.55 : (modo === "dif" ? 0.42 : 0.3);
      ctxRede.strokeStyle = corSegmento(i);
      ctxRede.lineWidth = LARG[segCat[i]] * fz * (modo === "dif" ? 1.6 : 1.2);
      tracar(ctxRede, i); ctxRede.stroke();
    }
    ctxRede.setLineDash([]); ctxRede.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ partículas
  const pSl = new Int32Array(MAX_PART), pPos = new Float64Array(MAX_PART), pIdade = new Float32Array(MAX_PART), pVida = new Float32Array(MAX_PART);
  const pX = new Float32Array(MAX_PART), pY = new Float32Array(MAX_PART), pTem = new Uint8Array(MAX_PART);
  let tabela = null, tabelaSl = null, tabelaSoma = 0;
  function construirTabela() {
    if (fase !== "pronto" || !bcAtual) return;
    const sls = [], acc = []; let s = 0;
    for (let i = 0; i < NS; i++) {
      if (!visivel(i, 60)) continue;
      for (let k = 0; k < 2; k++) {
        const sl = 2 * i + k; if (!ativoSl[sl]) continue;
        s += Math.min(segLen[i], 400) * (0.06 + Math.pow(intensidade(bcAtual[sl]), 1.6));
        sls.push(sl); acc.push(s);
      }
    }
    tabelaSl = Int32Array.from(sls); tabela = Float64Array.from(acc); tabelaSoma = s;
  }
  function nascer(p) {
    if (!tabela || !tabela.length) { pSl[p] = -1; return; }
    const r = Math.random() * tabelaSoma; let lo = 0, hi = tabela.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tabela[m] < r) lo = m + 1; else hi = m; }
    const sl = tabelaSl[lo];
    pSl[p] = sl; pPos[p] = Math.random() * segLen[sl >> 1]; pIdade[p] = 0; pVida[p] = 3 + Math.random() * 7; pTem[p] = 0;
  }
  function seguinte(sl) {
    const out = saidas[slTo[sl]], seg = sl >> 1;
    if (!out || !out.length) return -1;
    let soma = 0; const pesos = [];
    for (let j = 0; j < out.length; j++) {
      const c = out[j], w = (c >> 1) === seg ? (out.length === 1 ? 0.02 : 0) : 0.03 + Math.pow(intensidade(bcAtual[c]), 2);
      pesos.push(w); soma += w;
    }
    if (soma <= 0) return -1;
    let r = Math.random() * soma;
    for (let j = 0; j < out.length; j++) { r -= pesos[j]; if (r <= 0) return out[j]; }
    return out[out.length - 1];
  }
  const PT = [0, 0];
  function posicao(sl, pos) {
    const seg = sl >> 1, fwd = (sl & 1) === 0, g = segG[seg], cum = segCum[seg], d = fwd ? pos : segLen[seg] - pos;
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
    const f = Math.max(0, Math.min(1, (d - cum[lo]) / ((cum[hi] - cum[lo]) || 1)));
    const ax = px(g[2 * lo]), ay = py(g[2 * lo + 1]), bx = px(g[2 * hi]), by = py(g[2 * hi + 1]);
    let x = ax + (bx - ax) * f, y = ay + (by - ay) * f;
    if (segDir[seg] === 0 && zoomAtual >= 14) {           // duplo sentido: circula pela direita
      let dx = bx - ax, dy = by - ay; const n = Math.hypot(dx, dy) || 1;
      if (!fwd) { dx = -dx; dy = -dy; }
      const o = Math.min(4, 1.2 + (zoomAtual - 14) * 0.9);
      x += -dy / n * o; y += dx / n * o;
    }
    PT[0] = x; PT[1] = y; return PT;
  }
  const bins = Array.from({ length: NBINS }, () => []);
  function arrancarAnimacao() {
    if (raf || !ativo || fase !== "pronto") return;
    for (let p = 0; p < MAX_PART; p++) nascer(p);
    ultimo = performance.now(); raf = requestAnimationFrame(quadro);
  }
  function quadro(agora) {
    raf = ativo ? requestAnimationFrame(quadro) : 0;
    const dt = Math.min(0.05, (agora - ultimo) / 1000); ultimo = agora;
    if (emMovimento || pausado || !bcAtual) return;
    ctxPart.save(); ctxPart.setTransform(1, 0, 0, 1, 0, 0);
    ctxPart.globalCompositeOperation = "destination-in"; ctxPart.fillStyle = "rgba(0,0,0," + rasto + ")";
    ctxPart.fillRect(0, 0, cvPart.width, cvPart.height); ctxPart.restore();
    ctxPart.globalCompositeOperation = "source-over";
    for (let b = 0; b < NBINS; b++) bins[b].length = 0;
    const passo = mpp * velPx * dt;
    for (let p = 0; p < nPart; p++) {
      if (pSl[p] < 0 || !ativoSl[pSl[p]]) { nascer(p); continue; }
      pIdade[p] += dt;
      if (pIdade[p] > pVida[p]) { nascer(p); continue; }
      pPos[p] += passo * (segVel[pSl[p] >> 1] / 40);
      let morreu = false;
      while (pPos[p] > segLen[pSl[p] >> 1]) {
        const resto = pPos[p] - segLen[pSl[p] >> 1], nx = seguinte(pSl[p]);
        if (nx < 0) { nascer(p); morreu = true; break; }
        pSl[p] = nx; pPos[p] = resto;
      }
      if (morreu) continue;
      const q = posicao(pSl[p], pPos[p]);
      if (q[0] < -40 || q[0] > W + 40 || q[1] < -40 || q[1] > H + 40) { nascer(p); continue; }
      if (pTem[p]) {
        const dx = q[0] - pX[p], dy = q[1] - pY[p];
        if (dx * dx + dy * dy < 900) bins[binSlot(pSl[p])].push(pX[p], pY[p], q[0], q[1]);
      }
      pX[p] = q[0]; pY[p] = q[1]; pTem[p] = 1;
    }
    const fz = fatorZoom(); ctxPart.lineCap = "round";
    for (let b = 0; b < NBINS; b++) {
      const arr = bins[b]; if (!arr.length) continue;
      ctxPart.strokeStyle = corBin(b);
      let lw = 1.7;
      if (modo === "carga") lw = 1.2 + (b / NBINS) * 1.3;
      else if (modo === "dif") lw = Math.abs(b / (NBINS - 1) * 2 - 1) <= 0.15 ? 1.0 : 2.1;   // o que não muda fica discreto
      ctxPart.lineWidth = lw * fz;
      ctxPart.beginPath();
      for (let k = 0; k < arr.length; k += 4) { ctxPart.moveTo(arr[k], arr[k + 1]); ctxPart.lineTo(arr[k + 2], arr[k + 3]); }
      ctxPart.stroke();
    }
  }
  function limparParticulas() {
    if (!ctxPart) return;
    ctxPart.save(); ctxPart.setTransform(1, 0, 0, 1, 0, 0); ctxPart.clearRect(0, 0, cvPart.width, cvPart.height); ctxPart.restore();
    pTem.fill(0);
  }
  function definirPausa(v) {
    pausado = v; $("fx-pausa").textContent = v ? "Retomar animação" : "Pausar animação";
    if (v) limparParticulas();
  }

  // ------------------------------------------------------------------ seleção
  function ruaDe(i) {
    const nome = segNome[i];
    const ori = new Map([[i, 1]]);
    if (!nomes[nome]) return { segs: [i], orient: [1] };
    const porNo = new Map();
    for (let j = 0; j < NS; j++) if (segNome[j] === nome) {
      for (const n of [segS[j], segE[j]]) { if (!porNo.has(n)) porNo.set(n, []); porNo.get(n).push(j); }
    }
    const fila = [i];
    while (fila.length) {
      const a = fila.shift(), o = ori.get(a);
      const fim = o > 0 ? segE[a] : segS[a], ini = o > 0 ? segS[a] : segE[a];
      for (const [n, depois] of [[fim, true], [ini, false]]) {
        for (const b of porNo.get(n) || []) {
          if (ori.has(b)) continue;
          // continuação: começa onde a anterior acaba; antecessora: acaba onde a anterior começa
          const ob = depois ? (segS[b] === n ? 1 : -1) : (segE[b] === n ? 1 : -1);
          ori.set(b, ob); fila.push(b);
        }
      }
    }
    return { segs: [...ori.keys()], orient: [...ori.values()] };
  }
  function selecionar(i, ambito) {
    if (i < 0) { sel = null; desenharSelecao(); renderSelecao(); return; }
    const amb = ambito || (sel ? sel.ambito : "rua");
    const r = amb === "rua" ? ruaDe(i) : { segs: [i], orient: [1] };
    sel = { segs: r.segs, orient: r.orient, base: i, ambito: amb, nTrocosRua: amb === "rua" ? r.segs.length : ruaDe(i).segs.length };
    desenharSelecao(); renderSelecao();
    const bloco = $("fx-sel"); if (bloco && bloco.scrollIntoView && raiz.scrollHeight > raiz.clientHeight) bloco.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  function renderSelecao() {
    if (!raiz) return;
    $("fx-sel-vazio").hidden = !!sel; $("fx-sel-corpo").hidden = !sel;
    if (!sel || fase !== "pronto") return;
    const s = sel.segs, i0 = sel.base;
    $("fx-sel-nome").textContent = nomes[segNome[i0]] || "Rua sem nome";
    let comp = 0; for (const i of s) comp += segLen[i];
    $("fx-sel-meta").textContent = `${NOME_CAT[segCat[i0]]} · ${s.length === 1 ? "1 troço" : fmt(s.length) + " troços"} · ${comp >= 1000 ? fmt(comp / 1000, 1) + " km" : fmt(comp) + " m"}`;
    raiz.querySelectorAll("#fx-ambito button").forEach(b => {
      b.setAttribute("aria-pressed", b.dataset.a === sel.ambito);
      if (b.dataset.a === "rua") b.textContent = `Toda a rua (${sel.nTrocosRua})`;
    });
    // sentido relativo às setas
    const rel = s.map((i, k) => { const d = segDir[i]; return d === 0 || d === 3 ? d : ((d === 1) === (sel.orient[k] > 0) ? 1 : 2); });
    const iguais = rel.every(v => v === rel[0]);
    const nomeSent = { 0: "Duplo", 1: "Único →", 2: "Único ←", 3: "Fechada" };
    $("fx-t-sent").textContent = iguais ? nomeSent[rel[0]] : "Misto";
    raiz.querySelectorAll("#fx-sentidos button").forEach(b => b.setAttribute("aria-pressed", iguais && +b.dataset.d === rel[0]));
    const lims = [...new Set(s.map(i => segVl[i]))].sort((a, b) => a - b);
    $("fx-t-lim").textContent = lims.length === 1 ? fmt(lims[0]) + " km/h" : fmt(lims[0]) + "–" + fmt(lims[lims.length - 1]) + " km/h";
    raiz.querySelectorAll("#fx-limites button").forEach(b => b.setAttribute("aria-pressed", lims.length === 1 && +b.dataset.v === lims[0]));
    let sv = 0; for (const i of s) sv += segVel[i] * segLen[i];
    const vm = Math.round(sv / comp);
    $("fx-t-vel").textContent = fmt(vm) + " km/h";
    $("fx-vm").value = vm; $("fx-vm-val").textContent = fmt(vm) + " km/h";
    let b = 0; for (const i of s) for (const sl of [2 * i, 2 * i + 1]) if (ativoSl[sl] && bcAtual) b = Math.max(b, bcAtual[sl]);
    const fechada = s.every(i => segDir[i] === 3);
    $("fx-t-carga").textContent = fechada ? "—" : rotuloCarga(percentil(b));
    const alterada = s.some(i => alteracoes.some(a => a.segs.includes(i)));
    $("fx-sel-repor").disabled = !alterada;
  }
  function seta(ctx, x, y, ang, t) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(ang);
    ctx.beginPath(); ctx.moveTo(-t, -t * 0.75); ctx.lineTo(t * 0.6, 0); ctx.lineTo(-t, t * 0.75); ctx.stroke(); ctx.restore();
  }
  function desenharSelecao() {
    if (!ctxSel) return;
    ctxSel.clearRect(0, 0, W, H);
    if (fase !== "pronto") return;
    const fz = fatorZoom();
    ctxSel.lineCap = "round"; ctxSel.lineJoin = "round";
    // troços alterados no cenário
    const alt = new Set(); for (const a of alteracoes) for (const i of a.segs) alt.add(i);
    ctxSel.setLineDash([6, 5]); ctxSel.strokeStyle = COR_ALTERADO; ctxSel.lineWidth = 4.5 * fz;
    for (const i of alt) if (visivel(i, 20)) { tracar(ctxSel, i); ctxSel.stroke(); }
    ctxSel.setLineDash([]);
    // zonas 30 do cenário
    for (const a of alteracoes) if (a.tipo === "zona30" && a.poligono) poligono(a.poligono, "rgba(232,121,249,.10)", "rgba(232,121,249,.7)", [5, 5]);
    // seleção com setas de orientação
    if (sel) {
      ctxSel.strokeStyle = "rgba(255,255,255,.92)"; ctxSel.lineWidth = 7 * fz;
      for (const i of sel.segs) if (visivel(i, 20)) { tracar(ctxSel, i); ctxSel.stroke(); }
      ctxSel.strokeStyle = "#0B0E1A"; ctxSel.lineWidth = 2;
      sel.segs.forEach((i, k) => {
        if (!visivel(i, 20)) return;
        const g = segG[i], n = g.length / 2, o = sel.orient[k];
        let c = 0, prox = 14;                 // seta a cada 46 px ao longo do troço
        for (let j = 0; j < n - 1; j++) {
          const ax = px(g[2 * j]), ay = py(g[2 * j + 1]), bx = px(g[2 * j + 2]), by = py(g[2 * j + 3]);
          const L = Math.hypot(bx - ax, by - ay);
          const ang = Math.atan2(by - ay, bx - ax) + (o > 0 ? 0 : Math.PI);
          while (L > 0 && prox < c + L) {
            const f = (prox - c) / L;
            seta(ctxSel, ax + (bx - ax) * f, ay + (by - ay) * f, ang, 3.2);
            prox += 46;
          }
          c += L;
        }
      });
    }
    if (desenho && desenho.pts.length) poligono(desenho.pts, "rgba(250,204,21,.12)", "#facc15", null, true);
  }
  function poligono(pts, fill, stroke, dash, vertices) {
    ctxSel.beginPath();
    pts.forEach((p, k) => { const c = map.latLngToContainerPoint(p); if (k) ctxSel.lineTo(c.x, c.y); else ctxSel.moveTo(c.x, c.y); });
    if (pts.length > 2) ctxSel.closePath();
    ctxSel.fillStyle = fill; if (pts.length > 2) ctxSel.fill();
    ctxSel.setLineDash(dash || []); ctxSel.strokeStyle = stroke; ctxSel.lineWidth = 2; ctxSel.stroke(); ctxSel.setLineDash([]);
    if (vertices) for (const p of pts) { const c = map.latLngToContainerPoint(p); ctxSel.beginPath(); ctxSel.arc(c.x, c.y, 4, 0, 7); ctxSel.fillStyle = stroke; ctxSel.fill(); }
  }
  function maisProximo(cp) {
    let best = -1, bd = 12;
    for (let i = 0; i < NS; i++) {
      if (cp.x < px(segBox[4 * i]) - 12 || cp.x > px(segBox[4 * i + 2]) + 12 || cp.y < py(segBox[4 * i + 1]) - 12 || cp.y > py(segBox[4 * i + 3]) + 12) continue;
      const g = segG[i];
      for (let j = 0; j + 3 < g.length; j += 2) {
        const ax = px(g[j]), ay = py(g[j + 1]), dx = px(g[j + 2]) - ax, dy = py(g[j + 3]) - ay, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, ((cp.x - ax) * dx + (cp.y - ay) * dy) / l2)) : 0;
        const d = Math.hypot(cp.x - (ax + t * dx), cp.y - (ay + t * dy));
        if (d < bd) { bd = d; best = i; }
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ alterações
  function rotuloSel() {
    const nome = nomes[segNome[sel.base]] || "Rua sem nome";
    return sel.ambito === "rua" || sel.segs.length > 1 ? nome : nome + " (1 troço)";
  }
  function juntar(a) {
    // uma nova alteração do mesmo tipo sobre os mesmos troços substitui a anterior
    const k = alteracoes.findIndex(b => b.tipo === a.tipo && b.segs.length === a.segs.length && b.segs.every((v, j) => v === a.segs[j]));
    a.id = ++seqAlt;
    if (k >= 0) alteracoes[k] = a; else alteracoes.push(a);
    recalcular();
  }
  function mudarSentido(rel) {
    if (!sel) return;
    const valores = sel.segs.map((i, k) => rel === 0 || rel === 3 ? rel : (rel === 1) === (sel.orient[k] > 0) ? 1 : 2);
    if (valores.every((v, k) => segDir[sel.segs[k]] === v)) { aviso("Esta rua já está assim. Nada a alterar."); return; }
    const txt = { 0: "duplo sentido", 1: "sentido único (setas)", 2: "sentido único (contra as setas)", 3: "fechada ao trânsito" }[rel];
    juntar({ tipo: "sentido", segs: sel.segs.slice(), valores, rotulo: `${rotuloSel()} — ${txt}` });
  }
  function mudarLimite(v) {
    if (!sel) return;
    if (sel.segs.every(i => segVl[i] === v)) { aviso("O limite já é " + v + " km/h. Nada a alterar."); return; }
    alteracoes = alteracoes.filter(a => !(a.tipo === "velocidade" && a.segs.every(i => sel.segs.includes(i))));
    juntar({ tipo: "limite", segs: sel.segs.slice(), valor: v, rotulo: `${rotuloSel()} — limite ${v} km/h` });
  }
  function mudarVelocidade(v) {
    if (!sel) return;
    if (sel.segs.every(i => Math.round(segVel[i]) === v)) { aviso("A velocidade média já é " + v + " km/h."); return; }
    juntar({ tipo: "velocidade", segs: sel.segs.slice(), valor: v, rotulo: `${rotuloSel()} — velocidade média ${v} km/h` });
  }
  function reporSelecao() {
    if (!sel) return;
    const alvo = new Set(sel.segs);
    alteracoes = alteracoes.map(a => {
      if (a.tipo === "zona30") return a;
      const keep = a.segs.map((i, k) => alvo.has(i) ? -1 : k).filter(k => k >= 0);
      if (keep.length === a.segs.length) return a;
      if (!keep.length) return null;
      return { ...a, segs: keep.map(k => a.segs[k]), valores: a.valores ? keep.map(k => a.valores[k]) : undefined };
    }).filter(Boolean);
    recalcular();
  }
  function desfazer(id) { alteracoes = alteracoes.filter(a => a.id !== id); recalcular(); }

  // zona 30
  function iniciarDesenho() {
    if (fase !== "pronto") return;
    desenho = { pts: [] };
    $("fx-z30-inicio").hidden = true; $("fx-z30-ativo").hidden = false; $("fx-z30-ok").disabled = true;
    faixa.hidden = false; map.doubleClickZoom.disable(); map.getContainer().classList.add("fx-a-desenhar");
    desenharSelecao();
  }
  function cancelarDesenho() {
    if (!desenho) return;
    desenho = null;
    if ($("fx-z30-inicio")) { $("fx-z30-inicio").hidden = false; $("fx-z30-ativo").hidden = true; }
    if (faixa) faixa.hidden = true;
    if (map) { map.doubleClickZoom.enable(); map.getContainer().classList.remove("fx-a-desenhar"); }
    desenharSelecao();
  }
  function dentro(x, y, poly) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  }
  function concluirDesenho() {
    if (!desenho || desenho.pts.length < 3) return;
    const poly = desenho.pts.map(p => merc(p[1], p[0]));
    const incluirN = $("fx-z30-n").checked, segs = [];
    for (let i = 0; i < NS; i++) {
      const c = segCat[i];
      if (c === "A" || (!incluirN && (c === "N" || c === "R"))) continue;
      const g = segG[i], m = Math.floor(g.length / 4) * 2;
      const mx = (g[m] + g[g.length - 2 - m]) / 2, my = (g[m + 1] + g[g.length - 1 - m]) / 2;
      if (dentro(mx, my, poly)) segs.push(i);
    }
    const pts = desenho.pts.slice();
    cancelarDesenho();
    if (!segs.length) { aviso("A zona desenhada não tem ruas. Desenha-a sobre a rede viária."); return; }
    const nZ = alteracoes.filter(a => a.tipo === "zona30").length + 1;
    juntar({ tipo: "zona30", segs, valor: 30, poligono: pts, rotulo: `Zona 30 n.º ${nZ} — ${fmt(segs.length)} troços` });
  }

  // ------------------------------------------------------------------ cenário: painel, guardar, abrir
  function renderCenario() {
    if (!raiz || fase !== "pronto") return;
    const tem = alteracoes.length > 0;
    $("fx-cen-vazio").hidden = tem; $("fx-cen-corpo").hidden = !tem; $("fx-guardar").disabled = !tem;
    if (!tem) return;
    let mais = 0, menos = 0; const porNome = new Map();
    for (let sl = 0; sl < NSL; sl++) {
      const a = bcBase[sl], b = bcAtual[sl]; if (a + b <= 0) continue;
      const d = difRel(sl); if (d > 0.35) mais++; else if (d < -0.35) menos++;
      const ganho = (b - a) / bMax;
      if (ganho > 0.002) { const i = sl >> 1, nm = segNome[i]; const r = porNome.get(nm); if (!r || ganho > r.g) porNome.set(nm, { g: ganho, i }); }
    }
    const linhas = [];
    if (indic && indic.compBase) {
      const dv = (indic.compCen - indic.compBase) / indic.compBase * 100;
      const zero = Math.abs(dv) < 0.05, cls = zero ? "" : dv > 0 ? "pior" : "melhor";
      const txt = zero ? "igual" : (dv > 0 ? "+" : "−") + fmt(Math.abs(dv), 1) + "%";
      linhas.push(`<div><span>Tempo médio de viagem</span><b>${fmt(indic.compBase / 60, 1)} → ${fmt(indic.compCen / 60, 1)} min <em class="${cls}">${txt}</em></b></div>`);
    }
    if (indic && indic.perdidos > 0)
      linhas.push(`<div><span>Percursos que deixam de ser possíveis</span><b><em class="pior">${fmt(indic.perdidos / indic.pares * 100, 1)}%</em></b></div>`);
    linhas.push(`<div><span>Troços com bastante mais carga</span><b><em class="mais">${fmt(mais)}</em></b></div>`);
    linhas.push(`<div><span>Troços com bastante menos carga</span><b><em class="menos">${fmt(menos)}</em></b></div>`);
    $("fx-ind").innerHTML = linhas.join("");
    const top = [...porNome.entries()].filter(([nm]) => nomes[nm]).sort((x, y) => y[1].g - x[1].g).slice(0, 5);
    $("fx-top-t").hidden = !top.length;
    $("fx-top").innerHTML = top.map(([nm, r]) => `<li><button type="button" class="fx-link" data-i="${r.i}">${esc(nomes[nm])}</button></li>`).join("");
    $("fx-top").querySelectorAll("button").forEach(b => b.addEventListener("click", () => irPara(+b.dataset.i)));
    $("fx-alts").innerHTML = alteracoes.map(a => `<li><span>${esc(a.rotulo)}</span><button type="button" class="fx-x" data-id="${a.id}" aria-label="Desfazer: ${esc(a.rotulo)}" title="Desfazer">×</button></li>`).join("");
    $("fx-alts").querySelectorAll("button").forEach(b => b.addEventListener("click", () => desfazer(+b.dataset.id)));
  }
  function irPara(i) {
    const b = segBox, a = map.unproject([b[4 * i], b[4 * i + 1]], 0), c = map.unproject([b[4 * i + 2], b[4 * i + 3]], 0);
    map.fitBounds(L.latLngBounds(a, c), { maxZoom: 16, padding: [80, 80] });
    selecionar(i, "rua");
  }
  function guardarCenario() {
    const dados = {
      formato: "fluxo-transito-cenario", versao: 1, rede: D.gerado, criado: new Date().toISOString(),
      alteracoes: alteracoes.map(a => ({ tipo: a.tipo, rotulo: a.rotulo, chaves: a.segs.map(i => chaves[i]),
        valores: a.valores, valor: a.valor, poligono: a.poligono })),
    };
    const blob = new Blob([JSON.stringify(dados, null, 1)], { type: "application/json" });
    const url = URL.createObjectURL(blob), el = document.createElement("a");
    el.href = url; el.download = "cenario-fluxo-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(el); el.click(); el.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    aviso("Cenário guardado na pasta de transferências.");
  }
  function abrirCenario(ev) {
    const f = ev.target.files && ev.target.files[0]; ev.target.value = "";
    if (!f || fase !== "pronto") return;
    if (f.size > 5e6) { estado("Ficheiro demasiado grande para um cenário.", true); return; }
    f.text().then(txt => {
      const J = JSON.parse(txt);
      if (!J || J.formato !== "fluxo-transito-cenario" || !Array.isArray(J.alteracoes)) throw new Error("formato");
      const idx = new Map(chaves.map((k, i) => [k, i]));
      const TIPOS = ["sentido", "limite", "velocidade", "zona30"];
      let falta = 0; const novas = [];
      for (const a of J.alteracoes) {
        if (!TIPOS.includes(a.tipo) || !Array.isArray(a.chaves)) continue;
        const segs = [], valores = [];
        a.chaves.forEach((k, j) => {
          const i = idx.get(String(k));
          if (i === undefined) { falta++; return; }
          segs.push(i);
          if (a.tipo === "sentido") valores.push(Math.max(0, Math.min(3, Math.round(+a.valores[j] || 0))));
        });
        if (!segs.length) continue;
        const valor = Math.max(5, Math.min(130, Math.round(+a.valor || 50)));
        const poligono = Array.isArray(a.poligono) ? a.poligono.filter(p => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1])).map(p => [+p[0], +p[1]]) : undefined;
        novas.push({ id: ++seqAlt, tipo: a.tipo, segs, valores: a.tipo === "sentido" ? valores : undefined,
          valor: a.tipo === "sentido" ? undefined : valor, poligono, rotulo: String(a.rotulo || a.tipo).slice(0, 140) });
      }
      alteracoes = novas;
      recalcular();
      setTimeout(() => falta ? estado(`Cenário aberto. ${fmt(falta)} troços já não existem na rede atual e foram ignorados.`) : aviso("Cenário aberto."), 400);
    }).catch(() => estado("Não foi possível abrir este ficheiro. Escolhe um cenário guardado nesta página.", true));
  }

  // ------------------------------------------------------------------ cor e legenda
  function definirModo(m) {
    modo = m;
    raiz.querySelectorAll("#fx-modo button").forEach(b => b.setAttribute("aria-pressed", b.dataset.m === m));
    legenda(); desenharRede(); limparParticulas();
  }
  function legenda() {
    const el = $("fx-legenda"); if (!el) return;
    if (modo === "sentido") {
      el.innerHTML = `<div class="fx-chave"><i style="background:${COR_UNICO}"></i>Sentido único</div>
        <div class="fx-chave"><i style="background:${COR_DUPLO}"></i>Duplo sentido (circula pela direita)</div>
        <div class="fx-chave"><i class="tr"></i>Fechada ao trânsito (simulação)</div>`;
    } else if (modo === "dif") {
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,#3b82f6,#93c5fd,#6b7280,#facc15,#fb923c,#ff2d55)"></div>
        <div class="fx-rampa-t"><span>menos tráfego</span><span>igual</span><span>mais tráfego</span></div>
        <div class="fx-dica">Comparação com a situação atual. Tracejado lilás: o que alteraste.</div>`;
    } else if (modo === "carga") {
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,${RAMPA_CARGA.join(",")})"></div>
        <div class="fx-rampa-t"><span>pouco usada</span><span>eixo principal</span></div>
        <div class="fx-dica">Por onde passam os percursos mais rápidos da rede. Não é contagem de carros.</div>`;
    } else {
      const stops = [];
      for (let v = 0; v <= VEL_MAX_BIN; v += 10) stops.push(`${corVel(v)} ${(v / VEL_MAX_BIN * 100).toFixed(1)}%`);
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,${stops.join(",")})"></div>
        <div class="fx-rampa-t"><span>10</span><span>30</span><span>50</span><span>70</span><span>90</span><span>110 km/h</span></div>
        <div class="fx-dica">Velocidade média estimada por troço (ver "Como isto é calculado").</div>`;
    }
  }

  // ------------------------------------------------------------------ eventos do mapa e teclado
  function aposMover() {
    if (!ativo || fase !== "pronto") return;
    atualizarVista(); construirTabela(); desenharRede(); desenharSelecao();
    for (let p = 0; p < MAX_PART; p++) nascer(p);
    limparParticulas();
  }
  function ligarEventos() {
    let rafMov = 0;
    map.on("movestart zoomstart", () => { if (!ativo) return; emMovimento = true; limparParticulas(); });
    map.on("move", () => {
      if (!ativo || fase !== "pronto" || rafMov) return;
      rafMov = requestAnimationFrame(() => { rafMov = 0; atualizarVista(); desenharRede(); desenharSelecao(); });
    });
    map.on("zoomanim", () => { if (!ativo) return; ctxRede.clearRect(0, 0, W, H); ctxSel.clearRect(0, 0, W, H); });
    map.on("moveend zoomend", () => { if (!ativo) return; emMovimento = false; aposMover(); });
    map.on("click", ev => {
      if (!ativo || fase !== "pronto") return;
      if (desenho) {
        const p = [ev.latlng.lat, ev.latlng.lng], u = desenho.pts[desenho.pts.length - 1];
        if (u) { const a = map.latLngToContainerPoint(u), b = ev.containerPoint; if (Math.hypot(a.x - b.x, a.y - b.y) < 6) return; }
        desenho.pts.push(p); $("fx-z30-ok").disabled = desenho.pts.length < 3;
        desenharSelecao(); return;
      }
      selecionar(maisProximo(ev.containerPoint));
    });
    map.on("dblclick", () => { if (ativo && desenho && desenho.pts.length >= 3) concluirDesenho(); });
    window.addEventListener("resize", () => { if (!cvRede) return; redimensionar(); if (ativo) aposMover(); });
    document.addEventListener("keydown", ev => {
      if (!ativo || ev.key !== "Escape") return;
      if (desenho) cancelarDesenho(); else if (sel) selecionar(-1);
    });
  }

  return { ativar, desativar };
})();
