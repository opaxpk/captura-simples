'use strict';
// Reduzir o chiado da placa de captura.
//
// As placas USB baratas (MS2109, MS2130…) têm um ruído de fundo constante, um "chiado".
// O som é dividido em faixas de frequência e cada faixa é tratada à parte:
//  1. o nível do chiado de cada faixa é aprendido sozinho (o mais baixo dos últimos segundos);
//  2. as faixas onde só há chiado baixam até 40 dB; as que têm som do jogo ficam como estão.
// Assim o chiado sai também enquanto o jogo toca (por exemplo, por trás de uma voz ou de
// música calma), e não só quando está tudo calado.
//
// Sem atraso: a análise (FFT) é feita à parte e o som só passa por um filtro FIR de fase
// mínima, recalculado a cada ~3 ms, que não guarda som à espera.
//
// Para não comer o jogo: o chiado aprendido nunca passa de -45 dB (som total), nem pode
// ser um pico isolado numa faixa (isso é uma nota, não é chiado), e sobe devagar.
//
// O mesmo código corre em dois sítios:
//  - no AudioWorklet do som que ouves (audio.js carrega este ficheiro com addModule);
//  - no Worker da gravação, para o som da placa gravado (importScripts).

const CHIADO_FAIXAS_HZ = [0, 100, 200, 300, 400, 510, 630, 770, 920, 1080, 1270, 1480, 1720, 2000, 2320, 2700,
  3150, 3700, 4400, 5000, 5700, 6400, 7200, 8000, 9000, 10000, 11000, 12000, 13500, 15000, 17000, 20000, 24000];
const CHIADO_MAX_REDUCAO_DB = -40;
const CHIADO_MAX_DB = -45; // o chiado nunca é mais alto do que isto
const CHIADO_PICO = 4; // uma faixa não pode ter mais de 4x (6 dB) o chiado à volta
const CHIADO_BLOCO_S = 1.5; // o mínimo é guardado em blocos…
const CHIADO_BLOCOS = 8; // …e vale para os últimos 12 s
const CHIADO_SUBIR_DB_S = 0.25; // depois de aprendido, só sobe a este ritmo
const CHIADO_FECHAR_S = 0.1;
const CHIADO_TAPS = 128;

// FFT complexa no sítio (tamanho potência de 2)
class FFTChiado {
  constructor(n) {
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    this.troca = new Uint32Array(n);
    for (let i = 1; i < n; i++) this.troca[i] = (this.troca[i >> 1] >> 1) | (i & 1 ? n >> 1 : 0);
  }

  fazer(re, im) {
    const { n, cos, sin, troca } = this;
    for (let i = 0; i < n; i++) {
      const j = troca[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let meio = 1; meio < n; meio *= 2) {
      const passo = n / (2 * meio);
      for (let k = 0; k < meio; k++) {
        const c = cos[k * passo]; const s = -sin[k * passo];
        for (let i = k; i < n; i += 2 * meio) {
          const j = i + meio;
          const xr = re[j] * c - im[j] * s;
          const xi = re[j] * s + im[j] * c;
          re[j] = re[i] - xr; im[j] = im[i] - xi;
          re[i] += xr; im[i] += xi;
        }
      }
    }
  }
}

class ReducaoChiado {
  constructor(taxa) {
    this.taxa = taxa;
    const escala = Math.max(1, 2 ** Math.round(Math.log2(taxa / 48000)));
    this.N = 512 * escala;
    this.passo = 128 * escala;
    this.taps = CHIADO_TAPS * escala;
    const { N } = this;
    this.M = N / 2; // tamanho usado para calcular o filtro
    this.fft = new FFTChiado(N);
    this.fftM = new FFTChiado(this.M);
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.reM = new Float64Array(this.M); this.imM = new Float64Array(this.M);

    // Janela de análise que acaba depressa, para reagir logo aos sons que começam
    this.janela = new Float64Array(N);
    const sobe = (N * 7) / 8;
    let soma2 = 0;
    for (let i = 0; i < N; i++) {
      this.janela[i] = i < sobe ? 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / sobe)
        : 0.5 + 0.5 * Math.cos((Math.PI * (i - sobe + 0.5)) / (N - sobe));
      soma2 += this.janela[i] ** 2;
    }
    this.norma = 2 / (soma2 * taxa); // energia por Hz

