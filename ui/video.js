'use strict';
// Vídeo: abrir a placa, luz de sinal (formato e FPS reais) e deteção de falta de imagem HDMI.

function pararStream(s) {
  if (!s) return;
  s.getTracks().forEach((t) => { t.onended = null; t.stop(); });
}

function pararVideo() {
  if (typeof pararGravacaoDaPlaca === 'function') pararGravacaoDaPlaca('A imagem da placa parou');
  pararStream(streamVideo);
  streamVideo = null;
  el.video.srcObject = null;
  definirSemImagem(false);
}

async function ligarVideo() {
  const meu = ++tokVideo;
  pararVideo(); // fechar sempre antes de abrir outra vez

  const id = el.selVideo.value;
  if (!id) { mostrarAviso({ name: 'SemDispositivos' }); return; }

  carregarModosGuardados();
  pedido = resolverPedido();
  definirSinal('a-ligar', 'A ligar…');
  // Só mostra o ecrã "a ligar" se demorar, para não piscar
  const tEcra = setTimeout(() => { if (meu === tokVideo && !streamVideo) mostrarEstado('a-ligar', 'A ligar à placa…', ''); }, 400);

  try {
    const s = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        deviceId: { exact: id },
        ...restricoesDoPedido(pedido),
      },
    });
    if (meu !== tokVideo) { pararStream(s); return; }

    streamVideo = s;
    const track = s.getVideoTracks()[0];
    track.contentHint = 'motion';
    track.onended = () => {
      if (streamVideo !== s) return;
      pararVideo();
      pararAudio();
      mostrarAviso({ name: 'Desligada' });
    };

    el.video.srcObject = s;
    try { await el.video.play(); } catch { /* troca de fonte a meio: ignorar */ }
    esconderEstado();

    if (!def.videoId) {
      const v = videoSelecionado();
      def.videoId = id;
      def.videoNome = v ? v.label : '';
      guardar();
    }
    // Formatos que a placa consegue dar (da primeira vez experimenta-os) e o escolhido
    await acertarFormato(track, () => meu === tokVideo && streamVideo === s);
  } catch (e) {
    if (meu !== tokVideo) return;
    console.error('Erro no vídeo:', e);
    mostrarAviso(e);
  } finally {
    clearTimeout(tEcra);
  }
}

// =====================================================================
// Luz de sinal
// =====================================================================
let framesContados = 0;
let inicioContagem = performance.now();
let fpsRecebidos = 0;

function contarFrame() {
  framesContados++;
  el.video.requestVideoFrameCallback(contarFrame);
}

function definirSinal(estado, texto, extra = '', dica = '') {
  const mudouLargura = el.sinalTexto.textContent !== texto || el.sinalExtra.textContent !== extra;
  el.sinal.dataset.estado = estado;
  el.sinalTexto.textContent = texto;
  el.sinalExtra.textContent = extra;
  el.sinal.title = dica;
  if (mudouLargura) ajustarBarraDepois();
}

function atualizarIndicador() {
  const track = streamVideo && streamVideo.getVideoTracks()[0];
  if (!track || track.readyState !== 'live') return;
  // Com uma mensagem de erro no ecrã, a luz mantém "Sem sinal"
  if (el.estado.dataset.modo === 'erro') return;

  const s = track.getSettings();
  const fps = Math.round(s.frameRate || 0);
  const recebidos = Math.round(fpsRecebidos);
  const { w, h, fps: fpsPedido } = pedido;
  const formatoCerto = s.width === w && s.height === h && fps >= fpsPedido - 1;
  const perdeImagens = recebidos > 0 && recebidos < fps - 4;

  let dica = `A placa está a enviar ${s.width}×${s.height} a ${fps} fps.\nChegam ${recebidos} imagens por segundo.`;
  if (!formatoCerto) {
    dica += `\n\nPediste ${w}×${h} a ${fpsPedido} fps, mas a placa não entrega este formato. `
      + 'Pode ser limite da placa (a MS2109 só faz 1080p a 30 fps) ou da porta USB: experimenta uma porta USB 3.';
  }
  if (semImagem) dica += '\n\nA placa está ligada mas a imagem está toda preta.';
  if (notaAudio) dica += `\n\nÁudio: ${notaAudio}.`;

  let motivo = '';
  if (!semImagem && perdeImagens) motivo = `chegam ${recebidos}`;
  else if (!semImagem && !formatoCerto) {
    // Só o que difere do pedido, para ocupar pouco espaço
    motivo = s.height !== h ? `pediste ${h}p` : `pediste ${fpsPedido}`;
  }

  definirSinal(
    formatoCerto && !perdeImagens && !semImagem ? 'ok' : 'aviso',
    semImagem ? 'Sem imagem' : `${s.height}p${fps}`,
    motivo,
    dica,
  );
}

// =====================================================================
// Falta de imagem HDMI: a placa envia imagem toda preta.
// Uma vez por segundo vê uma miniatura de 32×18 (custo desprezável).
// =====================================================================
const SEGUNDOS_PARA_AVISAR = 5;
const amostra = document.createElement('canvas');
amostra.width = 32;
amostra.height = 18;
const ctxAmostra = amostra.getContext('2d', { willReadFrequently: true });
let segundosPretos = 0;
let semImagem = false;

function definirSemImagem(estado) {
  if (estado === semImagem) return;
  semImagem = estado;
  el.semImagem.hidden = !estado;
  atualizarIndicador();
}

let aVerificarPreto = false;
async function verificarImagemPreta() {
  if (!streamVideo || el.video.readyState < 2 || document.hidden || aVerificarPreto) { segundosPretos = 0; return; }
  aVerificarPreto = true;
  try {
    // Lê a imagem pela faixa (ImageCapture) e reduz para 32×18, libertando tudo à mão.
    // Desenhar o <video> no canvas (ou criar um VideoFrame dele) deixava presa uma cópia
    // da imagem completa (~8 MB) a cada segundo.
    const faixa = streamVideo.getVideoTracks()[0];
    const inteira = await new ImageCapture(faixa).grabFrame();
    const mini = await createImageBitmap(inteira, { resizeWidth: amostra.width, resizeHeight: amostra.height, resizeQuality: 'low' });
    inteira.close();
    ctxAmostra.drawImage(mini, 0, 0);
    mini.close();
    const d = ctxAmostra.getImageData(0, 0, amostra.width, amostra.height).data;
    let maximo = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = Math.max(d[i], d[i + 1], d[i + 2]);
      if (l > maximo) maximo = l;
    }
    // Em "gama limitada" o preto chega a 16, por isso a margem
    segundosPretos = maximo <= 24 ? segundosPretos + 1 : 0;
    definirSemImagem(segundosPretos >= SEGUNDOS_PARA_AVISAR);
  } catch {
    segundosPretos = 0;
  } finally {
    aVerificarPreto = false;
  }
}

function porSegundo() {
  const agora = performance.now();
  fpsRecebidos = (framesContados * 1000) / (agora - inicioContagem);
  framesContados = 0;
  inicioContagem = agora;
  verificarImagemPreta();
  atualizarIndicador();
}
