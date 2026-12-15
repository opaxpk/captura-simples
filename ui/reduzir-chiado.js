'use strict';
// Reduzir o chiado da placa de captura.
//
// As placas USB baratas (MS2109, MS2130…) têm um ruído de fundo constante, um "chiado"
// que se ouve mesmo com o jogo calado. Isto faz duas coisas, sem mexer no som do jogo:
//  1. um filtro suave que tira só os agudos muito altos (acima de ~14 kHz), onde o chiado
//     se ouve mais;
//  2. um "portão" que baixa o som quando ele fica ao nível do chiado. O nível do chiado é
//     medido sozinho (o mais baixo dos últimos 3 segundos), por isso serve para qualquer
//     placa. Som acima de -52 dB nunca é baixado, e quando o jogo toca abre logo.
//
// O mesmo código corre em dois sítios:
//  - no AudioWorklet do som que ouves (audio.js carrega este ficheiro com addModule);
//  - no Worker da gravação, para o som da placa gravado (importScripts).

const CHIADO_CORTE_HZ = 14000;
const CHIADO_JANELA_S = 0.01; // nível medido a cada 10 ms
const CHIADO_MEMORIA_S = 3; // o chiado é o nível mais baixo destes últimos segundos
const CHIADO_FOLGA_DB = 6; // abre 6 dB acima do chiado
const CHIADO_LIMITE_MAX_DB = -52; // som acima disto passa sempre
const CHIADO_LIMITE_MIN_DB = -80;
const CHIADO_RAZAO = 4; // abaixo do limite, cada dB a menos vale 4
const CHIADO_MAX_REDUCAO_DB = -30;
const CHIADO_ABRIR_S = 0.002;
const CHIADO_FECHAR_S = 0.12;
const CHIADO_SEGURAR_S = 0.1;

class ReducaoChiado {
  constructor(taxa) {
    this.taxa = taxa;
    // Filtro passa-baixo de 2.ª ordem (Butterworth), coeficientes RBJ
    const f = Math.min(CHIADO_CORTE_HZ, taxa * 0.45);
    const w0 = (2 * Math.PI * f) / taxa;
    const alfa = Math.sin(w0) / (2 * Math.SQRT1_2);
    const c = Math.cos(w0);
    const a0 = 1 + alfa;
    this.b0 = ((1 - c) / 2) / a0;
    this.b1 = (1 - c) / a0;
    this.b2 = ((1 - c) / 2) / a0;
    this.a1 = (-2 * c) / a0;
    this.a2 = (1 - alfa) / a0;
    this.filtros = []; // estado por canal: [x1, x2, y1, y2]

    // Nível (RMS) por janelas de 10 ms e memória para achar o chiado
    this.tamJanela = Math.max(1, Math.round(taxa * CHIADO_JANELA_S));
    this.somaJanela = 0;
    this.contaJanela = 0;
    this.historico = new Float32Array(Math.round(CHIADO_MEMORIA_S / CHIADO_JANELA_S)).fill(-200);
    this.posHistorico = 0;
    this.chiadoDb = -200;
    this.envolvente = 0; // energia média recente (para comparar com o limite)
    this.potencia = 0; // energia média dos últimos ~5 ms (sem seguir cada pico do chiado)
    this.coefPotencia = Math.exp(-1 / (taxa * 0.005));
    this.coefDescer = Math.exp(-1 / (taxa * 0.03));
    this.ganho = 1;
    this.coefAbrir = Math.exp(-1 / (taxa * CHIADO_ABRIR_S));
    this.coefFechar = Math.exp(-1 / (taxa * CHIADO_FECHAR_S));
    this.segurar = 0;
    this.amostrasSegurar = Math.round(taxa * CHIADO_SEGURAR_S);
    this.reducaoAtualDb = 0; // para mostrar (diagnóstico)
  }

  limiteDb() {
    const l = this.chiadoDb + CHIADO_FOLGA_DB;
    return Math.min(CHIADO_LIMITE_MAX_DB, Math.max(CHIADO_LIMITE_MIN_DB, l));
  }