    // Faixas (as mesmas em qualquer taxa, para o chiado aprendido poder passar para a gravação)
    const nf = CHIADO_FAIXAS_HZ.length - 1;
    this.nf = nf;
    const hz = taxa / N;
    this.ini = new Int32Array(nf); this.fim = new Int32Array(nf);
    this.centro = new Float64Array(nf);
    for (let f = 0; f < nf; f++) {
      const a = Math.min(N / 2 - 1, Math.max(1, Math.round(CHIADO_FAIXAS_HZ[f] / hz)));
      const b = Math.min(N / 2, Math.max(a + 1, Math.round(CHIADO_FAIXAS_HZ[f + 1] / hz)));
      this.ini[f] = a; this.fim[f] = b;
      this.centro[f] = (a + b - 1) / 2;
    }
    this.maxPorHz = 10 ** (CHIADO_MAX_DB / 10) / 24000;
    this.ganhoMin = 10 ** (CHIADO_MAX_REDUCAO_DB / 20);

    const dt = this.passo / taxa;
    this.cRapido = Math.exp(-dt / 0.035);
    this.cLargar = Math.exp(-dt / 0.01);
    this.cLento = Math.exp(-dt / 0.15);
    this.cFechar = Math.exp(-dt / CHIADO_FECHAR_S);
    this.subir = 10 ** ((CHIADO_SUBIR_DB_S * dt) / 10);
    this.analisesBloco = Math.round(CHIADO_BLOCO_S / dt);
    this.analisesArranque = Math.round(0.4 / dt);

    this.entradas = []; // por canal: últimas N amostras (circular, em dobro para ler seguido)
    this.pos = 0;
    this.faltam = this.passo;
    this.h0 = new Float32Array(this.taps); this.h0[this.taps - 1] = 1; // filtros ao contrário
    this.h1 = this.h0.slice();
    this.energia = new Float64Array(nf);
    this.curva = new Float64Array(nf);
    this.ordem = new Float64Array(19);
    this.repor(null);
  }

  // Esquece o chiado aprendido (placa nova) ou começa com um já aprendido
  repor(ruido) {
    const { nf } = this;
    this.rapido = new Float64Array(nf);
    this.lento = new Float64Array(nf);
    this.ganhoF = new Float64Array(nf).fill(1);
    this.minBloco = new Float64Array(nf).fill(Infinity);
    this.blocos = [];
    this.analises = 0;
    this.conhecido = !!ruido && ruido.length === nf;
    this.ruido = this.conhecido ? Float64Array.from(ruido) : new Float64Array(nf).fill(Infinity);
  }

  // Chiado aprendido (energia por Hz em cada faixa), ou null se ainda não houver
  aprendido() {
    return this.conhecido ? Array.from(this.ruido) : null;
  }

  analisar() {
    const { N, nf, re, im, janela, pos } = this;
    const a = this.entradas[0];
    const b = this.entradas[1] || a;
    let zeros = 0;
    for (let i = 0; i < N; i++) {
      const x = a[pos + i]; const y = b[pos + i];
      if (x === 0 && y === 0) zeros++;
      re[i] = x * janela[i];
      im[i] = y * janela[i];
    }
    this.fft.fazer(re, im);
    // Com a esquerda em re e a direita em im, a soma dos dois lados dá a energia dos dois canais
    for (let f = 0; f < nf; f++) {
      let e = 0;
      for (let k = this.ini[f]; k < this.fim[f]; k++) {
        e += re[k] * re[k] + im[k] * im[k] + re[N - k] * re[N - k] + im[N - k] * im[N - k];
      }
      this.energia[f] = (e * this.norma) / (4 * (this.fim[f] - this.ini[f]));
    }

    // Silêncio digital (falha ou placa sem som) não serve para aprender o chiado
    if (zeros < N / 8) this.aprender();
    this.calcularGanhos();
    this.calcularFiltro();
  }

