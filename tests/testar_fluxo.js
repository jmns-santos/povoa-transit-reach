/* Testes do simulador da aba "Fluxo de Trânsito" (node tests/testar_fluxo.js).
 * Verifica que o motor responde como o trânsito real responde: conserva os veículos nos
 * cruzamentos, desvia quando se fecha uma rua, inverte com o sentido, foge de capacidade
 * reduzida, congestiona mais do que proporcionalmente com mais procura, abranda com zona 30
 * e carrega a rede quando se junta um empreendimento. */
"use strict";
const path = require("path");
const M = require(path.join(__dirname, "..", "js", "fluxo-motor.js"));
const D = require(path.join(__dirname, "..", "data", "road", "fluxo.json"));
const S = D.segs, NS = S.s.length, comp = M.comprimentos(D);
const OPC = { maxIt: 40, gap: 0.002 };
let falhas = 0;
const ok = (cond, txt) => { console.log((cond ? "OK   " : "FALHA") + "  " + txt); if (!cond) falhas++; };
const ov0 = () => ({ dir: Int8Array.from(S.d), vl: Float32Array.from(S.vl), vias: new Int8Array(NS), capf: new Float32Array(NS).fill(1) });
const correr = (ov, procura) => { const r = M.prepararRede(D, comp, ov); return { r, res: M.afetar(r, procura || M.prepararProcura(D, "manha", 1), OPC) }; };
const vht = ({ r, res }) => { let s = 0; for (let k = 0; k < 2 * NS; k++) if (r.ativo[k]) s += res.fluxo[k] * res.tempo[k] / 3600; return s; };
const somaRua = (res, segs) => segs.reduce((a, i) => a + res.fluxo[2 * i] + res.fluxo[2 * i + 1], 0);
const rua = nome => { const n = D.nomes.indexOf(nome); return [...Array(NS).keys()].filter(i => S.n[i] === n && S.k[i]); };