  // canais: lista de Float32Array (um por canal), mudados no próprio sítio
  processar(canais, n) {
    const nc = canais.length;
    for (let k = 0; k < nc; k++) if (!this.filtros[k]) this.filtros[k] = [0, 0, 0, 0];
    const { b0, b1, b2, a1, a2 } = this;
    let limite = this.limiteDb();
    let limiteEnergia = 10 ** (limite / 10);

    for (let i = 0; i < n; i++) {
      // 1. Filtro dos agudos muito altos
      let energia = 0;
      for (let k = 0; k < nc; k++) {
        const s = this.filtros[k];
        const x = canais[k][i];
        const y = b0 * x + b1 * s[0] + b2 * s[1] - a1 * s[2] - a2 * s[3];
        s[1] = s[0]; s[0] = x; s[3] = s[2]; s[2] = y;
        canais[k][i] = y;
        energia += y * y;
      }
      energia /= nc;

      // 2. Medir o nível (janelas de 10 ms) e o chiado (o mais baixo dos últimos segundos)
      this.somaJanela += energia;
      if (++this.contaJanela >= this.tamJanela) {
        const db = 10 * Math.log10(this.somaJanela / this.contaJanela + 1e-20);
        this.historico[this.posHistorico] = db;
        this.posHistorico = (this.posHistorico + 1) % this.historico.length;
        let min = Infinity;
        for (let j = 0; j < this.historico.length; j++) if (this.historico[j] > -199 && this.historico[j] < min) min = this.historico[j];
        this.chiadoDb = Number.isFinite(min) ? min : -200;
        limite = this.limiteDb();
        limiteEnergia = 10 ** (limite / 10);
        this.somaJanela = 0;
        this.contaJanela = 0;
      }

      // 3. Portão: abre logo quando há som acima do limite, fecha devagar
      this.potencia = this.coefPotencia * this.potencia + (1 - this.coefPotencia) * energia;
      this.envolvente = this.potencia > this.envolvente ? this.potencia
        : this.coefDescer * this.envolvente + (1 - this.coefDescer) * this.potencia;
      let alvo = 1;
      if (this.envolvente >= limiteEnergia) {
        this.segurar = this.amostrasSegurar;
      } else if (this.segurar > 0) {
        this.segurar--;
      } else {
        const abaixo = 10 * Math.log10(this.envolvente + 1e-20) - limite; // negativo
        const reducao = Math.max(CHIADO_MAX_REDUCAO_DB, abaixo * (CHIADO_RAZAO - 1));
        alvo = 10 ** (reducao / 20);
      }
      const coef = alvo > this.ganho ? this.coefAbrir : this.coefFechar;
      this.ganho = coef * this.ganho + (1 - coef) * alvo;
      if (this.ganho < 0.9999) for (let k = 0; k < nc; k++) canais[k][i] *= this.ganho;
    }
    this.reducaoAtualDb = 20 * Math.log10(this.ganho + 1e-9);
  }
}

// No AudioWorklet: o processador do som que ouves
if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class ProcessadorChiado extends AudioWorkletProcessor {
    constructor() {
      super();
      this.reducao = new ReducaoChiado(sampleRate);
      this.ativo = true;
      this.port.onmessage = (e) => {
        if (e.data && typeof e.data.ativo === 'boolean') this.ativo = e.data.ativo;
      };
    }

    process(entradas, saidas) {
      const entrada = entradas[0];
      const saida = saidas[0];
      if (!entrada || !entrada.length) return true;
      const n = saida[0].length;
      for (let k = 0; k < saida.length; k++) saida[k].set(entrada[Math.min(k, entrada.length - 1)]);
      if (this.ativo) this.reducao.processar(saida, n);
      return true;
    }
  }
  registerProcessor('reduzir-chiado', ProcessadorChiado);
}

if (typeof module !== 'undefined' && module.exports) module.exports = { ReducaoChiado };