  aprender() {
    const { nf, energia, lento, minBloco } = this;
    const c = Math.min(this.cLento, this.analises / (this.analises + 1));
    this.analises++;
    for (let f = 0; f < nf; f++) lento[f] = c * lento[f] + (1 - c) * energia[f];
    if (this.analises < this.analisesArranque) return;
    for (let f = 0; f < nf; f++) if (lento[f] < minBloco[f]) minBloco[f] = lento[f];
    if (this.analises % this.analisesBloco === 0) {
      this.blocos.push(minBloco.slice());
      if (this.blocos.length >= CHIADO_BLOCOS) this.blocos.shift();
      minBloco.set(lento);
    }
    for (let f = 0; f < nf; f++) {
      let min = minBloco[f];
      for (const bl of this.blocos) if (bl[f] < min) min = bl[f];
      min = Math.max(1e-18, Math.min(min, this.maxPorHz));
      this.ruido[f] = this.ruido[f] === Infinity ? min : Math.min(min, this.ruido[f] * this.subir);
    }
    this.conhecido = true;
  }

  // Chiado de uma faixa, sem deixar passar notas contínuas: compara com as mais
  // calmas (a 4.ª mais baixa) das 19 faixas à volta, porque uma nota forte espalha-se pelas do lado
  ruidoLimitado(f) {
    const { nf, ordem } = this;
    const de = Math.max(0, Math.min(nf - 19, f - 9));
    for (let i = 0; i < 19; i++) {
      const v = this.ruido[de + i];
      let j = i - 1;
      while (j >= 0 && ordem[j] > v) { ordem[j + 1] = ordem[j]; j--; }
      ordem[j + 1] = v;
    }
    return Math.min(this.ruido[f], ordem[3] * CHIADO_PICO);
  }

  // Média que larga depressa um som que acabou, mas é calma ao nível do chiado
  media(antes, e) {
    const c = e < antes / 4 ? this.cLargar : this.cRapido;
    return c * antes + (1 - c) * e;
  }

  calcularGanhos() {
    for (let f = 0; f < this.nf; f++) {
      const e = this.energia[f];
      let alvo = 1;
      if (this.conhecido) {
        const r = this.ruidoLimitado(f);
        const larga = this.fim[f] - this.ini[f];
        // Um som que começa (bem acima do chiado) conta logo; o resto é uma média curta
        this.rapido[f] = e > r * (larga < 4 ? 16 : larga < 8 ? 9 : 5) ? Math.max(e, this.rapido[f])
          : this.media(this.rapido[f], e);
        const margem = larga < 4 ? 6.5 : larga < 8 ? 4.5 : 2.6; // faixas estreitas oscilam mais
        alvo = Math.sqrt(Math.max(0, 1 - (margem * r) / (this.rapido[f] + 1e-30)));
      } else this.rapido[f] = e;
      if (alvo < this.ganhoMin) alvo = this.ganhoMin;
      const g = this.ganhoF[f];
      // Abre logo, fecha em decibéis (sem se notar)
      this.ganhoF[f] = alvo >= g ? alvo : Math.exp(this.cFechar * Math.log(g) + (1 - this.cFechar) * Math.log(alvo));
    }
  }