const t0 = Date.now();
const B = correr(ov0());
console.log(`Situação atual: ${B.res.total.toFixed(0)} viagens, ${B.res.iteracoes} iterações, gap ${B.res.gap.toFixed(4)}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
ok(B.res.semCaminho < 1, "todas as viagens têm caminho na situação atual");

// 1. conservação nos cruzamentos (nós sem ligação a zonas nem portas)
const ligados = new Set();
D.zonas.forEach(z => z.lig.forEach(([n]) => ligados.add(n)));
D.portas.forEach(p => [...p.ent, ...p.sai].forEach(n => ligados.add(n)));
const ent = new Float64Array(D.nos.length / 2), sai = new Float64Array(D.nos.length / 2);
for (let k = 0; k < 2 * NS; k++) if (B.r.ativo[k]) { sai[B.r.from[k]] += B.res.fluxo[k]; ent[B.r.to[k]] += B.res.fluxo[k]; }
let pior = 0; for (let n = 0; n < ent.length; n++) if (!ligados.has(n)) pior = Math.max(pior, Math.abs(ent[n] - sai[n]));
ok(pior < 0.5, `veículos conservados em todos os cruzamentos (maior diferença ${pior.toFixed(3)} veíc./h)`);

// rua de teste: a de dois sentidos (não autoestrada) com mais trânsito
let alvo = null, maxF = 0;
for (const nome of new Set(D.nomes)) {
  if (!nome) continue;
  const segs = rua(nome); if (segs.length < 3 || segs.some(i => S.c[i] === "A")) continue;
  const f = somaRua(B.res, segs) / segs.length;
  if (f > maxF && segs.every(i => S.d[i] === 0)) { maxF = f; alvo = nome; }
}
const segs = rua(alvo);
console.log(`Rua de teste: ${alvo} (${segs.length} troços, ${maxF.toFixed(0)} veíc./h por troço nos dois sentidos)`);

// 2. fechar a rua
const ovF = ov0(); segs.forEach(i => { ovF.dir[i] = 3; });
const F = correr(ovF);
ok(somaRua(F.res, segs) === 0, "rua fechada fica sem trânsito");
ok(F.res.semCaminho < 0.01 * F.res.total, `o trânsito encontra alternativa (${F.res.semCaminho.toFixed(0)} viagens sem caminho)`);
ok(vht(F) > vht(B), `tempo total ao volante sobe (${vht(B).toFixed(0)} → ${vht(F).toFixed(0)} h)`);
let subiu = 0; for (let k = 0; k < 2 * NS; k++) if (F.res.fluxo[k] - B.res.fluxo[k] > 50) subiu++;
ok(subiu > 3, `o trânsito desviado aparece noutras ruas (${subiu} troços com mais de +50 veíc./h)`);

// 3. sentido único: só o sentido permitido tem trânsito
const ovU = ov0(); segs.forEach(i => { ovU.dir[i] = 1; });
const U = correr(ovU);
ok(segs.every(i => U.res.fluxo[2 * i + 1] === 0), "com sentido único, o sentido proibido fica a zero");
const ovU2 = ov0(); segs.forEach(i => { ovU2.dir[i] = 2; });
const U2 = correr(ovU2);
ok(segs.every(i => U2.res.fluxo[2 * i] === 0) && somaRua(U2.res, segs) > 0, "invertendo o sentido único, o trânsito passa para o outro sentido");

// 4. menos capacidade -> menos trânsito na rua
const ovC = ov0(); segs.forEach(i => { ovC.capf[i] = 0.4; });
const C = correr(ovC);
ok(somaRua(C.res, segs) < somaRua(B.res, segs), `com 40% da capacidade a rua perde trânsito (${somaRua(B.res, segs).toFixed(0)} → ${somaRua(C.res, segs).toFixed(0)})`);

// 5. mais procura -> congestionamento mais do que proporcional
const P12 = correr(ov0(), M.prepararProcura(D, "manha", 1.2));
ok(vht(P12) / vht(B) > 1.2, `com +20% de procura o tempo total sobe ${((vht(P12) / vht(B) - 1) * 100).toFixed(0)}% (mais do que 20%)`);

// 6. limite de 30 km/h em toda a rua -> rua mais lenta, perde trânsito de passagem
const ovZ = ov0(); segs.forEach(i => { ovZ.vl[i] = 30; });
const Z = correr(ovZ);
ok(somaRua(Z.res, segs) <= somaRua(B.res, segs), `com 30 km/h a rua não ganha trânsito (${somaRua(B.res, segs).toFixed(0)} → ${somaRua(Z.res, segs).toFixed(0)})`);

// 7. empreendimento de 300 fogos na zona mais populosa
const zi = D.zonas.reduce((m, z, i, a) => z.pop > a[m].pop ? i : m, 0);
const proc = M.prepararProcura(D, "manha", 1, { extras: [{ zona: zi, pessoas: 300 * 2.6, empregos: 0 }] });
const E = correr(ov0(), proc);
const esperado = 300 * 2.6 * D.parametros.viagens_auto_por_habitante_ponta;
ok(E.res.total - B.res.total > esperado * 0.9, `empreendimento junta ${(E.res.total - B.res.total).toFixed(0)} viagens (≥ ${esperado.toFixed(0)} geradas pelos novos habitantes)`);
ok(vht(E) > vht(B), "e carrega a rede");

// 8. tarde = manhã invertida, fora de ponta mais leve
const T = correr(ov0(), M.prepararProcura(D, "tarde", 1)), Dd = correr(ov0(), M.prepararProcura(D, "dia", 1));
ok(T.res.semCaminho < 1 && Dd.res.semCaminho < 1, "tarde e fora de ponta sem viagens perdidas");
ok(vht(Dd) < vht(B) * 0.7, `fora de ponta é mais leve (${vht(Dd).toFixed(0)} h contra ${vht(B).toFixed(0)} h)`);

console.log(falhas ? `\n${falhas} teste(s) falharam.` : "\nTodos os testes passaram.");
process.exit(falhas ? 1 : 0);
