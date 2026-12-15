'use strict';
// Formatos da placa: descobre os formatos que a placa dá de verdade (resolução e imagens por
// segundo) e mostra-os numa lista na barra.
//
// Por defeito pede-se 1080p a 60 fps. Os formatos da placa só são procurados quando escolhes
// "Procurar formatos da placa…" na lista: o Chromium só diz o máximo da placa, por isso
// pede-se cada resolução normal até esse máximo "sem redimensionar" (resizeMode: none). A
// placa aceita só as que tem mesmo, e diz a que FPS as dá. O resultado fica guardado por
// placa e a lista passa a mostrar esses formatos (e "Automático", o melhor deles).

const CANDIDATOS = [
  [3840, 2160], [2560, 1440], [1920, 1200], [1920, 1080], [1600, 900],
  [1280, 720], [720, 576], [720, 480], [640, 480],
];
const FORMATO_INICIAL = { w: 1920, h: 1080, fps: 60 };
// Antes de procurar os formatos da placa, a lista mostra estes (os mais comuns)
const MODOS_COMUNS = [
  { w: 1920, h: 1080, fps: 60 }, { w: 1920, h: 1080, fps: 30 },
  { w: 1280, h: 720, fps: 60 }, { w: 1280, h: 720, fps: 30 },
];

let pedido = { ...FORMATO_INICIAL }; // o que se pede à placa agora
let modosPlaca = null; // [{ w, h, fps }] da placa atual, ou null se ainda não se sabe
let procurarDeNovo = false;

function chavePlaca() {
  const v = typeof videoSelecionado === 'function' ? videoSelecionado() : null;
  return (v && v.label) || def.videoNome || 'placa';
}

function rotuloRes(w, h) {
  if (w === 3840 && h === 2160) return '4K';
  if (Math.abs(w / h - 16 / 9) < 0.02) return `${h}p`;
  return `${w}×${h}`;
}
const rotuloModo = (m) => `${rotuloRes(m.w, m.h)} · ${m.fps} fps`;
const valorModo = (m) => `${m.w}x${m.h}@${m.fps}`;

function lerValorFormato(v) {
  const r = /^(\d{3,4})x(\d{3,4})@(\d{1,3})$/.exec(v || '');
  return r ? { w: +r[1], h: +r[2], fps: +r[3] } : null;
}

// Cada resolução no FPS que a placa dá; acima de 50 fps também a 30 (para poupar o PC)
function opcoesDeModos(modos) {
  const lista = [];
  for (const m of modos) {
    lista.push(m);
    if (m.fps >= 50) lista.push({ w: m.w, h: m.h, fps: 30 });
  }
  return lista;
}

// Automático: a maior resolução que ainda dá imagem fluida (50 fps ou mais); para jogos,
// 1080p a 60 vale mais do que 4K a 30. Sem nenhuma fluida, a maior que houver.
function melhorModo(modos) {
  if (!modos || !modos.length) return { ...FORMATO_INICIAL };
  const fluidos = modos.filter((m) => m.fps >= 50);
  const base = fluidos.length ? fluidos : modos;
  return base.slice().sort((a, b) => b.w * b.h - a.w * a.h || b.fps - a.fps)[0];
}

function resolverPedido() {
  return lerValorFormato(def.formato) || (modosPlaca ? melhorModo(modosPlaca) : { ...FORMATO_INICIAL });
}

function carregarModosGuardados() {
  const g = def.formatosPlaca[chavePlaca()];
  modosPlaca = g && Array.isArray(g.modos) && g.modos.length ? g.modos : null;
}