  // Filtro de fase mínima com a curva dos ganhos (pelo cepstro)
  calcularFiltro() {
    const { M, nf, reM, imM, taps } = this;
    const t = this.h0; this.h0 = this.h1; this.h1 = t;
    // Uma faixa com som abre também as vizinhas: o filtro não chega a separar faixas coladas e,
    // ao lado de um som, o chiado não se ouve (é tapado por ele)
    const g = this.ganhoF;
    for (let i = 0; i < nf; i++) this.curva[i] = Math.log(Math.max(g[i], g[Math.max(0, i - 1)], g[Math.min(nf - 1, i + 1)]));
    let f = 0;
    for (let k = 0; k <= M / 2; k++) {
      const bin = k * 2;
      while (f < nf - 2 && bin > this.centro[f + 1]) f++;
      const x = Math.min(1, Math.max(0, (bin - this.centro[f]) / (this.centro[f + 1] - this.centro[f])));
      const l = this.curva[f] * (1 - x) + this.curva[f + 1] * x;
      reM[k] = l; imM[k] = 0;
      if (k > 0 && k < M / 2) { reM[M - k] = l; imM[M - k] = 0; }
    }
    this.fftM.fazer(reM, imM); // simétrico: a direta serve de inversa (a menos de 1/M)
    for (let i = 0; i < M; i++) {
      const p = i === 0 || i === M / 2 ? 1 : i < M / 2 ? 2 : 0;
      reM[i] = (reM[i] * p) / M;
      imM[i] = 0;
    }
    this.fftM.fazer(reM, imM);
    for (let k = 0; k < M; k++) {
      const m = Math.exp(reM[k]);
      const fase = imM[k];
      reM[k] = m * Math.cos(fase);
      imM[k] = -m * Math.sin(fase); // conjugado: a direta passa a inversa
    }
    this.fftM.fazer(reM, imM);
    for (let i = 0; i < taps; i++) {
      const j = i - taps / 2;
      const w = j <= 0 ? 1 : 0.5 + 0.5 * Math.cos((Math.PI * j) / (taps / 2));
      this.h1[taps - 1 - i] = (reM[i] / M) * w;
    }
  }

  // canais: lista de Float32Array (um por canal), mudados no próprio sítio
  processar(canais, n) {
    const { N, taps, passo } = this;
    const nc = Math.min(2, canais.length);
    for (let k = 0; k < nc; k++) {
      // Canal que aparece a meio (mono que passa a estéreo): começa com o passado do primeiro
      if (!this.entradas[k]) this.entradas[k] = k ? this.entradas[0].slice() : new Float32Array(2 * N);
    }
    if (nc === 1 && this.entradas.length > 1) this.entradas.length = 1;
    for (let i = 0; i < n; i++) {
      const p = this.pos;
      this.pos = p + 1 === N ? 0 : p + 1;
      const mistura = Math.min(1, (4 * (passo - this.faltam + 1)) / passo); // passa do filtro anterior para o novo em ~0,7 ms
      const de = p + N + 1 - taps;
      const { h0, h1 } = this;
      for (let k = 0; k < nc; k++) {
        const buf = this.entradas[k];
        const x = canais[k][i];
        buf[p] = x; buf[p + N] = x;
        let y0 = 0; let y1 = 0;
        for (let j = 0; j < taps; j++) {
          const v = buf[de + j];
          y0 += v * h0[j];
          y1 += v * h1[j];
        }
        canais[k][i] = y0 + (y1 - y0) * mistura;
      }
      if (--this.faltam === 0) {
        this.faltam = passo;
        this.analisar();
      }
    }
  }
}

// No AudioWorklet: o processador do som que ouves
if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class ProcessadorChiado extends AudioWorkletProcessor {
    constructor() {
      super();
      this.reducao = new ReducaoChiado(sampleRate);
      this.ativo = true;
      this.ateEnviar = sampleRate;
      this.port.onmessage = (e) => {
        if (!e.data) return;
        if (typeof e.data.ativo === 'boolean') this.ativo = e.data.ativo;
        if (e.data.repor) this.reducao.repor(null);
      };
    }

    process(entradas, saidas) {
      const entrada = entradas[0];
      const saida = saidas[0];
      if (!entrada || !entrada.length) return true;
      const n = saida[0].length;
      for (let k = 0; k < saida.length; k++) saida[k].set(entrada[Math.min(k, entrada.length - 1)]);
      if (!this.ativo) return true;
      this.reducao.processar(saida, n);
      // O chiado aprendido vai para a janela de segundo a segundo: a gravação começa já com ele
      this.ateEnviar -= n;
      if (this.ateEnviar <= 0) {
        this.ateEnviar = sampleRate;
        this.port.postMessage({ ruido: this.reducao.aprendido() });
      }
      return true;
    }
  }
  registerProcessor('reduzir-chiado', ProcessadorChiado);
}

if (typeof module !== 'undefined' && module.exports) module.exports = { ReducaoChiado };
