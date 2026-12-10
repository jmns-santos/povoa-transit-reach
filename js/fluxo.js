/* Fluxo de Trânsito — aba do Póvoa Transit Reach.
 *
 * Simulador de tráfego da rede viária municipal:
 *  - procura: viagens de carro da hora escolhida (zonas com habitantes e empregos, portas de
 *    entrada do concelho), em data/road/fluxo.json, gerado por pipeline/build_fluxo.py;
 *  - oferta: capacidade e velocidade de cada troço a partir da largura, número de vias,
 *    pavimento, inclinação (LiDAR) e limite de velocidade;
 *  - afetação: equilíbrio de Wardrop (Frank-Wolfe com curvas BPR) em js/fluxo-motor.js, num
 *    Web Worker. Fechar uma rua, inverter um sentido, baixar um limite ou tirar uma via faz
 *    o trânsito redistribuir-se e mostra onde congestiona.
 * As partículas mostram os veículos: mais partículas onde passa mais trânsito, mais lentas
 * onde há congestionamento. Nada sai do browser; os cenários podem ser guardados num ficheiro.
 */
"use strict";
window.FluxoTransito = (function () {
  // ------------------------------------------------------------------ constantes
  const MAX_PART = 12000, NBINS = 24;
  const LIMITES = [20, 30, 40, 50, 70, 90, 120];
  const LARG = { A: 2.6, N: 2.1, R: 1.7, M: 1.7, L: 1.25, O: 0.95 };
  const NOME_CAT = { A: "Autoestrada", N: "Estrada nacional ou regional", R: "Ramal", M: "Estrada municipal",
    L: "Arruamento ou caminho municipal", O: "Rua local" };
  const NIVEIS = [                                   // ocupação = fluxo / capacidade
    { max: 0.6, nome: "Bom", cor: "#22c55e", txt: "circula bem" },
    { max: 0.85, nome: "Médio", cor: "#f59e0b", txt: "abranda, filas curtas" },
    { max: 1.0, nome: "Mau", cor: "#ef4444", txt: "filas, perto da capacidade" },
    { max: Infinity, nome: "Mau (saturado)", cor: "#c026d3", txt: "acima da capacidade" },
  ];
  const RAMPA_VEL = [[5, "#c026d3"], [12, "#ef4444"], [22, "#f59e0b"], [32, "#eab308"], [45, "#84cc16"], [70, "#22c55e"], [100, "#38bdf8"]];
  const RAMPA_CAP = [[0, "#7f1d1d"], [300, "#ef4444"], [600, "#f59e0b"], [900, "#eab308"], [1500, "#84cc16"], [2500, "#22c55e"], [3600, "#38bdf8"]];
  const RAMPA_CARGA_U = [[0, "#1e293b"], [10, "#334155"], [40, "#0ea5e9"], [90, "#a3e635"], [160, "#facc15"], [240, "#f97316"], [300, "#ef4444"]];
  const RAMPA_FLUXO = [[0, "#1e3a5f"], [100, "#2563eb"], [300, "#06b6d4"], [600, "#a3e635"], [900, "#facc15"], [1300, "#f97316"], [1800, "#ef4444"]];
  const PED_COR = ["#475569", "#38bdf8", "#64748b", "#94a3b8", "#22c55e", "#a3e635", "#f59e0b", "#ef4444"];
  const PAV = ["Betuminoso", "Cubo ou calçada", "Terra", "Outro"];
  const COR_UNICO = "#fbbf24", COR_DUPLO = "#7dd3fc", COR_ALTERADO = "rgba(232,121,249,.95)";
  const PERIODOS = { manha: "ponta da manhã (8h–9h)", tarde: "ponta da tarde (18h–19h)", dia: "fora de ponta (meio do dia)" };

  // ------------------------------------------------------------------ estado
  let map = null, raiz = null, ativo = false, fase = "nada";   // nada | a-carregar | pronto | erro
  let D = null, M = null, S = null, NS = 0, NSL = 0, NN = 0, nomes = null, comp = null;
  let segG, segCum, segBox, chaves, grau;
  let ov0 = null, ov = null;                  // atributos originais e do cenário (dir, vl, vias, capf)
  let redeBase = null, rede = null;           // capacidade/tempos de cada troço dirigido
  let base = null, atual = null;              // resultados da afetação (situação atual e cenário)
  const cacheBase = {};
  let periodo = "manha", fatorProcura = 1, fonte = "np", marcarEmp = false;
  let saidas = null;                          // troços dirigidos que saem de cada nó (para as partículas)
  let latMed = 41.4;
  let alteracoes = [], seqAlt = 0;
  let modo = "nivel", mostrarRede = true, pausado = false;
  let nPart = 5000, velPx = 30, rasto = 0.9;
  let sel = null, desenho = null;
  let cvRede, cvPart, cvSel, ctxRede, ctxPart, ctxSel, faixa;
  let W = 0, H = 0, DPR = 1, escala = 1, ox = 0, oy = 0, mpp = 1, zoomAtual = 15;
  let emMovimento = false, raf = 0, ultimo = 0;
  let worker = null, pedido = 0;
  const $ = id => document.getElementById(id);
  const fmt = (v, d = 0) => Number(v).toLocaleString("pt-PT", { minimumFractionDigits: d, maximumFractionDigits: d });
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const nivelDe = vc => NIVEIS.findIndex(n => vc < n.max);

  // ------------------------------------------------------------------ API
  function ativar(opts) {
    map = opts.map; raiz = opts.painel; ativo = true;
    if (fase === "nada") {
      montarPainel(); criarCamadas(); ligarEventos(); carregar();
      if (map.getZoom() < 14) map.setView([41.3815, -8.7605], 14);
    }
    mostrarCamadas(true);
    if (fase === "pronto") { aposMover(); arrancarAnimacao(); }
  }
  function desativar() {
    ativo = false; cancelarDesenho(); mostrarCamadas(false);
    cancelAnimationFrame(raf); raf = 0;
  }

  // ------------------------------------------------------------------ painel
  function montarPainel() {
    raiz.innerHTML = `
      <div class="brand"><span class="demo-badge" style="background:#7FD6FF">MODELO DE TRÁFEGO · PROCURA ESTIMADA</span></div>
      <h1>Como circula o trânsito?</h1>
      <p class="lead">Simulação da hora de ponta na rede viária da Póvoa. Fecha uma rua, inverte um sentido ou tira uma via e vê para onde vai o trânsito e onde congestiona.</p>
      <div class="fx-estado" id="fx-estado" role="status" aria-live="polite">A carregar a rede viária…</div>

      <div class="fx-sec">
        <div class="fx-sec-h"><span>Hora a simular</span></div>
        <div class="fx-seg" id="fx-periodo" role="group" aria-label="Hora a simular">
          <button type="button" data-p="manha" aria-pressed="true">Ponta manhã</button>
          <button type="button" data-p="tarde" aria-pressed="false">Ponta tarde</button>
          <button type="button" data-p="dia" aria-pressed="false">Fora de ponta</button>
        </div>
        <div class="fx-linha"><label for="fx-procura">Procura</label><input id="fx-procura" type="range" min="50" max="150" step="5" value="100"></div>
        <div class="fx-dica" id="fx-procura-txt"></div>
        <div id="fx-fonte-bloco" hidden>
          <div class="fx-rot">Habitantes a partir de</div>
          <div class="fx-seg fx-seg-2" id="fx-fonte" role="group" aria-label="Fonte dos habitantes">
            <button type="button" data-f="np" aria-pressed="true">Números de polícia</button>
            <button type="button" data-f="censos" aria-pressed="false">Censos 2021</button>
          </div>
        </div>
      </div>

      <div class="fx-sec">
        <div class="fx-sec-h"><span>Cor do mapa</span></div>
        <div class="fx-seg fx-seg-4" id="fx-modo" role="group" aria-label="Cor do mapa">
          <button type="button" data-m="nivel" aria-pressed="true">Nível</button>
          <button type="button" data-m="fluxo" aria-pressed="false">Fluxo</button>
          <button type="button" data-m="velocidade" aria-pressed="false">Velocidade</button>
          <button type="button" data-m="capacidade" aria-pressed="false">Capacidade</button>
          <button type="button" data-m="carga" aria-pressed="false">Carga urbana</button>
          <button type="button" data-m="peoes" aria-pressed="false">Peões</button>
          <button type="button" data-m="sentido" aria-pressed="false">Sentido</button>
          <button type="button" data-m="dif" aria-pressed="false" disabled title="Disponível depois de simulares uma alteração">Diferença</button>
        </div>
        <div id="fx-legenda" class="fx-legenda"></div>
        <details class="fx-mini">
          <summary>Ajustar animação</summary>
          <div class="fx-linha"><label for="fx-n">Partículas</label><input id="fx-n" type="range" min="500" max="12000" step="250" value="5000"></div>
          <div class="fx-linha"><label for="fx-vel">Rapidez</label><input id="fx-vel" type="range" min="5" max="110" step="1" value="30"></div>
          <div class="fx-linha"><label for="fx-rasto">Rasto</label><input id="fx-rasto" type="range" min="0.70" max="0.97" step="0.01" value="0.90"></div>
          <div class="fx-linha">
            <button type="button" class="fx-btn" id="fx-pausa">Pausar animação</button>
            <label class="fx-chk"><input type="checkbox" id="fx-rede" checked> Mostrar rede</label>
          </div>
        </details>
      </div>

      <div class="fx-sec">
        <div class="fx-sec-h"><span>Rede nesta hora</span></div>
        <div id="fx-rede-ind"></div>
      </div>

      <div class="fx-sec" id="fx-sel">
        <div class="fx-sec-h"><span>Rua selecionada</span></div>
        <div class="fx-vazio" id="fx-sel-vazio">Clica numa rua no mapa para veres o fluxo, a capacidade, a largura, o espaço para passeio e a inclinação — e para simulares alterações.</div>
        <div id="fx-sel-corpo" hidden>
          <div class="fx-sel-titulo"><b id="fx-sel-nome"></b><button type="button" class="fx-x" id="fx-sel-fechar" aria-label="Fechar seleção">×</button></div>
          <div class="fx-sel-meta" id="fx-sel-meta"></div>
          <div class="fx-tiles" id="fx-tiles"></div>
          <div class="fx-ficha" id="fx-ficha"></div>
          <div id="fx-controlos">
            <div class="fx-seg fx-seg-2" id="fx-ambito" role="group" aria-label="O que alterar">
              <button type="button" data-a="rua" aria-pressed="true">Toda a rua</button>
              <button type="button" data-a="troco" aria-pressed="false">Só este troço</button>
            </div>
            <div class="fx-rot">Sentido <small>(as setas no mapa mostram a orientação)</small></div>
            <div class="fx-grade" id="fx-sentidos">
              <button type="button" data-d="0">⇄ Duplo sentido</button>
              <button type="button" data-d="1">→ Sentido das setas</button>
              <button type="button" data-d="2">← Contra as setas</button>
              <button type="button" data-d="3">✕ Fechar ao trânsito</button>
            </div>
            <div class="fx-rot">Limite de velocidade <small>km/h</small></div>
            <div class="fx-chips" id="fx-limites">${LIMITES.map(v => `<button type="button" data-v="${v}">${v}</button>`).join("")}</div>
            <div class="fx-rot">Vias por sentido</div>
            <div class="fx-chips" id="fx-vias">
              <button type="button" data-v="0">Pela largura</button><button type="button" data-v="1">1</button><button type="button" data-v="2">2</button>
            </div>
            <div class="fx-rot">Capacidade disponível</div>
            <div class="fx-chips" id="fx-capf">
              ${[100, 75, 50, 25].map(v => `<button type="button" data-v="${v}">${v}%</button>`).join("")}
            </div>
            <div class="fx-dica">Para obras, estacionamento em 2.ª fila, cargas e descargas ou um semáforo novo.</div>
            <button type="button" class="fx-btn fx-larga" id="fx-sel-repor">Repor esta rua</button>
          </div>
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

      <div class="fx-sec">
        <div class="fx-sec-h"><span>Novo empreendimento</span></div>
        <div class="fx-dica" style="margin-top:0">Junta habitantes e empregos num sítio e vê o trânsito que geram.</div>
        <div class="fx-linha"><label for="fx-emp-fogos">Fogos</label><input id="fx-emp-fogos" class="fx-num" type="number" min="0" max="5000" step="10" value="100" inputmode="numeric"></div>
        <div class="fx-linha"><label for="fx-emp-empregos">Empregos <small>(comércio, serviços)</small></label><input id="fx-emp-empregos" class="fx-num" type="number" min="0" max="10000" step="10" value="0" inputmode="numeric"></div>
        <button type="button" class="fx-btn fx-larga" id="fx-emp-marcar">Marcar o local no mapa</button>
      </div>

      <div class="fx-sec" id="fx-cen">
        <div class="fx-sec-h"><span>Cenário</span></div>
        <div class="fx-vazio" id="fx-cen-vazio">Ainda sem alterações. A comparação com a situação atual aparece quando simulares uma mudança.</div>
        <div id="fx-cen-corpo" hidden>
          <table class="fx-tabela" id="fx-comp"></table>
          <div class="fx-rot" id="fx-top-t">Ruas com mais trânsito</div>
          <ol class="fx-top" id="fx-top"></ol>
          <div class="fx-rot" id="fx-pior-t">Ruas que passam a nível mau</div>
          <ol class="fx-top" id="fx-pior"></ol>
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
        <div id="fx-metodo"></div>
      </details>`;

    raiz.querySelectorAll("#fx-periodo button").forEach(b => b.addEventListener("click", () => mudarPeriodo(b.dataset.p)));
    $("fx-procura").addEventListener("input", e => { $("fx-procura-txt").textContent = textoProcura(+e.target.value / 100); });
    $("fx-procura").addEventListener("change", e => { fatorProcura = +e.target.value / 100; recalcular(true); });
    raiz.querySelectorAll("#fx-modo button").forEach(b => b.addEventListener("click", () => { if (!b.disabled) definirModo(b.dataset.m); }));
    $("fx-n").addEventListener("input", e => { const novo = +e.target.value; if (fase === "pronto") for (let p = nPart; p < novo; p++) nascer(p); nPart = novo; });
    $("fx-vel").addEventListener("input", e => { velPx = +e.target.value; });
    $("fx-rasto").addEventListener("input", e => { rasto = +e.target.value; });
    $("fx-pausa").addEventListener("click", () => definirPausa(!pausado));
    $("fx-rede").addEventListener("change", e => { mostrarRede = e.target.checked; desenharRede(); });
    $("fx-sel-fechar").addEventListener("click", () => selecionar(-1));
    raiz.querySelectorAll("#fx-ambito button").forEach(b => b.addEventListener("click", () => { if (sel) selecionar(sel.base, b.dataset.a); }));
    raiz.querySelectorAll("#fx-sentidos button").forEach(b => b.addEventListener("click", () => mudarSentido(+b.dataset.d)));
    raiz.querySelectorAll("#fx-limites button").forEach(b => b.addEventListener("click", () => mudarValor("limite", +b.dataset.v)));
    raiz.querySelectorAll("#fx-vias button").forEach(b => b.addEventListener("click", () => mudarValor("vias", +b.dataset.v)));
    raiz.querySelectorAll("#fx-capf button").forEach(b => b.addEventListener("click", () => mudarValor("capacidade", +b.dataset.v / 100)));
    $("fx-sel-repor").addEventListener("click", reporSelecao);
    raiz.querySelectorAll("#fx-fonte button").forEach(b => b.addEventListener("click", () => {
      if (fonte === b.dataset.f) return;
      fonte = b.dataset.f;
      raiz.querySelectorAll("#fx-fonte button").forEach(x => x.setAttribute("aria-pressed", x === b));
      recalcular(true);
    }));
    $("fx-emp-marcar").addEventListener("click", () => {
      if (fase !== "pronto") return;
      cancelarDesenho();
      window.dispatchEvent(new CustomEvent("fluxo-painel", { detail: { recolher: true } }));
      marcarEmp = true; faixaTexto("Toca ou clica no local do empreendimento.", false); faixa.hidden = false;
      map.getContainer().classList.add("fx-a-desenhar");
    });
    $("fx-z30").addEventListener("click", iniciarDesenho);
    $("fx-z30-ok").addEventListener("click", concluirDesenho);
    $("fx-z30-cancel").addEventListener("click", cancelarDesenho);
    $("fx-repor-tudo").addEventListener("click", () => { alteracoes = []; recalcular(false); });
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
  function aviso(t) {
    estado(t); clearTimeout(avisoT);
    avisoT = setTimeout(() => { if ($("fx-estado") && $("fx-estado").textContent === t) estado(""); }, 4500);
  }
  function textoProcura(f) {
    if (!D) return "";
    const od = fonte === "censos" && D.od_censos ? D.od_censos : D.od;
    const tot = od.total * f * (periodo === "dia" ? 0.6 : 1);
    return `${fmt(f * 100)}% da procura estimada: cerca de ${fmt(Math.round(tot / 100) * 100)} viagens de carro na ${PERIODOS[periodo]}.`;
  }

  // ------------------------------------------------------------------ dados
  function carregar() {
    fase = "a-carregar"; estado("A carregar a rede viária…");
    fetch("data/road/fluxo.json").then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(dados => {
        if (!dados.versao || dados.versao < 3) throw new Error("versão");
        D = dados; prepararDados(); fase = "pronto";
        $("fx-procura-txt").textContent = textoProcura(1);
        $("fx-fonte-bloco").hidden = !D.od_censos;
        if (!D.od_censos) fonte = "censos";
        metodo();
        recalcular(true);
      })
      .catch(() => {
        fase = "erro";
        raiz.querySelector("#fx-estado").innerHTML = 'Não foi possível carregar a rede viária. <button type="button" class="fx-btn" id="fx-tentar">Tentar de novo</button>';
        $("fx-estado").classList.add("erro"); $("fx-estado").hidden = false;
        $("fx-tentar").addEventListener("click", () => carregar());
      });
  }
  function merc(lon, lat) {
    const s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360 * 256, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256];
  }
  function prepararDados() {
    M = window.FluxoMotor;
    const E = D.escala;
    S = D.segs; nomes = D.nomes; NS = S.s.length; NSL = 2 * NS; NN = D.nos.length / 2;
    comp = M.comprimentos(D);
    segG = new Array(NS); segCum = new Array(NS); segBox = new Float64Array(NS * 4); chaves = new Array(NS);
    let somaLat = 0;
    for (let i = 0; i < NS; i++) {
      const g = S.g[i], n = g.length / 2, a = new Float64Array(n * 2), cum = new Float64Array(n);
      let ix = 0, iy = 0, plon = 0, plat = 0, acc = 0, fx = 0, fy = 0, x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (let j = 0; j < n; j++) {
        ix += g[2 * j]; iy += g[2 * j + 1];
        if (!j) { fx = ix; fy = iy; }
        const lon = ix / E, lat = iy / E, p = merc(lon, lat);
        a[2 * j] = p[0]; a[2 * j + 1] = p[1];
        if (j) acc += Math.hypot((lon - plon) * Math.cos(lat * Math.PI / 180) * 111320, (lat - plat) * 110540);
        cum[j] = acc; plon = lon; plat = lat;
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      }
      chaves[i] = fx + "," + fy + "," + ix + "," + iy;
      segG[i] = a; segCum[i] = cum;
      segBox[4 * i] = x0; segBox[4 * i + 1] = y0; segBox[4 * i + 2] = x1; segBox[4 * i + 3] = y1;
      somaLat += fy / E;
    }
    latMed = somaLat / NS;
    grau = new Int32Array(NN);
    for (let i = 0; i < NS; i++) if (S.k[i]) { grau[S.s[i]]++; grau[S.e[i]]++; }
    ov0 = { dir: Int8Array.from(S.d), vl: Float32Array.from(S.vl), vias: new Int8Array(NS), capf: new Float32Array(NS).fill(1) };
    redeBase = M.prepararRede(D, comp, ov0);
  }

  // ------------------------------------------------------------------ cenário -> rede -> afetação
  function aplicarCenario() {
    ov = { dir: Int8Array.from(ov0.dir), vl: Float32Array.from(ov0.vl), vias: Int8Array.from(ov0.vias), capf: Float32Array.from(ov0.capf) };
    for (const a of alteracoes) {
      a.segs.forEach((i, k) => {
        if (a.tipo === "sentido") ov.dir[i] = a.valores[k];
        else if (a.tipo === "limite" || a.tipo === "zona30") ov.vl[i] = a.valor;
        else if (a.tipo === "vias") ov.vias[i] = a.valor;
        else if (a.tipo === "capacidade") ov.capf[i] = a.valor;
      });
    }
    rede = alteracoes.length ? M.prepararRede(D, comp, ov) : redeBase;
  }
  function chaveBase() { return periodo + "|" + fatorProcura + "|" + fonte; }
  // a afetação corre num Web Worker; se o browser não o permitir (ex.: página aberta como ficheiro
  // local), corre aqui mesmo, com a página parada uns segundos
  const pendentes = new Map();
  function correrAqui(id) {
    const p = pendentes.get(id); if (!p) return;
    pendentes.delete(id);
    setTimeout(() => { try { p.ok(M.afetar(p.r, p.procura, p.opcoes)); } catch (e) { p.falha(e); } }, 30);
  }
  function obterWorker() {
    if (worker !== null) return worker;
    try {
      worker = new Worker("js/fluxo-motor.js");
      worker.onmessage = ev => {
        const m = ev.data, p = m && pendentes.get(m.id); if (!p) return;
        if (m.tipo === "progresso") { if (m.id === pedido || p.base) estado(`${p.rotulo}: iteração ${m.it} de ${m.max}…`); return; }
        pendentes.delete(m.id);
        if (m.tipo === "resultado") p.ok(m.res); else p.falha(new Error(m.msg));
      };
      worker.onerror = ev => {
        if (ev && ev.preventDefault) ev.preventDefault();
        worker = false;
        for (const id of [...pendentes.keys()]) correrAqui(id);
      };
    } catch (e) { worker = false; }
    return worker;
  }
  function pedirAfetacao(r, rotulo, ehBase) {
    const extras = ehBase ? [] : alteracoes.filter(a => a.tipo === "empreendimento").map(a => ({ zona: a.zona, pessoas: a.pessoas, empregos: a.empregos }));
    const procura = M.prepararProcura(D, periodo, fatorProcura, { fonte, extras });
    const opcoes = { maxIt: 30, gap: 0.004 };
    if (!ehBase && base) opcoes.tempoInicial = base.tempo;
    const id = ++pedido;
    return new Promise((ok, falha) => {
      pendentes.set(id, { r, procura, opcoes, rotulo, base: ehBase, ok: res => ok({ id, res }), falha });
      const w = obterWorker();
      if (w) {
        const dados = { N: r.N, from: r.from, to: r.to, ativo: r.ativo, tLivre: r.tLivre, tFixo: r.tFixo, cap: r.cap, alfa: r.alfa, beta: r.beta };
        w.postMessage({ tipo: "afetar", id, rede: dados, procura, opcoes });
        estado(`${rotulo}…`);
      } else {
        estado(`${rotulo}… (alguns segundos)`);
        correrAqui(id);
      }
    });
  }
  let pedidoBase = 0;
  async function recalcular(baseTambem) {
    if (fase !== "pronto") return;
    aplicarCenario();
    try {
      const k = chaveBase();
      if (!cacheBase[k]) {
        const meu = ++pedidoBase;
        const { res } = await pedirAfetacao(redeBase, "A calcular a situação atual", true);
        if (meu !== pedidoBase) return;
        cacheBase[k] = res;
      }
      base = cacheBase[k];
      if (alteracoes.length) {
        const t0 = performance.now();
        const { id, res } = await pedirAfetacao(rede, "A recalcular o cenário");
        if (id !== pedido) return;
        atual = res;
        aviso(`Cenário recalculado em ${fmt((performance.now() - t0) / 1000, 1)} s (${res.iteracoes} iterações).`);
      } else {
        atual = base; estado("");
      }
    } catch (e) {
      estado("Não foi possível calcular a simulação. Recarrega a página e tenta de novo.", true);
      return;
    }
    const temCen = alteracoes.length > 0, btDif = raiz.querySelector('#fx-modo button[data-m="dif"]');
    btDif.disabled = !temCen; btDif.title = temCen ? "" : "Disponível depois de simulares uma alteração";
    if (temCen && !recalcular.jaMostrou) { recalcular.jaMostrou = true; definirModo("dif", true); }
    if (!temCen) { recalcular.jaMostrou = false; if (modo === "dif") definirModo("nivel", true); }
    construirSaidas(); construirTabela(); desenharRede(); desenharSelecao();
    renderRede(); renderSelecao(); renderCenario(); legenda();
    if (ativo) { if (!raf) arrancarAnimacao(); else for (let p = 0; p < nPart; p++) nascer(p); }
    window.__fluxoPronto = true;
  }
  function mudarPeriodo(p) {
    if (p === periodo) return;
    periodo = p;
    raiz.querySelectorAll("#fx-periodo button").forEach(b => b.setAttribute("aria-pressed", b.dataset.p === p));
    $("fx-procura-txt").textContent = textoProcura(fatorProcura);
    recalcular(true);
  }

  // valores derivados por troço dirigido
  function fluxoSl(k, res) { return (res || atual).fluxo[k]; }
  function vcSl(k, r, res) { r = r || rede; return r.ativo[k] ? fluxoSl(k, res) / r.cap[k] : 0; }
  function velSl(k, r, res) {                     // km/h a circular (sem o tempo parado no cruzamento)
    r = r || rede; res = res || atual;
    if (!r.ativo[k]) return 0;
    const t = res.tempo[k] - r.tFixo[k];
    return t > 0 ? comp[k >> 1] / t * 3.6 : r.vLivre[k >> 1];
  }
  function indicadores(r, res) {
    const km = [0, 0, 0, 0]; let vht = 0, vkt = 0;
    for (let k = 0; k < NSL; k++) {
      if (!r.ativo[k]) continue;
      const L = comp[k >> 1], v = res.fluxo[k];
      km[nivelDe(v / r.cap[k])] += L / 1000;
      vht += v * res.tempo[k] / 3600; vkt += v * L / 1000;
    }
    return { km, vht, vkt, vel: vht > 0 ? vkt / vht : 0, tempo: res.tempoMedio / 60, semCaminho: res.semCaminho, total: res.total };
  }

  // ------------------------------------------------------------------ mapa
  function criarCamadas() {
    const cont = map.getContainer();
    const mk = cls => { const c = document.createElement("canvas"); c.className = "fx-camada " + cls; cont.appendChild(c); return c; };
    cvRede = mk("fx-c-rede"); cvPart = mk("fx-c-part"); cvSel = mk("fx-c-sel");
    ctxRede = cvRede.getContext("2d"); ctxPart = cvPart.getContext("2d"); ctxSel = cvSel.getContext("2d");
    faixa = document.createElement("div"); faixa.className = "fx-faixa"; faixa.hidden = true;
    cont.appendChild(faixa);
    L.DomEvent.disableClickPropagation(faixa);
    faixa.addEventListener("click", ev => {
      const b = ev.target.closest("button"); if (!b) return;
      if (b.dataset.a === "ok") concluirDesenho();
      else if (b.dataset.a === "cancelar") { if (marcarEmp) pararMarcar(); else cancelarDesenho(); }
    });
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
  function rampa(R, v) {
    if (v <= R[0][0]) return R[0][1];
    for (let k = 1; k < R.length; k++) if (v <= R[k][0]) return mistura(R[k - 1][1], R[k][1], (v - R[k - 1][0]) / (R[k][0] - R[k - 1][0]));
    return R[R.length - 1][1];
  }
  function cargaDens(i) { return S.hab ? S.hab[i] / Math.max(comp[i], 20) * 100 : 0; }   // habitantes por 100 m
  function difFluxo(k) { return atual.fluxo[k] - (redeBase.ativo[k] ? base.fluxo[k] : 0); }
  function corDif(d) {
    const a = Math.abs(d);
    if (a < 30) return "#6b7280";
    if (d > 0) return a > 300 ? "#c026d3" : a > 120 ? "#ef4444" : "#f59e0b";
    return a > 300 ? "#1d4ed8" : a > 120 ? "#3b82f6" : "#93c5fd";
  }
  // as partículas agrupam-se por cor (NBINS caixas) para desenhar depressa
  function binSlot(k) {
    if (modo === "sentido") return ov.dir[k >> 1] === 0 ? 0 : 1;
    if (modo === "nivel") return nivelDe(vcSl(k));
    if (modo === "fluxo") return Math.min(NBINS - 1, Math.floor(Math.min(fluxoSl(k), 1800) / 1800 * NBINS));
    if (modo === "velocidade") return Math.min(NBINS - 1, Math.floor(Math.min(velSl(k), 100) / 100 * NBINS));
    if (modo === "capacidade") return Math.min(NBINS - 1, Math.floor(Math.min(rede.cap[k], 3600) / 3600 * NBINS));
    if (modo === "dif") { const d = Math.max(-600, Math.min(600, difFluxo(k))); return Math.round((d + 600) / 1200 * (NBINS - 1)); }
    return 0;
  }
  function corBin(b) {
    if (modo === "sentido") return b === 0 ? COR_DUPLO : COR_UNICO;
    if (modo === "nivel") return NIVEIS[b].cor;
    if (modo === "fluxo") return rampa(RAMPA_FLUXO, (b + 0.5) / NBINS * 1800);
    if (modo === "velocidade") return rampa(RAMPA_VEL, (b + 0.5) / NBINS * 100);
    if (modo === "capacidade") return rampa(RAMPA_CAP, (b + 0.5) / NBINS * 3600);
    if (modo === "dif") return corDif(b / (NBINS - 1) * 1200 - 600);
    return "#ffffff";
  }
  function slotPrincipal(i) {          // o sentido com mais trânsito (para colorir a linha do troço)
    const a = rede.ativo[2 * i] ? 2 * i : -1, b = rede.ativo[2 * i + 1] ? 2 * i + 1 : -1;
    if (a < 0) return b; if (b < 0) return a;
    if (modo === "dif") return Math.abs(difFluxo(b)) > Math.abs(difFluxo(a)) ? b : a;
    if (modo === "velocidade") return velSl(b) < velSl(a) ? b : a;
    return vcSl(b) > vcSl(a) ? b : a;
  }
  function corSegmento(i) {
    if (modo === "peoes") return PED_COR[S.pd[i]];
    if (!S.k[i]) return null;
    if (modo === "carga") return S.hab ? rampa(RAMPA_CARGA_U, cargaDens(i)) : "#555";
    if (ov.dir[i] === 3) return "#9ca3af";
    const k = slotPrincipal(i);
    if (k < 0) return null;
    if (modo === "sentido") return ov.dir[i] === 0 ? COR_DUPLO : COR_UNICO;
    if (modo === "nivel") return NIVEIS[nivelDe(vcSl(k))].cor;
    if (modo === "fluxo") return rampa(RAMPA_FLUXO, fluxoSl(k));
    if (modo === "velocidade") return rampa(RAMPA_VEL, velSl(k));
    if (modo === "capacidade") return rampa(RAMPA_CAP, rede.cap[k]);
    if (modo === "dif") return corDif(difFluxo(k));
    return "#888";
  }

  // ------------------------------------------------------------------ desenho da rede
  function tracar(ctx, i) {
    const g = segG[i]; ctx.beginPath(); ctx.moveTo(px(g[0]), py(g[1]));
    for (let j = 2; j < g.length; j += 2) ctx.lineTo(px(g[j]), py(g[j + 1]));
  }
  function desenharRede() {
    if (!ctxRede) return;
    ctxRede.clearRect(0, 0, W, H);
    if (!mostrarRede || fase !== "pronto" || !atual) return;
    const fz = fatorZoom();
    ctxRede.lineCap = "round"; ctxRede.lineJoin = "round";
    const fluxoLargura = modo === "nivel" || modo === "fluxo" || modo === "dif";
    for (let i = 0; i < NS; i++) {
      if (!visivel(i, 20)) continue;
      const cor = corSegmento(i);
      if (!cor) continue;
      const fechado = S.k[i] && ov.dir[i] === 3;
      ctxRede.setLineDash(fechado ? [4, 4] : modo === "peoes" && S.pd[i] === 3 ? [2, 3] : []);
      let lw = LARG[S.c[i]] * fz;
      if (modo === "peoes") { ctxRede.globalAlpha = 0.85; lw = (S.pd[i] === 1 ? 2.4 : 2) * fz; }
      else if (modo === "carga") { ctxRede.globalAlpha = 0.85; lw = (1 + Math.min(cargaDens(i) / 60, 4)) * fz; }
      else {
        ctxRede.globalAlpha = fechado ? 0.55 : modo === "dif" ? 0.5 : 0.36;
        if (fluxoLargura && S.k[i] && !fechado) {
          let v = 0; for (const k of [2 * i, 2 * i + 1]) if (rede.ativo[k]) v = Math.max(v, modo === "dif" ? Math.abs(difFluxo(k)) : fluxoSl(k));
          lw = (0.8 + Math.min(v / 220, 6)) * fz;
        }
      }
      ctxRede.strokeStyle = cor; ctxRede.lineWidth = lw;
      tracar(ctxRede, i); ctxRede.stroke();
    }
    ctxRede.setLineDash([]); ctxRede.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ partículas
  const pSl = new Int32Array(MAX_PART), pPos = new Float64Array(MAX_PART), pIdade = new Float32Array(MAX_PART), pVida = new Float32Array(MAX_PART);
  const pX = new Float32Array(MAX_PART), pY = new Float32Array(MAX_PART), pTem = new Uint8Array(MAX_PART);
  let tabela = null, tabelaSl = null, tabelaSoma = 0;
  function construirSaidas() {
    saidas = Array.from({ length: NN }, () => []);
    for (let k = 0; k < NSL; k++) if (rede.ativo[k]) saidas[rede.from[k]].push(k);
  }
  function construirTabela() {
    if (fase !== "pronto" || !atual) return;
    const sls = [], acc = []; let s = 0;
    for (let i = 0; i < NS; i++) {
      if (!S.k[i] || !visivel(i, 60)) continue;
      for (const k of [2 * i, 2 * i + 1]) {
        if (!rede.ativo[k]) continue;
        const v = fluxoSl(k);
        if (v < 1) continue;
        s += Math.min(comp[i], 400) * v; sls.push(k); acc.push(s);
      }
    }
    tabelaSl = Int32Array.from(sls); tabela = Float64Array.from(acc); tabelaSoma = s;
  }
  function nascer(p) {
    if (!tabela || !tabela.length) { pSl[p] = -1; return; }
    const r = Math.random() * tabelaSoma; let lo = 0, hi = tabela.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tabela[m] < r) lo = m + 1; else hi = m; }
    const k = tabelaSl[lo];
    pSl[p] = k; pPos[p] = Math.random() * comp[k >> 1]; pIdade[p] = 0; pVida[p] = 3 + Math.random() * 7; pTem[p] = 0;
  }
  function seguinte(k) {
    const out = saidas[rede.to[k]], seg = k >> 1;
    if (!out || !out.length) return -1;
    let soma = 0; const pesos = [];
    for (let j = 0; j < out.length; j++) {
      const c = out[j], w = (c >> 1) === seg ? 0 : fluxoSl(c) + 0.5;
      pesos.push(w); soma += w;
    }
    if (soma <= 0) return -1;
    let r = Math.random() * soma;
    for (let j = 0; j < out.length; j++) { r -= pesos[j]; if (r <= 0) return out[j]; }
    return out[out.length - 1];
  }
  const PT = [0, 0];
  function posicao(k, pos) {
    const seg = k >> 1, fwd = (k & 1) === 0, g = segG[seg], cum = segCum[seg];
    const d = (fwd ? pos : comp[seg] - pos) * (cum[cum.length - 1] / comp[seg] || 1);
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
    const f = Math.max(0, Math.min(1, (d - cum[lo]) / ((cum[hi] - cum[lo]) || 1)));
    const ax = px(g[2 * lo]), ay = py(g[2 * lo + 1]), bx = px(g[2 * hi]), by = py(g[2 * hi + 1]);
    let x = ax + (bx - ax) * f, y = ay + (by - ay) * f;
    if (ov.dir[seg] === 0 && zoomAtual >= 14) {           // duplo sentido: circula pela direita
      let dx = bx - ax, dy = by - ay; const n = Math.hypot(dx, dy) || 1;
      if (!fwd) { dx = -dx; dy = -dy; }
      const o = Math.min(4, 1.2 + (zoomAtual - 14) * 0.9);
      x += -dy / n * o; y += dx / n * o;
    }
    PT[0] = x; PT[1] = y; return PT;
  }
  const bins = Array.from({ length: NBINS }, () => []);
  function arrancarAnimacao() {
    if (raf || !ativo || fase !== "pronto" || !atual) return;
    for (let p = 0; p < MAX_PART; p++) nascer(p);
    ultimo = performance.now(); raf = requestAnimationFrame(quadro);
  }
  function quadro(agora) {
    raf = ativo ? requestAnimationFrame(quadro) : 0;
    const dt = Math.min(0.05, (agora - ultimo) / 1000); ultimo = agora;
    if (emMovimento || pausado || !atual) return;
    ctxPart.save(); ctxPart.setTransform(1, 0, 0, 1, 0, 0);
    ctxPart.globalCompositeOperation = "destination-in"; ctxPart.fillStyle = "rgba(0,0,0," + rasto + ")";
    ctxPart.fillRect(0, 0, cvPart.width, cvPart.height); ctxPart.restore();
    ctxPart.globalCompositeOperation = "source-over";
    if (modo === "peoes" || modo === "carga") return;
    for (let b = 0; b < NBINS; b++) bins[b].length = 0;
    const passo = mpp * velPx * dt;
    for (let p = 0; p < nPart; p++) {
      if (pSl[p] < 0 || !rede.ativo[pSl[p]]) { nascer(p); continue; }
      pIdade[p] += dt;
      if (pIdade[p] > pVida[p]) { nascer(p); continue; }
      pPos[p] += passo * (Math.max(velSl(pSl[p]), 2) / 40);
      let morreu = false;
      while (pPos[p] > comp[pSl[p] >> 1]) {
        const resto = pPos[p] - comp[pSl[p] >> 1], nx = seguinte(pSl[p]);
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
      if (modo === "dif") lw = Math.abs(b / (NBINS - 1) * 1200 - 600) < 30 ? 1.0 : 2.1;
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
    const nome = S.n[i], carro = S.k[i];
    const ori = new Map([[i, 1]]);
    if (!nomes[nome] || !carro) return { segs: [i], orient: [1] };
    const porNo = new Map();
    for (let j = 0; j < NS; j++) if (S.n[j] === nome && S.k[j]) {
      for (const n of [S.s[j], S.e[j]]) { if (!porNo.has(n)) porNo.set(n, []); porNo.get(n).push(j); }
    }
    const fila = [i];
    while (fila.length) {
      const a = fila.shift(), o = ori.get(a);
      const fim = o > 0 ? S.e[a] : S.s[a], ini = o > 0 ? S.s[a] : S.e[a];
      for (const [n, depois] of [[fim, true], [ini, false]]) {
        for (const b of porNo.get(n) || []) {
          if (ori.has(b)) continue;
          ori.set(b, depois ? (S.s[b] === n ? 1 : -1) : (S.e[b] === n ? 1 : -1)); fila.push(b);
        }
      }
    }
    return { segs: [...ori.keys()], orient: [...ori.values()] };
  }
  function selecionar(i, ambito) {
    if (i < 0) { sel = null; desenharSelecao(); renderSelecao(); return; }
    const amb = ambito || (sel ? sel.ambito : "rua");
    const rua = ruaDe(i);
    const r = amb === "rua" ? rua : { segs: [i], orient: [1] };
    sel = { segs: r.segs, orient: r.orient, base: i, ambito: amb, nRua: rua.segs.length };
    desenharSelecao(); renderSelecao();
    window.dispatchEvent(new CustomEvent("fluxo-painel", { detail: { recolher: false } }));
    const bloco = $("fx-sel"); if (bloco && bloco.scrollIntoView && raiz.scrollHeight > raiz.clientHeight) bloco.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  function m1(v) { return v >= 0 ? fmt(v, 1) + " m" : "—"; }
  function renderSelecao() {
    if (!raiz) return;
    $("fx-sel-vazio").hidden = !!sel; $("fx-sel-corpo").hidden = !sel;
    if (!sel || fase !== "pronto" || !atual) return;
    const s = sel.segs, i0 = sel.base, carro = !!S.k[i0];
    $("fx-sel-nome").textContent = nomes[S.n[i0]] || "Rua sem nome";
    let L = 0; for (const i of s) L += comp[i];
    $("fx-sel-meta").textContent = `${carro ? NOME_CAT[S.c[i0]] : "Via pedonal"} · ${s.length === 1 ? "1 troço" : fmt(s.length) + " troços"} · ${L >= 1000 ? fmt(L / 1000, 1) + " km" : fmt(L) + " m"}`;
    // números do troço clicado, nos dois sentidos
    const tiles = [];
    if (carro) {
      const o = 2 * i0, c = 2 * i0 + 1;
      const fl = k => rede.ativo[k] ? fmt(Math.round(fluxoSl(k) / 10) * 10) : "—";
      const vcMax = Math.max(vcSl(o), vcSl(c)), nv = NIVEIS[nivelDe(vcMax)];
      const kp = rede.ativo[o] && (!rede.ativo[c] || vcSl(o) >= vcSl(c)) ? o : c;
      const fechada = ov.dir[i0] === 3;
      tiles.push(["Fluxo →", fl(o) + (rede.ativo[o] ? " v/h" : "")], ["Fluxo ←", fl(c) + (rede.ativo[c] ? " v/h" : "")]);
      tiles.push(["Nível", fechada ? "Fechada" : `<span class="fx-pt" style="background:${nv.cor}"></span>${nv.nome.replace(" (saturado)", "")} <small>${fmt(vcMax * 100)}%</small>`]);
      tiles.push(["Velocidade", fechada ? "—" : `${fmt(velSl(kp))} km/h <small>livre ${fmt(rede.vLivre[i0])}</small>`]);
      tiles.push(["Capacidade", fechada ? "—" : fmt(Math.round(rede.capSeg[i0] / 10) * 10) + " v/h"], ["Vias por sentido", fechada ? "—" : String(rede.vias[i0])]);
    }
    $("fx-tiles").innerHTML = tiles.map(([a, b]) => `<div><span>${a}</span><b>${b}</b></div>`).join("");
    $("fx-tiles").hidden = !carro;
    // como é a rua (do troço clicado)
    const lados = [S.fe[i0] >= 0 ? S.fe[i0] - S.w[i0] / 2 : -1, S.fd[i0] >= 0 ? S.fd[i0] - S.w[i0] / 2 : -1];
    const fachada = S.fe[i0] >= 0 && S.fd[i0] >= 0 ? S.fe[i0] + S.fd[i0] : -1;
    const ped = D.pedonal_classes[S.pd[i0]];
    const linhas = [
      ["Faixa de rodagem", carro ? `${fmt(S.w[i0], 1)} m${S.we[i0] ? " (estimada)" : ""}` : "—"],
      ["Entre fachadas", fachada >= 0 ? m1(fachada) : "sem fachada dos dois lados"],
      ["Espaço lateral", `${m1(lados[0])} esq. · ${m1(lados[1])} dir.`],
      ["Passeio", `<span class="fx-pt" style="background:${PED_COR[S.pd[i0]]}"></span>${ped}`],
      ["Inclinação", S.i[i0] >= 0 ? `${fmt(S.i[i0], 1)}% média · ${fmt(S.im[i0], 1)}% no pior trecho` : "sem terreno (ou ponte)"],
      ["Pavimento", PAV[S.pv[i0]]],
    ];
    if (S.hab && carro) {
      let h = 0, f = 0, c = 0, e = 0; for (const i of s) { h += S.hab[i]; f += S.fog[i]; c += S.car[i]; e += S.emp[i]; }
      linhas.push(["Servidos por " + (s.length > 1 ? "esta rua" : "este troço"), `${fmt(f)} fogos · ${fmt(h)} hab.`]);
      linhas.push(["Automóveis dos residentes", `${fmt(c)} (estimados)`]);
      linhas.push(["Empregos", fmt(e)]);
      linhas.push(["Carga urbana", `${fmt(h / Math.max(L, 20) * 100)} hab. por 100 m`]);
    }
    if (S.dc && S.dc[i0]) linhas.push(["Atenção", "sentido corrigido (vinha trocado nos dados)"]);
    $("fx-ficha").innerHTML = linhas.map(([a, b]) => `<div><span>${a}</span><b>${b}</b></div>`).join("");
    $("fx-controlos").hidden = !carro;
    if (!carro) return;
    raiz.querySelectorAll("#fx-ambito button").forEach(b => {
      b.setAttribute("aria-pressed", b.dataset.a === sel.ambito);
      if (b.dataset.a === "rua") b.textContent = `Toda a rua (${sel.nRua})`;
    });
    const rel = s.map((i, k) => { const d = ov.dir[i]; return d === 0 || d === 3 ? d : ((d === 1) === (sel.orient[k] > 0) ? 1 : 2); });
    const iguais = rel.every(v => v === rel[0]);
    raiz.querySelectorAll("#fx-sentidos button").forEach(b => b.setAttribute("aria-pressed", iguais && +b.dataset.d === rel[0]));
    const lims = [...new Set(s.map(i => ov.vl[i]))];
    raiz.querySelectorAll("#fx-limites button").forEach(b => b.setAttribute("aria-pressed", lims.length === 1 && +b.dataset.v === lims[0]));
    const vias = [...new Set(s.map(i => ov.vias[i]))];
    raiz.querySelectorAll("#fx-vias button").forEach(b => b.setAttribute("aria-pressed", vias.length === 1 && +b.dataset.v === vias[0]));
    const capf = [...new Set(s.map(i => Math.round(ov.capf[i] * 100)))];
    raiz.querySelectorAll("#fx-capf button").forEach(b => b.setAttribute("aria-pressed", capf.length === 1 && b.dataset.v === String(capf[0])));
    $("fx-sel-repor").disabled = !s.some(i => alteracoes.some(a => a.segs.includes(i)));
  }
  function seta(ctx, x, y, ang, t) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(ang);
    ctx.beginPath(); ctx.moveTo(-t, -t * 0.75); ctx.lineTo(t * 0.6, 0); ctx.lineTo(-t, t * 0.75); ctx.stroke(); ctx.restore();
  }
  function desenharSelecao() {
    if (!ctxSel) return;
    ctxSel.clearRect(0, 0, W, H);
    if (fase !== "pronto" || !ov) return;
    const fz = fatorZoom();
    ctxSel.lineCap = "round"; ctxSel.lineJoin = "round";
    const alt = new Set(); for (const a of alteracoes) for (const i of a.segs) alt.add(i);
    ctxSel.setLineDash([6, 5]); ctxSel.strokeStyle = COR_ALTERADO; ctxSel.lineWidth = 4.5 * fz;
    for (const i of alt) if (visivel(i, 20)) { tracar(ctxSel, i); ctxSel.stroke(); }
    ctxSel.setLineDash([]);
    for (const a of alteracoes) if (a.tipo === "zona30" && a.poligono) poligono(a.poligono, "rgba(232,121,249,.10)", "rgba(232,121,249,.7)", [5, 5]);
    if (sel) {
      ctxSel.strokeStyle = "rgba(255,255,255,.92)"; ctxSel.lineWidth = 7 * fz;
      for (const i of sel.segs) if (visivel(i, 20)) { tracar(ctxSel, i); ctxSel.stroke(); }
      ctxSel.strokeStyle = "#0B0E1A"; ctxSel.lineWidth = 2;
      sel.segs.forEach((i, k) => {
        if (!visivel(i, 20) || !S.k[i]) return;
        const g = segG[i], n = g.length / 2, o = sel.orient[k];
        let c = 0, prox = 14;
        for (let j = 0; j < n - 1; j++) {
          const ax = px(g[2 * j]), ay = py(g[2 * j + 1]), bx = px(g[2 * j + 2]), by = py(g[2 * j + 3]);
          const L = Math.hypot(bx - ax, by - ay), ang = Math.atan2(by - ay, bx - ax) + (o > 0 ? 0 : Math.PI);
          while (L > 0 && prox < c + L) { const f = (prox - c) / L; seta(ctxSel, ax + (bx - ax) * f, ay + (by - ay) * f, ang, 3.2); prox += 46; }
          c += L;
        }
      });
    }
    for (const a of alteracoes) if (a.tipo === "empreendimento") {
      const c = map.latLngToContainerPoint([a.lat, a.lng]);
      ctxSel.beginPath(); ctxSel.arc(c.x, c.y, 9, 0, 7); ctxSel.fillStyle = "rgba(232,121,249,.9)"; ctxSel.fill();
      ctxSel.lineWidth = 2; ctxSel.strokeStyle = "#fff"; ctxSel.stroke();
      ctxSel.fillStyle = "#fff"; ctxSel.font = "bold 13px Open Sans, sans-serif"; ctxSel.textAlign = "center"; ctxSel.textBaseline = "middle"; ctxSel.fillText("+", c.x, c.y + 0.5);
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
      if (!S.k[i] && modo !== "peoes") continue;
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
    const nome = nomes[S.n[sel.base]] || "Rua sem nome";
    return sel.segs.length > 1 ? nome : nome + " (1 troço)";
  }
  function juntar(a) {
    const k = alteracoes.findIndex(b => b.tipo === a.tipo && b.segs.length === a.segs.length && b.segs.every((v, j) => v === a.segs[j]));
    a.id = ++seqAlt;
    if (k >= 0) alteracoes[k] = a; else alteracoes.push(a);
    recalcular(false);
  }
  function mudarSentido(rel) {
    if (!sel) return;
    const valores = sel.segs.map((i, k) => rel === 0 || rel === 3 ? rel : (rel === 1) === (sel.orient[k] > 0) ? 1 : 2);
    if (valores.every((v, k) => ov.dir[sel.segs[k]] === v)) { aviso("Esta rua já está assim. Nada a alterar."); return; }
    const txt = { 0: "duplo sentido", 1: "sentido único (setas)", 2: "sentido único (contra as setas)", 3: "fechada ao trânsito" }[rel];
    juntar({ tipo: "sentido", segs: sel.segs.slice(), valores, rotulo: `${rotuloSel()} — ${txt}` });
  }
  function mudarValor(tipo, v) {
    if (!sel) return;
    const atualV = i => tipo === "limite" ? ov.vl[i] : tipo === "vias" ? ov.vias[i] : ov.capf[i];
    if (sel.segs.every(i => Math.abs(atualV(i) - v) < 1e-6)) { aviso("Já está assim. Nada a alterar."); return; }
    const txt = tipo === "limite" ? `limite ${v} km/h` : tipo === "vias" ? (v ? `${v} via${v > 1 ? "s" : ""} por sentido` : "vias pela largura")
      : `capacidade a ${fmt(v * 100)}%`;
    juntar({ tipo, segs: sel.segs.slice(), valor: v, rotulo: `${rotuloSel()} — ${txt}` });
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
    recalcular(false);
  }
  function desfazer(id) { alteracoes = alteracoes.filter(a => a.id !== id); recalcular(false); }

  // novo empreendimento: fica na zona mais próxima do ponto marcado
  function pararMarcar() {
    marcarEmp = false;
    if (faixa) faixa.hidden = true;
    if (map) map.getContainer().classList.remove("fx-a-desenhar");
  }
  function faixaTexto(txt, comOk) {
    faixa.innerHTML = `<span>${txt}</span>` + (comOk ? '<button type="button" data-a="ok" disabled>Aplicar</button>' : "") + '<button type="button" data-a="cancelar">Cancelar</button>';
  }
  function zonaMaisProxima(ll) {
    let best = 0, bd = Infinity;
    D.zonas.forEach((z, i) => { const d = (z.y / D.escala - ll.lat) ** 2 + ((z.x / D.escala - ll.lng) * Math.cos(ll.lat * Math.PI / 180)) ** 2; if (d < bd) { bd = d; best = i; } });
    return best;
  }
  function colocarEmpreendimento(ll) {
    pararMarcar();
    const fogos = Math.max(0, Math.min(5000, Math.round(+$("fx-emp-fogos").value || 0)));
    const empregos = Math.max(0, Math.min(10000, Math.round(+$("fx-emp-empregos").value || 0)));
    if (!fogos && !empregos) { aviso("Indica os fogos ou os empregos do empreendimento."); return; }
    const pessoas = fogos * D.parametros.pessoas_por_tipologia.outra;
    const n = alteracoes.filter(a => a.tipo === "empreendimento").length + 1;
    alteracoes.push({ id: ++seqAlt, tipo: "empreendimento", segs: [], zona: zonaMaisProxima(ll), lat: ll.lat, lng: ll.lng, fogos, empregos, pessoas,
      rotulo: `Empreendimento n.º ${n} — ${fmt(fogos)} fogos, ${fmt(empregos)} empregos` });
    window.dispatchEvent(new CustomEvent("fluxo-painel", { detail: { recolher: false } }));
    recalcular(false);
  }

  // zona 30
  function iniciarDesenho() {
    if (fase !== "pronto") return;
    desenho = { pts: [] };
    window.dispatchEvent(new CustomEvent("fluxo-painel", { detail: { recolher: true } }));
    $("fx-z30-inicio").hidden = true; $("fx-z30-ativo").hidden = false; $("fx-z30-ok").disabled = true;
    faixaTexto("Zona 30: toca ou clica nos cantos (3 ou mais).", true);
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
      const c = S.c[i];
      if (!S.k[i] || c === "A" || (!incluirN && (c === "N" || c === "R"))) continue;
      const g = segG[i], m = Math.floor(g.length / 4) * 2;
      if (dentro((g[m] + g[g.length - 2 - m]) / 2, (g[m + 1] + g[g.length - 1 - m]) / 2, poly)) segs.push(i);
    }
    const pts = desenho.pts.slice();
    cancelarDesenho();
    if (!segs.length) { aviso("A zona desenhada não tem ruas. Desenha-a sobre a rede viária."); return; }
    window.dispatchEvent(new CustomEvent("fluxo-painel", { detail: { recolher: false } }));
    const nZ = alteracoes.filter(a => a.tipo === "zona30").length + 1;
    juntar({ tipo: "zona30", segs, valor: 30, poligono: pts, rotulo: `Zona 30 n.º ${nZ} — ${fmt(segs.length)} troços` });
  }

  // ------------------------------------------------------------------ painéis de indicadores
  function barraNiveis(km) {
    const tot = km.reduce((a, b) => a + b, 0) || 1;
    const seg = km.map((v, k) => v > 0 ? `<i style="width:${(v / tot * 100).toFixed(2)}%;background:${NIVEIS[k].cor}" title="${NIVEIS[k].nome}: ${fmt(v, 1)} km"></i>` : "").join("");
    const leg = km.map((v, k) => `<span><span class="fx-pt" style="background:${NIVEIS[k].cor}"></span>${NIVEIS[k].nome} ${fmt(v, 1)} km</span>`).join("");
    return `<div class="fx-barra">${seg}</div><div class="fx-barra-leg">${leg}</div>`;
  }
  function renderRede() {
    if (!raiz || !atual) return;
    const I = indicadores(rede, atual);
    $("fx-rede-ind").innerHTML = barraNiveis(I.km) + `
      <div class="fx-ind">
        <div><span>Viagens de carro nesta hora</span><b>${fmt(Math.round(I.total / 100) * 100)}</b></div>
        <div><span>Tempo médio de viagem</span><b>${fmt(I.tempo, 1)} min</b></div>
        <div><span>Velocidade média na rede</span><b>${fmt(I.vel)} km/h</b></div>
        <div><span>Tempo total ao volante</span><b>${fmt(I.vht)} h</b></div>
        ${I.semCaminho > 0.5 ? `<div><span>Viagens sem caminho</span><b><em class="pior">${fmt(I.semCaminho)}</em></b></div>` : ""}
      </div>
      <div class="fx-dica">km por sentido de circulação. ${cenarioTxt()}</div>`;
    $("fx-procura-txt").textContent = textoProcura(fatorProcura);
  }
  function cenarioTxt() { return alteracoes.length ? "Valores do cenário simulado." : "Situação atual (sem alterações)."; }
  function renderCenario() {
    if (!raiz || fase !== "pronto" || !atual) return;
    const tem = alteracoes.length > 0;
    $("fx-cen-vazio").hidden = tem; $("fx-cen-corpo").hidden = !tem; $("fx-guardar").disabled = !tem;
    if (!tem) return;
    const A = indicadores(redeBase, base), B = indicadores(rede, atual);
    const linha = (nome, a, b, un, d, menosEMelhor = true) => {
      const dv = a ? (b - a) / a * 100 : 0, zero = Math.abs(dv) < 0.5;
      const cls = zero ? "" : (dv > 0) === menosEMelhor ? "pior" : "melhor";
      return `<tr><th>${nome}</th><td>${fmt(a, d)}${un}</td><td>${fmt(b, d)}${un}</td><td><em class="${cls}">${zero ? "igual" : (dv > 0 ? "+" : "−") + fmt(Math.abs(dv), 1) + "%"}</em></td></tr>`;
    };
    $("fx-comp").innerHTML = `<tr><th></th><td>Atual</td><td>Cenário</td><td></td></tr>` +
      linha("Tempo médio de viagem", A.tempo, B.tempo, " min", 1) +
      linha("Tempo total ao volante", A.vht, B.vht, " h", 0) +
      linha("Velocidade média", A.vel, B.vel, " km/h", 0, false) +
      linha("km com nível mau", A.km[2] + A.km[3], B.km[2] + B.km[3], "", 1) +
      (B.semCaminho > 0.5 ? `<tr><th>Viagens sem caminho</th><td>${fmt(A.semCaminho)}</td><td><em class="pior">${fmt(B.semCaminho)}</em></td><td></td></tr>` : "");
    // ruas com mais trânsito e ruas que passam a nível mau
    const ganho = new Map(), pior = new Map();
    for (let k = 0; k < NSL; k++) {
      const i = k >> 1; if (!S.k[i] || !nomes[S.n[i]]) continue;
      const d = difFluxo(k), nm = S.n[i];
      if (d > 30) { const g = ganho.get(nm); if (!g || d > g.d) ganho.set(nm, { d, i }); }
      if (rede.ativo[k]) {
        const vcB = vcSl(k), vcA = redeBase.ativo[k] ? base.fluxo[k] / redeBase.cap[k] : 0;
        if (vcB >= 0.85 && vcA < 0.85) { const p = pior.get(nm); if (!p || vcB > p.v) pior.set(nm, { v: vcB, i }); }
      }
    }
    const lista = (m, f, el, tit) => {
      const arr = [...m.entries()].sort((a, b) => f(b[1]) - f(a[1])).slice(0, 5);
      $(tit).hidden = !arr.length;
      $(el).innerHTML = arr.map(([nm, r]) => `<li><button type="button" class="fx-link" data-i="${r.i}">${esc(nomes[nm])}</button> <small>${el === "fx-top" ? "+" + fmt(Math.round(r.d / 10) * 10) + " v/h" : fmt(r.v * 100) + "% ocupada"}</small></li>`).join("");
      $(el).querySelectorAll("button").forEach(b => b.addEventListener("click", () => irPara(+b.dataset.i)));
    };
    lista(ganho, r => r.d, "fx-top", "fx-top-t");
    lista(pior, r => r.v, "fx-pior", "fx-pior-t");
    $("fx-alts").innerHTML = alteracoes.map(a => `<li><span>${esc(a.rotulo)}</span><button type="button" class="fx-x" data-id="${a.id}" aria-label="Desfazer: ${esc(a.rotulo)}" title="Desfazer">×</button></li>`).join("");
    $("fx-alts").querySelectorAll("button").forEach(b => b.addEventListener("click", () => desfazer(+b.dataset.id)));
  }
  function irPara(i) {
    const a = map.unproject([segBox[4 * i], segBox[4 * i + 1]], 0), c = map.unproject([segBox[4 * i + 2], segBox[4 * i + 3]], 0);
    map.fitBounds(L.latLngBounds(a, c), { maxZoom: 16, padding: [80, 80] });
    selecionar(i, "rua");
  }
  function metodo() {
    const P = D.parametros, c = D.contagem;
    const lista = o => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(" · ");
    $("fx-metodo").innerHTML = `
      <p><b>Habitantes e carga urbana.</b> ${D.od_censos ? `Cada número de polícia conta os seus fogos (frações de habitação) e o tipo de cada fogo (T0 ${P.pessoas_por_tipologia.T0} pessoas … T4 ${P.pessoas_por_tipologia.T4}); a ocupação (${fmt((D.ocupacao_fogos || 0) * 100)}% dos fogos, por causa dos fogos vagos e de férias) acerta o total aos habitantes dos Censos 2021. ${fmt(P.automoveis_por_fogo_ocupado, 1)} automóveis por fogo ocupado. Frações de comércio, serviços, escritórios e indústria dão os empregos. Cada número de polícia conta para a rua mais próxima (até ${fmt(P.npolicia_distancia_max_m)} m): é a carga urbana dessa rua. Em alternativa pode usar-se a grelha dos Censos 2021.` : "Grelha dos Censos 2021."}</p>
      <p><b>Procura.</b> ${fmt(c.zonas)} zonas de ~600 m com esses habitantes e empregos, mais ${fmt(c.portas)} portas de entrada do concelho (A28, A7, estradas nacionais e municipais). Cada habitante faz ${fmt(P.viagens_auto_por_habitante_ponta, 3)} viagens de carro na ponta da manhã (IMOB 2017 da AMP: 78,9% da população móvel, 2,72 deslocações por pessoa, 67,6% de automóvel; 75% como condutor; 10% na hora de ponta); ${fmt(P.fracao_interna * 100)}% ficam no concelho. Os destinos seguem um modelo gravítico (atração pelos empregos e serviços, ${fmt(P.beta_gravitico_por_min, 2)} por minuto). A tarde usa a mesma matriz ao contrário; fora de ponta, 60% nos dois sentidos.</p>
      <p><b>Oferta.</b> Capacidade por via (veículos/hora): ${lista(P.cap_via)} (A autoestrada, N nacional, R ramal, M municipal, L arruamento, O rua local). Vias por sentido pela largura da faixa; vias estreitas, de dois sentidos sem espaço para se cruzarem, calçada e terra perdem capacidade e velocidade. Velocidade sem trânsito: a típica do tipo de via, até 90% do limite. ${fmt(P.atraso_cruzamento_s)} s em cada cruzamento.</p>
      <p><b>Afetação.</b> Equilíbrio de utilizador (cada condutor escolhe o caminho mais rápido) pelo algoritmo de Frank-Wolfe, com curvas BPR (t = t0 × (1 + α (v/c)^β)). Uma alteração muda caminhos, não destinos nem a hora da viagem.</p>
      <p><b>Nível de serviço.</b> Pela ocupação (fluxo ÷ capacidade): bom abaixo de 60%, médio até 85%, mau acima.</p>
      <p><b>Empreendimentos.</b> Um empreendimento novo junta ${fmt(P.pessoas_por_tipologia.outra, 1)} pessoas por fogo (ocupado) e os empregos indicados à zona onde fica; as viagens novas seguem os destinos e origens dessa zona.</p>
      <p><b>Peões.</b> Largura entre fachadas medida na implantação do edificado, de 12 em 12 m, para cada lado da rua. O espaço lateral é a distância à fachada menos meia faixa de rodagem. O mínimo é o corredor livre de 1,20 m (1,50 m junto a estradas principais) do DL 163/2006, mais ${fmt(P.passeio_margem_m, 1)} m de lancil e mobiliário. A inclinação vem do modelo digital do terreno LiDAR (${fmt(c.com_inclinacao)} troços). O LiDAR disponível é só o terreno (MDT): tentou-se medir a largura das faixas pelos lancis no MDT de 50 cm e não é fiável (erro mediano de 1–2 m), por isso a largura vem do SIG.</p>
      <p><b>Limites.</b> Não está calibrado com contagens: os valores absolutos são estimativas, as comparações entre cenários são o mais fiável. ${fmt(c.largura_estimada)} troços não têm largura medida (usa-se uma largura típica). A implantação do edificado é de 2014. Os semáforos e as prioridades nos cruzamentos não estão modelados um a um. Quando houver contagens (Telraam, IMT) ou velocidades em tempo real (TomTom), entram na calibração.</p>`;
  }

  // ------------------------------------------------------------------ guardar e abrir
  function guardarCenario() {
    const dados = {
      formato: "fluxo-transito-cenario", versao: 3, rede: D.gerado, criado: new Date().toISOString(), periodo, procura: fatorProcura,
      fonte,
      alteracoes: alteracoes.map(a => ({ tipo: a.tipo, rotulo: a.rotulo, chaves: a.segs.map(i => chaves[i]), valores: a.valores, valor: a.valor, poligono: a.poligono,
        lat: a.lat, lng: a.lng, fogos: a.fogos, empregos: a.empregos })),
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
      const TIPOS = ["sentido", "limite", "vias", "capacidade", "zona30"];
      let falta = 0, ignoradas = 0; const novas = [];
      for (const a of J.alteracoes) {
        if (a.tipo === "empreendimento" && isFinite(a.lat) && isFinite(a.lng)) {
          const fogos = Math.max(0, Math.min(5000, Math.round(+a.fogos || 0))), empregos = Math.max(0, Math.min(10000, Math.round(+a.empregos || 0)));
          novas.push({ id: ++seqAlt, tipo: "empreendimento", segs: [], lat: +a.lat, lng: +a.lng, fogos, empregos,
            pessoas: fogos * D.parametros.pessoas_por_tipologia.outra, zona: zonaMaisProxima({ lat: +a.lat, lng: +a.lng }),
            rotulo: String(a.rotulo || "Empreendimento").slice(0, 140) });
          continue;
        }
        if (!TIPOS.includes(a.tipo) || !Array.isArray(a.chaves)) { ignoradas++; continue; }
        const segs = [], valores = [];
        a.chaves.forEach((k, j) => {
          const i = idx.get(String(k));
          if (i === undefined || !S.k[i]) { falta++; return; }
          segs.push(i);
          if (a.tipo === "sentido") valores.push(Math.max(0, Math.min(3, Math.round(+a.valores[j] || 0))));
        });
        if (!segs.length) continue;
        let valor;
        if (a.tipo === "limite" || a.tipo === "zona30") valor = Math.max(5, Math.min(130, Math.round(+a.valor || 50)));
        else if (a.tipo === "vias") valor = Math.max(0, Math.min(2, Math.round(+a.valor || 0)));
        else if (a.tipo === "capacidade") valor = Math.max(0.1, Math.min(1, +a.valor || 1));
        const poligono = Array.isArray(a.poligono) ? a.poligono.filter(p => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1])).map(p => [+p[0], +p[1]]) : undefined;
        novas.push({ id: ++seqAlt, tipo: a.tipo, segs, valores: a.tipo === "sentido" ? valores : undefined, valor, poligono, rotulo: String(a.rotulo || a.tipo).slice(0, 140) });
      }
      alteracoes = novas;
      if (J.periodo && PERIODOS[J.periodo]) { periodo = J.periodo; raiz.querySelectorAll("#fx-periodo button").forEach(b => b.setAttribute("aria-pressed", b.dataset.p === periodo)); }
      if (J.fonte === "censos" || (J.fonte === "np" && D.od_censos)) { fonte = J.fonte; raiz.querySelectorAll("#fx-fonte button").forEach(b => b.setAttribute("aria-pressed", b.dataset.f === fonte)); }
      if (J.procura >= 0.5 && J.procura <= 1.5) { fatorProcura = +J.procura; $("fx-procura").value = Math.round(fatorProcura * 100); }
      recalcular(true).then(() => {
        const notas = [];
        if (falta) notas.push(`${fmt(falta)} troços já não existem na rede atual`);
        if (ignoradas) notas.push(`${fmt(ignoradas)} alterações de um formato antigo`);
        if (notas.length) estado(`Cenário aberto. Ignorado: ${notas.join("; ")}.`); else aviso("Cenário aberto.");
      });
    }).catch(() => estado("Não foi possível abrir este ficheiro. Escolhe um cenário guardado nesta página.", true));
  }

  // ------------------------------------------------------------------ cor e legenda
  function definirModo(m, silencioso) {
    modo = m;
    raiz.querySelectorAll("#fx-modo button").forEach(b => b.setAttribute("aria-pressed", b.dataset.m === m));
    legenda(); desenharRede(); limparParticulas();
    if (!silencioso && sel) renderSelecao();
  }
  function gradiente(R, max) {
    return R.map(([v, c]) => `${c} ${(Math.min(v, max) / max * 100).toFixed(1)}%`).join(",");
  }
  function legenda() {
    const el = $("fx-legenda"); if (!el) return;
    if (modo === "nivel") {
      el.innerHTML = NIVEIS.map(n => `<div class="fx-chave"><i style="background:${n.cor}"></i><b>${n.nome}</b>&nbsp;— ${n.txt}</div>`).join("") +
        `<div class="fx-dica">Ocupação = fluxo ÷ capacidade. Linhas mais grossas = mais trânsito.</div>`;
    } else if (modo === "fluxo") {
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,${gradiente(RAMPA_FLUXO, 1800)})"></div>
        <div class="fx-rampa-t"><span>0</span><span>600</span><span>1200</span><span>1800 veíc./h</span></div>
        <div class="fx-dica">Veículos por hora em cada sentido.</div>`;
    } else if (modo === "velocidade") {
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,${gradiente(RAMPA_VEL, 100)})"></div>
        <div class="fx-rampa-t"><span>5</span><span>30</span><span>50</span><span>100 km/h</span></div>
        <div class="fx-dica">Velocidade a circular, já com o trânsito desta hora.</div>`;
    } else if (modo === "capacidade") {
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,${gradiente(RAMPA_CAP, 3600)})"></div>
        <div class="fx-rampa-t"><span>0</span><span>900</span><span>1800</span><span>3600 veíc./h</span></div>
        <div class="fx-dica">Veículos por hora que cada sentido aguenta, pela largura, vias, pavimento e tipo de via.</div>`;
    } else if (modo === "carga") {
      const tot = S && S.hab ? S.hab.reduce((a, b) => a + b, 0) : 0;
      el.innerHTML = S && S.hab ? `<div class="fx-rampa" style="background:linear-gradient(90deg,${gradiente(RAMPA_CARGA_U, 300)})"></div>
        <div class="fx-rampa-t"><span>0</span><span>100</span><span>200</span><span>300 hab./100 m</span></div>
        <div class="fx-dica">Habitantes servidos por cada rua: fogos dos números de polícia (frações por tipologia), com a ocupação acertada aos Censos 2021 (${fmt(tot)} habitantes). Linhas mais grossas = mais carga.</div>`
        : `<div class="fx-dica">Sem dados de números de polícia neste ficheiro.</div>`;
    } else if (modo === "sentido") {
      el.innerHTML = `<div class="fx-chave"><i style="background:${COR_UNICO}"></i>Sentido único</div>
        <div class="fx-chave"><i style="background:${COR_DUPLO}"></i>Duplo sentido (circula pela direita)</div>
        <div class="fx-chave"><i class="tr"></i>Fechada ao trânsito (simulação)</div>`;
    } else if (modo === "peoes") {
      const km = new Array(PED_COR.length).fill(0);
      if (S) for (let i = 0; i < NS; i++) km[S.pd[i]] += comp[i] / 1000;
      const ordem = [4, 5, 6, 7, 1, 3, 2, 0];
      el.innerHTML = ordem.map(k => `<div class="fx-chave"><i style="background:${PED_COR[k]}"></i>${D ? D.pedonal_classes[k] : ""}${S ? ` <small>· ${fmt(km[k], 0)} km</small>` : ""}</div>`).join("") +
        `<div class="fx-dica">Espaço entre a faixa de rodagem e as fachadas, do lado mais apertado. Estimativa geométrica: confirmar no local.</div>`;
    } else {
      el.innerHTML = `<div class="fx-rampa" style="background:linear-gradient(90deg,#1d4ed8,#3b82f6,#93c5fd,#6b7280,#f59e0b,#ef4444,#c026d3)"></div>
        <div class="fx-rampa-t"><span>−300 v/h</span><span>igual</span><span>+300 v/h</span></div>
        <div class="fx-dica">Diferença de veículos por hora face à situação atual. Tracejado lilás: o que alteraste.</div>`;
    }
  }

  // ------------------------------------------------------------------ eventos
  function aposMover() {
    if (!ativo || fase !== "pronto" || !atual) return;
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
      if (marcarEmp) { colocarEmpreendimento(ev.latlng); return; }
      if (desenho) {
        const p = [ev.latlng.lat, ev.latlng.lng], u = desenho.pts[desenho.pts.length - 1];
        if (u) { const a = map.latLngToContainerPoint(u), b = ev.containerPoint; if (Math.hypot(a.x - b.x, a.y - b.y) < 6) return; }
        desenho.pts.push(p); $("fx-z30-ok").disabled = desenho.pts.length < 3;
        const bOk = faixa.querySelector('[data-a="ok"]'); if (bOk) bOk.disabled = desenho.pts.length < 3;
        desenharSelecao(); return;
      }
      selecionar(maisProximo(ev.containerPoint));
    });
    map.on("dblclick", () => { if (ativo && desenho && desenho.pts.length >= 3) concluirDesenho(); });
    window.addEventListener("resize", () => { if (!cvRede) return; redimensionar(); if (ativo) aposMover(); });
    document.addEventListener("keydown", ev => {
      if (!ativo || ev.key !== "Escape") return;
      if (marcarEmp) pararMarcar(); else if (desenho) cancelarDesenho(); else if (sel) selecionar(-1);
    });
  }

  return { ativar, desativar };
})();