function preencherListaFormatos(aProcurar = false) {
  const sel = el.selFormato;
  const opcoes = [];
  if (aProcurar) {
    opcoes.push(new Option('A ver os formatos…', def.formato));
  } else {
    let lista;
    if (modosPlaca) {
      opcoes.push(new Option(`Automático (${rotuloModo(melhorModo(modosPlaca))})`, 'auto'));
      lista = opcoesDeModos(modosPlaca);
    } else {
      lista = MODOS_COMUNS;
    }
    for (const m of lista) opcoes.push(new Option(rotuloModo(m), valorModo(m)));
    // Uma escolha guardada que não está na lista (por exemplo, de outra placa)
    const guardado = lerValorFormato(def.formato);
    if (guardado && !lista.some((m) => valorModo(m) === def.formato)) {
      opcoes.push(new Option(`${rotuloModo(guardado)}${modosPlaca ? ' (não detetado)' : ''}`, def.formato));
    }
    if (def.formato === 'auto' && !modosPlaca) opcoes.unshift(new Option('Automático', 'auto'));
    opcoes.push(new Option(modosPlaca ? 'Procurar formatos outra vez…' : 'Procurar formatos da placa…', 'procurar'));
  }
  sel.replaceChildren(...opcoes);
  sel.value = aProcurar ? def.formato : def.formato;
  sel.disabled = aProcurar;
  sel.title = aProcurar ? 'A ver que formatos a placa consegue dar'
    : `Formato da imagem pedido à placa: ${rotuloModo(pedido)}`;
}

// Experimenta cada resolução até ao máximo da placa. Devolve true se mexeu na faixa.
async function procurarFormatos(track, eAtual) {
  const chave = chavePlaca();
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const maxW = (caps.width && caps.width.max) || 1920;
  const maxH = (caps.height && caps.height.max) || 1080;
  const maxF = Math.round((caps.frameRate && caps.frameRate.max) || 60);
  const assinatura = `${maxW}x${maxH}@${maxF}`;
  const guardado = def.formatosPlaca[chave];
  // Só se procura quando pedido na lista ("Procurar formatos da placa…")
  if (!procurarDeNovo) {
    if (guardado && guardado.assinatura === assinatura && guardado.modos.length) modosPlaca = guardado.modos;
    return false;
  }
  procurarDeNovo = false;
  preencherListaFormatos(true);
  definirSinal('a-ligar', 'A ver formatos…', '', 'A ver que formatos a placa consegue dar (só da primeira vez)');

  const candidatos = CANDIDATOS.filter(([w, h]) => w <= maxW && h <= maxH);
  if (!candidatos.some(([w, h]) => w === maxW && h === maxH)) candidatos.unshift([maxW, maxH]);
  const modos = [];
  for (const [w, h] of candidatos) {
    if (!eAtual() || track.readyState !== 'live') return true;
    try {
      await track.applyConstraints({
        width: { exact: w },
        height: { exact: h },
        frameRate: { ideal: Math.max(60, maxF) },
        resizeMode: { exact: 'none' },
      });
      const s = track.getSettings();
      if (s.width === w && s.height === h) modos.push({ w, h, fps: Math.round(s.frameRate || 0) || 30 });
    } catch { /* a placa não tem esta resolução */ }
  }
  if (modos.length) {
    modosPlaca = modos;
    def.formatosPlaca[chave] = { assinatura, modos };
    // Lembra no máximo 10 placas
    const nomes = Object.keys(def.formatosPlaca);
    if (nomes.length > 10) delete def.formatosPlaca[nomes[0]];
    guardar();
  }
  return true;
}

function restricoesDoPedido(p) {
  return { width: { ideal: p.w }, height: { ideal: p.h }, frameRate: { ideal: p.fps } };
}

// Depois de abrir a placa: ver os formatos (se for preciso) e pedir o escolhido
async function acertarFormato(track, eAtual) {
  const mexeu = await procurarFormatos(track, eAtual);
  if (!eAtual() || track.readyState !== 'live') return;
  const novo = resolverPedido();
  if (mexeu || novo.w !== pedido.w || novo.h !== pedido.h || novo.fps !== pedido.fps) {
    pedido = novo;
    try { await track.applyConstraints(restricoesDoPedido(pedido)); } catch { /* fica o que a placa deu */ }
  }
  if (!eAtual()) return;
  preencherListaFormatos();
  atualizarIndicador();
}

function escolherFormato(valor) {
  if (valor === 'procurar') {
    el.selFormato.value = def.formato;
    if (bloqueadoPorGravacao()) return;
    procurarDeNovo = true;
    ligarVideo();
    return;
  }
  if (valor === def.formato) return;
  if (bloqueadoPorGravacao()) { el.selFormato.value = def.formato; return; }
  def.formato = valor === 'auto' || lerValorFormato(valor) ? valor : 'auto';
  guardar();
  ligarVideo();
}
